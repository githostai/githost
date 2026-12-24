//! Ended work too large for one push (githost#904): it goes in several, a save that stopped halfway goes on from there,
//! and a file no push can take is left out by name with all else saved.

#![cfg(unix)]

mod support;
use githostd::ended::{self, Ctx, Kept, Limits};
use githostd::parts::Sizes;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use support::{Fake, MOST_A_PUSH, git, tmp};

const BRANCH: &str = "ended/alice/20261223T100000Z";

/// `len` bytes that don't compress, the same for the same `seed`.
fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
    let mut out = Vec::with_capacity(len + 8);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.truncate(len);
    out
}

/// A clone, and the githost it's of.
struct Here {
    fake: Fake,
    name: &'static str,
    wd: PathBuf,
    repo: PathBuf,
}

impl Here {
    fn new(name: &'static str) -> Here {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let url = fake.repo(name);
        let wd = tmp(name);
        let repo = wd.join("work");
        let authed = url.replacen("http://", "http://alice:t1@", 1);
        git(&wd, &["clone", "-q", &authed, repo.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "origin", &url]);
        Here {
            fake,
            name,
            wd,
            repo,
        }
    }
    fn write(&self, at: &str, data: &[u8]) {
        let at = self.repo.join(at);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, data).unwrap();
    }
    fn commit(&self, words: &str) -> String {
        git(&self.repo, &["add", "-A"]);
        git(&self.repo, &["commit", "-qm", words]);
        git(&self.repo, &["rev-parse", "HEAD"])
    }
    fn save(&self, branch: &str, limits: Limits, bundle: bool) -> Kept {
        let ctx = Ctx {
            host: &self.fake.url,
            login: "alice",
            name: "Alice",
            email: "7+alice@noreply.githost.test",
            token: Some("t1"),
            branch,
            why: "Session s-alice-1 stopped by bob.",
            now: 1_765_000_000,
            limits,
            until: Instant::now() + Duration::from_secs(120),
            bundle,
            into: None,
            agents_own: false,
            taken: &std::sync::Mutex::default(),
            digests_until: Some(Instant::now() + Duration::from_secs(20)),
            apart: &[],
        };
        let http: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .into();
        ended::keep(&self.wd, &self.repo, &ctx, &http)
    }
    /// git, in githost's copy.
    fn there(&self, args: &[&str]) -> String {
        git(&self.fake.bare(self.name), args)
    }
    /// That `rev` there holds each of `files`, byte for byte, and that all it reaches is there and whole.
    fn holds(&self, rev: &str, files: &[(&str, &[u8])]) {
        for (at, data) in files {
            let copy = self.wd.join("compare");
            std::fs::write(&copy, data).unwrap();
            assert_eq!(
                self.there(&["rev-parse", &format!("{rev}:{at}")]),
                git(&self.wd, &["hash-object", copy.to_str().unwrap()]),
                "{at}"
            );
        }
        self.there(&["fsck", "--strict", "--no-dangling", "--connectivity-only"]);
    }
    fn is_in(&self, commit: &str, rev: &str) -> bool {
        self.there(&["rev-list", rev]).lines().any(|l| l == commit)
    }
}

impl Drop for Here {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.wd);
    }
}

/// The limits as they are, at a hundredth or so of the size.
fn small() -> Limits {
    Limits {
        file_bytes: 220_000,
        total_bytes: 10_000_000,
        files: 1_000,
        ignored: 40,
        sizes: Sizes {
            push: 200_000,
            object: 225_000,
        },
        past_unread: false,
    }
}

#[test]
fn more_than_githost_takes_in_one_push_is_saved_in_several() {
    let h = Here::new("over100");
    let files: Vec<Vec<u8>> = (1..=3).map(|n| noise(n, 35_000_000)).collect();
    h.write("data/one.bin", &files[0]);
    h.write("data/two.bin", &files[1]);
    let tip = h.commit("The first two");
    h.write("data/three.bin", &files[2]);
    let k = h.save(BRANCH, Limits::default(), false);
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.ref_name.as_deref(), Some(BRANCH));
    let sizes = h.fake.pushed(h.name);
    assert!(
        sizes.len() > 1 && sizes.iter().all(|n| *n <= MOST_A_PUSH),
        "{sizes:?}"
    );
    let sha = k.sha.unwrap();
    assert_eq!(h.there(&["rev-parse", BRANCH]), sha);
    h.holds(
        &sha,
        &[
            ("data/one.bin", &files[0]),
            ("data/two.bin", &files[1]),
            ("data/three.bin", &files[2]),
        ],
    );
    // The person's own commit, as they made it, is the commit's first parent.
    assert_eq!(h.there(&["rev-parse", &format!("{sha}^1")]), tip);
    assert!(
        h.there(&["log", "-1", "--format=%B", &sha])
            .contains("Sent in "),
    );
}

