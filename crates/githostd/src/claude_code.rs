//! What githost-runner asks of the Claude Code on a person's computer: that it's there, new enough
//! and signed in, and the names it gives its own folders and rules.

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
            format!(
                "no agent starts on this computer, as Claude Code isn't here (`{claude}`: {e}): install it \
                 and sign in, as https://code.claude.com/docs/en/setup says"
            )
        })?;
    new_enough(&String::from_utf8_lossy(&version.stdout))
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
    let Ok((code, out, _)) =
        crate::harness::run_as(claude, &args, None, env, wait, crate::caps::Caps::Kept)
    else {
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
        "no agent starts on this computer, as its Claude Code ({}) is older than githost-runner works \
         with: update it to {a}.{b}.{c} or later with `claude update`",
        if said.is_empty() {
            "of no known version"
        } else {
            said
        }
    ))
}

/// An absolute path as Claude Code's `Read` and `Edit` rules match it, without the rule's own `/`
/// before it: as it is on a Mac and Linux; on Windows in POSIX form, as Claude Code turns every path
/// before matching (`C:\Data\a` is `/c/Data/a`, so its rule is `Read(//c/Data/a)`).
pub fn rule_path(p: &Path) -> String {
    let s = p.display().to_string();
    if !cfg!(windows) {
        return s;
    }
    let s = s.replace('\\', "/");
    match s.as_bytes() {
        [d, b':', rest @ ..] if d.is_ascii_alphabetic() => {
            format!(
                "/{}{}",
                (*d as char).to_ascii_lowercase(),
                String::from_utf8_lossy(rest)
            )
        }
        _ => s,
    }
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

#[cfg(test)]
mod tests {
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
}
