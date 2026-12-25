//! What a repository keeps for Claude Code (`.claude/settings.json`, `.mcp.json`), where its agent's session doesn't
//! begin in the clone (githost#1034): on a person's own computer, where the question whether to trust the folder is
//! theirs, and where the clone couldn't be had or its files are somebody else's. Its `ask` and `deny` rules hold there
//! all the same, laid into the session's own settings: they can only hold an agent back, so nobody has to agree to them
//! first. Nothing else of it is used, and the agent and its page say so.

use crate::agents_settings::whole;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};

type Res<T> = Result<T, String>;

pub const SETTINGS: &str = ".claude/settings.json";
pub const SERVERS: &str = ".mcp.json";
/// The most a file of either kind may hold to be read: they're somebody's words, and far smaller.
pub const MOST: u64 = 1 << 20;

/// A file a repository keeps, from its clone: none where it keeps none. githost-runner reads it itself, whoever wrote
/// it, so only a plain file of at most [`MOST`], in the clone once every link on its way is followed.
pub fn kept(clone: &Path, file: &str) -> Res<Option<Vec<u8>>> {
    let missing = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let said = |e: std::io::Error| format!("{file}: {e}");
    let named = clone.join(file);
    if let Err(e) = std::fs::symlink_metadata(&named) {
        return if missing(&e) { Ok(None) } else { Err(said(e)) };
    }
    let root = clone.canonicalize().map_err(said)?;
    let real = named.canonicalize().map_err(said)?;
    if !real.starts_with(&root) {
        return Err(format!("{file} is a link to outside the repository"));
    }
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Changed meanwhile, it's no link that's followed and no pipe that's waited on.
        o.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    if !std::fs::symlink_metadata(&real).map_err(said)?.is_file() {
        return Err(format!("{file} isn't a plain file"));
    }
    let f = o.open(&real).map_err(said)?;
    if !f.metadata().map_err(said)?.is_file() {
        return Err(format!("{file} isn't a plain file"));
    }
    let mut b = Vec::new();
    f.take(MOST + 1).read_to_end(&mut b).map_err(said)?;
    if b.len() as u64 > MOST {
        return Err(format!("{file} is larger than 1 MB"));
    }
    Ok(Some(b))
}

/// [`kept`], as JSON.
pub fn kept_json(clone: &Path, file: &str) -> Res<Option<Value>> {
    kept(clone, file)?.map(|b| json_of(file, &b)).transpose()
}

pub fn json_of(file: &str, b: &[u8]) -> Res<Value> {
    serde_json::from_slice(b).map_err(|e| format!("{file} isn't JSON: {e}"))
}

/// Where a session's repository keeps its rules, and what they were as it started: its clone may come after.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Rules {
    pub clone: PathBuf,
    /// The repository's address: a clone of another one there has no say. None for a clone that was
    /// there as this was decided.
    pub url: Option<String>,
    /// Its `.claude/settings.json`; null for none.
    pub at_start: Value,
}

impl Rules {
    /// The rules to lay into a session's settings, as the clone has them now, or as they were while it isn't there. A
    /// file that can't be read, or no longer as JSON, leaves those: an agent mustn't lose its limits to a slip in an edit.
    pub fn now(&self) -> Value {
        let its = match &self.url {
            Some(url) => crate::clones::is_of(&self.clone, url),
            None => self.clone.join(".git").exists(),
        };
        let settings = if its {
            kept_json(&self.clone, SETTINGS)
                .map(Option::unwrap_or_default)
                .unwrap_or_else(|_| self.at_start.clone())
        } else {
            self.at_start.clone()
        };
        held(&settings, &self.clone)
    }
}

/// What a session's repository keeps on its default branch, as it was read at the last start or wake (githost#1080).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Newest {
    /// The repository's address, as githost gave it: a clone's own may be changed by whoever works there.
    pub url: String,
    /// Its `.claude/settings.json`; null for none.
    pub settings: Value,
    /// What the agent doesn't have of it, and why, for its page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub said: Option<String>,
}

impl Newest {
    /// The rules to lay into a session's settings, beside any its clone has.
    pub fn rules(&self, clone: &Path) -> Value {
        held(&self.settings, clone)
    }
}

/// Whether any of `settings`' rules hold for a session that begins outside the clone.
pub fn holds(settings: &Value) -> bool {
    held(settings, Path::new(""))["permissions"] != json!({})
}

/// Whether a repository keeps more for Claude Code than its `ask` and `deny` rules.
pub fn keeps_more(settings: &Value, servers: bool) -> bool {
    servers
        || settings.as_object().is_some_and(|s| {
            s.iter().any(|(k, v)| match (k.as_str(), v.as_object()) {
                ("$schema", _) => false,
                ("permissions", Some(p)) => p.keys().any(|k| k != "ask" && k != "deny"),
                _ => true,
            })
        })
}