/// Commits on two branches, a stash, a deletion and changes not committed: about 1.4 MB, in parts of 200 KB.
fn a_lot(h: &Here) -> (String, String) {
    for n in 0..4 {
        h.write(&format!("deep/in/{n}.bin"), &noise(10 + n, 90_000));
    }
    std::fs::remove_file(h.repo.join("README.md")).unwrap();
    h.commit("Four files, and one gone");
    for n in 0..4 {
        h.write(&format!("deep/{n}.bin"), &noise(20 + n, 90_000));
    }
    let main = h.commit("Four more");
    git(&h.repo, &["checkout", "-qb", "side", "HEAD~1"]);
    h.write("side.bin", &noise(30, 150_000));
    let side = h.commit("On the side");
    git(&h.repo, &["checkout", "-q", "main"]);
    h.write("set-aside.bin", &noise(40, 150_000));
    git(&h.repo, &["add", "-A"]);
    git(&h.repo, &["stash", "-q"]);
    h.write("deep/0.bin", &noise(50, 150_000));
    (main, side)
}

#[test]
fn a_save_that_stops_halfway_says_so_and_the_next_goes_on_from_there() {
    let h = Here::new("halfway");
    let (main, side) = a_lot(&h);
    h.fake.takes(h.name, 2);
    let k = h.save(BRANCH, small(), false);
    assert_eq!(k.result, "failed", "{k:?}");
    assert_eq!(h.fake.pushed(h.name).len(), 2);
    // Why, and what's there already.
    assert!(k.notes[0].contains("no storage left"), "{k:?}");
    assert!(
        k.notes[0].contains(&format!("2 parts of it are at {BRANCH}")),
        "{k:?}"
    );
    // Whoever opens the branch finds the files that came, and that there's more to come.
    let part = h.there(&["rev-parse", BRANCH]);
    let words = h.there(&["log", "-1", "--format=%B", &part]);
    assert!(
        words.starts_with("Part 2 of what alice hadn't pushed"),
        "{words}"
    );
    assert!(words.contains("the rest hasn't arrived yet"), "{words}");
    h.holds(&part, &[("deep/in/0.bin", &noise(10, 90_000))]);

    // A later save, by a runner that knows only the clone, with work done since.
    h.fake.takes(h.name, usize::MAX);
    h.write("committed-later.bin", &noise(70, 150_000));
    git(&h.repo, &["add", "committed-later.bin"]);
    git(
        &h.repo,
        &[
            "commit",
            "-qm",
            "After the first try",
            "--",
            "committed-later.bin",
        ],
    );
    h.write("later.txt", b"after the first try\n");
    let k = h.save("ended/alice/20261223T110000Z", small(), true);
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.ref_name.as_deref(), Some(BRANCH));
    let sha = k.sha.unwrap();
    assert!(h.is_in(&part, &sha), "it started again");
    let again = h.fake.pushed(h.name);
    assert!(
        again.iter().sum::<usize>() < 1_450_000 && again.iter().all(|n| *n < 260_000),
        "{again:?}"
    );
    h.holds(
        &sha,
        &[
            ("deep/0.bin", &noise(50, 150_000)),
            ("deep/3.bin", &noise(23, 90_000)),
            ("later.txt", b"after the first try\n"),
        ],
    );
    for c in [&main, &side] {
        assert!(h.is_in(c, &sha), "{c}");
    }
    let stash = git(&h.repo, &["rev-parse", "stash@{0}"]);
    h.holds(&stash, &[("set-aside.bin", &noise(40, 150_000))]);
    assert!(
        !h.there(&["ls-tree", "-r", "--name-only", &sha])
            .contains("README.md")
    );
    assert_eq!(h.there(&["branch", "--list", "ended/*"]).lines().count(), 1);
    // Nothing of it is left in the clone for another save to go on from.
    assert!(!h.repo.join(".git/githost-saving.json").exists());
}

