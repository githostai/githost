//! A session's environment, all of it set through its settings' `env`.
//!
//! `claude --bg` hands a session to Claude Code's shared daemon, and the session's process
//! environment is the daemon's: whatever the process that first started the daemon had. On the
//! owner's second run that was another agent's session, and its TMPDIR, CLAUDE_ENV_FILE (sourced
//! before every Bash command), GIT_CONFIG_GLOBAL, XDG_*, CARGO_HOME, AI_AGENT and a browser
//! capability URL reached the test agent. Nothing in githostd's own environment reaches a session.
//! Only the settings' `env` does, and it can override a variable but never remove one.
//!
//! So githostd assumes a dirty daemon: every variable a session depends on is set here, to the
//! session's own value or the person's, and the ones known to carry another session's reach are
//! set empty.
//!
//! Known edges, which this can't close:
//! - A variable githostd doesn't know by name passes through as the daemon has it. Empty isn't
//!   unset either: a tool that tests only whether a variable is present still sees it.
//! - git's repository-locating variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
//!   GIT_OBJECT_DIRECTORY, GIT_COMMON_DIR) are left alone, because git reads an empty value as a
//!   path, not as unset. A daemon started inside a git hook would leak them.
//! - The cure is at the source: a daemon started with the person's plain environment. The
//!   platform is doing that on its side, but a runner can't know who started the daemon.

use std::path::Path;

/// Set empty, because another agent's session carried them on the owner's machine: its
/// harness's identity and capability URLs for a browser of its own. Extended by
/// `blank_env` in config.json.
pub const BLANK: &[&str] = &[
    "AI_AGENT",
    "PROGRAM_BROWSER",
    "PROGRAM_WEBKIT",
    "PROGRAM_WEBKIT_PLAYWRIGHT",
    // Prompts and transports git would otherwise take from the daemon. git and ssh treat an empty
    // value as unset.
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    // A GitHub token exported in whatever shell started the daemon, or the folder that person's `gh`
    // keeps its sign-in in, made an agent's `gh` act as them. gh treats an empty value as unset. One
    // the person means their agents to have stands (`github_given`).
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
];

/// Those of BLANK that `gh` signs in with.
pub const GITHUB_SIGN_IN: &[&str] = &[
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
];

/// The value of `name` that the person gives Claude Code in their own settings (`env` in its
/// settings.json, whose text is `settings`): given on purpose, so their agents have it too.
pub fn github_given(settings: &str, name: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(settings).ok()?;
    let given = v.get("env")?.get(name)?.as_str()?;
    (!given.is_empty()).then(|| given.to_string())
}

/// The person's own values, from githostd's environment (the person's terminal): the daemon's
/// may be another session's.
pub const PERSON: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "CARGO_HOME",
    "RUSTUP_HOME",
];

pub struct Paths<'a> {
    /// The session's temporary folder, writable in its sandbox.
    pub tmp: &'a Path,
    /// githostd's folder for the session (settings, mcp.json), not writable in the sandbox.
    pub files: &'a Path,
    /// The agent's folder.
    pub workdir: &'a Path,
    /// githost-runner, as a shell reads it.
    pub runner: &'a str,
}

