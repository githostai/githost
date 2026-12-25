//! An agent's clone brought up to its repository's default branch before the agent begins or goes on in it
//! (githost#1080). Claude Code takes a repository's hooks, skills, servers and instructions from the clone, so without
//! this an agent that has one goes on by what they were when it last pulled.
//!
//! Nothing of the agent's is moved or lost for it. The clone only goes forward, and only where it's on the default
//! branch with no commits of its own, nothing changed in a file git keeps, no merge or rebase halfway, and no file in the
//! way of a new one, an ignored one included. Anything else leaves it as it is, with what's in the way said where that
//! costs the agent a change to what Claude Code reads. The default branch as the clone last saw it (`origin/main`) is
//! brought up to date either way, as a `git fetch` does.

use crate::clones::{git, git_within};
use std::path::Path;
use std::time::Duration;

type Res<T> = Result<T, String>;

/// What Claude Code reads from a clone.
const READ: [&str; 4] = [".claude", ".mcp.json", "CLAUDE.md", "AGENTS.md"];
/// Of the names of files somebody is told, at most this many.
const NAMED: usize = 3;

#[derive(Debug, PartialEq, Eq)]
pub enum Caught {
    /// It has all of the default branch, or lacks nothing Claude Code reads.
    Already,
    /// It went forward, from one commit to another.
    Up {
        branch: String,
        from: String,
        to: String,
    },
    /// It stays as it is because of `why`, and what the default branch changed in `files` isn't in it.
    Behind {
        branch: String,
        files: Vec<String>,
        why: String,
    },
}