#[test]
fn a_save_whose_branch_was_deleted_or_whose_clone_changed_goes_whole_to_a_new_one() {
    let h = Here::new("anew");
    let (main, _) = a_lot(&h);
    h.fake.takes(h.name, 2);
    assert_eq!(h.save(BRANCH, small(), false).result, "failed");
    h.there(&["branch", "-D", BRANCH]);
    h.fake.takes(h.name, 3);
    let second = "ended/alice/20261223T110000Z";
    let k = h.save(second, small(), false);
    assert_eq!(k.result, "failed", "{k:?}");
    assert_eq!(h.there(&["branch", "--list", BRANCH]), "", "brought back");
    // Then the commits it was sending are gone from the clone.
    git(&h.repo, &["stash", "drop", "-q"]);
    git(&h.repo, &["checkout", "-q", "--orphan", "again"]);
    h.commit("All of it at once");
    git(&h.repo, &["branch", "-qD", "main", "side"]);
    h.fake.takes(h.name, usize::MAX);
    let third = "ended/alice/20261223T120000Z";
    let k = h.save(third, small(), false);
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.ref_name.as_deref(), Some(third));
    let sha = k.sha.unwrap();
    h.holds(&sha, &[("deep/3.bin", &noise(23, 90_000))]);
    assert!(!h.is_in(&main, &sha));
}

#[test]
fn a_save_a_rule_stops_says_which_and_makes_no_other_branch_at_the_next_try() {
    let h = Here::new("ruled");
    a_lot(&h);
    h.fake.rule(h.name);
    for branch in [BRANCH, "ended/alice/20261223T110000Z"] {
        let k = h.save(branch, small(), false);
        assert_eq!(k.result, "failed", "{k:?}");
        assert!(k.notes[0].contains("required_linear_history"), "{k:?}");
        assert!(k.notes[0].contains(&format!("at {BRANCH}")), "{k:?}");
    }
    assert_eq!(h.there(&["branch", "--list", "ended/*"]).lines().count(), 1);
}

#[test]
fn a_part_whose_answer_was_lost_is_gone_on_from_though_no_push_is_told_of_the_branch() {
    let h = Here::new("lost");
    h.fake.hide_saved(h.name);
    a_lot(&h);
    h.fake.takes(h.name, 2);
    assert_eq!(h.save(BRANCH, small(), false).result, "failed");
    // As the runner notes it when githost took the second part, and the connection went before it said so.
    let note = h.repo.join(".git/githost-saving.json");
    let mut noted: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&note).unwrap()).unwrap();
    let second = h.there(&["rev-parse", BRANCH]);
    noted["at"] = h.there(&["rev-parse", &format!("{second}^2")]).into();
    noted["sent"] = second.clone().into();
    std::fs::write(&note, noted.to_string()).unwrap();
    h.fake.takes(h.name, usize::MAX);
    let k = h.save("ended/alice/20261223T110000Z", small(), false);
    assert_eq!(k.ref_name.as_deref(), Some(BRANCH), "{k:?}");
    assert!(h.is_in(&second, &k.sha.unwrap()));
}

#[test]
fn a_keep_asked_again_makes_no_other_branch_of_what_it_saved() {
    let h = Here::new("again");
    h.fake.hide_saved(h.name);
    h.write("new.txt", b"new\n");
    let first = h.save(BRANCH, small(), false);
    assert_eq!(first.result, "kept", "{first:?}");
    h.fake.pushed(h.name);
    let again = h.save(BRANCH, small(), false);
    assert_eq!((again.ref_name, again.sha), (first.ref_name, first.sha));
    assert_eq!(h.fake.pushed(h.name).len(), 0);
    // What changed since is saved, beside the first, whose name is taken.
    h.write("new.txt", b"newer\n");
    let changed = h.save(BRANCH, small(), false);
    assert_eq!(changed.result, "kept", "{changed:?}");
    assert_eq!(
        changed.ref_name.as_deref(),
        Some(&*format!("{BRANCH}-work"))
    );
    h.holds(&changed.sha.unwrap(), &[("new.txt", b"newer\n")]);
}

