//! Files kept in Git LFS, as an agent's own git meets them (githost#956): with git-lfs they're the files, and never
//! changed by nobody; without it, one is never added whole. Tried with git, git-lfs and githost-runner themselves, on
//! Windows too (claude.yml).

use githostd::lfs;
use githostd::session_env::{Paths, vars};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

struct Tried {
    root: PathBuf,
    env: Vec<(String, String)>,
}

impl Drop for Tried {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// A PATH with git, and git-lfs if `lfs`, made in `bin`.
#[cfg(unix)]
fn path_with(bin: &Path, lfs: bool) -> String {
    use std::os::unix::fs::PermissionsExt;
    let here = std::env::var("PATH").unwrap();
    for program in ["git", "sh", "cat", "git-lfs"] {
        if program == "git-lfs" && !lfs {
            continue;
        }
        let at = std::env::split_paths(&here)
            .map(|d| d.join(program))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("these tests need {program}"));
        // Not a link: git looks for its other programs from where it's called.
        let to = bin.join(program);
        std::fs::write(&to, format!("#!/bin/sh\nexec '{}' \"$@\"\n", at.display())).unwrap();
        std::fs::set_permissions(&to, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    bin.display().to_string()
}

/// Git for Windows brings git-lfs with it, so the PATH is this one's.
#[cfg(windows)]
fn path_with(_: &Path, _: bool) -> String {
    std::env::var("PATH").unwrap()
}

/// An agent's session in a folder of its own, whose PATH has git, and git-lfs if `lfs`.
fn session(name: &str, lfs: bool) -> Tried {
    let root = std::env::temp_dir().join(format!("githostd-lfs-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let made = |d: &str| {
        let at = root.join(d);
        std::fs::create_dir_all(&at).unwrap();
        at
    };
    let path = path_with(&made("bin"), lfs);
    let person = |k: &str| match k {
        "PATH" => Some(path.clone()),
        "HOME" => Some(root.display().to_string()),
        _ => None,
    };
    let (tmp, files, workdir) = (made("tmp"), made("files"), made("work"));
    let mut env = vars(
        &Paths {
            tmp: &tmp,
            files: &files,
            workdir: &workdir,
            runner: &format!("'{}'", env!("CARGO_BIN_EXE_githost-runner")),
        },
        &person,
        &[],
    )
    .unwrap();
    for who in ["AUTHOR", "COMMITTER"] {
        env.push((format!("GIT_{who}_NAME"), "Agent".into()));
        env.push((format!("GIT_{who}_EMAIL"), "agent@example.invalid".into()));
    }
    // Where git-lfs can't be taken off the PATH, its name is one nothing has.
    if cfg!(windows) && !lfs {
        let runner = format!("'{}'", env!("CARGO_BIN_EXE_githost-runner"));
        let settings: Vec<_> = lfs::settings(false, &runner)
            .into_iter()
            .map(|(k, v)| (k, v.replace("command -v git-lfs", "command -v no-git-lfs")))
            .collect();
        let quoted = |v: &str| format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\""));
        let config = files.join("gitconfig");
        let whole = std::fs::read_to_string(&config).unwrap();
        let (before, _) = whole.split_once("[filter \"lfs\"]").unwrap();
        std::fs::write(
            &config,
            format!("{before}{}", lfs::section(&settings, quoted)),
        )
        .unwrap();
    }
    Tried { root, env }
}

/// A folder's address, as git reads one.
fn address(at: &Path) -> String {
    let at = at.display().to_string().replace('\\', "/");
    format!("file://{}{at}", if at.starts_with('/') { "" } else { "/" })
}

impl Tried {
    fn run(&self, at: &Path, args: &[&str], more: &[(&str, &str)]) -> Output {
        let mut git = Command::new("git");
        git.args(args).current_dir(at).env_clear();
        // Windows' programs don't start without these.
        for k in ["SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE"] {
            if let Some(v) = std::env::var_os(k).filter(|_| cfg!(windows)) {
                git.env(k, v);
            }
        }
        git.envs(self.env.iter().map(|(k, v)| (k, v)))
            .envs(more.iter().copied())
            .output()
            .unwrap()
    }

