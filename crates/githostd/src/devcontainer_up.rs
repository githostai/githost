//! `devcontainer`, with git signed in to githost inside the machine it starts (githost/githost#1191).
//!
//! A project's setup fetches private submodules and packages, and git on this machine is signed in to githost where
//! git in the project's own container isn't. So this stands in front of the dev container CLI (Dockerfile) and hands the
//! commands it runs there what git's credential helper gives here. Elsewhere a sign-in is handed out a request at a
//! time (helper.rs), and never sits in an environment. This is the one copy that does, for as long as the sign-in lasts,
//! so it goes only:
//!
//! - **where githost would have run that file with nobody asked** (`Devcontainer::unasked`), and it, what it names and
//!   the commits checked out are the repository's own (`not_its_own`). Anything else starts without, and says why;
//! - **to the commands,** and not the image's build. For `up` it's in a file held in memory, which goes when this ends
//!   however it ends, and whose values the CLI keeps out of its log. A value there is blanked wherever it appears, so
//!   only the sign-in is in it. `exec` takes variables as arguments alone, so it gets one only when asked (`ASKED`);
//! - **for githost's address,** over HTTPS. What's set for any other is left as it is.
//!
//! The rest of the command line, its output and its exit status are the CLI's own.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::devcontainer::Devcontainer;

/// The CLI, where the image keeps it: `devcontainer` on PATH is this.
const CLI: &str = "/opt/githost/devcontainers/node_modules/.bin/devcontainer";
/// `devcontainer exec`'s, first after it: that command has git's sign-in.
const ASKED: &str = "--githost-git";

pub fn run(args: &[String]) -> i32 {
    let verb = args.first().map_or("", String::as_str);
    let mut args = args.to_vec();
    let asked = verb == "exec" && args.get(1).is_some_and(|a| a == ASKED);
    if asked {
        args.remove(1);
    }
    if verb != "up" && !asked || args.iter().any(|a| a == "--help" || a == "-h") {
        return cli(&args, None);
    }
    let signed_in = why_not(&args).map_or_else(|| header(&githost()?), Err);
    let header = match signed_in {
        Ok(h) => h,
        Err(why) => {
            eprintln!("githost: git isn't signed in to githost inside this machine: {why}.");
            return cli(&args, None);
        }
    };
    let Ok(at) = githost() else { return 1 };
    args.splice(1..1, plain(&at));
    if asked {
        args.splice(1..1, ["--remote-env".into(), format!("{VALUE}={header}")]);
        return cli(&args, None);
    }
    cli(
        &args,
        Some(&serde_json::json!({ VALUE: header }).to_string()),
    )
}

const VALUE: &str = "GIT_CONFIG_VALUE_1";

/// githost's address, which has to be HTTPS.
fn githost() -> Result<String, String> {
    std::env::var("GITHOST_URL")
        .ok()
        .map(|u| u.trim_end_matches('/').to_string())
        .filter(|u| u.starts_with("https://"))
        .ok_or_else(|| "this machine has no https address for githost".into())
}

/// git's settings there but the sign-in itself: no other helper is asked for githost, and what to send it is next.
fn plain(at: &str) -> Vec<String> {
    [
        "GIT_CONFIG_COUNT=2".to_string(),
        format!("GIT_CONFIG_KEY_0=credential.{at}.helper"),
        "GIT_CONFIG_VALUE_0=".into(),
        format!("GIT_CONFIG_KEY_1=http.{at}/.extraHeader"),
    ]
    .into_iter()
    .flat_map(|v| ["--remote-env".to_string(), v])
    .collect()
}

/// What git sends githost, from the sign-in this session's own git has. Asked outside any clone, whose settings could
/// name another helper.
fn header(at: &str) -> Result<String, String> {
    use std::io::Write;
    let none = || "git here has no sign-in for githost now".to_string();
    let mut git = crate::sys::command("git")
        .args(["credential", "fill"])
        .current_dir("/")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("git couldn't be asked: {e}"))?;
    if let Some(mut i) = git.stdin.take() {
        let host = at.trim_start_matches("https://");
        let _ = write!(i, "protocol=https\nhost={host}\n\n");
    }
    let said = git.wait_with_output().map_err(|_| none())?;
    let said = String::from_utf8_lossy(&said.stdout).into_owned();
    let of = |k: &str| {
        said.lines()
            .find_map(|l| l.strip_prefix(k))
            .filter(|v| !v.is_empty())
    };
    let (Some(user), Some(password)) = (of("username="), of("password=")) else {
        return Err(none());
    };
    let both = crate::helper::base64(format!("{user}:{password}").as_bytes());
    Ok(format!("Authorization: Basic {both}"))
}

