//! What a repository keeps for Claude Code (`.claude/settings.json`, `.mcp.json`), where its agent's session doesn't
//! begin in the clone (githost#1034): on a person's own computer, where the question whether to trust the folder is
//! theirs, and where the clone couldn't be had or its files are somebody else's. Its `ask` and `deny` rules hold there
//! all the same, laid into the session's own settings: they can only hold an agent back, so nobody has to agree to them
//! first. Nothing else of it is used, and the agent and its page say so.

use crate::agents_settings::whole;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

pub const SETTINGS: &str = ".claude/settings.json";
pub const SERVERS: &str = ".mcp.json";

/// Where a session's repository keeps its rules, and what they were as it started: its clone may come after.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Rules {
    pub clone: PathBuf,
    /// Its `.claude/settings.json`; null for none.
    pub at_start: Value,
}

impl Rules {
    /// The rules to lay into a session's settings, as the clone has them now, or as they were while it isn't there. A
    /// file that no longer reads as JSON leaves those: an agent mustn't lose its limits to a slip in an edit.
    pub fn now(&self) -> Value {
        let settings = if self.clone.join(".git").exists() {
            match std::fs::read(self.clone.join(SETTINGS)) {
                Ok(b) => serde_json::from_slice(&b).unwrap_or_else(|_| self.at_start.clone()),
                Err(_) => Value::Null,
            }
        } else {
            self.at_start.clone()
        };
        held(&settings, &self.clone)
    }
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

/// The `ask` and `deny` of `settings`, for a session that begins outside `clone`.
fn held(settings: &Value, clone: &Path) -> Value {
    let mut out = Map::new();
    for list in ["ask", "deny"] {
        let rules: Vec<Value> = settings["permissions"][list]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|r| json!(rule_in(r, clone)))
            .collect();
        if !rules.is_empty() {
            out.insert(list.into(), json!(rules));
        }
    }
    json!({ "permissions": out })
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

/// Whether a clone's own settings turn hooks off, which would take githost's plugin with them.
pub fn turns_hooks_off(clone: &Path) -> bool {
    [SETTINGS, ".claude/settings.local.json"].iter().any(|f| {
        std::fs::read(clone.join(f))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v["disableAllHooks"] == true)
    })
}

/// The MCP servers a clone's `.mcp.json` names, but one that takes githost's own name; none where there isn't one to read.
pub fn servers_of(clone: &Path) -> Map<String, Value> {
    let named = std::fs::read(clone.join(SERVERS))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let mut servers = match named {
        Some(Value::Object(mut v)) => match v.remove("mcpServers") {
            Some(Value::Object(s)) => s,
            _ => Map::new(),
        },
        _ => Map::new(),
    };
    servers.remove("githost");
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

    #[test]
    fn a_clones_own_rules_win_once_its_there_and_a_slip_in_it_loses_none() {
        let d = crate::util::TestDir::new("repo-settings");
        let ask = |rule: &str| json!({ "permissions": { "ask": [rule] } });
        let rules = Rules {
            clone: d.join("work"),
            at_start: ask("Bash(a)"),
        };
        assert_eq!(rules.now(), ask("Bash(a)"));
        std::fs::create_dir_all(rules.clone.join(".git")).unwrap();
        std::fs::create_dir_all(rules.clone.join(".claude")).unwrap();
        assert_eq!(rules.now(), json!({ "permissions": {} }));
        let file = rules.clone.join(SETTINGS);
        std::fs::write(&file, ask("Bash(b)").to_string()).unwrap();
        assert_eq!(rules.now(), ask("Bash(b)"));
        std::fs::write(&file, "{").unwrap();
        assert_eq!(rules.now(), ask("Bash(a)"));
    }
}
