//! Syntax highlighting for the file view: syntect with bat's grammars (two-face; pure-Rust regex), reduced to a
//! small, theme-free set of token classes so the UI styles light and dark with its own colors.
//!
//! Output is tokens per line ([`tokens`], for diffs, rendered as data) or one HTML string per line
//! ([`highlight`], for the file view), text escaped, tokens wrapped in `<span class="t-<kind>">`. Kinds: `c` comment, `s` string, `k` keyword, `n` number or
//! constant, `f` function or entity name, `t` type or storage, `g` tag, `a` attribute,
//! `v` variable, `p` punctuation or operator, `d` diff deletion, `i` diff insertion, `h` heading.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::OnceLock;

use syntect::parsing::{ParseState, Scope, ScopeStack, ScopeStackOp, SyntaxReference, SyntaxSet};

/// Larger files aren't highlighted (the view still shows them plain). fancy-regex runs about
/// 80-100 KB/s on dense TypeScript (warm, release), so this bounds a cold highlight near
/// 1.5 s; results are cached on disk by blob and extension.
pub const MAX_BYTES: usize = 128 * 1024;
/// Lines longer than this are left plain, as are any after it (minified files).
const MAX_LINE: usize = 5_000;

fn syntaxes() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(two_face::syntax::extra_newlines)
}

/// Load the grammars off the request path (they take a moment to deserialize).
pub fn warm() {
    std::thread::spawn(|| {
        syntaxes();
    });
}

/// Scope prefixes in priority order (first match on the innermost scope wins).
fn rules() -> &'static [(Scope, &'static str)] {
    static R: OnceLock<Vec<(Scope, &'static str)>> = OnceLock::new();
    R.get_or_init(|| {
        [
            ("comment", "c"),
            ("string", "s"),
            // A comment's own marks and a string's quotes are part of it; what's put into a string (`${`) isn't.
            ("punctuation.definition.comment", "c"),
            ("punctuation.definition.string", "s"),
            ("constant.character.escape", "s"),
            ("constant", "n"),
            ("keyword.operator", "p"),
            ("keyword", "k"),
            ("storage.type", "t"),
            ("storage", "k"),
            ("support.type", "t"),
            ("entity.name.type", "t"),
            ("entity.name.class", "t"),
            ("entity.name.tag", "g"),
            ("entity.other.attribute-name", "a"),
            ("entity.name", "f"),
            ("support.function", "f"),
            ("variable.function", "f"),
            ("meta.function-call", "f"),
            ("variable.parameter", "v"),
            ("variable.language", "k"),
            ("variable", "v"),
            ("punctuation", "p"),
            ("markup.deleted", "d"),
            ("markup.inserted", "i"),
            ("markup.heading", "h"),
            ("markup.raw", "s"),
            ("markup.bold", "h"),
        ]
        .iter()
        .map(|(s, k)| (Scope::new(s).expect("valid scope"), *k))
        .collect()
    })
}

fn kind(stack: &ScopeStack) -> Option<&'static str> {
    for scope in stack.as_slice().iter().rev() {
        for (prefix, k) in rules() {
            if prefix.is_prefix_of(*scope) {
                return Some(k);
            }
        }
    }
    None
}

fn find_syntax<'a>(set: &'a SyntaxSet, path: &str, first_line: &str) -> Option<&'a SyntaxReference> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let special = match name {
        "Dockerfile" | "Makefile" | "GNUmakefile" | "makefile" | "Rakefile" | "Gemfile" => Some(name),
        "CMakeLists.txt" => Some("txt"),
        _ => None,
    };
    if let Some(s) = special.and_then(|n| set.find_syntax_by_extension(n).or_else(|| set.find_syntax_by_name(n))) {
        return Some(s);
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    if !ext.is_empty() {
        if let Some(s) = set.find_syntax_by_extension(ext) {
            return Some(s);
        }
        let alias = match ext {
            "mts" | "cts" => "ts",
            "jsonc" | "json5" => "json",
            "astro" | "vue" | "svelte" => "html",
            "zsh" => "sh",
            _ => "",
        };
        if let Some(s) = (!alias.is_empty()).then(|| set.find_syntax_by_extension(alias)).flatten() {
            return Some(s);
        }
    }
    set.find_syntax_by_first_line(first_line)
}