    fn git(&self, at: &Path, args: &[&str]) -> String {
        let o = self.run(at, args, &[]);
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(o.status.success(), "git {args:?}: {said}");
        assert!(!said.contains("error:"), "git {args:?}: {said}");
        String::from_utf8_lossy(&o.stdout).trim_end().to_string()
    }

    /// A repository whose `.gitattributes` keeps pictures in Git LFS, with a pointer to `picture` in it, and one
    /// picture somebody committed whole.
    fn origin(&self, picture: &[u8]) -> PathBuf {
        use sha2::{Digest, Sha256};
        let at = self.root.join("origin");
        std::fs::create_dir_all(&at).unwrap();
        self.git(&at, &["init", "-q", "-b", "main"]);
        std::fs::write(at.join("whole.png"), vec![7; 3000]).unwrap();
        std::fs::write(
            at.join("kept.png"),
            format!(
                "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {}\n",
                githostd::util::hex(&Sha256::digest(picture)),
                picture.len()
            ),
        )
        .unwrap();
        self.git(&at, &["add", "-A"]);
        std::fs::write(
            at.join(".gitattributes"),
            "*.png filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        self.git(&at, &["add", ".gitattributes"]);
        self.git(&at, &["commit", "-qm", "first"]);
        at
    }
}

#[test]
fn without_git_lfs_a_large_file_is_refused_and_everything_else_goes_on() {
    let t = session("without", false);
    let origin = t.origin(b"a picture");
    let clone = t.root.join("clone");
    t.git(&t.root, &["clone", "-q", origin.to_str().unwrap(), "clone"]);
    // Looked at again, as after a move or a touch: neither the pointer nor what was once committed whole has changed.
    for name in ["kept.png", "whole.png"] {
        let held = std::fs::read(clone.join(name)).unwrap();
        std::fs::remove_file(clone.join(name)).unwrap();
        std::fs::write(clone.join(name), held).unwrap();
    }
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), "");
    // A new one is refused, and says why. Nothing of it is in git.
    std::fs::write(clone.join("new.png"), vec![1; 2000]).unwrap();
    std::fs::write(clone.join("code.rs"), "fn main() {}\n").unwrap();
    let refused = t.run(&clone, &["add", "-A"], &[]);
    let said = String::from_utf8_lossy(&refused.stderr).to_string();
    assert!(!refused.status.success(), "{said}");
    assert!(said.contains("new.png belongs in Git LFS"), "{said}");
    assert!(said.contains("https://git-lfs.com"), "{said}");
    // So is one put where a pointer was.
    std::fs::write(clone.join("kept.png"), vec![2; 2000]).unwrap();
    assert!(!t.run(&clone, &["add", "kept.png"], &[]).status.success());
    // The agent's other work is committed as ever.
    t.git(&clone, &["add", "code.rs"]);
    t.git(&clone, &["commit", "-qm", "code"]);
    assert_eq!(
        t.git(&clone, &["show", "--name-only", "--format="]),
        "code.rs"
    );
}