/// The `ask` and `deny` of `settings`, for a session that begins outside `clone`, but those on githost's own tools: how
/// an agent reaches its person isn't for a repository to limit.
fn held(settings: &Value, clone: &Path) -> Value {
    let mut out = Map::new();
    for list in ["ask", "deny"] {
        let rules: Vec<Value> = settings["permissions"][list]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|r| !on_githost(r))
            .map(|r| json!(rule_in(r, clone)))
            .collect();
        if !rules.is_empty() {
            out.insert(list.into(), json!(rules));
        }
    }
    json!({ "permissions": out })
}

/// Whether a rule names githost's MCP server, or tools of it.
fn on_githost(rule: &str) -> bool {
    let tool = rule.split('(').next().unwrap_or(rule).trim();
    tool.strip_prefix("mcp__githost")
        .is_some_and(|rest| rest.is_empty() || rest.starts_with("__") || rest.starts_with('*'))
}

/// The tools whose rules name files. Claude Code looks at `Read` and `Edit` alone, and at the others not at all.
const OF_FILES: [&str; 2] = ["Read", "Edit"];

/// `rule`, meaning in any folder what it means to a session in `clone`. A path in one is from the folder the session
/// began in, or with a leading `/` from the settings' own project; both are the clone. A name alone, or one folder
/// and all that's in it, is at any depth, as in a .gitignore.
fn rule_in(rule: &str, clone: &Path) -> String {
    let Some((tool, path)) = rule
        .strip_suffix(')')
        .and_then(|r| r.split_once('('))
        .filter(|(tool, _)| OF_FILES.contains(tool))
    else {
        return rule.to_string();
    };
    let (not, path) = path.strip_prefix('!').map_or(("", path), |p| ("!", p));
    if path.starts_with("//") || path.starts_with('~') || path.is_empty() || path == "*" {
        return rule.to_string();
    }
    let root = whole(clone);
    let root = root.trim_end_matches('/');
    let at = match path.strip_prefix('/') {
        Some(from_root) => format!("{root}/{from_root}"),
        None => {
            let path = path.trim_start_matches("./");
            let name = path
                .strip_suffix("/**")
                .or(path.strip_suffix('/'))
                .unwrap_or(path);
            if name.contains('/') || name == "**" {
                format!("{root}/{path}")
            } else {
                format!("{root}/**/{path}")
            }
        }
    };
    format!("{tool}({not}{at})")
}

/// The settings that count in a clone beside the person's own.
pub fn in_clone(clone: &Path) -> impl Iterator<Item = Value> {
    [SETTINGS, ".claude/settings.local.json"]
        .into_iter()
        .filter_map(|f| kept_json(clone, f).ok().flatten())
}

/// Whether a clone's own settings turn hooks off, which would take githost's plugin with them.
pub fn turns_hooks_off(clone: &Path) -> bool {
    in_clone(clone).any(|v| v["disableAllHooks"] == true)
}