fn escape_into(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\n' | '\r' => {}
            c => out.push(c),
        }
    }
}

/// One highlighted line: `(kind, text)` tokens, adjacent tokens of a kind merged; kind `None` is
/// plain. The texts concatenate to the line without its `\n`.
pub type Line = Vec<(Option<&'static str>, String)>;

fn push_tok(out: &mut Line, text: &str, k: Option<&'static str>) {
    if text.is_empty() {
        return;
    }
    match out.last_mut() {
        Some((lk, t)) if *lk == k => t.push_str(text),
        _ => out.push((k, text.to_string())),
    }
}

/// `(language, lines)` as tokens for a text file, or `None` when it isn't highlighted (binary,
/// too big, unknown language). Lines are split on `\n`; a trailing newline doesn't make an empty
/// line. Diffs use this form: their lines are rendered as data, never as HTML. Lines `seen` holds
/// are taken from there, and it keeps the rest.
pub fn tokens(seen: &mut Seen, path: &str, data: &[u8]) -> Option<(String, Vec<Line>)> {
    if data.len() > MAX_BYTES || data[..data.len().min(8000)].contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(data).ok()?;
    let set = syntaxes();
    let syntax = find_syntax(set, path, text.lines().next().unwrap_or(""))?;
    tokens_in(seen, set, syntax, text)
}

/// Lines highlighted already. A grammar gives a line the same tokens, and leaves the same state after it, whenever it
/// comes to it in the same state, so a line is worked out once for each state it's met in. A diff's two sides are mostly
/// the same lines, which this halves (githost#796).
#[derive(Default)]
pub struct Seen {
    /// Each state met, whose place here names it: how the grammar stands, and the scopes open.
    states: Vec<(ParseState, ScopeStack)>,
    /// The states with these scopes open, to look one up by.
    by_scopes: HashMap<Vec<Scope>, Vec<usize>>,
    /// A line in the state it was met in: its tokens, and the state after it.
    lines: HashMap<(usize, Box<str>), (Rc<Line>, usize)>,
    /// The bytes of `lines`' text.
    bytes: usize,
}

/// The most text a [`Seen`] holds before it starts again: tokens take some times as much.
const SEEN_BYTES: usize = 2 * 1024 * 1024;

impl Seen {
    fn state(&mut self, state: ParseState, stack: ScopeStack) -> usize {
        let same = self.by_scopes.entry(stack.scopes.clone()).or_default();
        if let Some(&at) = same.iter().find(|&&at| self.states[at].0 == state && self.states[at].1 == stack) {
            return at;
        }
        let at = self.states.len();
        same.push(at);
        self.states.push((state, stack));
        at
    }

    /// `line`'s tokens met in state `at`, and the state after it. None where the grammar fails on it.
    fn line(&mut self, set: &SyntaxSet, at: usize, line: &str) -> Option<(Rc<Line>, usize)> {
        let key = (at, Box::from(line));
        if let Some(had) = self.lines.get(&key) {
            return Some(had.clone());
        }
        let (mut state, mut stack) = self.states[at].clone();
        let ops = state.parse_line(line, set).ok()?;
        let body = line.strip_suffix('\n').unwrap_or(line);
        let mut out = Line::new();
        let mut from = 0;
        for (i, op) in ops {
            push_tok(&mut out, &body[from.min(body.len())..i.min(body.len())], kind(&stack));
            from = i;
            if let ScopeStackOp::Noop = op {
                continue;
            }
            stack.apply(&op).ok();
        }
        push_tok(&mut out, &body[from.min(body.len())..], kind(&stack));
        let done = (Rc::new(out), self.state(state, stack));
        self.bytes += line.len();
        self.lines.insert(key, done.clone());
        Some(done)
    }
}

/// A fenced code block's info string (`rust`, `ts`, `Python`, `shell`) → the grammar for it: by
/// extension or name, as GitHub's linguist aliases are mostly one or the other.
fn find_fenced<'a>(set: &'a SyntaxSet, lang: &str) -> Option<&'a SyntaxReference> {
    let lang = lang.trim().to_ascii_lowercase();
    let alias = match lang.as_str() {
        "shell" | "console" | "zsh" | "bash" | "sh" | "shellsession" => "sh",
        "javascript" | "jsx" | "mjs" => "js",
        "typescript" | "tsx" | "mts" => "ts",
        "jsonc" | "json5" => "json",
        "yml" => "yaml",
        "golang" => "go",
        "c++" => "cpp",
        "c#" | "csharp" => "cs",
        "astro" | "vue" | "svelte" | "xml" => "html",
        "diff" | "patch" => "diff",
        "toml" => "toml",
        "docker" | "dockerfile" => "Dockerfile",
        other => other,
    };
    set.find_syntax_by_extension(alias).or_else(|| set.find_syntax_by_token(alias))
}