/// Bring the clone at `work` up to date with its default branch at `url`, as `env`'s credentials may read it. The fetch
/// is given `within`; what follows is the clone's own files alone.
pub fn catch_up(work: &Path, url: &str, env: &[(String, String)], within: Duration) -> Res<Caught> {
    let git_dir = work.join(".git");
    if crate::clones::waiting(&git_dir) {
        return Err("its history hasn't come back from its saved files yet".into());
    }
    let one = |args: &[&str]| {
        git(&git_dir, args, &[], None).map(|b| String::from_utf8_lossy(&b).trim().to_string())
    };
    let theirs = one(&["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
        .map_err(|_| "it doesn't say which branch is the default".to_string())?;
    let branch = theirs
        .strip_prefix("refs/remotes/origin/")
        .ok_or("it doesn't say which branch is the default")?
        .to_string();
    let to_theirs = format!("+refs/heads/{branch}:{theirs}");
    git_within(
        &git_dir,
        &[
            "fetch",
            "-q",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            url,
            &to_theirs,
        ],
        env,
        within,
        1 << 20,
    )?;
    let holds = |old: &str, new: &str| one(&["merge-base", "--is-ancestor", old, new]).is_ok();
    if holds(&theirs, "HEAD") {
        return Ok(Caught::Already);
    }
    let short = |of: &str| one(&["rev-parse", "--short", of]);
    let from = short("HEAD")?;
    let why = match in_the_way(work, &branch, &theirs, env)? {
        None => match forward(work, &theirs, env) {
            Ok(()) => {
                crate::lfs::ready(work);
                let to = short("HEAD")?;
                return Ok(Caught::Up { branch, from, to });
            }
            Err(e) => e,
        },
        Some(why) => why,
    };
    let files = lacks(&git_dir, &theirs)?;
    if files.is_empty() {
        return Ok(Caught::Already);
    }
    Ok(Caught::Behind { branch, files, why })
}

/// What of the agent's keeps the clone where it is.
fn in_the_way(
    work: &Path,
    branch: &str,
    theirs: &str,
    env: &[(String, String)],
) -> Res<Option<String>> {
    let git_dir = work.join(".git");
    let on = git(&git_dir, &["symbolic-ref", "-q", "HEAD"], &[], None)
        .map(|b| String::from_utf8_lossy(&b).trim().to_string())
        .unwrap_or_default();
    if on != format!("refs/heads/{branch}") {
        return Ok(Some(match on.strip_prefix("refs/heads/") {
            Some(other) => format!("it's on another branch, {other}"),
            None => "it's on no branch".into(),
        }));
    }
    if crate::history::HALFWAY
        .iter()
        .any(|h| git_dir.join(h).exists())
    {
        return Ok(Some("a merge or rebase is halfway there".into()));
    }
    if git(
        &git_dir,
        &["merge-base", "--is-ancestor", "HEAD", theirs],
        &[],
        None,
    )
    .is_err()
    {
        return Ok(Some(format!(
            "it has commits on {branch} that githost doesn't"
        )));
    }
    // A filter is a program its settings name, and githost-runner runs none of those. Git LFS's it gives itself.
    let filters = git(
        &git_dir,
        &["config", "--name-only", "--get-regexp", r"^filter\."],
        &[],
        None,
    )
    .unwrap_or_default();
    if String::from_utf8_lossy(&filters)
        .lines()
        .any(|f| !f.starts_with("filter.lfs."))
    {
        return Ok(Some(
            "git there passes files through a program of its own".into(),
        ));
    }
    let status = [
        "status",
        "--porcelain",
        "--untracked-files=no",
        "--ignore-submodules=all",
    ];
    let changed = in_work(work, env, &status)?;
    Ok((!changed.is_empty()).then(|| "it has changes that aren't committed".into()))
}

/// Forward to `theirs`, or not at all: git looks for every file in the way before it writes one.
fn forward(work: &Path, theirs: &str, env: &[(String, String)]) -> Res<()> {
    in_work(
        work,
        env,
        &[
            "merge",
            "-q",
            "--ff-only",
            "--no-overwrite-ignore",
            "--no-verify-signatures",
            "--no-autostash",
            theirs,
        ],
    )
    .map(drop)
    .map_err(|e| format!("git wouldn't go on there ({e})"))
}

/// git in the working tree, which it needs for its files, with those of Git LFS as pointers.
fn in_work(work: &Path, env: &[(String, String)], args: &[&str]) -> Res<Vec<u8>> {
    let o = crate::lfs::git_in(work, env, args)
        .env("GIT_DIR", work.join(".git"))
        .env("GIT_WORK_TREE", work)
        .env(crate::lfs::POINTERS.0, crate::lfs::POINTERS.1)
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !o.status.success() {
        let said = String::from_utf8_lossy(&o.stderr);
        let said: Vec<&str> = said.split_whitespace().collect();
        return Err(said.join(" ").chars().take(200).collect());
    }
    Ok(o.stdout)
}

/// The files Claude Code reads that `theirs` changed since the clone's branch left it, and that aren't the same there.
fn lacks(git_dir: &Path, theirs: &str) -> Res<Vec<String>> {
    let named = |args: &[&str]| -> Res<std::collections::BTreeSet<String>> {
        let args: Vec<&str> = args.iter().chain(&["--"]).chain(&READ).copied().collect();
        Ok(String::from_utf8_lossy(&git(git_dir, &args, &[], None)?)
            .lines()
            .filter(|l| !l.is_empty())
            .map(String::from)
            .collect())
    };
    let since = format!("HEAD..{theirs}");
    let changed = named(&[
        "log",
        "--format=",
        "--name-only",
        "--no-ext-diff",
        "--no-textconv",
        &since,
    ])?;
    let differ = named(&["diff-tree", "-r", "--name-only", "HEAD", theirs])?;
    let mut files: Vec<String> = changed.intersection(&differ).cloned().collect();
    if files.len() > NAMED {
        let more = files.len() - NAMED;
        files.truncate(NAMED);
        files.push(format!("{more} more"));
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;

    fn run(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .args([
                "-c",
                "user.name=T",
                "-c",
                "user.email=t@t",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            o.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    struct Place {
        dir: crate::util::TestDir,
        url: String,
    }

    impl Place {
        /// A repository, and an agent's clone of it.
        fn new(name: &str) -> (Place, PathBuf) {
            let dir = crate::util::TestDir::new(name);
            let from = dir.join("from");
            fs::create_dir_all(&from).unwrap();
            run(&from, &["init", "-q"]);
            fs::write(from.join("a.txt"), "one\n").unwrap();
            fs::write(from.join(".gitignore"), "*.log\n").unwrap();
            run(&from, &["add", "-A"]);
            run(&from, &["commit", "-qm", "one"]);
            let url = from.display().to_string();
            run(&dir, &["clone", "-q", &url, "work"]);
            let work = dir.join("work");
            (Place { dir, url }, work)
        }

        fn push(&self, file: &str, holds: &str) -> String {
            let from = self.dir.join("from");
            let at = from.join(file);
            fs::create_dir_all(at.parent().unwrap()).unwrap();
            fs::write(at, holds).unwrap();
            run(&from, &["add", "-Af"]);
            run(&from, &["commit", "-qm", file]);
            run(&from, &["rev-parse", "HEAD"])
        }

        fn catch_up(&self, work: &Path) -> Caught {
            let env = [("GIT_ALLOW_PROTOCOL".to_string(), "file".to_string())];
            super::catch_up(work, &self.url, &env, Duration::from_secs(20)).unwrap()
        }
    }

    fn why(c: Caught) -> String {
        match c {
            Caught::Behind { branch, files, why } => {
                assert_eq!(
                    (branch.as_str(), files),
                    ("main", vec![".claude/settings.json".to_string()])
                );
                why
            }
            other => panic!("{other:?}"),
        }
    }

    const SETTINGS: &str = ".claude/settings.json";

    #[test]
    fn a_clone_with_nothing_in_the_way_goes_forward_and_keeps_loose_files() {
        let (p, work) = Place::new("catch-up");
        assert_eq!(p.catch_up(&work), Caught::Already);
        fs::write(work.join("notes.md"), "mine").unwrap();
        fs::write(work.join("run.log"), "mine").unwrap();
        let tip = p.push(SETTINGS, "{}");
        assert!(matches!(p.catch_up(&work), Caught::Up { .. }));
        assert_eq!(run(&work, &["rev-parse", "HEAD"]), tip);
        assert!(work.join(SETTINGS).exists());
        assert_eq!(fs::read_to_string(work.join("notes.md")).unwrap(), "mine");
        assert_eq!(fs::read_to_string(work.join("run.log")).unwrap(), "mine");
        assert_eq!(run(&work, &["status", "--porcelain"]), "?? notes.md");
    }

    #[test]
    fn work_of_the_agents_stays_as_it_was() {
        let (p, work) = Place::new("catch-up-work");
        let was = run(&work, &["rev-parse", "HEAD"]);
        let still = |work: &Path, head: &str| {
            assert_eq!(run(work, &["rev-parse", "HEAD"]), head);
            assert!(!work.join(SETTINGS).exists());
        };
        p.push(SETTINGS, "{}");

        fs::write(work.join("a.txt"), "changed\n").unwrap();
        assert!(why(p.catch_up(&work)).contains("aren't committed"));
        run(&work, &["add", "a.txt"]);
        assert!(why(p.catch_up(&work)).contains("aren't committed"));
        still(&work, &was);
        assert_eq!(fs::read_to_string(work.join("a.txt")).unwrap(), "changed\n");

        run(&work, &["commit", "-qm", "mine"]);
        let mine = run(&work, &["rev-parse", "HEAD"]);
        assert!(why(p.catch_up(&work)).contains("commits on main"));
        still(&work, &mine);

        run(&work, &["switch", "-qc", "feature", &was]);
        assert!(why(p.catch_up(&work)).contains("another branch, feature"));
        still(&work, &was);
        run(&work, &["checkout", "-q", "--detach"]);
        assert!(why(p.catch_up(&work)).contains("no branch"));
        still(&work, &was);
    }

    /// git takes an ignored file for one it may write over, unless it's told.
    #[test]
    fn a_file_git_doesnt_keep_isnt_written_over() {
        for file in ["notes.md", "run.log"] {
            let (p, work) = Place::new("catch-up-over");
            fs::write(work.join(file), "mine").unwrap();
            p.push(file, "theirs");
            p.push(SETTINGS, "{}");
            assert!(
                why(p.catch_up(&work)).contains("git wouldn't go on"),
                "{file}"
            );
            assert_eq!(fs::read_to_string(work.join(file)).unwrap(), "mine");
            assert!(!work.join(SETTINGS).exists());
        }
    }

    #[test]
    fn a_program_the_clone_names_never_runs() {
        let (p, work) = Place::new("catch-up-runs");
        let ran = p.dir.join("ran");
        let touch = format!("touch {}; cat", ran.display());
        run(&work, &["config", "filter.own.smudge", &touch]);
        run(&work, &["config", "filter.own.clean", &touch]);
        fs::write(work.join(".git/info/attributes"), "* filter=own\n").unwrap();
        let hook = work.join(".git/hooks/post-merge");
        fs::write(&hook, format!("#!/bin/sh\n{touch}\n")).unwrap();
        run(Path::new("/"), &["--version"]);
        p.push(SETTINGS, "{}");
        assert!(why(p.catch_up(&work)).contains("a program of its own"));
        assert!(!ran.exists());
    }

    #[test]
    fn only_what_claude_code_reads_is_said_and_not_the_agents_own_change_to_it() {
        let (p, work) = Place::new("catch-up-said");
        run(&work, &["switch", "-qc", "feature"]);
        p.push("a.txt", "two\n");
        assert_eq!(p.catch_up(&work), Caught::Already);
        fs::create_dir_all(work.join(".claude")).unwrap();
        fs::write(work.join(SETTINGS), "{\"mine\":1}").unwrap();
        run(&work, &["add", "-A"]);
        run(&work, &["commit", "-qm", "mine"]);
        assert_eq!(p.catch_up(&work), Caught::Already);
        p.push(SETTINGS, "{}");
        assert!(why(p.catch_up(&work)).contains("feature"));
    }

    #[test]
    fn a_clone_without_its_history_goes_forward_too() {
        let (p, _) = Place::new("catch-up-shallow");
        p.push("a.txt", "two\n");
        let url = format!("file://{}", p.url);
        run(&p.dir, &["clone", "-q", "--depth=1", &url, "short"]);
        let short = p.dir.join("short");
        let tip = p.push(SETTINGS, "{}");
        assert!(matches!(p.catch_up(&short), Caught::Up { .. }));
        assert_eq!(run(&short, &["rev-parse", "HEAD"]), tip);
    }
}