/// Run the CLI, with `secret` as the file its `--secrets-file` names.
fn cli(args: &[String], secret: Option<&str>) -> i32 {
    let mut c = crate::sys::command(CLI);
    // Open here until the CLI has ended, and nowhere on the disk.
    let held = match secret.map(in_memory).transpose() {
        Ok(h) => h,
        Err(e) => {
            eprintln!("githost: git isn't signed in to githost inside this machine: {e}");
            None
        }
    };
    if let (Some((_, path)), Some((verb, rest))) = (&held, args.split_first()) {
        c.arg(verb).arg("--secrets-file").arg(path).args(rest);
    } else {
        c.args(args);
    }
    match c.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(e) => {
            eprintln!("githost: couldn't run the dev container CLI: {e}");
            127
        }
    }
}

/// A file with `text` in it that's in no folder, only this user can open, and is gone with this process.
#[cfg(target_os = "linux")]
fn in_memory(text: &str) -> std::io::Result<(std::fs::File, PathBuf)> {
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd};
    // SAFETY: a name that ends in NUL, and a flag; the descriptor is this file's alone.
    let mut f = unsafe {
        let fd = libc::memfd_create(c"githost".as_ptr(), libc::MFD_CLOEXEC);
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        std::fs::File::from_raw_fd(fd)
    };
    f.write_all(text.as_bytes())?;
    let path = PathBuf::from(format!("/proc/{}/fd/{}", std::process::id(), f.as_raw_fd()));
    Ok((f, path))
}

/// Only githost's machines have this command, and they're Linux.
#[cfg(not(target_os = "linux"))]
fn in_memory(_: &str) -> std::io::Result<(std::fs::File, PathBuf)> {
    Err(std::io::Error::other("only on Linux"))
}

/// An option's value, as `--name value` or `--name=value`.
fn option<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().enumerate().find_map(|(i, a)| {
        let rest = a.strip_prefix(name)?;
        if rest.is_empty() {
            return args.get(i + 1).map(String::as_str);
        }
        rest.strip_prefix('=')
    })
}

/// Why the machine these arguments start gets no sign-in; None: it gets one.
fn why_not(args: &[String]) -> Option<String> {
    for (name, why) in [
        (
            "--override-config",
            "another file is used in place of its own",
        ),
        (
            "--dotfiles-repository",
            "dotfiles' own commands would have it too",
        ),
        ("--secrets-file", "it was given secrets of its own"),
        (
            "--container-id",
            "it's named by its container, and not by its folder",
        ),
    ] {
        if option(args, name).is_some() {
            return Some(why.into());
        }
    }
    let folder = option(args, "--workspace-folder").unwrap_or(".");
    let Ok(folder) = Path::new(folder).canonicalize() else {
        return Some("its folder isn't there".into());
    };
    let homes = [false, true].map(|container| crate::config::home(None, container));
    let kept = homes.iter().find_map(|h| {
        crate::runner::devcontainer_kept(h, &folder)
            .or_else(|| crate::own_codespace::devcontainer_kept(h, &folder))
    });
    let Some(dc) = kept else {
        return Some(
            "githost gives it only for the repository this machine was started for".into(),
        );
    };
    not_its_own(&dc, &folder, option(args, "--config"))
}

