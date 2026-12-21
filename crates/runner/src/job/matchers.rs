//! Problem matchers (githost#588): `::add-matcher::<file>` registers the matchers in a JSON file, and each
//! line a step prints after that is read against them, so a compiler's or linter's output becomes
//! annotations on the job's check run, as on GitHub (actions/toolkit's docs/problem-matchers.md).
//! setup-node, setup-python, setup-go and setup-dotnet register theirs; a workflow needs no change.
//!
//! A matcher has an owner, which `::remove-matcher owner=<owner>::` takes off and a later one with the
//! same owner replaces, and one or more patterns. Several patterns match consecutive lines: the file on
//! one line, say, and its problems on the lines after, the last pattern repeating while it matches when
//! it says `loop`. Each pattern names which of its regular expression's groups hold the file, line,
//! column, severity, code and message.
//!
//! The expressions are ECMAScript's on GitHub. fancy-regex reads them here, lookaround and backreferences
//! included (setup-dotnet's C# matcher has a lookbehind); what it can't is refused, saying why.
//!
//! The runner reads the file itself, outside the job's sandbox, so it reads one only inside the job's
//! own folder (its workspace, temp and the actions it fetched), where the job could read it anyway. How
//! many matchers and patterns there are, and how big their expressions grow, is bounded, since a step
//! chooses them and every line of output goes through them.

use fancy_regex::{Captures, Regex, RegexBuilder};
use serde::Deserialize;
use std::path::{Path, PathBuf};

/// Matchers a job keeps at once; one more is refused, saying so.
pub(super) const MAX_MATCHERS: usize = 32;
/// Patterns in one matcher.
const MAX_PATTERNS: usize = 16;
/// A matcher file's size.
const MAX_FILE: u64 = 256 << 10;
/// What one compiled expression may grow to (the regex crate's own default is 10 MiB).
const REGEX_SIZE: usize = 1 << 20;
/// How far one match may backtrack, for an expression with lookaround or backreferences (fancy-regex's
/// default is a million steps): past it, the line is taken as no match.
const BACKTRACK: usize = 100_000;
/// The longest line read against the matchers: past it, a line is only logged.
const MAX_LINE: usize = 16 << 10;

#[derive(Deserialize)]
struct File {
    #[serde(rename = "problemMatcher")]
    problem_matcher: Vec<Spec>,
}