/// A fenced code block as HTML, one line per entry, as [`highlight`] gives a file: `None` for an
/// unknown language, plain text, or past MAX_BYTES (the block is then shown as written).
pub fn fenced(lang: &str, code: &str) -> Option<Vec<String>> {
    if code.len() > MAX_BYTES || lang.is_empty() {
        return None;
    }
    let set = syntaxes();
    let syntax = find_fenced(set, lang)?;
    let (_, lines) = tokens_in(&mut Seen::default(), set, syntax, code)?;
    Some(lines.into_iter().map(line_html).collect())
}

fn tokens_in(seen: &mut Seen, set: &SyntaxSet, syntax: &SyntaxReference, text: &str) -> Option<(String, Vec<Line>)> {
    if syntax.name == "Plain Text" {
        return None;
    }
    if seen.bytes > SEEN_BYTES {
        *seen = Seen::default();
    }
    // The state so far; none once the rest is plain.
    let mut at = Some(seen.state(ParseState::new(syntax), ScopeStack::new()));
    let mut lines = Vec::new();
    for line in text.split_inclusive('\n') {
        let done = at.filter(|_| line.len() <= MAX_LINE).and_then(|at| seen.line(set, at, line));
        at = done.as_ref().map(|(_, after)| *after);
        lines.push(done.map_or_else(
            || {
                let mut out = Line::new();
                push_tok(&mut out, line.strip_suffix('\n').unwrap_or(line), None);
                out
            },
            |(tokens, _)| tokens.as_ref().clone(),
        ));
    }
    Some((syntax.name.clone(), lines))
}

/// `(language, lines)` for a text file as HTML, one string per line: text escaped, tokens wrapped
/// in `<span class="t-<kind>">`. `None` as for [`tokens`].
pub fn highlight(path: &str, data: &[u8]) -> Option<(String, Vec<String>)> {
    let (lang, lines) = tokens(&mut Seen::default(), path, data)?;
    Some((lang, lines.into_iter().map(line_html).collect()))
}