#[test]
fn with_git_lfs_a_new_large_file_goes_in_as_a_pointer() {
    let t = session("with", true);
    let picture = b"a picture";
    let origin = t.origin(picture);
    // The file isn't anywhere the clone can fetch it from: it goes on, with the pointer.
    let o = t.run(
        &t.root,
        &["clone", "-q", origin.to_str().unwrap(), "clone"],
        &[],
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let clone = t.root.join("clone");
    assert!(
        std::fs::read_to_string(clone.join("kept.png"))
            .unwrap()
            .starts_with("version https://git-lfs")
    );
    // The file itself in its pointer's place, as git-lfs puts it, is no change.
    std::fs::write(clone.join("kept.png"), picture).unwrap();
    t.git(&clone, &["add", "kept.png"]);
    assert_eq!(t.git(&clone, &["diff", "--cached", "--name-only"]), "");
    std::fs::write(clone.join("new.png"), vec![1; 2000]).unwrap();
    t.git(&clone, &["add", "new.png"]);
    let held = t.git(&clone, &["cat-file", "-p", ":new.png"]);
    assert!(held.starts_with("version https://git-lfs"), "{held}");
    assert!(held.ends_with("size 2000"), "{held}");
}

/// A person's own terminal on githost's machines, where git has only the machine's settings (githost#975).
#[test]
fn every_git_on_a_machine_without_git_lfs_refuses_a_large_file() {
    let mut t = session("system", false);
    let system = t.root.join("system");
    // As a base image leaves it, for a git-lfs that has gone.
    std::fs::write(
        &system,
        "[filter \"lfs\"]\n\tprocess = git-lfs filter-process\n",
    )
    .unwrap();
    t.env.retain(|(k, _)| !k.starts_with("GIT_CONFIG_"));
    t.env
        .push(("GIT_CONFIG_SYSTEM".into(), system.display().to_string()));
    let set = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
        .arg("lfs-system")
        .env("GIT_CONFIG_SYSTEM", &system)
        .output()
        .unwrap();
    assert!(set.status.success(), "{set:?}");
    if cfg!(windows) {
        let has = std::fs::read_to_string(&system).unwrap();
        std::fs::write(&system, has.replace("-v git-lfs", "-v no-git-lfs")).unwrap();
    }
    let origin = t.origin(b"a picture");
    let clone = t.root.join("clone");
    t.git(&t.root, &["clone", "-q", origin.to_str().unwrap(), "clone"]);
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), "");
    std::fs::write(clone.join("new.png"), vec![1; 2000]).unwrap();
    let refused = t.run(&clone, &["add", "-A"], &[]);
    let said = String::from_utf8_lossy(&refused.stderr);
    assert!(!refused.status.success(), "{said}");
    assert!(said.contains("new.png belongs in Git LFS"), "{said}");
}

/// A bare repository beside the session, at a `file://` address, holding `files` kept in Git LFS and each one's file.
fn kept(t: &Tried, files: &[(&str, &[u8])]) -> (PathBuf, String) {
    let (from, bare) = (t.root.join("from"), t.root.join("bare.git"));
    let address = address(&bare);
    t.git(&t.root, &["init", "-q", "--bare", "-b", "main", "bare.git"]);
    t.git(&t.root, &["init", "-q", "-b", "main", "from"]);
    std::fs::write(
        from.join(".gitattributes"),
        "*.png filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    for (name, holds) in files {
        let at = from.join(name);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, holds).unwrap();
    }
    t.git(&from, &["add", "-A"]);
    t.git(&from, &["commit", "-qm", "first"]);
    t.git(&from, &["push", "-q", &address, "main"]);
    (bare, address)
}

/// A clone as githost-runner makes one, ready for its files.
fn cloned(t: &Tried, address: &str) -> PathBuf {
    let [set, hooks] = githostd::clones::no_hooks();
    let args = [&set, &hooks, "clone", "-q", address, "clone"];
    let o = t.run(&t.root, &args, &[lfs::POINTERS]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let clone = t.root.join("clone");
    lfs::ready(&clone);
    clone
}

fn bring(t: &Tried, clone: &Path) -> lfs::Came {
    let mut env = t.env.clone();
    env.push(("GIT_ALLOW_PROTOCOL".into(), "file".into()));
    lfs::bring(clone, &env, false, &|| true).unwrap()
}

fn note(clone: &Path) -> Option<String> {
    std::fs::read_to_string(clone.join(".git").join(lfs::NOTE)).ok()
}

#[test]
fn a_clones_large_files_come_after_it_and_a_push_sends_new_ones() {
    let t = session("bring", true);
    let (bare, address) = kept(&t, &[("a.png", b"one picture"), ("art/b.png", b"another")]);
    let clone = cloned(&t, &address);
    assert!(lfs::to_come(&clone), "{:?}", note(&clone));
    let there = |name: &str| std::fs::read(clone.join(name)).unwrap();
    assert!(there("a.png").starts_with(b"version https://git-lfs"));

    assert_eq!(bring(&t, &clone), lfs::Came::All(18));
    assert_eq!(there("a.png"), b"one picture");
    assert_eq!(there("art/b.png"), b"another");
    assert_eq!(note(&clone), None);
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), "");
    // Asked again, as at a wake, there's nothing to do.
    assert_eq!(bring(&t, &clone), lfs::Came::Nothing);
    // git-lfs's own copies are gone, and it fetches one again when a file is.
    std::fs::remove_file(clone.join("a.png")).unwrap();
    t.git(&clone, &["checkout", "-q", "--", "a.png"]);
    assert_eq!(there("a.png"), b"one picture");

    // A push sends a new file, by the hook the clone was given.
    std::fs::write(clone.join("new.png"), "a new one").unwrap();
    t.git(&clone, &["add", "new.png"]);
    t.git(&clone, &["commit", "-qm", "new"]);
    t.git(&clone, &["push", "-q", "origin", "main"]);
    let held = t.git(&clone, &["cat-file", "-p", "HEAD:new.png"]);
    let oid = held.split("sha256:").nth(1).unwrap()[..64].to_string();
    let sent = bare
        .join("lfs/objects")
        .join(&oid[..2])
        .join(&oid[2..4])
        .join(&oid);
    assert_eq!(std::fs::read(sent).unwrap(), b"a new one");
}

