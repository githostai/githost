//! The rest of a repository's history, joined to a clone that began with its newest commits alone (program#489).
//!
//! A person's codespace opens on its files in seconds that way, where a whole clone of a large repository takes
//! minutes, nearly all of them for history. The history then comes as a whole clone beside it, which githost streams
//! from the packs it stores, and `join` puts it in. An `--unshallow` would have githost build a pack instead.
//!
//! The person may be working in the clone meanwhile, with git too. So nothing of theirs is changed: only
//! remote-tracking branches and tags that aren't there yet are added, and `.git/shallow` goes, under git's own lock,
//! once every commit it names has its parents.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

use crate::clones::git;
use crate::devcontainer::Res;

/// How long git's own lock on `.git/shallow` is waited for: a fetch in the person's terminal may hold it.
const LOCKED: Duration = Duration::from_secs(60);
/// A lock this old was left by something that's gone: git holds it only while it writes one small file.
const STALE: Duration = Duration::from_secs(600);

/// What a first clone fetches after its newest commits: every branch, as a whole clone would. A depth narrows it
/// to the one it was made on.
pub const EVERY_BRANCH: &str = "+refs/heads/*:refs/remotes/origin/*";

/// How `whole` is cloned: git unpacks a download of fewer than a hundred objects into a file each, and `join` takes packs.
pub const IN_PACKS: [&str; 2] = ["-c", "fetch.unpackLimit=1"];

/// Put the history in `whole`, a bare clone of the same repository on the same disk, into the clone at `work`. True once
/// `work` has it all; false when its branch was rewritten in between, so what it was made on isn't in `whole`.
pub fn join(work: &Path, whole: &Path) -> Res<bool> {
    let git_dir = work.join(".git");
    let refs = refs_of(whole)?;
    take_packs(&whole.join("objects/pack"), &git_dir.join("objects/pack"))?;
    // Once more if its person's own fetch made one of them in between, which refuses them all.
    add_refs(&git_dir, &refs).or_else(|_| add_refs(&git_dir, &refs))?;
    name_default(&git_dir, whole);
    let done = let_go(&git_dir)?;
    let _ = fs::remove_dir_all(whole);
    Ok(done)
}

/// Each pack, its index last: git finds a pack by its index, so it never sees one without the other.
fn take_packs(from: &Path, to: &Path) -> Res<()> {
    let said = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    fs::create_dir_all(to).map_err(|e| said(to, e))?;
    let mut files: Vec<_> = fs::read_dir(from)
        .map_err(|e| said(from, e))?
        .flatten()
        .map(|e| e.path())
        .collect();
    files.sort_by_key(|p| p.extension().is_some_and(|x| x == "idx"));
    for p in files {
        let Some(name) = p.file_name() else { continue };
        fs::rename(&p, to.join(name)).map_err(|e| said(&p, e))?;
    }
    Ok(())
}

fn lines(b: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(b)
        .lines()
        .map(String::from)
        .collect()
}

/// The branches and tags of the bare clone at `whole`, by the names they have in an ordinary one, each with its id.
fn refs_of(whole: &Path) -> Res<Vec<(String, String)>> {
    let said = git(
        whole,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/heads",
            "refs/tags",
        ],
        &[],
        None,
    )?;
    Ok(lines(&said)
        .iter()
        .filter_map(|l| l.split_once(' '))
        .map(|(id, name)| {
            let to = name.strip_prefix("refs/heads/").map_or_else(
                || name.to_string(),
                |branch| format!("refs/remotes/origin/{branch}"),
            );
            (to, id.to_string())
        })
        .collect())
}

/// Those of `refs` that `git_dir` doesn't have. One it has stays: its person may have fetched since.
fn add_refs(git_dir: &Path, refs: &[(String, String)]) -> Res<()> {
    let said = git(git_dir, &["for-each-ref", "--format=%(refname)"], &[], None)?;
    let has: BTreeSet<String> = lines(&said).into_iter().collect();
    let add: String = refs
        .iter()
        .filter(|(name, _)| !has.contains(name))
        .map(|(name, id)| format!("create {name} {id}\n"))
        .collect();
    if !add.is_empty() {
        git(
            git_dir,
            &["update-ref", "--stdin"],
            &[],
            Some(add.as_bytes()),
        )?;
        // One file for them all, as a whole clone has: a repository may have thousands.
        let _ = git(git_dir, &["pack-refs", "--all"], &[], None);
    }
    Ok(())
}

