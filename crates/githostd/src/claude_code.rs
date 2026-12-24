//! What githost-runner asks of the Claude Code on a person's computer: that it's there, new enough
//! and signed in, and the names it gives its own folders and rules.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// This program, by a path that goes on leading to it when it's upgraded (`util::run_as`).
pub fn this_program() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("githost-runner"));
    crate::util::run_as(
        exe,
        &std::env::args_os().next().unwrap_or_default(),
        &std::env::current_dir().unwrap_or_default(),
        &std::env::var_os("PATH").unwrap_or_default(),
    )
}

/// Have this program, and all it starts, look for `claude` where Claude Code's own installer puts it too, after the
/// person's PATH. The installer leaves adding that folder to them, and a shell opened before they did doesn't have
/// it: Claude Code would be missing here just after they installed it (githost#639). Before any thread.
/// `terminals_path` is still the person's own.
pub fn look_where_its_installed() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(longer) = with_folder(&path, &crate::util::person_home().join(".local/bin")) {
        let _ = TERMINALS_PATH.set(path);
        // SAFETY: main calls this before it starts a thread, so nothing reads the environment meanwhile.
        unsafe { std::env::set_var("PATH", longer) };
    }
}

/// The PATH this program was started with, where `look_where_its_installed` made its own longer.
static TERMINALS_PATH: std::sync::OnceLock<OsString> = std::sync::OnceLock::new();

/// The PATH of the terminal this program was started in: what the person's next command there is looked for on.
pub fn terminals_path() -> OsString {
    let own = || std::env::var_os("PATH").unwrap_or_default();
    TERMINALS_PATH.get().cloned().unwrap_or_else(own)
}

/// `path` with `folder` at its end. None where it has it already, or can't hold it.
fn with_folder(path: &OsStr, folder: &Path) -> Option<OsString> {
    let mut folders: Vec<_> = std::env::split_paths(path).collect();
    // No PATH at all reads as one folder with no name, which would be wherever this was run.
    folders.retain(|_| !path.is_empty());
    if folder.is_relative() || folders.iter().any(|f| f == folder) {
        return None;
    }
    folders.push(folder.to_path_buf());
    std::env::join_paths(folders).ok()
}

/// The oldest Claude Code githost-runner was tried with (tests/walk.rs): one that doesn't know a
/// setting it rests on passes over it without a word.
const OLDEST: [u32; 3] = [2, 1, 348];

/// Whether `claude` is here and new enough. If not, what to do about it. Asked before every start,
/// and as a computer joins.
pub fn claude_ready(claude: &str, env: &[(String, String)]) -> Result<(), String> {
    let version = std::process::Command::new(claude)
        .arg("--version")
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| {
            // Read on githost's page too, by people who may never open this terminal: what's wrong first.
            if e.kind() == std::io::ErrorKind::NotFound {
                "Claude Code isn't installed on this computer, so no agent can start. Install it and sign \
                 in: https://code.claude.com/docs/en/setup"
                    .to_string()
            } else {
                format!("Claude Code couldn't be run on this computer, so no agent can start: `{claude}`: {e}")
            }
        })?;
    new_enough(&String::from_utf8_lossy(&version.stdout))
}

/// How `wont_start` begins.
pub const WONT_START: &str = "Claude Code won't start on this computer";

/// Whether this Claude Code would refuse to start an agent, by its own settings: where they say its sandbox must
/// work (`sandbox.failIfUnavailable`) and it can't here, it ends at once. `claude --bg` has answered by then that it
/// started, and keeps no reason, so nobody would hear why (githost#930). Asked for an answer to nothing, it
/// looks at the same thing first and asks no model. Only that refusal counts: any other error is a Claude
/// Code that would have started.
///
/// Never with the person's sign-in: Claude Code uses it before it ends, and empties its file when Anthropic refuses it.
/// One due to be renewed could be lost too, with Claude Code gone before the new one is written. So it's asked in an
/// empty folder of its own, and given only what the person's settings say of the sandbox: the rest may hold a key.
///
/// `agents`: what the person set for agents alone, which may be what asks for the sandbox. It's laid over their own as a
/// session's is (`agents_settings::under`).
pub fn wont_start(
    claude: &str,
    env: &[(String, String)],
    agents: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<String> {
    let settings = std::fs::read(folder_in(env).join("settings.json")).unwrap_or_default();
    wont_start_with(claude, env, &settings, agents)
}

/// Claude Code's folder for what runs in `env`.
pub fn folder_in(env: &[(String, String)]) -> std::path::PathBuf {
    env.iter()
        .find(|(k, v)| k == "CLAUDE_CONFIG_DIR" && !v.is_empty())
        .map_or_else(crate::runner::claude_dir, |(_, v)| v.into())
}

/// What signs Claude Code in from its environment.
const SIGNS_IN: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
];

