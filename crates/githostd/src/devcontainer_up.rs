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
//! - **to a container made while that held** (`Made`). One that a stranger's file made, or that ran a stranger's code,
//!   may have something of theirs still running, which could read what a later command there is given;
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
    if runs_nothing(&args) {
        return cli(&args, None);
    }
    let made = Made::kept();
    let ours = read(&args).and_then(|on| may_run(&on).map(|()| on));
    if ours.is_err() {
        // Before anything runs there: from here on, whatever is in any of them may be somebody else's.
        made.none();
    }
    if verb != "up" && !asked {
        return cli(&args, None);
    }
    let ready = ours.and_then(|on| {
        let at = githost()?;
        made.only_these(&on, verb == "up")?;
        Ok((on, header(&at)?, at))
    });
    let (on, header, at) = match ready {
        Ok(r) => r,
        Err(why) => {
            eprintln!("githost: git isn't signed in to githost inside this machine: {why}.");
            return cli(&args, None);
        }
    };
    args.splice(1..1, plain(&at));
    if asked {
        args.splice(1..1, ["--remote-env".into(), format!("{VALUE}={header}")]);
        return cli(&args, None);
    }
    let code = cli(
        &args,
        Some(&serde_json::json!({ VALUE: header }).to_string()),
    );
    made.now(&on.folder);
    code
}

/// Whether this runs nothing in a container a folder has. The commands that don't are the ones named, so that a command
/// that isn't known here, or one with options before it, counts as one that does.
fn runs_nothing(args: &[String]) -> bool {
    match args {
        [] => true,
        [one] if one == "--help" || one == "--version" => true,
        [_, help] if help == "--help" => true,
        [verb, ..] => matches!(
            verb.as_str(),
            "build" | "read-configuration" | "outdated" | "upgrade" | "features" | "templates"
        ),
    }
}

/// What the CLI is asked, where every option is one read here.
#[derive(Debug, PartialEq)]
struct Asked {
    folder: PathBuf,
    config: Option<String>,
    /// `--remove-existing-container`.
    fresh: bool,
}

/// `args` as the CLI takes them. It knows other spellings of its options, and more of them than are here: one that isn't
/// known is refused, since what it changes isn't. For `exec`, what comes after the first word that's no option is the
/// command's own, whatever it looks like.
fn read(args: &[String]) -> Result<Asked, String> {
    if !matches!(args[0].as_str(), "up" | "exec" | "run-user-commands") {
        return Err(format!("githost doesn't sign it in for {}", args[0]));
    }
    let (mut folder, mut config, mut fresh) = (None, None, false);
    let mut rest = args.iter().skip(1);
    while let Some(a) = rest.next() {
        if !a.starts_with('-') {
            if args[0] == "exec" {
                break;
            }
            return Err(format!("{a} isn't an option of its"));
        }
        if a == "--remove-existing-container" {
            fresh = true;
            continue;
        }
        let (name, value) = match a.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (a.as_str(), None),
        };
        let of = match name {
            "--workspace-folder" => Some(&mut folder),
            "--config" => Some(&mut config),
            "--log-level" | "--log-format" | "--remote-env" => None,
            _ => return Err(format!("githost doesn't sign it in with {name}")),
        };
        let value = value
            .or_else(|| rest.next().cloned())
            .ok_or_else(|| format!("{name} has no value"))?;
        if let Some(of) = of
            && of.replace(value).is_some()
        {
            return Err(format!("{name} is there twice"));
        }
    }
    let folder = Path::new(folder.as_deref().unwrap_or("."))
        .canonicalize()
        .map_err(|_| "its folder isn't there".to_string())?;
    Ok(Asked {
        folder,
        config,
        fresh,
    })
}

/// The containers made while the rules held, by id, in a file of githostd's own folder. Any command the CLI runs in one
/// while they don't takes them all off, since what it leaves running there isn't known.
struct Made(PathBuf);

impl Made {
    fn kept() -> Made {
        Made(crate::config::codespaces_home().join("signed-in-containers"))
    }

    fn ids(&self) -> Vec<String> {
        let text = std::fs::read_to_string(&self.0).unwrap_or_default();
        text.lines().map(String::from).collect()
    }

    fn none(&self) {
        if !self.ids().is_empty() && std::fs::write(&self.0, "").is_err() {
            // Not emptied, it would still vouch for them.
            let _ = std::fs::remove_file(&self.0);
        }
    }

    /// The containers `folder` has once a signed-in `up` is over.
    fn now(&self, folder: &Path) {
        let ids = containers(folder).unwrap_or_default().join("\n");
        if let Some(up) = self.0.parent() {
            let _ = std::fs::create_dir_all(up);
        }
        let _ = crate::util::write_private(&self.0, ids.as_bytes());
    }