/// One line of tokens as HTML: text escaped, tokens wrapped in `<span class="t-<kind>">`.
fn line_html(l: Line) -> String {
    let mut out = String::new();
    for (k, text) in l {
        match k {
            Some(k) => {
                out.push_str("<span class=\"t-");
                out.push_str(k);
                out.push_str("\">");
                escape_into(&mut out, &text);
                out.push_str("</span>");
            }
            None => escape_into(&mut out, &text),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_keywords_strings_comments() {
        let (lang, lines) = highlight("src/main.rs", b"// hi <there>\nfn main() { let s = \"x\"; }\n").unwrap();
        assert_eq!(lang, "Rust");
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("t-c") && lines[0].contains("&lt;there&gt;"), "{}", lines[0]);
        assert!(lines[1].contains("<span class=\"t-k\">fn</span>") || lines[1].contains("t-t\">fn"), "{}", lines[1]);
        assert!(lines[1].contains("t-s"), "{}", lines[1]);
    }

    #[test]
    fn a_comments_marks_and_a_strings_quotes_have_its_color() {
        let html = |path: &str, line: &str| highlight(path, line.as_bytes()).unwrap().1.remove(0);
        for (path, comment) in [("a.rs", "// why"), ("a.ts", "// why"), ("a.ts", "/* why */"), ("a.py", "# why"), ("a.sh", "# why")] {
            assert_eq!(html(path, comment), format!("<span class=\"t-c\">{comment}</span>"), "{path}");
        }
        for (path, line) in [("a.rs", "let s = \"x\";"), ("a.ts", "const s = \"x\";"), ("a.py", "s = \"x\"")] {
            assert!(html(path, line).contains("<span class=\"t-s\">&quot;x&quot;</span>"), "{path}: {}", html(path, line));
        }
        // What's put into a string is still told apart from it.
        let put = html("a.ts", "const s = `a${b}`;");
        assert!(!put.contains("${b}"), "{put}");
    }

    #[test]
    fn a_line_met_again_isnt_worked_out_again_and_has_the_same_tokens() {
        let old: String = (0..200).map(|i| format!("const a{i} = `x${{b}}`; // c\n")).collect();
        // The change opens a comment that closes further down: the lines between are the same text in another state.
        let new = old.replacen("const a50 =", "/* const a50 =", 1).replacen("const a60 =", "*/ const a60 =", 1);
        let mut seen = Seen::default();
        let first = tokens(&mut seen, "a.ts", old.as_bytes());
        let met = seen.lines.len();
        assert_eq!(first, tokens(&mut Seen::default(), "a.ts", old.as_bytes()));
        assert_eq!(tokens(&mut seen, "b.ts", old.as_bytes()), first);
        assert_eq!(seen.lines.len(), met);
        let other = tokens(&mut seen, "a.ts", new.as_bytes());
        assert_eq!(other, tokens(&mut Seen::default(), "a.ts", new.as_bytes()));
        assert_eq!(seen.lines.len(), met + 11);
        // Another grammar's, though the text is the same.
        assert_eq!(tokens(&mut seen, "a.rs", old.as_bytes()), tokens(&mut Seen::default(), "a.rs", old.as_bytes()));
        assert!(seen.lines.len() > met + 11);
    }

    #[test]
    fn typescript_and_toml() {
        let (_, lines) = highlight("a.ts", b"const x = 1;\n").unwrap();
        assert!(lines[0].contains("t-n\">1"), "{}", lines[0]);
        let (lang, lines) = highlight("a.ts", b"export default {\n  async f() {\n    const q = await g();\n    return q;\n  },\n};\n").unwrap();
        assert_eq!(lang, "TypeScript");
        assert!(lines[2].contains(">const<") && lines[2].contains(">await<"), "{}", lines[2]);
        assert!(lines[3].contains(">return<"), "{}", lines[3]);
        assert!(highlight("Cargo.toml", b"[a]\nb = 1\n").is_some());
    }

    #[test]
    fn plain_and_binary_are_none() {
        assert!(highlight("notes.unknownext", b"hello\n").is_none());
        assert!(highlight("a.rs", b"\0\0").is_none());
    }

    #[test]
    fn text_survives_round_trip() {
        let src = "fn a<T>(x: &T) -> bool { x == x } // \"q\"\n";
        let (_, lines) = highlight("x.rs", src.as_bytes()).unwrap();
        let stripped: String = {
            let mut s = String::new();
            let mut tag = false;
            for c in lines[0].chars() {
                match c {
                    '<' => tag = true,
                    '>' if tag => tag = false,
                    c if !tag => s.push(c),
                    _ => {}
                }
            }
            s
        };
        let unescaped = stripped.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&amp;", "&");
        assert_eq!(unescaped, src.trim_end());
    }

    #[test]
    fn tokens_concatenate_to_the_line() {
        let src = "let a = \"<script>\"; // x\r\n\nfn b() {}\n";
        let (_, lines) = tokens(&mut Seen::default(), "x.rs", src.as_bytes()).unwrap();
        let joined: Vec<String> = lines.iter().map(|l| l.iter().map(|(_, t)| t.as_str()).collect()).collect();
        assert_eq!(joined, vec!["let a = \"<script>\"; // x\r", "", "fn b() {}"]);
        assert!(lines[0].iter().any(|(k, t)| *k == Some("s") && t.contains("<script>")));
    }
}

#[cfg(test)]
mod bench {
    /// What coloring a commit's files takes, each side by itself and with what was seen before it: GITHOST_BENCH_COMMITS
    /// names commits of this repository.
    #[test]
    #[ignore]
    fn time_commits() {
        let git = |args: &[&str]| String::from_utf8_lossy(&std::process::Command::new("git").args(args).output().unwrap().stdout).into_owned();
        super::tokens(&mut super::Seen::default(), "x.ts", b"let x = 1;\n");
        let (mut alone_all, mut seen_all) = (std::time::Duration::ZERO, std::time::Duration::ZERO);
        for sha in std::env::var("GITHOST_BENCH_COMMITS").unwrap().split(',') {
            let parent = format!("{sha}^");
            let mut sides = Vec::new();
            for f in git(&["diff", "--name-only", &parent, sha]).lines() {
                let patch = git(&["diff", "-U3", &parent, sha, "--", &format!(":/{f}")]);
                let (old, new) = crate::code::shown_lines(patch.find("\n@@ -").map_or("", |i| &patch[i + 1..]));
                for (rev, n) in [(parent.as_str(), old), (sha, new)] {
                    let text = git(&["show", &format!("{rev}:{f}")]);
                    let cut: String = text.split_inclusive('\n').take(n).collect();
                    if n > 0 && text.len() <= super::MAX_BYTES {
                        sides.push((f.to_owned(), cut));
                    }
                }
            }
            let t = std::time::Instant::now();
            let alone: Vec<_> = sides.iter().map(|(f, d)| super::tokens(&mut super::Seen::default(), f, d.as_bytes())).collect();
            let alone_took = t.elapsed();
            let t = std::time::Instant::now();
            let mut seen = super::Seen::default();
            let with: Vec<_> = sides.iter().map(|(f, d)| super::tokens(&mut seen, f, d.as_bytes())).collect();
            let seen_took = t.elapsed();
            assert_eq!(alone, with);
            alone_all += alone_took;
            seen_all += seen_took;
            eprintln!("{} {} KB: alone {alone_took:?}, seen {seen_took:?}, {} states", &sha[..10], sides.iter().map(|(_, d)| d.len()).sum::<usize>() / 1024, seen.states.len());
        }
        eprintln!("all: alone {alone_all:?}, seen {seen_all:?}");
    }

    #[test]
    #[ignore]
    fn time_big_ts() {
        let t0 = std::time::Instant::now();
        super::syntaxes();
        let load = t0.elapsed();
        let src = std::fs::read("../../apps/api/src/routes.ts").unwrap().repeat(14);
        let src = &src[..src.len().min(super::MAX_BYTES)];
        for _ in 0..2 {
            let t1 = std::time::Instant::now();
            let (_, lines) = super::highlight("x.ts", src).unwrap();
            eprintln!("load {load:?}; {} bytes, {} lines in {:?}", src.len(), lines.len(), t1.elapsed());
        }
        let small = &src[..20_000];
        let t2 = std::time::Instant::now();
        super::highlight("y.ts", small).unwrap();
        eprintln!("20 KB in {:?}", t2.elapsed());
    }
}