fn wont_start_with(
    claude: &str,
    env: &[(String, String)],
    theirs: &[u8],
    agents: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<String> {
    let folder = std::env::temp_dir().join(format!("githost-runner-asks-{}", crate::util::uuid()));
    let mut new = std::fs::DirBuilder::new();
    // Fails if it's there: never somebody else's.
    new.recursive(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        new.mode(0o700);
    }
    new.create(&folder).ok()?;
    // Without the person's own hooks and MCP servers, which would run each time it's asked.
    let mut settings = serde_json::json!({ "disableAllHooks": true });
    let theirs: serde_json::Value = serde_json::from_slice(theirs).unwrap_or_default();
    let mut sandbox = agents
        .and_then(|a| a.get("sandbox"))
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    crate::kit::add(
        &mut sandbox,
        theirs.get("sandbox").cloned().unwrap_or_default(),
    );
    settings["sandbox"] = sandbox;
    let settings = settings.to_string();
    let args = ["-p", "", "--strict-mcp-config", "--settings", &settings].map(str::to_string);
    let mut env = env.to_vec();
    env.retain(|(k, _)| k != "CLAUDE_CONFIG_DIR" && !SIGNS_IN.contains(&k.as_str()));
    env.push(("CLAUDE_CONFIG_DIR".into(), folder.display().to_string()));
    let wait = std::time::Duration::from_secs(20);
    // In that folder: from the person's home, Claude Code reads their settings there as a project's.
    let said = crate::harness::run_as(claude, &args, Some(&folder), &env, wait);
    let _ = std::fs::remove_dir_all(&folder);
    refusal(&said.ok()?.2)
}

fn refusal(said: &str) -> Option<String> {
    // It may say something else first, such as which files its sandbox hides.
    let why = &said[said.find("sandbox required but unavailable")?..];
    let why = why.split_whitespace().collect::<Vec<_>>().join(" ");
    let why: String = why.chars().take(600).collect();
    Some(format!(
        "{WONT_START}, so no agent can. Claude Code says: {why}"
    ))
}

/// The version `claude --version` says, in the environment a session would have, if it says one.
pub fn claude_version(claude: &str, env: &[(String, String)]) -> Option<String> {
    let out = std::process::Command::new(claude)
        .arg("--version")
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let said = String::from_utf8_lossy(&out.stdout);
    out.status
        .success()
        .then(|| {
            said.split_whitespace()
                .next()
                .and_then(crate::util::a_version)
        })
        .flatten()
}

/// In a person's own codespace, make the image's Claude Code theirs, so it updates itself as on their computer
/// (own-claude.sh). A second or so, once a codespace; nothing after that.
pub fn make_theirs() -> Result<(), String> {
    let out = std::process::Command::new("sh")
        .args(["-c", include_str!("../own-claude.sh")])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
}

/// Whether Claude Code says nobody is signed in to it, in the environment a session would have (`claude
/// auth status`). Only a plain no counts. It can be wrong (a Mac's keychain is locked to someone who came in
/// over ssh), so this is told to the person and never stops an agent.
pub fn signed_out(claude: &str, env: &[(String, String)]) -> bool {
    signed_in(claude, env) == Some(false)
}

/// Whether Claude Code says somebody is signed in to it, in `env`. None: it didn't say.
pub fn signed_in(claude: &str, env: &[(String, String)]) -> Option<bool> {
    let args = ["auth", "status"].map(str::to_string);
    let wait = std::time::Duration::from_secs(20);
    let Ok((code, out, _)) = crate::harness::run_as(claude, &args, None, env, wait) else {
        return None;
    };
    let said: serde_json::Value = serde_json::from_str(&out).unwrap_or_default();
    match (code, said["loggedIn"].as_bool()) {
        (0, Some(true)) => Some(true),
        (1, Some(false)) => Some(false),
        _ => None,
    }
}

/// Whether this Claude Code (`claude --version`) is one githost-runner works with.
fn new_enough(version: &str) -> Result<(), String> {
    let said = version.split_whitespace().next().unwrap_or("");
    let have: Vec<u32> = said.split('.').map_while(|n| n.parse().ok()).collect();
    if have.len() == 3 && have[..] >= OLDEST[..] {
        return Ok(());
    }
    let [a, b, c] = OLDEST;
    Err(format!(
        "Claude Code on this computer is too old ({}), so no agent can start. Update it to {a}.{b}.{c} or \
         later: run `claude update`",
        if said.is_empty() {
            "it didn't say its version"
        } else {
            said
        }
    ))
}

/// The name of Claude Code's folder for the sessions that work in `workdir`.
pub fn project(workdir: &Path) -> String {
    workdir
        .display()
        .to_string()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// The permission mode a conversation in `workdir` should go on in, as its person's Claude Code settings
/// (`claude`, their folder) have it now: theirs, or Claude Code's own `auto` where they set none, which it
/// doesn't use where `auto` is turned off. None, to leave the conversation in the mode it has:
/// - where the repository sets one, which wins over the person's. A flag could give it more than Claude Code
///   lets a repository ask for, so it isn't passed on.
/// - for `bypassPermissions` where they haven't accepted Claude Code's warning about it (it keeps that they did in
///   their settings), and any mode not known here: with either, the session would end as it starts.
///
/// `agents`: their settings for agents alone, whose mode wins over the repository's too.
pub fn mode_now(claude: &Path, workdir: &Path, agents: Option<&Path>) -> Option<String> {
    let read = |file: PathBuf| -> Option<serde_json::Value> {
        serde_json::from_slice(&std::fs::read(file).ok()?).ok()
    };
    let set = |settings: &serde_json::Value| -> Option<String> {
        Some(settings["permissions"]["defaultMode"].as_str()?.to_string())
    };
    let agents = agents
        .and_then(|f| read(f.to_path_buf()))
        .unwrap_or_default();
    let theirs = workdir.join(".claude");
    if set(&agents).is_none()
        && ["settings.local.json", "settings.json"]
            .iter()
            .any(|f| read(theirs.join(f)).is_some_and(|s| set(&s).is_some()))
    {
        return None;
    }
    let settings = read(claude.join("settings.json")).unwrap_or_default();
    let mode = set(&agents)
        .or_else(|| set(&settings))
        .unwrap_or_else(|| "auto".into());
    let goes = match mode.as_str() {
        "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" => true,
        "bypassPermissions" => [&agents, &settings]
            .iter()
            .any(|s| s["skipDangerousModePermissionPrompt"] == true),
        _ => false,
    };
    goes.then_some(mode)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn whether_it_would_start_is_asked_without_the_sign_in() {
        use std::os::unix::fs::PermissionsExt;
        let d = crate::util::TestDir::new("claude-asked-apart");
        let (claude, heard) = (d.join("claude"), d.join("heard"));
        let script = format!(
            "#!/bin/sh\n{{ echo \"$CLAUDE_CONFIG_DIR\"; pwd; ls -A \"$CLAUDE_CONFIG_DIR\"; echo \"$@\"; env; }} > '{}'\n\
             case \"$*\" in *failIfUnavailable*) echo 'Error: sandbox required but unavailable: no bwrap' >&2 ;; esac\n\
             exit 1\n",
            heard.display()
        );
        std::fs::write(&claude, script).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env: Vec<_> = [
            ("PATH", "/usr/bin:/bin"),
            ("CLAUDE_CONFIG_DIR", "/somewhere/theirs"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "made-up-1"),
            ("ANTHROPIC_API_KEY", "made-up-2"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
        let with = |settings: &str, agents: Option<&str>| {
            let agents = agents.map(|a| serde_json::from_str(a).unwrap());
            let claude = claude.display().to_string();
            wont_start_with(&claude, &env, settings.as_bytes(), agents.as_ref())
        };
        let ask = |settings: &str| with(settings, None);
        assert_eq!(ask(""), None);
        assert_eq!(ask(r#"{"env":{"ANTHROPIC_API_KEY":"made-up-3"}}"#), None);
        let said = ask(
            r#"{"env":{"ANTHROPIC_API_KEY":"made-up-3"},"sandbox":{"failIfUnavailable":true}}"#,
        );
        assert!(said.is_some_and(|w| w.contains("no bwrap")));
        // Asked for by what they set for agents alone, which is laid over their own.
        let said = with(
            r#"{"sandbox":{"enabled":false,"network":{"allowedDomains":["a.example"]}}}"#,
            Some(
                r#"{"env":{"K":"made-up-4"},"sandbox":{"enabled":true,"failIfUnavailable":true,"network":{"allowedDomains":["b.example"]}}}"#,
            ),
        );
        assert!(said.is_some_and(|w| w.contains("no bwrap")));
        let asked = std::fs::read_to_string(&heard).unwrap();
        for has in [r#""enabled":true"#, r#"["b.example","a.example"]"#] {
            assert!(asked.contains(has), "{asked}");
        }
        // Nothing of theirs but the sandbox: an empty folder, which Claude Code works in, and which goes after.
        let heard = std::fs::read_to_string(heard).unwrap();
        assert!(!heard.contains("made-up"), "{heard}");
        assert!(!heard.contains("theirs"), "{heard}");
        let mut lines = heard.lines();
        let folder = Path::new(lines.next().unwrap());
        let name = folder.file_name().unwrap().to_str().unwrap();
        assert!(lines.next().unwrap().ends_with(name), "{heard}");
        assert!(lines.next().unwrap().starts_with("-p "), "{heard}");
        assert!(!folder.exists());
    }

    #[test]
    fn a_claude_code_that_refuses_to_start_is_told_from_one_asked_nothing() {
        // Both as 2.1.354 says them.
        let refused = "\n⚠ Sandboxed commands can’t read your SSH credentials by default.\n\nError: sandbox required but unavailable: sandbox is enabled but cannot start here: Ubuntu's \
            AppArmor restriction stops bubblewrap here\n  Refusing to start without a working sandbox (see \
            sandbox.failIfUnavailable).\n\n";
        assert_eq!(
            refusal(refused).as_deref(),
            Some(
                "Claude Code won't start on this computer, so no agent can. Claude Code says: sandbox required but \
                 unavailable: sandbox is enabled but cannot start here: Ubuntu's AppArmor restriction stops \
                 bubblewrap here Refusing to start without a working sandbox (see sandbox.failIfUnavailable)."
            )
        );
        for starts in [
            "Error: Input must be provided either through stdin or as a prompt argument when using --print\n",
            "error: unknown option '-p'\n",
            "",
        ] {
            assert_eq!(refusal(starts), None, "{starts}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_installers_folder_is_looked_in_last_and_once() {
        let with = |path: &str, folder: &str| {
            super::with_folder(path.as_ref(), folder.as_ref()).map(|p| p.into_string().unwrap())
        };
        let theirs = "/ada/.local/bin";
        assert_eq!(
            with("/usr/bin:/bin", theirs).as_deref(),
            Some("/usr/bin:/bin:/ada/.local/bin")
        );
        assert_eq!(with("/ada/.local/bin:/bin", theirs), None);
        assert_eq!(with("", theirs).as_deref(), Some(theirs));
        // No home folder to look in.
        assert_eq!(with("/bin", ".local/bin"), None);
    }

    #[test]
    fn the_oldest_claude_code_is_the_one_githost_tells_people_of() {
        // githost's page says a Claude Code older than this is too old (packages/lib runner-versions.ts).
        let lib = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../packages/lib/src/runner-versions.ts"),
        )
        .unwrap();
        let [a, b, c] = super::OLDEST;
        assert!(
            lib.contains(&format!("const CLAUDE_CODE_OLDEST = \"{a}.{b}.{c}\";")),
            "CLAUDE_CODE_OLDEST in packages/lib/src/runner-versions.ts isn't claude_code.rs OLDEST"
        );
    }

    use super::*;

    #[test]
    fn an_older_claude_code_isnt_taken_at_its_word() {
        for v in [
            "2.1.348 (Claude Code)\n",
            "2.1.1000",
            "2.2.0",
            "3.0.1 (Claude Code)",
        ] {
            assert!(new_enough(v).is_ok(), "{v}");
        }
        for v in [
            "2.1.347 (Claude Code)",
            "2.0.999",
            "1.9.400",
            "",
            "unknown",
            "2.1",
        ] {
            assert!(new_enough(v).is_err(), "{v}");
        }
    }

    #[test]
    fn a_conversation_goes_on_in_its_persons_mode_as_it_is_now() {
        let at = std::env::temp_dir().join(format!("githostd-mode-{}", std::process::id()));
        let (claude, work) = (at.join("person"), at.join("work"));
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::create_dir_all(work.join(".claude")).unwrap();
        let sets = |file: PathBuf, mode: &str| {
            let text = format!(r#"{{"permissions":{{"defaultMode":"{mode}"}}}}"#);
            std::fs::write(file, text).unwrap();
        };
        let agents = at.join("agents.json");
        let now = || mode_now(&claude, &work, Some(&agents));
        assert_eq!(now().as_deref(), Some("auto"));
        sets(claude.join("settings.json"), "acceptEdits");
        assert_eq!(now().as_deref(), Some("acceptEdits"));
        for left in ["bypassPermissions", "one-day"] {
            sets(claude.join("settings.json"), left);
            assert_eq!(now(), None);
        }
        // Once they've accepted Claude Code's warning, it's theirs like any other.
        let accepted = r#"{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}"#;
        std::fs::write(claude.join("settings.json"), accepted).unwrap();
        assert_eq!(now().as_deref(), Some("bypassPermissions"));
        // The repository's is over theirs, and is Claude Code's to weigh.
        sets(claude.join("settings.json"), "auto");
        sets(work.join(".claude/settings.json"), "plan");
        assert_eq!(now(), None);
        // Theirs for agents alone is over both.
        sets(agents.clone(), "acceptEdits");
        assert_eq!(now().as_deref(), Some("acceptEdits"));
        std::fs::remove_dir_all(&at).unwrap();
    }
}