/// The MCP servers a clone's `.mcp.json` names, but those its settings or `persons` turn down (Claude Code looks at that
/// only for servers it reads from the file itself); none where there isn't a file to read.
pub fn servers_of(clone: &Path, persons: &Value) -> Map<String, Value> {
    let named = kept_json(clone, SERVERS).ok().flatten();
    let Some(Value::Object(mut servers)) =
        named.and_then(|mut v| v.get_mut("mcpServers").map(Value::take))
    else {
        return Map::new();
    };
    for settings in in_clone(clone).chain([persons.clone()]) {
        for name in settings["disabledMcpjsonServers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            servers.remove(name);
        }
    }
    servers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rule_means_outside_the_clone_what_it_meant_in_it() {
        let clone = Path::new("/a/wren/work");
        for (rule, means) in [
            ("Bash(git push:*)", "Bash(git push:*)"),
            ("Bash", "Bash"),
            ("mcp__notes__add", "mcp__notes__add"),
            ("Read(~/.ssh/**)", "Read(~/.ssh/**)"),
            ("Read(//etc/**)", "Read(//etc/**)"),
            ("Read(.env)", "Read(//a/wren/work/**/.env)"),
            ("Read(./.env)", "Read(//a/wren/work/**/.env)"),
            ("Read(secrets/**)", "Read(//a/wren/work/**/secrets/**)"),
            ("Edit(src/keys/**)", "Edit(//a/wren/work/src/keys/**)"),
            ("Edit(**/*.lock)", "Edit(//a/wren/work/**/*.lock)"),
            ("Edit(/docs/**)", "Edit(//a/wren/work/docs/**)"),
            (
                "Read(!.env.example)",
                "Read(!//a/wren/work/**/.env.example)",
            ),
        ] {
            assert_eq!(rule_in(rule, clone), means, "{rule}");
        }
    }

    #[test]
    fn its_ask_and_deny_are_all_that_is_taken() {
        let settings = json!({
            "permissions": { "ask": ["Bash(make deploy)"], "deny": ["Read(.env)", 7], "allow": ["Bash"] },
            "hooks": { "Stop": [] }, "env": { "A": "1" }
        });
        assert_eq!(
            held(&settings, Path::new("/w")),
            json!({ "permissions": { "ask": ["Bash(make deploy)"], "deny": ["Read(//w/**/.env)"] } })
        );
        assert!(keeps_more(&settings, false));
        let only = json!({ "$schema": "x", "permissions": { "ask": ["Bash(make deploy)"] } });
        assert!(!keeps_more(&only, false) && keeps_more(&only, true));
        assert!(!keeps_more(&Value::Null, false));
    }

    const OF: &str = "https://githost.ai/wren/work";

    #[test]
    fn a_clones_own_rules_win_once_its_there_and_a_slip_in_it_loses_none() {
        let d = crate::util::TestDir::new("repo-settings");
        let ask = |rule: &str| json!({ "permissions": { "ask": [rule] } });
        let rules = Rules {
            clone: d.join("work"),
            url: Some(OF.into()),
            at_start: ask("Bash(a)"),
        };
        assert_eq!(rules.now(), ask("Bash(a)"));
        cloned(&rules.clone, "https://githost.ai/finch/other");
        assert_eq!(rules.now(), ask("Bash(a)"), "another repository's clone");
        cloned(&rules.clone, OF);
        std::fs::create_dir_all(rules.clone.join(".claude")).unwrap();
        assert_eq!(rules.now(), json!({ "permissions": {} }));
        let file = rules.clone.join(SETTINGS);
        std::fs::write(&file, ask("Bash(b)").to_string()).unwrap();
        assert_eq!(rules.now(), ask("Bash(b)"));
        std::fs::write(&file, "{").unwrap();
        assert_eq!(rules.now(), ask("Bash(a)"));
        std::fs::write(&file, vec![b' '; MOST as usize + 1]).unwrap();
        assert_eq!(rules.now(), ask("Bash(a)"));
    }

    /// A repository at `dir`, fetching from `url`.
    fn cloned(dir: &Path, url: &str) {
        std::fs::create_dir_all(dir.join(".git/objects")).unwrap();
        std::fs::create_dir_all(dir.join(".git/refs")).unwrap();
        std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let config = format!("[remote \"origin\"]\n\turl = {url}\n");
        std::fs::write(dir.join(".git/config"), config).unwrap();
    }

    #[test]
    fn rules_on_githosts_own_tools_are_left_out() {
        let rules = |r: Value| json!({ "permissions": { "deny": r } });
        let own = json!([
            "mcp__githost",
            "mcp__githost__*",
            "mcp__githost__comment",
            "mcp__githost__send(x)"
        ]);
        assert!(!holds(&rules(own)));
        let others = json!(["mcp__githost_notes__add", "mcp__linear", "Bash"]);
        assert_eq!(held(&rules(others.clone()), Path::new("/w")), rules(others));
    }

    #[test]
    fn a_server_turned_down_stays_off() {
        let d = crate::util::TestDir::new("repo-servers");
        std::fs::create_dir_all(d.join(".claude")).unwrap();
        std::fs::write(d.join(SERVERS), r#"{"mcpServers":{"a":{},"b":{},"c":{}}}"#).unwrap();
        std::fs::write(d.join(SETTINGS), r#"{"disabledMcpjsonServers":["a"]}"#).unwrap();
        let persons = json!({ "disabledMcpjsonServers": ["b"] });
        let left: Vec<String> = servers_of(&d, &persons)
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(left, ["c"]);
    }

    #[cfg(unix)]
    #[test]
    fn only_a_plain_file_in_the_clone_is_read() {
        use std::os::unix::fs::symlink;
        let d = crate::util::TestDir::new("repo-links");
        let clone = d.join("work");
        std::fs::create_dir_all(clone.join("kept")).unwrap();
        std::fs::write(clone.join("kept/settings.json"), "{}").unwrap();
        std::fs::create_dir_all(d.join("beside")).unwrap();
        std::fs::write(d.join("beside/settings.json"), "{}").unwrap();
        let claude = clone.join(".claude");
        assert_eq!(kept(&clone, SETTINGS), Ok(None));
        symlink("kept", &claude).unwrap();
        assert_eq!(kept(&clone, SETTINGS), Ok(Some(b"{}".to_vec())));
        std::fs::remove_file(&claude).unwrap();
        symlink("../beside", &claude).unwrap();
        assert!(kept(&clone, SETTINGS).is_err());
        std::fs::remove_file(&claude).unwrap();
        std::fs::create_dir(&claude).unwrap();
        let file = clone.join(SETTINGS);
        symlink("/dev/zero", &file).unwrap();
        assert!(kept(&clone, SETTINGS).is_err());
        std::fs::remove_file(&file).unwrap();
        // A pipe nobody writes to: opened the usual way, it would never come back.
        let made = std::process::Command::new("mkfifo").arg(&file).status();
        assert!(made.unwrap().success());
        assert!(kept(&clone, SETTINGS).is_err());
    }
}