#[derive(Deserialize)]
struct Spec {
    owner: String,
    #[serde(default)]
    severity: Option<String>,
    pattern: Vec<PatternSpec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatternSpec {
    regexp: String,
    #[serde(default)]
    file: Option<usize>,
    #[serde(default)]
    from_path: Option<usize>,
    #[serde(default)]
    line: Option<usize>,
    #[serde(default)]
    column: Option<usize>,
    #[serde(default)]
    end_line: Option<usize>,
    #[serde(default)]
    end_column: Option<usize>,
    #[serde(default)]
    severity: Option<usize>,
    #[serde(default)]
    code: Option<usize>,
    #[serde(default)]
    message: Option<usize>,
    #[serde(default, rename = "loop")]
    repeat: bool,
}

struct Pattern {
    re: Regex,
    groups: PatternSpec,
}

/// What a match found: the fields the matcher's patterns took from the lines, so far.
#[derive(Clone, Default, Debug, PartialEq)]
pub(super) struct Found {
    pub file: Option<String>,
    pub from_path: Option<String>,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub end_line: Option<u32>,
    pub end_column: Option<u32>,
    /// `failure`, `warning` or `notice`, as a check run's annotation says it.
    pub level: &'static str,
    pub code: Option<String>,
    pub message: String,
}

struct Matcher {
    owner: String,
    /// The matcher's own default: `failure` unless it says `warning`.
    level: &'static str,
    patterns: Vec<Pattern>,
    /// The pattern the next line is read against, and what the earlier ones took.
    at: usize,
    carried: Found,
}

/// GitHub's severities as a check run's annotation levels; anything else is the default.
fn level_of(s: &str, default: &'static str) -> &'static str {
    match s.trim().to_ascii_lowercase().as_str() {
        "error" => "failure",
        "warning" => "warning",
        "notice" | "info" => "notice",
        _ => default,
    }
}

impl Matcher {
    fn take(&self, p: &Pattern, caps: &Captures<'_, str>, into: &mut Found) {
        let g = |i: Option<usize>| -> Option<String> {
            i.and_then(|i| caps.get(i))
                .map(|m| m.as_str().to_string())
                .filter(|s| !s.is_empty())
        };
        let n = |i: Option<usize>| {
            g(i).and_then(|s| s.trim().parse::<u32>().ok())
                .filter(|&n| n > 0)
        };
        let s = &p.groups;
        if let Some(v) = g(s.file) {
            into.file = Some(v);
        }
        if let Some(v) = g(s.from_path) {
            into.from_path = Some(v);
        }
        if let Some(v) = n(s.line) {
            into.line = Some(v);
        }
        if let Some(v) = n(s.column) {
            into.column = Some(v);
        }
        if let Some(v) = n(s.end_line) {
            into.end_line = Some(v);
        }
        if let Some(v) = n(s.end_column) {
            into.end_column = Some(v);
        }
        if let Some(v) = g(s.severity) {
            into.level = level_of(&v, self.level);
        }
        if let Some(v) = g(s.code) {
            into.code = Some(v);
        }
        if let Some(v) = g(s.message) {
            into.message = v;
        }
    }

    /// One line of output: a problem when it completes the patterns, as GitHub's runner reads them.
    fn read(&mut self, line: &str) -> Option<Found> {
        let last = self.patterns.len() - 1;
        if self.at > 0 {
            let p = &self.patterns[self.at];
            if let Ok(Some(caps)) = p.re.captures(line) {
                let mut found = self.carried.clone();
                self.take(p, &caps, &mut found);
                if self.at < last {
                    self.carried = found;
                    self.at += 1;
                    return None;
                }
                // The last: a problem. One that loops stays, with what the earlier patterns took.
                if !p.groups.repeat {
                    self.at = 0;
                    self.carried = Found::default();
                }
                return Some(found);
            }
            // The run of lines broke off: this one may begin another.
            self.at = 0;
            self.carried = Found::default();
        }
        let p = &self.patterns[0];
        let caps = p.re.captures(line).ok()??;
        let mut found = Found {
            level: self.level,
            ..Found::default()
        };
        self.take(p, &caps, &mut found);
        if last == 0 {
            return Some(found);
        }
        self.carried = found;
        self.at = 1;
        None
    }
}

/// A job's matchers, in the order they were added.
#[derive(Default)]
pub(super) struct Matchers {
    list: Vec<Matcher>,
}

impl Matchers {
    pub(super) fn is_empty(&self) -> bool {
        self.list.is_empty()
    }

    /// The matchers in a file's JSON, each replacing one with its owner. Ok: the owners added.
    pub(super) fn add(&mut self, json: &str) -> Result<Vec<String>, String> {
        let file: File = serde_json::from_str(json)
            .map_err(|e| format!("isn't a problem matcher file ({e})"))?;
        let mut made = Vec::new();
        for spec in file.problem_matcher {
            if spec.owner.trim().is_empty() {
                return Err("a matcher has no owner".into());
            }
            if spec.pattern.is_empty() || spec.pattern.len() > MAX_PATTERNS {
                return Err(format!(
                    "{} has {} patterns: from 1 to {MAX_PATTERNS}",
                    spec.owner,
                    spec.pattern.len()
                ));
            }
            if !spec.pattern.iter().any(|p| p.message.is_some()) {
                return Err(format!(
                    "{} has no pattern that sets the message",
                    spec.owner
                ));
            }
            let last = spec.pattern.len() - 1;
            if spec
                .pattern
                .iter()
                .enumerate()
                .any(|(i, p)| p.repeat && (i != last || last == 0))
            {
                return Err(format!(
                    "{}: only the last of several patterns may loop",
                    spec.owner
                ));
            }
            let mut patterns = Vec::new();
            for p in spec.pattern {
                let re = RegexBuilder::new(&p.regexp)
                    .backtrack_limit(BACKTRACK)
                    .delegate_size_limit(REGEX_SIZE)
                    .delegate_dfa_size_limit(REGEX_SIZE)
                    .build()
                    .map_err(|e| {
                        format!(
                            "{}: a pattern's expression doesn't compile here ({e})",
                            spec.owner
                        )
                    })?;
                patterns.push(Pattern { re, groups: p });
            }
            let level = spec
                .severity
                .as_deref()
                .map_or("failure", |s| level_of(s, "failure"));
            made.push(Matcher {
                owner: spec.owner,
                level,
                patterns,
                at: 0,
                carried: Found::default(),
            });
        }
        let owners: Vec<String> = made.iter().map(|m| m.owner.clone()).collect();
        self.list.retain(|m| !owners.contains(&m.owner));
        if self.list.len() + made.len() > MAX_MATCHERS {
            return Err(format!("a job keeps at most {MAX_MATCHERS} matchers"));
        }
        self.list.extend(made);
        Ok(owners)
    }

    /// Take a matcher off by its owner. Whether there was one.
    pub(super) fn remove(&mut self, owner: &str) -> bool {
        let before = self.list.len();
        self.list.retain(|m| m.owner != owner);
        self.list.len() != before
    }

    /// A line of a step's output read against every matcher, so each keeps its place in a run of
    /// lines. The first matcher to complete a problem gives it.
    pub(super) fn read(&mut self, line: &str) -> Option<Found> {
        if line.len() > MAX_LINE {
            return None;
        }
        let mut first = None;
        for m in &mut self.list {
            if let Some(f) = m.read(line) {
                first.get_or_insert(f);
            }
        }
        first
    }
}

/// Where an `::add-matcher::` names its file, if that's inside the job's folder: relative to the
/// workspace, or a Docker action's `/github/workspace` for the workspace itself.
pub(super) fn matcher_file(
    named: &str,
    root: &Path,
    workspace: &Path,
    docker_workspace: &str,
) -> Result<PathBuf, String> {
    let named = named.trim();
    if named.is_empty() {
        return Err("names no file".into());
    }
    let p = match named.strip_prefix(docker_workspace) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => {
            workspace.join(rest.trim_start_matches('/'))
        }
        _ => workspace.join(named),
    };
    let real = p
        .canonicalize()
        .map_err(|_| format!("{named} isn't there"))?;
    let root = root
        .canonicalize()
        .map_err(|e| format!("the job's folder can't be read: {e}"))?;
    if !real.starts_with(&root) {
        return Err(format!("{named} is outside the job's folder"));
    }
    let meta = std::fs::metadata(&real).map_err(|_| format!("{named} isn't there"))?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(format!(
            "{named} isn't a file of at most {} KiB",
            MAX_FILE >> 10
        ));
    }
    Ok(real)
}

