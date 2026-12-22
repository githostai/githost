//! What a delete would take with a person's codespace (program#474): the work in each clone there that no remote has.
//! githost keeps it as the codespace goes to sleep (runner.rs `rest`), and a page asks for it afresh while it's awake
//! (`GET /unpushed` on the machine door).
//!
//! Somebody deletes on "nothing", so what couldn't be looked at is said, never left out: a clone that can't be read is
//! `unread`, one past the list is `more`, and a search that stopped before the end is `cut`.

use crate::changes::{Pending, pending};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long a look may take: the codespace is on its way to sleep, or somebody waits for a page.
pub const LOOK: Duration = Duration::from_secs(20);
/// Clones named, the codespace's own repository's first. The rest are counted.
const MAX_CLONES: usize = 20;
/// Folders below where the search starts, and folders opened in all.
const MAX_DEPTH: usize = 12;
const MAX_FOLDERS: usize = 60_000;
/// Characters of a path, a repository's name or a branch's.
const MAX_NAME: usize = 200;

/// Clones found, and whether the search ended before it had been everywhere.
struct Found {
    clones: Vec<PathBuf>,
    cut: bool,
}

/// Every clone under `root`, one inside another included, but none in `except`. No link is followed, and what a
/// package manager or a build puts somewhere (`node_modules`, `target`) isn't searched.
fn find(root: &Path, except: &[PathBuf], until: Instant, opened: &mut usize) -> Found {
    let mut found = Found {
        clones: vec![],
        cut: false,
    };
    let mut stack = vec![(root.to_path_buf(), 0)];
    while let Some((at, depth)) = stack.pop() {
        if *opened >= MAX_FOLDERS || Instant::now() >= until {
            found.cut = true;
            break;
        }
        *opened += 1;
        if std::fs::symlink_metadata(at.join(".git")).is_ok() {
            found.clones.push(at.clone());
        }
        // One it may not read could hold a clone.
        let Ok(entries) = std::fs::read_dir(&at) else {
            found.cut = true;
            continue;
        };
        for x in entries.flatten() {
            let name = x.file_name();
            if name == ".git"
                || name == "node_modules"
                || name == "target"
                || !x.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let path = x.path();
            if except.contains(&path) {
                continue;
            }
            if depth == MAX_DEPTH {
                found.cut = true;
            } else {
                stack.push((path, depth + 1));
            }
        }
    }
    found.clones.sort();
    found
}

fn cut_to(s: &str) -> String {
    s.chars().take(MAX_NAME).collect()
}

/// The look: `folders` are where work may be, each with what in it isn't looked at, `host` is githost's address and
/// `own` the codespace's own repository, `owner/name`. The clones in `saved` have their work on githost already, so they
/// aren't named; one inside them still is.
pub fn look(
    folders: &[(PathBuf, Vec<PathBuf>)],
    saved: &[PathBuf],
    host: &str,
    own: Option<&str>,
    at: i64,
    until: Instant,
) -> Value {
    let (mut unread, mut cut, mut opened) = (0, false, 0);
    let mut clones: Vec<(String, Pending)> = vec![];
    // Linked worktrees share their branches and stashes, which are counted once.
    let mut counted = HashSet::new();
    for (folder, except) in folders {
        let found = find(folder, except, until, &mut opened);
        cut |= found.cut;
        for dir in found.clones {
            if saved.contains(&dir) {
                continue;
            }
            if Instant::now() >= until {
                cut = true;
                break;
            }
            match pending(folder, &dir, host, &mut counted) {
                Ok(p) => clones.push((dir.to_string_lossy().into_owned(), p)),
                Err(_) => unread += 1,
            }
        }
    }
    let is_own = |p: &Pending| {
        own.zip(p.repository.as_deref())
            .is_some_and(|(o, r)| o.eq_ignore_ascii_case(r))
    };
    clones.retain(|(_, p)| is_own(p) || p.commits + p.files + p.stashes > 0);
    // Its own first, those with work before those without. Stable, so by path within each.
    clones.sort_by_key(|(_, p)| (!is_own(p), p.commits + p.files + p.stashes == 0));
    let more = clones.len().saturating_sub(MAX_CLONES);
    let clones: Vec<Value> = clones
        .iter()
        .take(MAX_CLONES)
        .map(|(path, p)| {
            json!({ "path": cut_to(path), "repository": p.repository.as_deref().map(cut_to), "own": is_own(p),
                    "branch": p.branch.as_deref().map(cut_to), "commits": p.commits, "behind": p.behind,
                    "files": p.files, "stashes": p.stashes, "unsure": p.unsure })
        })
        .collect();
    json!({ "at": at, "clones": clones, "more": more, "unread": unread, "cut": cut })
}