/// Why what would run in `folder` isn't what githost would run there with nobody asked: a stranger's file, another file
/// than the one githost read, one that's changed since, or somebody else's commits. None: it's the repository's own.
fn not_its_own(dc: &Devcontainer, folder: &Path, config: Option<&str>) -> Option<String> {
    if dc.recovery || !dc.unasked {
        return Some("its setup isn't one githost runs without asking".into());
    }
    let usual = [".devcontainer/devcontainer.json", ".devcontainer.json"];
    let the_same = match config {
        Some(c) => crate::runner::same_folder(Path::new(c), &folder.join(&dc.path)),
        // The CLI takes the first of these that's there.
        None => usual.iter().find(|p| folder.join(p).is_file()) == Some(&dc.path.as_str()),
    };
    if !the_same {
        return Some(format!(
            "githost read {}, and this is another file",
            dc.path
        ));
    }
    let git = |args: &[&str]| -> Result<String, String> {
        crate::sys::command("git")
            .arg("-C")
            .arg(folder)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .ok_or_else(|| "git couldn't say whether its files are the default branch's".into())
    };
    let look = || -> Result<Option<String>, String> {
        let main = default_branch(&git)?;
        let text = git(&["show", &format!("{main}:{}", dc.path)])?;
        let mut changed = git(&[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-only",
            "-z",
            &main,
            "--",
        ])?;
        changed += &git(&["ls-files", "-z", "--others", "--exclude-standard"])?;
        if let Some(p) = changed.split('\0').find(|p| makes_the_machine(p, &text)) {
            return Ok(Some(format!("{p} isn't as it is on the default branch")));
        }
        // Commits githost's own copy of the repository doesn't have on any branch: this session's, or a pull request's
        // from somebody who can't write here.
        let mine = git(&["config", "user.email"])?;
        let makers = git(&["log", "--format=%ce", "HEAD", "--not", "--remotes=origin"])?;
        Ok(makers
            .lines()
            .any(|m| m != mine.trim())
            .then(|| "somebody else's commits are checked out, and they're on no branch of the repository".into()))
    };
    look().unwrap_or_else(Some)
}

/// The default branch as this clone last had it. Asked of githost where the clone doesn't say which one that is.
fn default_branch(git: &dyn Fn(&[&str]) -> Result<String, String>) -> Result<String, String> {
    if let Ok(at) = git(&["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"]) {
        return Ok(at.trim().into());
    }
    let said = git(&["ls-remote", "--symref", "origin", "HEAD"])?;
    let name = said
        .lines()
        .find_map(|l| l.strip_prefix("ref: refs/heads/")?.strip_suffix("\tHEAD"))
        .ok_or("githost didn't say which branch is the default")?;
    let at = git(&[
        "rev-parse",
        "--verify",
        "-q",
        &format!("refs/remotes/origin/{name}"),
    ])?;
    Ok(at.trim().into())
}