/// The file a problem names, relative to the workspace, when it's there: else none, as on GitHub,
/// where an annotation on a file outside the repository is dropped to the job's own.
pub(super) fn problem_file(
    found: &Found,
    workspace: &Path,
    docker_workspace: &str,
) -> Option<String> {
    let file = found.file.as_deref()?.trim().replace('\\', "/");
    if file.is_empty() {
        return None;
    }
    let here = |p: &str| -> PathBuf {
        match p.strip_prefix(docker_workspace) {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => {
                workspace.join(rest.trim_start_matches('/'))
            }
            _ => workspace.join(p),
        }
    };
    // A path from a project file roots a relative one at that file's folder.
    let base = found
        .from_path
        .as_deref()
        .map(|f| here(&f.replace('\\', "/")))
        .and_then(|f| f.parent().map(Path::to_path_buf));
    let p = if Path::new(&file).is_absolute() || file.starts_with(docker_workspace) {
        here(&file)
    } else {
        base.unwrap_or_else(|| workspace.to_path_buf()).join(&file)
    };
    let real = p.canonicalize().ok()?;
    let ws = workspace.canonicalize().ok()?;
    let rel = real.strip_prefix(&ws).ok()?;
    if !real.is_file() {
        return None;
    }
    Some(rel.to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ESLINT_STYLISH: &str = r#"{"problemMatcher": [{"owner": "eslint-stylish", "pattern": [
        {"regexp": "^([^\\s].*)$", "file": 1},
        {"regexp": "^\\s+(\\d+):(\\d+)\\s+(error|warning|info)\\s+(.*)\\s\\s+(.*)$",
         "line": 1, "column": 2, "severity": 3, "message": 4, "code": 5, "loop": true}]}]}"#;

    // setup-node's tsc matcher, as it ships (.github/tsc.json).
    const TSC: &str = r#"{"problemMatcher": [{"owner": "tsc", "pattern": [{
        "regexp": "^([^\\s].*)[\\(:](\\d+)[,:](\\d+)(?:\\):\\s+|\\s+-\\s+)(error|warning|info)\\s+TS(\\d+)\\s*:\\s*(.*)$",
        "file": 1, "line": 2, "column": 3, "severity": 4, "code": 5, "message": 6}]}]}"#;

    #[test]
    fn a_single_line_matcher_finds_a_problem_on_its_line() {
        let mut m = Matchers::default();
        assert_eq!(m.add(TSC).unwrap(), vec!["tsc"]);
        assert_eq!(m.read("nothing here"), None);
        let f = m
            .read("src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.")
            .unwrap();
        assert_eq!(f.file.as_deref(), Some("src/a.ts"));
        assert_eq!((f.line, f.column), (Some(3), Some(7)));
        assert_eq!(f.level, "failure");
        assert_eq!(f.code.as_deref(), Some("2322"));
        assert_eq!(
            f.message,
            "Type 'string' is not assignable to type 'number'."
        );
        assert_eq!(
            m.read("src/b.ts:4:1 - warning TS6133: 'x' is declared but never used.")
                .unwrap()
                .level,
            "warning"
        );
    }

    // setup-dotnet's C# matcher, as it ships (.github/csc.json): a lookbehind keeps MSBuild's own codes out.
    const CSC: &str = r#"{"problemMatcher": [{"owner": "csc", "pattern": [{
        "regexp": "^\\s*(?:\\d+>\\s*)?([^\\s].*)\\((\\d+)(?:,(\\d+))?(?:,\\d+)*\\):\\s+(error|warning)\\s+([a-zA-Z]+(?<!MSB)\\d*):\\s*(.*?)\\s+\\[(.*?)\\]$",
        "file": 1, "line": 2, "column": 3, "severity": 4, "code": 5, "message": 6, "fromPath": 7}]}]}"#;

    #[test]
    fn an_expression_with_lookaround_matches_as_on_github() {
        let mut m = Matchers::default();
        m.add(CSC).unwrap();
        let f = m
            .read("Program.cs(10,5): error CS1002: ; expected [/w/app/app.csproj]")
            .unwrap();
        assert_eq!(
            (f.file.as_deref(), f.line, f.code.as_deref()),
            (Some("Program.cs"), Some(10), Some("CS1002"))
        );
        assert_eq!(f.from_path.as_deref(), Some("/w/app/app.csproj"));
        assert_eq!(
            m.read("x.proj(1,1): error MSB4019: not this one [/w/app/app.csproj]"),
            None
        );
    }

    #[test]
    fn a_looping_matcher_takes_the_file_once_and_each_problem_after_it() {
        let mut m = Matchers::default();
        m.add(ESLINT_STYLISH).unwrap();
        assert_eq!(m.read("test.js"), None);
        let a = m
            .read("  1:0   error  Missing \"use strict\" statement                 strict")
            .unwrap();
        assert_eq!(
            (a.file.as_deref(), a.line, a.code.as_deref()),
            (Some("test.js"), Some(1), Some("strict"))
        );
        let b = m
            .read("  5:10  warning  'addOne' is defined but never used             no-unused-vars")
            .unwrap();
        assert_eq!(
            (b.file.as_deref(), b.line, b.column, b.level),
            (Some("test.js"), Some(5), Some(10), "warning")
        );
        // A line that breaks the run ends it, and may begin the next.
        assert_eq!(m.read("other.js"), None);
        assert_eq!(
            m.read("  2:1  error  Bad  rule").unwrap().file.as_deref(),
            Some("other.js")
        );
    }

    #[test]
    fn the_lines_have_to_follow_one_another() {
        let mut m = Matchers::default();
        m.add(ESLINT_STYLISH).unwrap();
        assert_eq!(m.read("test.js"), None);
        // "extraneous" begins with a space, so it's no file line and breaks the run.
        assert_eq!(m.read("  extraneous log line of no interest"), None);
        assert_eq!(
            m.read("  1:0   error  Missing \"use strict\" statement                 strict"),
            None
        );
    }

    #[test]
    fn an_owner_added_again_replaces_its_matcher_and_removing_it_ends_it() {
        let mut m = Matchers::default();
        m.add(TSC).unwrap();
        m.add(r#"{"problemMatcher": [{"owner": "tsc", "severity": "warning", "pattern": [{"regexp": "^oops (.*)$", "message": 1}]}]}"#).unwrap();
        assert_eq!(m.read("src/a.ts(3,7): error TS2322: no"), None);
        assert_eq!(m.read("oops it").unwrap().level, "warning");
        assert!(m.remove("tsc"));
        assert!(!m.remove("tsc"));
        assert!(m.is_empty());
    }

    #[test]
    fn a_file_that_isnt_a_matcher_is_refused_whole() {
        let mut m = Matchers::default();
        assert!(m.add("not json").is_err());
        assert!(
            m.add(
                r#"{"problemMatcher": [{"owner": "x", "pattern": [{"regexp": "(a)", "file": 1}]}]}"#
            )
            .unwrap_err()
            .contains("message")
        );
        assert!(m.add(r#"{"problemMatcher": [{"owner": "x", "pattern": [{"regexp": "(a)", "message": 1, "loop": true}]}]}"#).is_err());
        assert!(m.add(r#"{"problemMatcher": [{"owner": "x", "pattern": [{"regexp": "(a", "message": 1}]}]}"#).unwrap_err().contains("compile"));
        assert!(m.is_empty());
        let many: Vec<String> = (0..=MAX_MATCHERS)
            .map(|i| {
                format!(r#"{{"owner": "o{i}", "pattern": [{{"regexp": "x", "message": 0}}]}}"#)
            })
            .collect();
        assert!(
            m.add(&format!(r#"{{"problemMatcher": [{}]}}"#, many.join(",")))
                .is_err()
        );
    }

    #[test]
    fn a_matcher_file_is_read_only_inside_the_jobs_folder() {
        let dir = std::env::temp_dir().join(format!("matchers-{}", std::process::id()));
        let ws = dir.join("job").join("workspace");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("m.json"), TSC).unwrap();
        std::fs::write(dir.join("outside.json"), TSC).unwrap();
        let root = dir.join("job");
        assert!(matcher_file("m.json", &root, &ws, "/github/workspace").is_ok());
        assert!(
            matcher_file(
                &ws.join("m.json").to_string_lossy(),
                &root,
                &ws,
                "/github/workspace"
            )
            .is_ok()
        );
        assert!(matcher_file("/github/workspace/m.json", &root, &ws, "/github/workspace").is_ok());
        assert!(
            matcher_file("../../outside.json", &root, &ws, "/github/workspace")
                .unwrap_err()
                .contains("outside")
        );
        assert!(
            matcher_file(
                &dir.join("outside.json").to_string_lossy(),
                &root,
                &ws,
                "/github/workspace"
            )
            .is_err()
        );
        assert!(matcher_file("nowhere.json", &root, &ws, "/github/workspace").is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_problems_file_is_named_from_the_workspace_and_dropped_when_it_isnt_there() {
        let dir = std::env::temp_dir().join(format!("matchers-file-{}", std::process::id()));
        let ws = dir.join("workspace");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/a.ts"), "").unwrap();
        let f = |file: &str, from: Option<&str>| {
            problem_file(
                &Found {
                    file: Some(file.into()),
                    from_path: from.map(String::from),
                    ..Found::default()
                },
                &ws,
                "/github/workspace",
            )
        };
        assert_eq!(f("src/a.ts", None).as_deref(), Some("src/a.ts"));
        assert_eq!(f("./src/a.ts", None).as_deref(), Some("src/a.ts"));
        assert_eq!(
            f(&ws.join("src/a.ts").to_string_lossy(), None).as_deref(),
            Some("src/a.ts")
        );
        assert_eq!(
            f("/github/workspace/src/a.ts", None).as_deref(),
            Some("src/a.ts")
        );
        assert_eq!(
            f("a.ts", Some("src/project.json")).as_deref(),
            Some("src/a.ts")
        );
        assert_eq!(f("src/missing.ts", None), None);
        assert_eq!(f("/etc/hosts", None), None);
        std::fs::remove_dir_all(&dir).ok();
    }
}