/// Which branch is the default, where the clone wasn't told, as one of another branch isn't: what changed is said since it.
fn name_default(git_dir: &Path, whole: &Path) {
    let name = "refs/remotes/origin/HEAD";
    if git(git_dir, &["symbolic-ref", "-q", name], &[], None).is_ok() {
        return;
    }
    if let Ok(head) = fs::read_to_string(whole.join("HEAD"))
        && let Some(branch) = head.trim().strip_prefix("ref: refs/heads/")
    {
        let to = format!("refs/remotes/origin/{branch}");
        let _ = git(git_dir, &["symbolic-ref", name, &to], &[], None);
    }
}

/// Whether the clone has all its history though it was made without it, as a wake brings it: from here on git goes by
/// all of it.
pub fn is_whole(git_dir: &Path) -> bool {
    let_go(git_dir).unwrap_or(false)
}

/// Take `.git/shallow` away, if every commit it names has its parents now. git's own lock is held meanwhile, since a
/// fetch rewrites the same file.
fn let_go(git_dir: &Path) -> Res<bool> {
    let shallow = git_dir.join("shallow");
    let lock = git_dir.join("shallow.lock");
    let since = Instant::now();
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock)
        {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let old = fs::metadata(&lock)
                    .and_then(|m| m.modified())
                    .is_ok_and(|at| {
                        SystemTime::now().duration_since(at).unwrap_or_default() > STALE
                    });
                if old {
                    let _ = fs::remove_file(&lock);
                } else if since.elapsed() > LOCKED {
                    return Err(format!("{} is held by another git command", lock.display()));
                } else {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
            Err(e) => return Err(format!("{}: {e}", lock.display())),
        }
    }
    let done = has_parents(git_dir, &shallow).and_then(|whole| {
        if whole {
            match fs::remove_file(&shallow) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(format!("{}: {e}", shallow.display()));
                }
                _ => {}
            }
        }
        Ok(whole)
    });
    let _ = fs::remove_file(&lock);
    done
}