#[test]
fn a_large_file_that_isnt_there_is_named_and_the_others_come() {
    let t = session("missing", true);
    let (bare, address) = kept(&t, &[("a.png", b"one picture"), ("b.png", b"another")]);
    let held = t.git(&t.root.join("from"), &["cat-file", "-p", "HEAD:b.png"]);
    let oid = &held.split("sha256:").nth(1).unwrap()[..64];
    std::fs::remove_file(
        bare.join("lfs/objects")
            .join(&oid[..2])
            .join(&oid[2..4])
            .join(oid),
    )
    .unwrap();
    let clone = cloned(&t, &address);
    assert_eq!(bring(&t, &clone), lfs::Came::Not(1, 7));
    assert_eq!(std::fs::read(clone.join("a.png")).unwrap(), b"one picture");
    let said = note(&clone).unwrap();
    assert!(
        said.contains("- b.png\n") && !said.contains("- a.png"),
        "{said}"
    );
    assert!(said.contains("git lfs push --all"), "{said}");
    assert!(!lfs::to_come(&clone));
}

#[test]
fn more_than_comes_by_itself_is_left_and_said_by_folder() {
    let t = session("much", true);
    let (_, address) = kept(&t, &[("a.png", b"one picture")]);
    let from = t.root.join("from");
    std::fs::create_dir_all(from.join("video")).unwrap();
    std::fs::write(
        from.join("video/film.png"),
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 12000000000\n",
            "ab".repeat(32)
        ),
    )
    .unwrap();
    t.git(&from, &["add", "-A"]);
    t.git(&from, &["commit", "-qm", "film"]);
    t.git(&from, &["push", "-q", "--no-verify", &address, "main"]);
    let clone = cloned(&t, &address);
    assert_eq!(bring(&t, &clone), lfs::Came::Not(2, 12_000_000_011));
    let said = note(&clone).unwrap();
    assert!(said.contains("2 files, 12 GB"), "{said}");
    assert!(
        said.contains("- video/: 1 file, 12 GB\n- at the top: 1 file, 11 B"),
        "{said}"
    );
    assert!(
        std::fs::read(clone.join("a.png"))
            .unwrap()
            .starts_with(b"version")
    );
    // As it says to.
    t.git(&clone, &["lfs", "pull", "--include", "a.png"]);
    assert_eq!(std::fs::read(clone.join("a.png")).unwrap(), b"one picture");
}