/// A look that took too long to answer: nothing is known.
pub fn not_looked(at: i64) -> Value {
    json!({ "at": at, "clones": [], "more": 0, "unread": 0, "cut": true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const HOST: &str = "https://githost.example";

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@x",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A clone with one commit that its remote has.
    fn clone(dir: &Path, repository: &str) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q"]);
        std::fs::write(dir.join("a"), "a\n").unwrap();
        git(dir, &["add", "a"]);
        git(dir, &["commit", "-qm", "one"]);
        git(
            dir,
            &[
                "remote",
                "add",
                "origin",
                &format!("{HOST}/{repository}.git"),
            ],
        );
        git(dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    }

    fn commit(dir: &Path, name: &str) {
        std::fs::write(dir.join(name), name).unwrap();
        git(dir, &["add", name]);
        git(dir, &["commit", "-qm", name]);
    }

    fn looked(d: &Path) -> Value {
        look(
            &[(d.to_path_buf(), vec![d.join("kept")])],
            &[],
            HOST,
            Some("acme/vault"),
            7,
            Instant::now() + LOOK,
        )
    }

    fn tmp(name: &str) -> crate::util::TestDir {
        crate::util::TestDir::new(&format!("left-{name}"))
    }

    #[test]
    fn pushed_and_clean_is_nothing_and_the_codespaces_own_is_still_named() {
        let d = tmp("clean");
        clone(&d.join("vault"), "Acme/Vault");
        clone(&d.join("notes"), "cal/notes");
        // Ended, its work pushed already.
        clone(&d.join("kept"), "cal/kept");
        commit(&d.join("kept"), "b");
        let own = json!({ "path": d.join("vault").to_string_lossy(), "repository": "Acme/Vault", "own": true,
            "branch": "main", "commits": 0, "behind": 0, "files": 0, "stashes": 0, "unsure": false });
        assert_eq!(
            looked(&d),
            json!({ "at": 7, "clones": [own], "more": 0, "unread": 0, "cut": false })
        );
    }

    #[test]
    fn every_branch_stash_and_changed_file_counts_and_so_does_a_clone_deep_or_inside_another() {
        let d = tmp("work");
        let vault = d.join("vault");
        clone(&vault, "acme/vault");
        // On a branch it isn't on now.
        git(&vault, &["switch", "-qc", "side"]);
        commit(&vault, "b");
        git(&vault, &["switch", "-q", "main"]);
        std::fs::write(vault.join("a"), "stash me\n").unwrap();
        git(&vault, &["stash", "-q"]);
        std::fs::write(vault.join("a"), "changed\n").unwrap();
        std::fs::write(vault.join("new"), "n").unwrap();
        std::fs::write(vault.join(".gitignore"), "ignored\n.gitignore\n").unwrap();
        std::fs::write(vault.join("ignored"), "i").unwrap();
        let deep = d.join("w/x/y/z/deep");
        clone(&deep, "cal/deep");
        commit(&deep, "b");
        let inside = vault.join("vendor/inside");
        clone(&inside, "cal/inside");
        commit(&inside, "b");
        let v = looked(&d);
        let said: Vec<_> = v["clones"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                (
                    c["repository"].as_str().unwrap(),
                    c["commits"].as_u64().unwrap(),
                    c["files"].as_u64().unwrap(),
                    c["stashes"].as_u64().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            said,
            [
                ("acme/vault", 1, 2, 1),
                ("cal/inside", 1, 0, 0),
                ("cal/deep", 1, 0, 0),
            ]
        );
    }

    #[test]
    fn a_change_back_to_the_default_branchs_words_is_still_a_change() {
        let d = tmp("back");
        let vault = d.join("vault");
        clone(&vault, "acme/vault");
        git(&vault, &["switch", "-qc", "side"]);
        std::fs::write(vault.join("a"), "side\n").unwrap();
        git(&vault, &["commit", "-qam", "side"]);
        git(&vault, &["update-ref", "refs/remotes/origin/side", "HEAD"]);
        std::fs::write(vault.join("a"), "a\n").unwrap();
        let c = &looked(&d)["clones"][0];
        assert_eq!((&c["commits"], &c["files"]), (&json!(0), &json!(1)));
    }

    #[test]
    fn a_worktrees_branches_are_counted_once_and_its_files_are_its_own() {
        let d = tmp("tree");
        let vault = d.join("vault");
        clone(&vault, "acme/vault");
        git(
            &vault,
            &["worktree", "add", "-q", "-b", "side", "../beside"],
        );
        commit(&d.join("beside"), "b");
        std::fs::write(d.join("beside/c"), "c").unwrap();
        let v = looked(&d);
        let sum = |k: &str| -> u64 {
            v["clones"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c[k].as_u64().unwrap())
                .sum()
        };
        assert_eq!((sum("commits"), sum("files")), (1, 1));
        assert_eq!(v["unread"], 0);
    }

    #[test]
    fn what_it_couldnt_look_at_is_said_and_never_nothing() {
        let d = tmp("unread");
        std::fs::create_dir_all(d.join("broken")).unwrap();
        std::fs::write(d.join("broken/.git"), "gitdir: /nowhere\n").unwrap();
        let v = looked(&d);
        assert_eq!((&v["unread"], &v["cut"]), (&json!(1), &json!(false)));
        let late = look(
            &[(d.to_path_buf(), vec![])],
            &[],
            HOST,
            None,
            7,
            Instant::now(),
        );
        assert_eq!(late, not_looked(7));
        for i in 0..MAX_CLONES + 3 {
            let c = d.join(format!("c{i}"));
            clone(&c, "cal/c");
            std::fs::write(c.join("new"), "n").unwrap();
        }
        let v = looked(&d);
        assert_eq!(v["clones"].as_array().unwrap().len(), MAX_CLONES);
        assert_eq!(v["more"], 3);
    }
}