    /// Every container this folder has is one of them, or `up` is about to make them all. Asked to make its container
    /// anew, the CLI leaves a Compose file's other services as they are, so where any isn't one of them, all go here.
    fn only_these(&self, on: &Asked, up: bool) -> Result<(), String> {
        let there = containers(&on.folder)?;
        let ids = self.ids();
        if there.is_empty() && !up {
            return Err("it hasn't been started".into());
        }
        if there.iter().all(|c| ids.contains(c)) {
            return Ok(());
        }
        if !(up && on.fresh) {
            return Err(
                "it was made, or something ran in it, when git couldn't be signed in there. \
                 devcontainer up with --remove-existing-container makes a new one"
                    .into(),
            );
        }
        let gone = crate::sys::command("docker")
            .args(["rm", "-f"])
            .args(&there)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if gone && containers(&on.folder)?.is_empty() {
            Ok(())
        } else {
            Err("Docker couldn't remove the containers it had".into())
        }
    }
}

/// The containers made for `folder`: the CLI's own, and a Compose file's others with them.
fn containers(folder: &Path) -> Result<Vec<String>, String> {
    let said = crate::sys::command("docker")
        .args(["ps", "-a", "--no-trunc", "--format"])
        .arg(
            "{{.ID}}\t{{.Label \"com.docker.compose.project\"}}\t{{.Label \"devcontainer.local_folder\"}}",
        )
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .ok_or("Docker couldn't say which containers there are")?;
    Ok(those_of(folder, &String::from_utf8_lossy(&said.stdout)))
}

/// Of Docker's list, `folder`'s.
fn those_of(folder: &Path, list: &str) -> Vec<String> {
    let rows: Vec<Vec<&str>> = list
        .lines()
        .map(|l| l.splitn(3, '\t').collect())
        .filter(|r: &Vec<&str>| r.len() == 3)
        .collect();
    let own = |r: &[&str]| crate::runner::same_folder(Path::new(r[2]), folder);
    let projects: Vec<&str> = rows
        .iter()
        .filter(|r| own(r) && !r[1].is_empty())
        .map(|r| r[1])
        .collect();
    rows.iter()
        .filter(|r| own(r) || projects.contains(&r[1]))
        .map(|r| r[0].to_string())
        .collect()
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

/// Whether githost signs git in to what this starts; why not, where it doesn't.
fn may_run(on: &Asked) -> Result<(), String> {
    let homes = [false, true].map(|container| crate::config::home(None, container));
    let dc = homes
        .iter()
        .find_map(|h| {
            crate::runner::devcontainer_kept(h, &on.folder)
                .or_else(|| crate::own_codespace::devcontainer_kept(h, &on.folder))
        })
        .ok_or("githost does it only for the repository this machine was started for")?;
    not_its_own(&dc, &on.folder, on.config.as_deref()).map_or(Ok(()), Err)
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
        if made_here(&git)? {
            return Ok(None);
        }
        Ok(Some(
            "it has commits that weren't made here, and that no branch of the repository on githost has. If they're \
             yours, push them first"
                .into(),
        ))
    };
    look().unwrap_or_else(Some)
}

type Git<'a> = &'a dyn Fn(&[&str]) -> Result<String, String>;

/// Whether every commit checked out is on a branch githost has, or was made in this clone. A name or an address in a
/// commit is its writer's to choose, and a pull request's writer may be anybody. What git did here isn't: a commit
/// made here is in HEAD's own log as one, and a fetched, picked or rebased one never is. One that amends another is as
/// good as that one was. A merge made here counts, since the commits it brings in are looked at by themselves.
fn made_here(git: Git) -> Result<bool, String> {
    let list = |args: &[&str]| -> Result<Vec<String>, String> {
        Ok(git(args)?.lines().map(String::from).collect())
    };
    let unknown = list(&["rev-list", "HEAD", "--not", "--remotes=origin"])?;
    if unknown.is_empty() {
        return Ok(true);
    }
    let log = list(&["log", "-g", "--format=%H %gs", "HEAD"])?;
    let mut here: Vec<&str> = Vec::new();
    let mut before = "";
    for (id, did) in log.iter().rev().filter_map(|l| l.split_once(' ')) {
        let made = ["commit: ", "commit (initial): ", "commit (merge): "];
        let good = made.iter().any(|m| did.starts_with(m))
            // By how it begins: after a pick or a rebase comes the commit's own subject, which is its writer's.
            || did.strip_prefix("merge ")
                .and_then(|d| d.split_once(": "))
                .is_some_and(|(_, how)| how.starts_with("Merge made by "))
            || did.starts_with("commit (amend): ")
                && (here.contains(&before)
                    || !before.is_empty()
                        && list(&["rev-list", "-n1", before, "--not", "--remotes=origin"])?
                            .is_empty());
        if good {
            here.push(id);
        }
        before = id;
    }
    Ok(unknown.iter().all(|c| here.contains(&c.as_str())))
}