/// Whether a changed file may be part of what the machine is made of: devcontainer.json's own folder, whatever that file
/// (`text`) names, and by name what a Dockerfile or a Compose file may take in from anywhere.
fn makes_the_machine(path: &str, text: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or("").to_lowercase();
    if name.is_empty() {
        return false;
    }
    path.starts_with(".devcontainer")
        || text.to_lowercase().contains(&name)
        || name.contains("dockerfile")
        || name.contains("containerfile")
        || name.contains("compose")
        || name == ".dockerignore"
        || name.starts_with(".env")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(d: &Path, args: &[&str]) {
        let o = crate::sys::command("git")
            .arg("-C")
            .arg(d)
            .args(args)
            .output()
            .unwrap();
        assert!(o.status.success(), "{args:?}: {o:?}");
    }

    fn write(d: &Path, name: &str, text: &str) {
        let p = d.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn only_the_repositorys_own_machine_is_signed_in() {
        let d = std::env::temp_dir().join(format!("githostd-own-machine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let (up, w) = (d.join("up"), d.join("w"));
        std::fs::create_dir_all(&up).unwrap();
        git(&up, &["init", "-q", "-b", "main"]);
        git(&up, &["config", "user.email", "ada@x.example"]);
        git(&up, &["config", "user.name", "ada"]);
        write(
            &up,
            ".devcontainer/devcontainer.json",
            r#"{"build":{"dockerfile":"../ci/box","context":".."}}"#,
        );
        write(&up, "ci/box", "FROM a\n");
        write(&up, "app.txt", "a\n");
        git(&up, &["add", "-A"]);
        git(&up, &["commit", "-qm", "one"]);
        git(&d, &["clone", "-q", up.to_str().unwrap(), "w"]);
        git(&w, &["config", "user.email", "agent@x.example"]);
        git(&w, &["config", "user.name", "agent"]);
        let dc = Devcontainer {
            path: ".devcontainer/devcontainer.json".into(),
            unasked: true,
            ..Devcontainer::default()
        };
        let why = |dc: &Devcontainer, config: Option<&str>| not_its_own(dc, &w, config);
        let says = |part: &str| {
            let said = why(&dc, None);
            assert!(
                said.as_deref().is_some_and(|s| s.contains(part)),
                "{part}: {said:?}"
            );
        };
        assert_eq!(why(&dc, None), None);

        // A stranger's, though its person said to run it, and one kept from before githost said which it was.
        let strangers = Devcontainer {
            unasked: false,
            ..dc.clone()
        };
        assert!(why(&strangers, None).is_some());
        let withheld = Devcontainer {
            recovery: true,
            ..dc.clone()
        };
        assert!(why(&withheld, None).is_some());

        // The agent's own work, committed and not, is still the repository's machine.
        write(&w, "app.txt", "b\n");
        git(&w, &["switch", "-qc", "work"]);
        git(&w, &["commit", "-qam", "work"]);
        write(&w, "new.txt", "n\n");
        assert_eq!(why(&dc, None), None);

        // What the machine is made of has changed: a file it names, a new one beside it, a Compose file anywhere.
        for (name, text) in [
            ("ci/box", "FROM b\n"),
            (".devcontainer/hook.sh", "x\n"),
            ("deploy/compose.override.yml", "x\n"),
        ] {
            write(&w, name, text);
            says(name);
            git(&w, &["stash", "-qu"]);
            git(&w, &["stash", "drop", "-q"]);
        }
        // Committed, it's the same.
        write(&w, "ci/box", "FROM b\n");
        git(&w, &["commit", "-qam", "box"]);
        says("ci/box");
        git(&w, &["reset", "-q", "--hard", "HEAD~1"]);

        // Another file than the one githost read.
        write(&w, "other.json", "{}");
        let other = w.join("other.json");
        assert!(why(&dc, other.to_str()).is_some_and(|s| s.contains("another file")));
        std::fs::remove_file(other).unwrap();
        let named = w.join(&dc.path);
        assert_eq!(why(&dc, named.to_str()), None);

        // A pull request's commits from a fork, which touch none of those files.
        git(&up, &["switch", "-qc", "theirs"]);
        write(&up, "package.json", "{}");
        git(&up, &["add", "-A"]);
        git(
            &up,
            &["-c", "user.email=eve@x.example", "commit", "-qm", "theirs"],
        );
        git(&up, &["update-ref", "refs/pull/1/head", "HEAD"]);
        git(&w, &["fetch", "-q", "origin", "refs/pull/1/head"]);
        git(&w, &["switch", "-q", "--detach", "FETCH_HEAD"]);
        says("somebody else's commits");
        // The same commits on a branch of the repository are its own writers' word.
        git(
            &w,
            &["fetch", "-q", "origin", "theirs:refs/remotes/origin/theirs"],
        );
        assert_eq!(why(&dc, None), None);

        // Not told which branch is the default, it asks.
        git(&w, &["symbolic-ref", "-d", "refs/remotes/origin/HEAD"]);
        git(&up, &["switch", "-q", "main"]);
        assert_eq!(why(&dc, None), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_sign_in_is_never_among_ups_arguments() {
        let args = plain("https://githost.example").join(" ");
        assert_eq!(
            args,
            "--remote-env GIT_CONFIG_COUNT=2 \
             --remote-env GIT_CONFIG_KEY_0=credential.https://githost.example.helper \
             --remote-env GIT_CONFIG_VALUE_0= \
             --remote-env GIT_CONFIG_KEY_1=http.https://githost.example/.extraHeader"
        );
        let a = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        assert_eq!(option(&a("up --config=x"), "--config"), Some("x"));
        assert_eq!(option(&a("up --config x"), "--config"), Some("x"));
        assert_eq!(option(&a("up --configure x"), "--config"), None);
        for own in [
            "--dotfiles-repository o/d",
            "--secrets-file f",
            "--override-config=x",
        ] {
            assert!(why_not(&a(&format!("up {own}"))).is_some(), "{own}");
        }
    }
}