/// `s` as a value in a git config file: quoted, with its backslashes (all of a Windows path's) and
/// quotes escaped, which git otherwise reads as escapes of its own and refuses.
fn git_quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Every variable githostd sets for a session beyond githost's own (GITHOST_*, git's credential
/// helper and identity): name, value, and why. Makes the files and folders they name.
pub fn vars(
    p: &Paths,
    person: &dyn Fn(&str) -> Option<String>,
    extra_blank: &[String],
) -> std::io::Result<Vec<(String, String)>> {
    let mut v: Vec<(String, String)> = Vec::new();
    let mut set = |k: &str, val: String| v.push((k.to_string(), val));
    let tmp = p.tmp.display().to_string();
    // Temporary files: the session's own folder. zsh writes here-documents under TMPPREFIX
    // (/tmp/zsh by default, which the sandbox refuses), and Claude Code its own under
    // CLAUDE_CODE_TMPDIR.
    set("TMPDIR", tmp.clone());
    set("TMPPREFIX", format!("{tmp}/zsh"));
    set("CLAUDE_CODE_TMPDIR", tmp.clone());
    set("XDG_RUNTIME_DIR", tmp.clone());
    // Windows' own programs take their temporary folder from these.
    if cfg!(windows) {
        set("TEMP", tmp.clone());
        set("TMP", tmp.clone());
    }
    // Sourced before every Bash command: an empty file of githostd's, which the sandbox can't
    // write. Another session's would run its commands in this one.
    let envf = p.files.join("env.sh");
    std::fs::write(&envf, b"")?;
    set("CLAUDE_ENV_FILE", envf.display().to_string());
    // git's global config: the session's own. A plain `git push` pushes the current branch, so
    // agents don't need `-u`, which writes .git/config (refused in the sandbox). The XDG folders
    // below sit in the agent's folder, which is often its repository, so git ignores them there:
    // an agent's `git add -A` committed them otherwise.
    let ignore = p.files.join("gitignore");
    std::fs::write(&ignore, b"/.xdg/\n")?;
    // Paths past Windows' 260 characters too (`core.longpaths`, which other systems' git ignores).
    // Files kept in Git LFS, which this git would otherwise take for changed and commit whole (lfs.rs).
    let gitconfig = p.files.join("gitconfig");
    let lfs = crate::lfs::settings(
        person("PATH").is_some_and(|path| crate::lfs::installed(&path)),
        p.runner,
    );
    std::fs::write(
        &gitconfig,
        format!(
            "[push]\n\tdefault = current\n[core]\n\tlongpaths = true\n\texcludesFile = {}\n{}",
            git_quoted(&ignore.display().to_string()),
            crate::lfs::section(&lfs, git_quoted)
        ),
    )?;
    set(crate::lfs::GO_ON.0, crate::lfs::GO_ON.1.into());
    set("GIT_CONFIG_GLOBAL", gitconfig.display().to_string());
    set("GIT_CONFIG_NOSYSTEM", "1".into());
    // The session never updates Claude Code: it's the person's, for them and their own sessions to
    // update. It keeps its versions under XDG_DATA_HOME, so one that looked in the session's found
    // none, put a copy in the agent's folder, and led the person's own `claude` to it. The second
    // is for an agent that runs `claude update` itself. A container's is its image's.
    set("DISABLE_AUTOUPDATER", "1".into());
    set("DISABLE_UPDATES", "1".into());
    // XDG folders inside the agent's folder, where its tools may write.
    for (k, d) in [
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_STATE_HOME", "state"),
    ] {
        let dir = p.workdir.join(crate::ended::RUNNERS_OWN).join(d);
        std::fs::create_dir_all(&dir)?;
        set(k, dir.display().to_string());
    }
    for k in PERSON {
        if let Some(val) = person(k) {
            set(k, val);
        }
    }
    for k in BLANK
        .iter()
        .copied()
        .chain(extra_blank.iter().map(String::as_str))
    {
        set(k, String::new());
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;

    #[test]
    fn git_reads_a_windows_path_back_as_it_was_written() {
        let d = std::env::temp_dir().join(format!(
            "gq-{}",
            crate::util::hex(&crate::util::rand_bytes::<4>())
        ));
        std::fs::create_dir_all(&d).unwrap();
        let path = r#"C:\Data\work\a "b"\gitignore"#;
        let f = d.join("gitconfig");
        std::fs::write(
            &f,
            format!("[core]\n\texcludesFile = {}\n", super::git_quoted(path)),
        )
        .unwrap();
        let out = std::process::Command::new("git")
            .args(["config", "--file"])
            .arg(&f)
            .args(["core.excludesFile"])
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&d);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim_end(), path);
    }

    #[test]
    fn a_github_token_is_the_persons_only_where_their_settings_give_it() {
        for k in super::GITHUB_SIGN_IN {
            assert!(super::BLANK.contains(k), "{k}");
        }
        let settings = r#"{ "env": { "GH_TOKEN": "theirs", "GITHUB_TOKEN": "" } }"#;
        let given = |s: &str, k: &str| super::github_given(s, k);
        assert_eq!(given(settings, "GH_TOKEN"), Some("theirs".into()));
        assert_eq!(given(settings, "GITHUB_TOKEN"), None);
        assert_eq!(given(settings, "GH_ENTERPRISE_TOKEN"), None);
        assert_eq!(given("{}", "GH_TOKEN"), None);
        assert_eq!(given("not JSON", "GH_TOKEN"), None);
    }

    #[cfg(unix)]
    #[test]
    fn every_variable_is_the_sessions_own_or_the_persons_or_blank() {
        let d = std::env::temp_dir().join(format!("githostd-env-{}", std::process::id()));
        let (tmp, files, work) = (d.join("tmp"), d.join("files"), d.join("work"));
        for x in [&tmp, &files, &work] {
            std::fs::create_dir_all(x).unwrap();
        }
        let person = |k: &str| match k {
            "PATH" => Some("/usr/bin:/bin".to_string()),
            "HOME" => Some("/Users/p".to_string()), // paths-ok
            _ => None,
        };
        let v = vars(
            &Paths {
                tmp: &tmp,
                files: &files,
                workdir: &work,
                runner: "githost-runner",
            },
            &person,
            &["SECRET_URL".to_string()],
        )
        .unwrap();
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, x)| x.clone());
        assert_eq!(get("TMPDIR"), Some(tmp.display().to_string()));
        assert_eq!(get("TMPPREFIX"), Some(format!("{}/zsh", tmp.display())));
        assert_eq!(std::fs::read(files.join("env.sh")).unwrap(), b"");
        assert!(
            std::fs::read_to_string(files.join("gitconfig"))
                .unwrap()
                .contains("default = current")
        );
        assert!(work.join(".xdg/cache").is_dir());
        // An agent working at the top of its folder never commits the XDG folders.
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&work)
                .env("GIT_CONFIG_GLOBAL", get("GIT_CONFIG_GLOBAL").unwrap())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .unwrap()
        };
        assert!(git(&["init", "-q"]).status.success());
        std::fs::write(work.join("README.md"), b"hello").unwrap();
        let listed = git(&["status", "--porcelain", "--untracked-files=all"]);
        assert_eq!(String::from_utf8_lossy(&listed.stdout), "?? README.md\n");
        assert_eq!(get("PATH"), Some("/usr/bin:/bin".into()));
        assert_eq!(get("CARGO_HOME"), None, "unset for the person: left alone");
        assert_eq!(get("AI_AGENT"), Some(String::new()));
        assert_eq!(get("DISABLE_AUTOUPDATER"), Some("1".into()));
        assert_eq!(get("DISABLE_UPDATES"), Some("1".into()));
        assert_eq!(get("SECRET_URL"), Some(String::new()));
        let _ = std::fs::remove_dir_all(&d);
    }
}