/// The default branch as this clone last had it. Asked of githost where the clone doesn't say which one that is.
fn default_branch(git: Git) -> Result<String, String> {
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

        // The default branch, moved on since and merged into the agent's work.
        write(&up, "later.txt", "l\n");
        git(&up, &["add", "-A"]);
        git(&up, &["commit", "-qm", "later"]);
        git(&w, &["fetch", "-q", "origin"]);
        git(&w, &["merge", "-q", "--no-edit", "origin/main"]);
        assert_eq!(why(&dc, None), None);
        git(&w, &["reset", "-q", "--hard", "HEAD~1"]);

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
        says("push them first");
        // Amended or picked here, it's still theirs.
        git(&w, &["commit", "-q", "--amend", "-m", "mine now"]);
        says("push them first");
        git(&w, &["switch", "-q", "work"]);
        git(&w, &["cherry-pick", "FETCH_HEAD"]);
        says("push them first");
        // Merged into the agent's work, they're still theirs.
        git(&w, &["reset", "-q", "--hard", "HEAD~1"]);
        git(&w, &["merge", "-q", "--no-edit", "FETCH_HEAD"]);
        says("push them first");
        // Nor does what a stranger's commit calls itself make it the clone's own, picked or rebased.
        for (n, subject) in ["x: Merge made by y", "merge x: Merge made by y"]
            .into_iter()
            .enumerate()
        {
            let from = format!("named{n}");
            git(&up, &["switch", "-qc", &from, "main"]);
            write(&up, &format!("{from}.txt"), "n\n");
            git(&up, &["add", "-A"]);
            git(&up, &["commit", "-qm", subject]);
            git(&up, &["update-ref", "refs/pull/2/head", "HEAD"]);
            git(
                &w,
                &["fetch", "-q", "origin", "+refs/pull/2/head:refs/theirs"],
            );
            git(&w, &["reset", "-q", "--hard", "HEAD~1"]);
            git(&w, &["cherry-pick", "refs/theirs"]);
            says("push them first");
            git(&w, &["switch", "-qc", &from, "refs/theirs"]);
            git(&w, &["rebase", "-q", "--force-rebase", "origin/main"]);
            says("push them first");
            git(&w, &["switch", "-q", "work"]);
        }
        git(&w, &["fetch", "-q", "origin", "refs/pull/1/head"]);
        // The agent's own, amended, is its own: its first, and then one made on a published commit.
        git(&w, &["reset", "-q", "--hard", "HEAD~1"]);
        git(&w, &["commit", "-q", "--amend", "-m", "work again"]);
        assert_eq!(why(&dc, None), None);
        // Restored without its logs, it can't say.
        std::fs::rename(w.join(".git/logs"), d.join("logs")).unwrap();
        says("push them first");
        std::fs::rename(d.join("logs"), w.join(".git/logs")).unwrap();
        git(&w, &["switch", "-q", "--detach", "FETCH_HEAD"]);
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
        let here = Path::new(".").canonicalize().unwrap();
        let asked = |fresh| Asked {
            folder: here.clone(),
            config: Some("x".into()),
            fresh,
        };
        assert_eq!(
            read(&a("up --config=x --remove-existing-container")),
            Ok(asked(true))
        );
        // What's after the command's first word is the command's.
        let run =
            "exec --config x --workspace-folder . npm --workspace-folder /elsewhere --config y";
        assert_eq!(read(&a(run)), Ok(asked(false)));
        for no in [
            "up --dotfiles-repository o/d",
            "up --secrets-file f",
            "up --override-config=x",
            "up --id-label a=b",
            "up --workspaceFolder /elsewhere",
            "up --config x --config y",
            "exec --container-id c ls",
            "exec --workspace-folder",
        ] {
            assert!(read(&a(no)).is_err(), "{no}");
        }
        // What may run something in a container that's there, whatever the CLI calls it and wherever the word is.
        for runs in [
            "set-up --container-id c",
            "--log-level trace up",
            "--config --log-level up",
            "up --help false",
            "exec npm --help",
            "one-we-have-not-heard-of",
        ] {
            assert!(!runs_nothing(&a(runs)), "{runs}");
        }
        for unread in ["set-up --config x", "--log-level trace up"] {
            assert!(read(&a(unread)).is_err(), "{unread}");
        }
        for not in [
            "--version",
            "up --help",
            "build --push true",
            "features test .",
        ] {
            assert!(runs_nothing(&a(not)), "{not}");
        }
    }

    #[test]
    fn a_folders_containers_are_the_clis_and_their_projects() {
        let here = Path::new(".").canonicalize().unwrap();
        let list = format!(
            "a\tshop\t{0}\nb\tshop\t\nc\tother\t/\nd\t\t\ne\t\t{0}\n",
            here.display()
        );
        assert_eq!(those_of(&here, &list), ["a", "b", "e"]);
        assert!(those_of(&here, "").is_empty());
    }
}