#[test]
fn a_file_no_push_can_take_is_left_out_by_name_and_the_rest_is_saved() {
    let h = Here::new("toobig");
    h.write("kept.txt", b"one\n");
    let first = h.commit("Before it");
    h.write("model/weights.bin", &noise(1, 400_000));
    h.write("model/notes.txt", b"what they are\n");
    git(&h.repo, &["add", "-A"]);
    git(
        &h.repo,
        &["commit", "-qm", "Add the weights", "--author=Mona <m@test>"],
    );
    h.write("after.txt", b"two\n");
    let tip = h.commit("After it");
    let k = h.save(BRANCH, small(), false);
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(k.bundle.is_none());
    let note = k
        .notes
        .iter()
        .find(|n| ended::says_left_out(n))
        .unwrap_or_else(|| panic!("{k:?}"));
    assert!(note.contains("model/weights.bin (390.6 KiB)"), "{note}");
    let sha = k.sha.unwrap();
    h.holds(
        &sha,
        &[
            ("kept.txt", b"one\n"),
            ("model/notes.txt", b"what they are\n"),
            ("after.txt", b"two\n"),
        ],
    );
    assert!(
        !h.there(&["ls-tree", "-r", "--name-only", &sha])
            .contains("weights")
    );
    // Each commit is there, by whoever made it, with what it said; the one before it as it was.
    assert_eq!(
        h.there(&["log", "--format=%an: %s", &format!("{sha}~3..{sha}")]),
        "t: After it\nMona: Add the weights\nt: Before it"
    );
    assert!(h.is_in(&first, &sha) && !h.is_in(&tip, &sha));

    // Where the disk goes with the work, a bundle in the folder has all of it.
    let k = h.save("ended/alice/20261223T110000Z", small(), true);
    assert_eq!(k.result, "kept", "{k:?}");
    let bundle = h.wd.join(k.bundle.unwrap());
    let back = tmp("toobig-back");
    git(
        &back,
        &["clone", "-q", h.fake.bare(h.name).to_str().unwrap(), "x"],
    );
    let back = back.join("x");
    git(
        &back,
        &[
            "fetch",
            "-q",
            bundle.to_str().unwrap(),
            "refs/heads/*:refs/kept/*",
        ],
    );
    git(
        &back,
        &["cat-file", "-e", &format!("{tip}:model/weights.bin")],
    );
}

#[test]
fn a_file_as_it_was_committed_is_never_left_out_whatever_its_size() {
    let h = Here::new("asitwas");
    h.write("same.bin", &noise(1, 400_000));
    h.write("changed.bin", &noise(2, 400_000));
    h.commit("Two large ones");
    git(
        &h.repo,
        &[
            "push",
            "-q",
            h.fake.bare(h.name).to_str().unwrap(),
            "main:main",
        ],
    );
    let k = h.save(BRANCH, small(), false);
    assert_eq!((k.result, k.notes.len()), ("nothing", 1), "{k:?}");
    h.write("changed.bin", &noise(3, 400_000));
    h.write("small.txt", b"new\n");
    let k = h.save(BRANCH, small(), false);
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(
        k.notes
            .iter()
            .any(|n| n.contains("1 file(s) left out") && n.contains("changed.bin")),
        "{k:?}"
    );
    // The last committed one stands in for the one left out, so nothing looks deleted.
    let changes = h.there(&["diff", "--name-status", "main", &k.sha.unwrap()]);
    assert_eq!(changes, "A\tsmall.txt");
    assert_eq!(
        ended::left_out(&h.wd, &h.repo, small()).unwrap(),
        [Path::new("changed.bin")]
    );
}

#[test]
fn saving_doesnt_look_like_a_change_to_the_clone() {
    let h = Here::new("unchanged");
    h.write("new.txt", b"new\n");
    let first = h.save(BRANCH, small(), false);
    assert_eq!(first.result, "kept", "{first:?}");
    assert!(h.repo.join(".git/githost-saving.json").exists());
    let again = h.save(BRANCH, small(), false);
    assert!(first.holds.is_some());
    assert_eq!(first.holds, again.holds);
}