/// Whether the clone holds every parent of the commits in its `shallow` file, as the commits themselves name them.
fn has_parents(git_dir: &Path, shallow: &Path) -> Res<bool> {
    let Ok(text) = fs::read_to_string(shallow) else {
        return Ok(true);
    };
    let mut parents = String::new();
    for id in text.lines() {
        for l in lines(&git(git_dir, &["cat-file", "commit", id], &[], None)?)
            .iter()
            .take_while(|l| !l.is_empty())
        {
            if let Some(p) = l.strip_prefix("parent ") {
                parents.push_str(p);
                parents.push('\n');
            }
        }
    }
    if parents.is_empty() {
        return Ok(true);
    }
    let said = git(
        git_dir,
        &["cat-file", "--batch-check"],
        &[],
        Some(parents.as_bytes()),
    )?;
    Ok(lines(&said).iter().all(|l| !l.ends_with(" missing")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn is_cut_short(work: &Path) -> bool {
        work.join(".git/shallow").is_file()
    }

    fn run(at: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(["-c", "protocol.file.allow=always"])
            .arg("-C")
            .arg(at)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A repository with three commits on `main`, a tag, and a branch; a clone of `branch`'s newest commit.
    fn begun(name: &str, branch: &str) -> (PathBuf, PathBuf, PathBuf) {
        let t =
            std::env::temp_dir().join(format!("githostd-history-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let (seed, origin) = (t.join("seed"), t.join("origin.git"));
        fs::create_dir_all(&seed).unwrap();
        run(&seed, &["init", "-q", "-b", "main"]);
        for n in ["one", "two", "three"] {
            fs::write(seed.join("a.txt"), n).unwrap();
            run(&seed, &["add", "."]);
            run(&seed, &["commit", "-qm", n]);
        }
        run(&seed, &["tag", "v1", "HEAD~1"]);
        run(&seed, &["checkout", "-qb", "fix", "HEAD~1"]);
        fs::write(seed.join("b.txt"), "b").unwrap();
        run(&seed, &["add", "."]);
        run(&seed, &["commit", "-qm", "fix"]);
        run(&seed, &["checkout", "-q", "main"]);
        run(&t, &["clone", "-q", "--bare", "seed", "origin.git"]);
        let work = t.join("work");
        let url = format!("file://{}", origin.display());
        let on = format!("--branch={branch}");
        run(&t, &["clone", "-q", "--depth=1", &on, &url, "work"]);
        run(&work, &["config", "remote.origin.fetch", EVERY_BRANCH]);
        assert!(is_cut_short(&work));
        (t, origin, work)
    }

    fn whole(t: &Path, origin: &Path) -> PathBuf {
        let url = format!("file://{}", origin.display());
        run(t, &["clone", "-q", "--bare", &url, "whole.git"]);
        t.join("whole.git")
    }

    #[test]
    fn history_joins_a_clone_its_person_is_working_in() {
        let (t, origin, work) = begun("working", "main");
        fs::write(work.join("a.txt"), "mine").unwrap();
        run(&work, &["commit", "-qam", "mine"]);
        fs::write(work.join("a.txt"), "not committed").unwrap();
        // Pushed too, before the history is there.
        run(&work, &["push", "-q", "origin", "HEAD:mine"]);
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w), Ok(true));
        assert!(!is_cut_short(&work));
        assert_eq!(run(&work, &["log", "--format=%s"]), "mine\nthree\ntwo\none");
        assert_eq!(
            fs::read_to_string(work.join("a.txt")).unwrap(),
            "not committed"
        );
        assert_eq!(
            run(&work, &["rev-parse", "v1"]),
            run(&origin, &["rev-parse", "v1"])
        );
        assert_eq!(
            run(&work, &["log", "-1", "--format=%s", "origin/fix"]),
            "fix"
        );
        // The merge that a clone cut short has no base for.
        run(&work, &["checkout", "-q", "a.txt"]);
        run(&work, &["merge", "-q", "-m", "merged", "origin/fix"]);
        run(&work, &["fsck", "--connectivity-only"]);
        assert!(!w.exists() && !work.join(".git/shallow.lock").exists());
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn what_its_person_fetched_meanwhile_stays_and_the_default_branch_is_told() {
        let (t, origin, work) = begun("fetched", "fix");
        let w = whole(&t, &origin);
        // Somebody pushes after the whole clone was made, and the person fetches it.
        let seed = t.join("seed");
        fs::write(seed.join("a.txt"), "four").unwrap();
        run(&seed, &["commit", "-qam", "four"]);
        run(&seed, &["push", "-q", origin.to_str().unwrap(), "main"]);
        run(&work, &["fetch", "-q", "--depth=1", "origin"]);
        assert_eq!(join(&work, &w), Ok(true));
        assert_eq!(
            run(&work, &["log", "--format=%s", "origin/main"]),
            "four\nthree\ntwo\none"
        );
        assert_eq!(
            run(&work, &["rev-parse", "--abbrev-ref", "origin/HEAD"]),
            "origin/main"
        );
        run(&work, &["fsck", "--connectivity-only"]);
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn a_branch_rewritten_in_between_leaves_the_clone_cut_short_and_says_so() {
        let (t, origin, work) = begun("rewritten", "main");
        let seed = t.join("seed");
        run(&seed, &["checkout", "-q", "--orphan", "new"]);
        run(&seed, &["commit", "-qm", "all new"]);
        for old in ["main", "fix"] {
            run(
                &seed,
                &[
                    "push",
                    "-qf",
                    origin.to_str().unwrap(),
                    &format!("new:{old}"),
                ],
            );
        }
        run(&origin, &["tag", "-d", "v1"]);
        run(&origin, &["gc", "-q", "--prune=now"]);
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w), Ok(false));
        assert!(is_cut_short(&work));
        run(&work, &["fsck", "--connectivity-only"]);
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn it_waits_for_a_fetch_of_the_persons() {
        let (t, origin, work) = begun("locked", "main");
        let w = whole(&t, &origin);
        let lock = work.join(".git/shallow.lock");
        fs::write(&lock, "").unwrap();
        let held = lock.clone();
        let freed = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            fs::remove_file(held).unwrap();
        });
        assert_eq!(join(&work, &w), Ok(true));
        freed.join().unwrap();
        assert!(!is_cut_short(&work) && !lock.exists());
        fs::remove_dir_all(&t).unwrap();
    }

    // A codespace's: none is on Windows.
    #[cfg(unix)]
    #[test]
    fn one_stopped_once_its_packs_were_in_is_finished_by_the_next() {
        let (t, origin, work) = begun("stopped", "main");
        let w = whole(&t, &origin);
        take_packs(&w.join("objects/pack"), &work.join(".git/objects/pack")).unwrap();
        assert!(is_cut_short(&work));
        fs::remove_dir_all(&w).unwrap();
        // The same packs come again, over the ones that are there.
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w), Ok(true));
        assert!(!is_cut_short(&work));
        assert_eq!(run(&work, &["log", "--format=%s"]), "three\ntwo\none");
        run(&work, &["fsck", "--full"]);
        fs::remove_dir_all(&t).unwrap();
    }
}
