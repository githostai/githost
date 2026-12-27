//! What a person set for the agents on their computer alone: `settings.json` beside githost-runner's
//! `config.json`, in Claude Code's own format (githost#935). There's none unless they write one, and
//! then an agent's session is their own Claude Code with that on top: what it says wins over their settings, and
//! its rules and lists add to theirs, as Claude Code puts a `--settings` file together with the others.

use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

const NAME: &str = "settings.json";

/// The file for the agents of the githost-runner at `home`: its own, or for a project's without one, the person's.
pub fn file(home: &Path) -> Option<PathBuf> {
    [
        Some(home.to_path_buf()),
        crate::config::person_of(home).map(Path::to_path_buf),
    ]
    .into_iter()
    .flatten()
    .map(|h| h.join(NAME))
    .find(|f| f.exists())
}

/// What it says. An unreadable one is an error: agents started without it would be held to less than their person
/// wrote.
pub fn read(home: &Path) -> Result<Option<Map<String, Value>>, String> {
    let Some(f) = file(home) else {
        return Ok(None);
    };
    std::fs::read(&f)
        .map_err(|e| e.to_string())
        .and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string()))
        .map(Some)
        .map_err(|e| {
            format!(
                "{}, your settings for agents, can't be read, so no agent can start: {e}",
                f.display()
            )
        })
}

/// What to say to somebody whose config.json has `permission_mode`, which was agents' mode before this file: nothing
/// reads it, so their agents may ask more than they chose, or less.
pub fn moved(home: &Path) -> Option<String> {
    let mode = [Some(home), crate::config::person_of(home)]
        .into_iter()
        .flatten()
        .filter_map(|h| std::fs::read(h.join("config.json")).ok())
        .filter_map(|b| serde_json::from_slice::<Value>(&b).ok())
        .find_map(|c| Some(c.get("permission_mode")?.as_str()?.to_string()))?;
    Some(format!(
        "`permission_mode` in config.json isn't used any more. To have your agents work in {mode}, put \
         {} in {}",
        json!({ "permissions": { "defaultMode": mode } }),
        home.join(NAME).display()
    ))
}

/// A session's settings: `theirs`, under what githost's work needs. githost's environment stands but for the names it
/// only empties, and single values of theirs stand. An agent can't edit what these came from, or the files
/// Claude Code would lay over or beside them (`closed`).
pub fn under(githost: Value, mut theirs: Map<String, Value>, closed: &[String]) -> Value {
    let Value::Object(mut githost) = githost else {
        return githost;
    };
    if let Some(Value::Object(ours)) = githost.get_mut("env")
        && let Some(Value::Object(env)) = theirs.remove("env")
    {
        for (k, v) in env {
            if ours.get(&k).is_none_or(|set| set == "") {
                ours.insert(k, v);
            }
        }
    }
    theirs.remove("worktree");
    let mut out = Value::Object(theirs);
    crate::kit::add(&mut out, Value::Object(githost));
    crate::kit::add(&mut out, json!({ "permissions": { "deny": closed } }));
    out
}

/// Whether the person has Claude Code's sandbox on in their own settings, which their agents' sessions are under too.
pub fn sandboxed(claude: &Path) -> bool {
    std::fs::read(claude.join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|own| own["sandbox"]["enabled"] == true)
}

/// The rule against Claude Code reading `path` (a file, or a pattern).
pub fn no_read(path: &Path) -> String {
    format!("Read({})", whole(path))
}

/// The rule against Claude Code changing `path` (a file, or a pattern).
pub fn no_edit(path: &Path) -> String {
    format!("Edit({})", whole(path))
}

/// A whole path, as Claude Code's rules name one.
pub fn whole(path: &Path) -> String {
    let p = path.display().to_string().replace('\\', "/");
    // A drive's letter is its first folder there: //c.
    match p.split_once(':') {
        Some((drive, rest)) if drive.len() == 1 => {
            format!("//{}{rest}", drive.to_ascii_lowercase())
        }
        _ => format!("/{p}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theirs_stand_and_githosts_work_goes_on() {
        let githost = json!({
            "worktree": { "bgIsolation": "none" },
            "env": { "GIT_PAGER": "cat", "GH_TOKEN": "" },
            "sandbox": { "filesystem": { "allowWrite": ["/work"] }, "network": { "allowedDomains": ["githost.ai:443"] } },
            "permissions": { "allow": ["mcp__githost"] },
            "hooks": { "PreToolUse": ["alive"] }
        });
        let Value::Object(theirs) = json!({
            "worktree": { "bgIsolation": "worktree" },
            "env": { "GIT_PAGER": "less", "GH_TOKEN": "theirs", "X": "1" },
            "sandbox": { "enabled": true, "network": { "strictAllowlist": true, "allowedDomains": ["registry.npmjs.org"] } },
            "permissions": { "deny": ["Read(~/Documents/**)"], "defaultMode": "acceptEdits" },
            "hooks": { "PreToolUse": ["mine"], "Stop": ["done"] }
        }) else {
            unreachable!()
        };
        assert_eq!(
            under(githost, theirs, &["Edit(//h/settings.json)".into()]),
            json!({
                "worktree": { "bgIsolation": "none" },
                "env": { "GIT_PAGER": "cat", "GH_TOKEN": "theirs", "X": "1" },
                "sandbox": {
                    "enabled": true,
                    "filesystem": { "allowWrite": ["/work"] },
                    "network": { "strictAllowlist": true, "allowedDomains": ["registry.npmjs.org", "githost.ai:443"] }
                },
                "permissions": {
                    "deny": ["Read(~/Documents/**)", "Edit(//h/settings.json)"],
                    "defaultMode": "acceptEdits",
                    "allow": ["mcp__githost"]
                },
                "hooks": { "PreToolUse": ["mine", "alive"], "Stop": ["done"] }
            })
        );
    }

    #[test]
    fn a_rule_names_a_whole_path() {
        assert_eq!(no_edit(Path::new("/h/a.json")), "Edit(//h/a.json)");
        assert_eq!(
            no_edit(Path::new(r"D:\work\a.json")),
            "Edit(//d/work/a.json)"
        );
    }

    #[test]
    fn a_file_that_cant_be_read_says_so_and_none_is_none() {
        let d = crate::util::TestDir::new("agents-settings");
        assert_eq!(read(&d), Ok(None));
        std::fs::write(d.join(NAME), "{ \"sandbox\": ").unwrap();
        assert!(read(&d).unwrap_err().contains("so no agent can start"));
        std::fs::write(d.join(NAME), "{}").unwrap();
        assert_eq!(read(&d), Ok(Some(Map::new())));
        // And the mode it took the place of is said to have moved, where somebody had set one.
        let config = d.join("config.json");
        std::fs::write(&config, r#"{"host": "https://githost.ai"}"#).unwrap();
        assert_eq!(moved(&d), None);
        std::fs::write(&config, r#"{"permission_mode": "acceptEdits"}"#).unwrap();
        let said = moved(&d).unwrap();
        assert!(
            said.contains(r#"{"permissions":{"defaultMode":"acceptEdits"}}"#),
            "{said}"
        );
    }
}