/// Somebody works in the clone while its files come: what they made is theirs, and only there until they push it.
#[test]
fn what_an_agent_does_while_the_files_come_is_kept() {
    let t = session("meanwhile", true);
    let (bare, address) = kept(
        &t,
        &[
            ("a.png", b"one picture"),
            ("b.png", b"another"),
            ("c.png", b"a third"),
        ],
    );
    let clone = cloned(&t, &address);
    // Between the clone and the end of the pull: a new file and a deletion committed, and a change that isn't.
    std::fs::write(clone.join("new.png"), "first version").unwrap();
    t.git(&clone, &["add", "new.png"]);
    t.git(&clone, &["rm", "-q", "c.png"]);
    t.git(&clone, &["commit", "-qm", "new"]);
    std::fs::write(clone.join("b.png"), "changed").unwrap();
    assert_eq!(bring(&t, &clone), lfs::Came::All(11));
    assert_eq!(
        note(&clone),
        None,
        "nothing is missing that nobody took away"
    );
    assert_eq!(std::fs::read(clone.join("a.png")).unwrap(), b"one picture");
    assert_eq!(std::fs::read(clone.join("b.png")).unwrap(), b"changed");
    assert!(!clone.join("c.png").exists());
    // Their change is as they left it, and not staged.
    let changed = t.git(&clone, &["diff", "--name-status"]);
    assert_eq!(changed, "M\tb.png");
    assert_eq!(t.git(&clone, &["diff", "--cached", "--name-only"]), "");
    // Changed again before the push, so git-lfs can't make the first version from what's on disk.
    std::fs::write(clone.join("new.png"), "second version").unwrap();
    t.git(&clone, &["add", "new.png"]);
    t.git(&clone, &["commit", "-qm", "newer"]);
    t.git(&clone, &["push", "-q", "origin", "main"]);
    for (rev, holds) in [("HEAD~1", "first version"), ("HEAD", "second version")] {
        let held = t.git(&clone, &["cat-file", "-p", &format!("{rev}:new.png")]);
        let oid = &held.split("sha256:").nth(1).unwrap()[..64];
        let sent = bare
            .join("lfs/objects")
            .join(&oid[..2])
            .join(&oid[2..4])
            .join(oid);
        assert_eq!(std::fs::read(sent).unwrap(), holds.as_bytes());
    }
}

/// An agent's own git had the index as the files came. git-lfs couldn't tell it of them, and said nothing.
#[test]
fn files_that_came_while_git_was_busy_dont_show_as_changed() {
    let t = session("busy", true);
    let (_, address) = kept(&t, &[("a.png", b"one picture"), ("b.png", b"another")]);
    let clone = cloned(&t, &address);
    std::fs::write(clone.join("b.png"), "changed").unwrap();
    let lock = clone.join(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    let held = {
        let (clone, lock) = (clone.clone(), lock.clone());
        std::thread::spawn(move || {
            while std::fs::read(clone.join("a.png")).is_ok_and(|held| held != b"one picture") {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            // Past the end of the pull, which goes on without the index.
            std::thread::sleep(std::time::Duration::from_secs(3));
            std::fs::remove_file(lock).unwrap();
        })
    };
    assert_eq!(bring(&t, &clone), lfs::Came::All(11));
    held.join().unwrap();
    // Not `git diff`, which looks inside and leaves out what's the same.
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), " M b.png");
}

/// A session's sleep stops what works in its folder, a pull too. The next wake brings what's left.
#[cfg(unix)]
#[test]
fn a_pull_that_a_sleep_stops_goes_on_at_the_next_wake() {
    let t = session("asleep", true);
    let (_, address) = kept(&t, &[("a.png", b"one picture"), ("b.png", b"another")]);
    let clone = cloned(&t, &address);
    let coming = note(&clone);
    // git-lfs stopped alone, then git with it: what stands in for git-lfs is stopped as it begins to pull.
    let lfs = t.root.join("bin/git-lfs");
    let real = std::fs::read_to_string(&lfs).unwrap();
    let rest = real.strip_prefix("#!/bin/sh\n").unwrap();
    for stop in ["kill -TERM $$", "kill -TERM $PPID $$"] {
        std::fs::write(
            &lfs,
            format!("#!/bin/sh\n[ \"$1\" = pull ] && {stop}\n{rest}"),
        )
        .unwrap();
        let stopped = lfs::bring(&clone, &t.env, false, &|| true);
        assert!(stopped.is_err(), "{stop}: {stopped:?}");
        assert_eq!(note(&clone), coming, "{stop}");
    }
    std::fs::write(&lfs, real).unwrap();
    // It was writing a file in its place: whole in git-lfs's own copies, and only the start of it here.
    t.git(&clone, &["lfs", "fetch"]);
    std::fs::write(clone.join("a.png"), "one pic").unwrap();
    std::fs::write(clone.join("b.png"), "mine").unwrap();
    assert_eq!(bring(&t, &clone), lfs::Came::All(11));
    assert_eq!(std::fs::read(clone.join("a.png")).unwrap(), b"one picture");
    // What somebody changed isn't the start of anything, and stays.
    assert_eq!(std::fs::read(clone.join("b.png")).unwrap(), b"mine");
    assert_eq!(note(&clone), None);
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), " M b.png");
}
