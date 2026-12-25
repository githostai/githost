//! Ended work: an agent's unpushed commits, branches and worktree reach githost on one
//! `ended/<agent>/<time>` branch, and nothing the agent planted in its clone runs.
#![allow(clippy::disallowed_methods)]
// sys::command is for the programs githostd starts.

// These drive githostd with stand-ins for Claude Code and its tools written as shell scripts, and
// signal it as Unix does: on Windows, tests/claude.rs runs it with the real Claude Code instead.
#![cfg(unix)]

mod support;
use githostd::ended::{self, Ctx, Limits};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use support::{Fake, git, tmp};

fn clone(fake: &Fake, url: &str, into: &Path, login: &str, token: &str) -> PathBuf {
    let authed = url.replacen("http://", &format!("http://{login}:{token}@"), 1);
    let dir = into.join("work");
    git(into, &["clone", "-q", &authed, dir.to_str().unwrap()]);
    git(&dir, &["remote", "set-url", "origin", url]);
    let _ = fake;
    dir
}

fn ctx<'a>(fake: &'a Fake, token: &'a str, branch: &'a str) -> Ctx<'a> {
    Ctx {
        host: &fake.url,
        login: "alice",
        name: "Alice",
        email: "7+alice@noreply.githost.test",
        token: Some(token),
        branch,
        why: "Session s-alice-1 stopped by bob.",
        now: 1_765_000_000,
        limits: Limits::default(),
        until: Instant::now() + Duration::from_secs(60),
        bundle: true,
        into: None,
        agents_own: false,
        taken: Box::leak(Box::default()),
        digests_until: Some(Instant::now() + Duration::from_secs(20)),
        apart: &[],
    }
}

/// Root made it for itself, say: nobody can read it but by changing it, and it kept the rest from being saved
/// (githost#985).
#[cfg(unix)]
#[test]
fn a_file_that_cant_be_read_is_named_and_the_rest_is_saved() {
    use std::os::unix::fs::PermissionsExt;
    for agents_own in [false, true] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let wd = tmp("wd");
        let url = fake.repo("r1");
        let repo = clone(&fake, &url, &wd, "alice", "t1");
        std::fs::create_dir_all(repo.join("inner")).unwrap();
        for f in ["plan.md", "inner/a.md", "inner/b.md"] {
            std::fs::write(repo.join(f), "as committed").unwrap();
        }
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "three"]);
        std::fs::write(repo.join("plan.md"), "changed since").unwrap();
        std::fs::write(repo.join("inner/a.md"), "changed since").unwrap();
        std::fs::write(repo.join("key.pem"), "somebody's").unwrap();
        std::fs::write(repo.join("rest.md"), "the rest").unwrap();
        // Round to itself: there's no file at the end of it, now or later.
        std::os::unix::fs::symlink("round", repo.join("round")).unwrap();
        let shut = ["plan.md", "key.pem", "inner"].map(|f| repo.join(f));
        let mode = |to: u32| {
            for f in &shut {
                std::fs::set_permissions(f, std::fs::Permissions::from_mode(to)).unwrap();
            }
        };
        mode(0o0);
        if std::fs::File::open(repo.join("key.pem")).is_ok() {
            // Root reads it whatever its mode.
            return;
        }
        let branch = "ended/alice/20261223T000001Z";
        let k = ended::keep(
            &wd,
            &repo,
            &Ctx {
                agents_own,
                ..ctx(&fake, "t1", branch)
            },
            &http(),
        );
        let found = ended::left_out(&wd, &repo, Limits::default());
        mode(0o700);
        assert_eq!(k.result, "kept", "{k:?}");
        assert_eq!(k.left_out, ["inner", "key.pem", "plan.md"], "{k:?}");
        let goes = if agents_own {
            ", and go with the machine"
        } else {
            ""
        };
        let said = format!(
            "3 file(s) left out, or folder(s), as they couldn't be read{goes}: inner, key.pem, plan.md"
        );
        assert!(k.notes.contains(&said), "{k:?}");
        assert_eq!(ended::unread_in(k.notes.iter().map(String::as_str)), 3);
        // They can't be downloaded either.
        assert_eq!(found.unwrap(), Vec::<PathBuf>::new());
        let show = |f: &str| git(&fake.bare("r1"), &["show", &format!("{branch}:{f}")]);
        assert_eq!(show("rest.md"), "the rest");
        // Nobody deleted these.
        for f in ["plan.md", "inner/a.md", "inner/b.md"] {
            assert_eq!(show(f), "as committed", "{f}");
        }
        let _ = std::fs::remove_dir_all(&wd);
    }
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(true)
        .build()
        .into()
}

#[test]
fn clean_clone_keeps_nothing() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r1");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http(),
    );
    assert_eq!(k.result, "nothing", "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn unpushed_commits_branches_and_worktree_are_kept() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r2");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    // A commit on main githost doesn't have.
    std::fs::write(
        repo.join("src/lib.rs"),
        "fn main() { println!(\"one\"); }\n",
    )
    .unwrap();
    git(&repo, &["commit", "-qam", "one"]);
    let main_tip = git(&repo, &["rev-parse", "HEAD"]);
    // Another branch with its own commit.
    git(&repo, &["checkout", "-qb", "feature"]);
    std::fs::write(repo.join("feature.txt"), "feature\n").unwrap();
    git(&repo, &["add", "feature.txt"]);
    git(&repo, &["commit", "-qm", "feature"]);
    let feature_tip = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["checkout", "-q", "main"]);
    // Uncommitted: a modification, an untracked file, an ignored file, a deletion, a symlink, an executable.
    std::fs::write(repo.join("README.md"), "hello, changed\n").unwrap();
    std::fs::write(repo.join("notes.md"), "untracked notes\n").unwrap();
    std::fs::create_dir_all(repo.join("build")).unwrap();
    std::fs::write(repo.join("build/out.bin"), "ignored").unwrap();
    std::fs::write(repo.join("debug.log"), "ignored").unwrap();
    std::fs::remove_file(repo.join(".gitignore")).unwrap();
    std::fs::write(repo.join(".gitignore"), "build/\n*.log\n").unwrap();
    std::fs::remove_file(repo.join("src/lib.rs")).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", repo.join("link")).unwrap();
    std::fs::write(repo.join("run.sh"), "#!/bin/sh\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(repo.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();

    let branch = "ended/alice/20261213T231512Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    // Its digest is of files no save has, such as `.env`, so no answer carries it.
    let held = k.holds.clone().unwrap();
    assert!(!serde_json::to_string(&k).unwrap().contains(&held));
    let bare = fake.bare("r2");
    let sha = git(&bare, &["rev-parse", &format!("refs/heads/{branch}")]);
    assert_eq!(Some(sha.clone()), k.sha);
    let parents = git(&bare, &["log", "-1", "--format=%P", &sha]);
    assert_eq!(parents, format!("{main_tip} {feature_tip}"));
    let files = git(&bare, &["ls-tree", "-r", "--name-only", &sha]);
    let files: Vec<&str> = files.lines().collect();
    assert_eq!(
        files,
        vec![".gitignore", "README.md", "link", "notes.md", "run.sh"],
        "tree: {files:?}"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:README.md")]),
        "hello, changed"
    );
    assert_eq!(git(&bare, &["show", &format!("{sha}:link")]), "/etc/passwd");
    let modes = git(&bare, &["ls-tree", &sha]);
    assert!(
        modes
            .lines()
            .any(|l| l.starts_with("120000") && l.ends_with("\tlink")),
        "{modes}"
    );
    assert!(
        modes
            .lines()
            .any(|l| l.starts_with("100755") && l.ends_with("\trun.sh")),
        "{modes}"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{feature_tip}:feature.txt")]),
        "feature"
    );
    git(&bare, &["fsck", "--strict", "--no-dangling"]);
    let msg = git(&bare, &["log", "-1", "--format=%B", &sha]);
    assert!(
        msg.contains("Unpushed: feature") && msg.contains("stopped by bob"),
        "{msg}"
    );
    // Ended branches are create-only: a second end gets its own time, and nothing is lost.
    let _ = std::fs::remove_dir_all(&wd);
}

/// Linux takes any bytes for a name; macOS refuses these (githost#876).
#[cfg(target_os = "linux")]
#[test]
fn files_whose_names_arent_utf8_are_kept_as_they_are() {
    use std::os::unix::ffi::OsStrExt;
    let named = |b: &'static [u8]| Path::new(std::ffi::OsStr::from_bytes(b));
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-names");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join(named(b"plan-\xe9.txt")), "tracked\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "a name in Latin-1"]);
    git(
        &repo,
        &[
            "push",
            "-q",
            &url.replacen("http://", "http://alice:t1@", 1),
            "HEAD:main",
        ],
    );
    git(
        &repo,
        &[
            "fetch",
            "-q",
            &url.replacen("http://", "http://alice:t1@", 1),
            "main:refs/remotes/origin/main",
        ],
    );
    // One changed since, and a folder and file never added.
    std::fs::write(repo.join(named(b"plan-\xe9.txt")), "changed\n").unwrap();
    std::fs::create_dir_all(repo.join(named(b"caf\xe9"))).unwrap();
    std::fs::write(repo.join(named(b"caf\xe9/r\xe9sum\xe9")), "new\n").unwrap();
    let branch = "ended/alice/20261213T000000Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let files = git(
        &fake.bare("r-names"),
        &[
            "ls-tree",
            "-r",
            "--name-only",
            &format!("refs/heads/{branch}"),
        ],
    );
    assert!(files.contains(r#""plan-\351.txt""#), "{files}");
    assert!(files.contains(r#""caf\351/r\351sum\351""#), "{files}");
    // And what's in them: the changed one, and the new one.
    let blobs = git(
        &fake.bare("r-names"),
        &["ls-tree", "-r", &format!("refs/heads/{branch}")],
    );
    let of = |name: &str| {
        let line = blobs.lines().find(|l| l.contains(name)).unwrap();
        let id = line.split_whitespace().nth(2).unwrap();
        git(&fake.bare("r-names"), &["cat-file", "blob", id])
    };
    assert_eq!(of("plan-"), "changed");
    assert_eq!(of("sum"), "new");
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn a_folder_that_cant_be_read_is_said_to_be_left_out() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-closed");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let closed = repo.join("closed");
    std::fs::create_dir_all(&closed).unwrap();
    std::fs::write(closed.join("plan"), "a week of it").unwrap();
    std::fs::write(repo.join("open.txt"), "x").unwrap();
    let mode = |m| std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0);
    if std::fs::read_dir(&closed).is_ok() {
        // Root reads it whatever its mode.
        return;
    }
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http(),
    );
    mode(0o755);
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(k.notes.iter().any(|n| ended::says_left_out(n)), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn a_refused_push_keeps_just_the_unpushed_work_as_a_bundle_in_the_folder() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r413");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let pushed = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::write(repo.join("README.md"), "committed\n").unwrap();
    git(&repo, &["commit", "-qam", "committed"]);
    let tip = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::write(repo.join("notes.md"), "not committed\n").unwrap();
    std::fs::write(repo.join(".git/info/exclude"), "secrets/\nbuild/\n").unwrap();
    for ignored in ["secrets", "build"] {
        std::fs::create_dir(repo.join(ignored)).unwrap();
        std::fs::write(repo.join(ignored).join("a"), "a").unwrap();
    }
    fake.refuse_pushes("r413");

    let branch = "ended/alice/20261216T232453Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "failed", "{k:?}");
    assert_eq!(
        k.bundle.as_deref(),
        Some(".githost-kept/20261216T232453Z-work.bundle"),
        "{k:?}"
    );
    let file = wd.join(k.bundle.as_deref().unwrap());
    assert_eq!(
        Some(std::fs::metadata(&file).unwrap().len()),
        k.bundle_bytes
    );
    // Why it wasn't kept comes first, then where it was kept instead.
    assert!(k.notes[0].contains("413"), "{k:?}");
    assert!(k.notes[1].starts_with("kept instead"), "{k:?}");
    // The note's command, pasted as it's written and run in the clone, takes the work back.
    let said = k
        .notes
        .iter()
        .find_map(|n| {
            let (_, rest) = n.split_once('`')?;
            let (cmd, after) = rest.split_once('`')?;
            after.contains("in this clone").then(|| cmd.to_string())
        })
        .unwrap_or_else(|| panic!("no command in the notes: {k:?}"));
    assert_eq!(
        said,
        format!("git fetch ../.githost-kept/20261216T232453Z-work.bundle refs/heads/{branch}")
    );
    let pasted = std::process::Command::new("sh")
        .current_dir(&repo)
        .args(["-c", &format!("{said} -q")])
        .output()
        .unwrap();
    assert!(pasted.status.success(), "{pasted:?}");
    assert_eq!(git(&repo, &["log", "-1", "--format=%P", "FETCH_HEAD"]), tip);
    // Not on githost; nothing half-written beside the bundle.
    let bare = fake.bare("r413");
    assert_eq!(git(&bare, &["branch", "--list", "ended/*"]), "");
    let mut names: Vec<String> = std::fs::read_dir(wd.join(".githost-kept"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec!["20261216T232453Z-work.bundle", "20261216T232453Z-work.json"]
    );
    let beside: ended::Beside =
        serde_json::from_slice(&std::fs::read(ended::beside(&file)).unwrap()).unwrap();
    assert_eq!(
        beside,
        ended::Beside {
            large: Vec::new(),
            changed: vec!["README.md".into(), "notes.md".into()],
            ignored: vec!["secrets/".into()],
            keyed: false,
        },
        "what a build makes again isn't named"
    );
    // Just the unpushed work: it needs what githost has, and a clone of githost's takes it back.
    let f = file.to_str().unwrap();
    let heads = git(&repo, &["bundle", "list-heads", f]);
    assert!(heads.ends_with(&format!(" refs/heads/{branch}")), "{heads}");
    let other = tmp("other");
    git(&other, &["init", "-q", "--bare", "x.git"]);
    let other = other.join("x.git");
    let lacking = std::process::Command::new("git")
        .current_dir(&other)
        .args(["bundle", "verify", f])
        .output()
        .unwrap();
    assert!(!lacking.status.success(), "a bundle of all history");
    let fresh = tmp("fresh");
    let fresh = clone(&fake, &url, &fresh, "alice", "t1");
    assert_eq!(git(&fresh, &["rev-parse", "HEAD"]), pushed);
    git(
        &fresh,
        &[
            "fetch",
            "-q",
            f,
            &format!("refs/heads/{branch}:refs/heads/kept"),
        ],
    );
    assert_eq!(git(&fresh, &["log", "-1", "--format=%P", "kept"]), tip);
    assert_eq!(git(&fresh, &["show", "kept:notes.md"]), "not committed");
    assert_eq!(git(&fresh, &["show", "kept~1:README.md"]), "committed");
    git(&fresh, &["fsck", "--strict", "--no-dangling"]);
    let _ = std::fs::remove_dir_all(&wd);
}

/// Push protection's refusal is written down as that beside the bundle, for the agent's next first words, and
/// never what it found (githost#902).
#[test]
fn a_save_refused_for_a_key_says_so_beside_its_bundle_and_never_the_key() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-keyed");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let key = format!("sk_live_{}", "aB3dE5fG7hJ9kLmNpQrStUvW");
    std::fs::write(repo.join("loose.txt"), &key).unwrap();
    fake.find_a_key("r-keyed");
    let branch = "ended/alice/20261225T144948Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "failed", "{k:?}");
    let bundle = k.bundle.clone().unwrap_or_else(|| panic!("{k:?}"));
    assert!(ended::keyed(&wd, &bundle), "{k:?}");
    let beside = std::fs::read_to_string(ended::beside(&wd.join(&bundle))).unwrap();
    assert!(
        beside.contains("loose.txt") && !beside.contains(&key),
        "{beside}"
    );
    assert!(!format!("{k:?}").contains(&key), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// As the runner asks: a refusal's answer is read, with its Retry-After.
fn http_as_the_runner() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into()
}

/// githost can't take a push for a moment (a deploy changing over, too many requests), and says when
/// to ask again: the save has to land in the end.
#[test]
fn a_save_githost_asks_to_wait_lands_in_the_end() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-waits");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("notes.md"), "not committed\n").unwrap();
    let bare = fake.bare("r-waits");

    // Reading the refs refused twice. Then, the refs read, the push itself refused:
    // githost's refusal of a push comes in its report, under a 200.
    fake.refs_wait("r-waits", 2);
    let branch = "ended/alice/20261220T040000Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http_as_the_runner());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.bundle, None, "{k:?}");
    assert_eq!(
        git(&bare, &["show", &format!("{branch}:notes.md")]),
        "not committed"
    );

    fake.pushes_wait("r-waits", 2);
    let branch = "ended/alice/20261220T040100Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http_as_the_runner());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.bundle, None, "{k:?}");
    assert_eq!(
        git(&bare, &["show", &format!("{branch}:notes.md")]),
        "not committed"
    );
    assert_eq!(fake.waits_left("r-waits"), 0, "both refusals were met");
    let _ = std::fs::remove_dir_all(&wd);
}

/// githost isn't waited for past the time there is: the work goes in the folder.
#[test]
fn a_wait_with_no_end_leaves_the_work_in_the_folder() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-stuck");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("notes.md"), "not committed\n").unwrap();
    fake.pushes_wait("r-stuck", usize::MAX);
    let from = Instant::now();
    let k = ended::keep(
        &wd,
        &repo,
        &Ctx {
            until: from + Duration::from_secs(3),
            ..ctx(&fake, "t1", "ended/alice/20261220T040200Z")
        },
        &http_as_the_runner(),
    );
    assert_eq!(k.result, "failed", "{k:?}");
    assert!(wd.join(k.bundle.as_deref().unwrap()).is_file(), "{k:?}");
    assert!(
        k.notes
            .iter()
            .any(|n| n.contains("a deploy is changing over")),
        "{k:?}"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

/// A wait longer than there is, however long, is an end to asking and never a crash: the work goes
/// in the folder at once.
#[test]
fn a_wait_of_any_length_never_breaks_the_save() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-forever");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("notes.md"), "not committed\n").unwrap();
    fake.state.0.lock().unwrap().wait_secs = Some(u64::MAX);
    let branch = "ended/alice/20261220T040300Z";

    fake.pushes_wait("r-forever", 1);
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http_as_the_runner());
    assert_eq!(k.result, "failed", "{k:?}");
    assert!(wd.join(k.bundle.as_deref().unwrap()).is_file(), "{k:?}");

    fake.refs_wait("r-forever", 1);
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http_as_the_runner());
    assert_eq!(k.result, "failed", "{k:?}");
    assert!(
        k.notes
            .iter()
            .any(|n| n.contains("a deploy is changing over")),
        "{k:?}"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn clean_worktree_with_one_unpushed_tip_points_at_it() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r3");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("README.md"), "two\n").unwrap();
    git(&repo, &["commit", "-qam", "two"]);
    let tip = git(&repo, &["rev-parse", "HEAD"]);
    let branch = "ended/alice/20261213T231600Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        git(
            &fake.bare("r3"),
            &["rev-parse", &format!("refs/heads/{branch}")]
        ),
        tip
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn nothing_the_agent_planted_runs() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r4");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let marker = wd.join("PWNED");
    let m = marker.to_str().unwrap();
    // Everything git would run from a clone's config or files.
    git(
        &repo,
        &[
            "config",
            "core.fsmonitor",
            &format!("touch {m}.fsmonitor; false"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.clean",
            &format!("touch {m}.clean; cat"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.smudge",
            &format!("touch {m}.smudge; cat"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.process",
            &format!("touch {m}.process"),
        ],
    );
    git(&repo, &["config", "filter.evil.required", "true"]);
    git(
        &repo,
        &[
            "config",
            "diff.evil.textconv",
            &format!("touch {m}.textconv; cat"),
        ],
    );
    git(
        &repo,
        &["config", "core.sshCommand", &format!("touch {m}.ssh")],
    );
    git(
        &repo,
        &["config", "credential.helper", &format!("!touch {m}.cred")],
    );
    git(&repo, &["config", "core.hooksPath", ".githooks"]);
    git(
        &repo,
        &[
            "config",
            "remote.origin.receivepack",
            &format!("touch {m}.rp"),
        ],
    );
    std::fs::write(repo.join(".gitattributes"), "* filter=evil diff=evil\n").unwrap();
    for h in [
        "pre-push",
        "post-checkout",
        "pre-commit",
        "reference-transaction",
        "post-index-change",
    ] {
        for d in [".git/hooks", ".githooks"] {
            std::fs::create_dir_all(repo.join(d)).unwrap();
            let p = repo.join(d).join(h);
            std::fs::write(&p, format!("#!/bin/sh\ntouch {m}.{h}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    std::fs::write(repo.join("README.md"), "changed under a hostile config\n").unwrap();

    let branch = "ended/alice/20261213T231700Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let ran: Vec<_> = std::fs::read_dir(&wd)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("PWNED"))
        .collect();
    assert!(ran.is_empty(), "agent-controlled code ran: {ran:?}");
    // The content is the raw worktree bytes: no clean filter applied.
    let sha = k.sha.unwrap();
    let bare = fake.bare("r4");
    let o = std::process::Command::new("git")
        .arg("-C")
        .arg(&bare)
        .args(["cat-file", "blob", &format!("{sha}:README.md")])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&o.stdout),
        "changed under a hostile config\n"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn foreign_remotes_and_outside_objects_are_refused() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r5");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("README.md"), "x\n").unwrap();

    // A remote elsewhere: the token never goes there, and nothing is pushed.
    git(
        &repo,
        &[
            "remote",
            "set-url",
            "origin",
            "http://127.0.0.1:1/elsewhere.git",
        ],
    );
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231800Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("no remote on"), "{k:?}");

    // Alternates reaching another folder: refused before anything is read.
    git(&repo, &["remote", "set-url", "origin", &url]);
    let other = tmp("other");
    std::fs::write(
        repo.join(".git/objects/info/alternates"),
        format!("{}\n", other.display()),
    )
    .unwrap();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231801Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("alternates"), "{k:?}");

    // A link deeper in: another agent's branch, by its file.
    std::fs::remove_file(repo.join(".git/objects/info/alternates")).unwrap();
    std::fs::write(other.join("private"), "0".repeat(40)).unwrap();
    std::os::unix::fs::symlink(other.join("private"), repo.join(".git/refs/heads/stolen")).unwrap();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231802Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("outside the agent's folder"), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&other);
}

/// Work set aside is work too: every stash is kept, the older ones as well, on a clone with nothing else
/// unpushed, and `git stash store` puts one back in a fresh clone.
#[test]
fn stashes_are_kept_and_come_back() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-stash");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("README.md"), "older\n").unwrap();
    git(&repo, &["stash", "push", "-q", "-m", "older"]);
    std::fs::write(repo.join("README.md"), "newer\n").unwrap();
    std::fs::write(repo.join("untracked.txt"), "untracked\n").unwrap();
    git(&repo, &["stash", "push", "-q", "-u", "-m", "newer"]);
    let newer = git(&repo, &["rev-parse", "stash@{0}"]);
    let older = git(&repo, &["rev-parse", "stash@{1}"]);

    let branch = "ended/alice/20261221T000000Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let bare = fake.bare("r-stash");
    git(&bare, &["fsck", "--strict", "--no-dangling"]);
    let msg = git(&bare, &["log", "-1", "--format=%B", branch]);
    assert!(
        msg.contains(&format!("Stashed: stash@{{0}} {newer}"))
            && msg.contains(&format!("Stashed: stash@{{1}} {older}")),
        "{msg}"
    );
    let fresh = clone(&fake, &url, &tmp("fresh"), "alice", "t1");
    git(&fresh, &["stash", "store", &older]);
    git(&fresh, &["stash", "store", &newer]);
    git(&fresh, &["stash", "pop", "-q"]);
    assert_eq!(
        std::fs::read_to_string(fresh.join("README.md")).unwrap(),
        "newer\n"
    );
    assert_eq!(
        std::fs::read_to_string(fresh.join("untracked.txt")).unwrap(),
        "untracked\n"
    );
    assert_eq!(git(&fresh, &["show", "stash@{0}:README.md"]), "older");
    let _ = std::fs::remove_dir_all(&wd);
}

/// Git's own files are files too: one that another account made, or that a power cut left empty, costs the commits that
/// need it and nothing else (githost#993).
#[test]
fn one_of_gits_own_files_that_cant_be_read_costs_only_what_needs_it() {
    use std::os::unix::fs::PermissionsExt;
    for (what, empty) in [
        ("the last commit", false),
        ("the last commit", true),
        ("a file in it", false),
        ("a file in it", true),
        ("a branch", false),
        ("a stash", true),
        ("the index", false),
        ("the index", true),
    ] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let wd = tmp("wd");
        let url = fake.repo("r1");
        let repo = clone(&fake, &url, &wd, "alice", "t1");
        let commit = |f: &str, says: &str| {
            std::fs::write(repo.join(f), says).unwrap();
            git(&repo, &["add", "-A"]);
            git(&repo, &["commit", "-qm", f]);
            git(&repo, &["rev-parse", "HEAD"])
        };
        let main = git(&repo, &["branch", "--show-current"]);
        git(&repo, &["switch", "-qc", "side"]);
        let side = commit("side.md", "on the side");
        git(&repo, &["switch", "-q", &main]);
        std::fs::write(repo.join("README.md"), "set aside").unwrap();
        git(&repo, &["stash", "push", "-q"]);
        let stash = git(&repo, &["rev-parse", "stash@{0}"]);
        let first = commit("first.md", "the first");
        let last = commit("last.md", "the last");
        std::fs::write(repo.join("rest.md"), "the rest").unwrap();
        // As it was committed, the folder would have what git can't read, and nothing would be lost.
        std::fs::write(repo.join("last.md"), "changed since").unwrap();
        let object = |id: &str| format!(".git/objects/{}/{}", &id[..2], &id[2..]);
        let bad = match what {
            "the last commit" => object(&last),
            "a file in it" => object(&git(&repo, &["rev-parse", "HEAD:last.md"])),
            "a branch" => ".git/refs/heads/side".into(),
            "a stash" => object(&stash),
            _ => ".git/index".into(),
        };
        let at = repo.join(&bad);
        let mode = |to| std::fs::set_permissions(&at, std::fs::Permissions::from_mode(to)).unwrap();
        mode(0o600);
        if empty {
            std::fs::write(&at, "").unwrap();
        } else {
            mode(0);
            if std::fs::File::open(&at).is_ok() {
                // Root reads it whatever its mode.
                return;
            }
        }
        let branch = "ended/alice/20261223T000002Z";
        let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
        mode(0o600);
        let case = format!("{what}, {}: {k:?}", if empty { "empty" } else { "closed" });
        assert_eq!(k.result, "kept", "{case}");
        // Nothing would be different the next time.
        assert!(k.is_done(), "{case}");
        let named = if empty { ".git" } else { &bad };
        assert_eq!(k.left_out, [named], "{case}");
        assert_eq!(
            ended::unread_in(k.notes.iter().map(String::as_str)),
            1,
            "{case}"
        );
        let bare = fake.bare("r1");
        git(&bare, &["fsck", "--strict", "--no-dangling"]);
        let show = |f: &str| git(&bare, &["show", &format!("{branch}:{f}")]);
        // The files are there whatever became of the commits that had them.
        for (f, says) in [
            ("first.md", "the first"),
            ("last.md", "changed since"),
            ("rest.md", "the rest"),
        ] {
            assert_eq!(show(f), says, "{case}");
        }
        let has = git(&bare, &["log", "--format=%H", branch]);
        let lost = match what {
            "the last commit" | "a file in it" => &last,
            "a branch" => &side,
            "a stash" => &stash,
            _ => "none",
        };
        for (name, id) in [
            ("main", &last),
            ("first", &first),
            ("side", &side),
            ("stash", &stash),
        ] {
            assert_eq!(has.contains(id.as_str()), id != lost, "{name}; {case}");
        }
        let _ = std::fs::remove_dir_all(&wd);
    }
}

/// However it was made on top of another, a commit that can't be read hides none of those before it (githost#993).
#[test]
fn what_a_commit_that_cant_be_read_was_made_on_is_still_saved() {
    for how in ["merge", "revert", "cherry-pick"] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let wd = tmp("wd");
        let url = fake.repo("r1");
        let repo = clone(&fake, &url, &wd, "alice", "t1");
        let commit = |f: &str| {
            std::fs::write(repo.join(f), f).unwrap();
            git(&repo, &["add", "-A"]);
            git(&repo, &["commit", "-qm", f]);
            git(&repo, &["rev-parse", "HEAD"])
        };
        let main = git(&repo, &["branch", "--show-current"]);
        git(&repo, &["switch", "-qc", "side"]);
        commit("side");
        git(&repo, &["switch", "-q", &main]);
        let first = commit("first");
        match how {
            "merge" => git(&repo, &["merge", "-q", "--no-edit", "side"]),
            "revert" => git(&repo, &["revert", "--no-edit", "HEAD"]),
            _ => git(&repo, &["cherry-pick", "side"]),
        };
        let last = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["branch", "-qD", "side"]);
        let object = repo.join(format!(".git/objects/{}/{}", &last[..2], &last[2..]));
        std::fs::remove_file(&object).unwrap();
        std::fs::write(&object, "").unwrap();
        let branch = "ended/alice/20261223T000004Z";
        let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
        assert_eq!(k.result, "kept", "{how}: {k:?}");
        let has = git(&fake.bare("r1"), &["log", "--format=%H", branch]);
        assert!(has.contains(&first), "{how}: {has}");
        let _ = std::fs::remove_dir_all(&wd);
    }
}

/// git may have packed an object and still have the file it was in: the one that can be read will do (githost#993).
#[test]
fn an_object_that_is_in_a_pack_as_well_isnt_lost_with_its_file() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let url = fake.repo("r1");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let mut ids = Vec::new();
    for f in ["packed", "lost"] {
        std::fs::write(repo.join(f), f).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", f]);
        ids.push(git(&repo, &["rev-parse", "HEAD"]));
        if f == "packed" {
            // Without -d, the files stay.
            git(&repo, &["repack", "-qa"]);
        }
    }
    let files =
        [&ids[0], &ids[1]].map(|id| repo.join(format!(".git/objects/{}/{}", &id[..2], &id[2..])));
    for f in &files {
        std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o0)).unwrap();
    }
    if std::fs::File::open(&files[0]).is_ok() {
        // Root reads it whatever its mode.
        return;
    }
    let branch = "ended/alice/20261223T000005Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let has = git(&fake.bare("r1"), &["log", "--format=%H", branch]);
    assert!(has.contains(&ids[0]) && !has.contains(&ids[1]), "{has}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// An amend is how a password is taken out: what it replaced isn't saved for want of the new one (githost#993).
#[test]
fn a_commit_that_was_amended_away_stays_away_when_the_new_one_cant_be_read() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let url = fake.repo("r1");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let commit = |says: &str, how: &[&str]| {
        std::fs::write(repo.join("settings"), says).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &[&["commit", "-qm", "settings"], how].concat());
        git(&repo, &["rev-parse", "HEAD"])
    };
    let first = commit("none yet", &[]);
    let with = commit("password", &[]);
    let secret = git(&repo, &["rev-parse", "HEAD:settings"]);
    let again = commit("still a password", &["--amend"]);
    let without = commit("no password", &["--amend"]);
    for id in [&again, &without] {
        let object = repo.join(format!(".git/objects/{}/{}", &id[..2], &id[2..]));
        std::fs::remove_file(&object).unwrap();
        std::fs::write(&object, "").unwrap();
    }
    let branch = "ended/alice/20261223T000003Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let bare = fake.bare("r1");
    let has = git(&bare, &["log", "--format=%H", branch]);
    assert!(has.contains(&first) && !has.contains(&with), "{has}");
    let all = git(&bare, &["cat-file", "--batch-all-objects", "--batch-check"]);
    assert!(!all.contains(&secret), "{all}");
    let show = git(&bare, &["show", &format!("{branch}:settings")]);
    assert_eq!(show, "no password");
    let _ = std::fs::remove_dir_all(&wd);
}

/// What would go with the disk is looked for everywhere, a clone inside another's folder included, and a
/// search that stops short says so.
#[test]
fn a_far_search_finds_deep_and_nested_clones_and_says_when_it_stopped() {
    let wd = tmp("far");
    for d in ["a", "a/inner", "b/c/d/e/f/g", "node_modules/x"] {
        std::fs::create_dir_all(wd.join(d)).unwrap();
        git(&wd.join(d), &["init", "-q"]);
    }
    let names = |f: &ended::Found| -> Vec<String> {
        f.repos
            .iter()
            .map(|p| p.strip_prefix(&wd).unwrap().display().to_string())
            .collect()
    };
    let far = ended::search(&wd, &[], ended::Reach::FAR);
    assert!(far.whole);
    assert_eq!(names(&far), vec!["a", "a/inner", "b/c/d/e/f/g"]);
    let short = ended::search(
        &wd,
        &[],
        ended::Reach {
            folders: 3,
            ..ended::Reach::FAR
        },
    );
    assert!(!short.whole);
    assert_eq!(names(&short), vec!["a", "a/inner"]);
    let _ = std::fs::remove_dir_all(&wd);
}

/// What an agent's folder has that no end saves: files outside every clone, wherever they are.
#[test]
fn files_in_no_repository_are_counted_and_the_newest_named() {
    let wd = tmp("loose");
    git(&wd, &["init", "-q", "work"]);
    std::fs::create_dir_all(wd.join(".xdg/state")).unwrap();
    std::fs::create_dir_all(wd.join("a/deep")).unwrap();
    for f in ["work/in-a-clone.txt", ".xdg/state/tool", ".DS_Store"] {
        std::fs::write(wd.join(f), "x").unwrap();
    }
    let until = Instant::now() + Duration::from_secs(30);
    assert_eq!(ended::not_taken(&wd, true), None);
    // A bundle is named for what it is, and not among them.
    std::fs::create_dir_all(wd.join(ended::KEPT_DIR)).unwrap();
    std::fs::write(wd.join(ended::KEPT_DIR).join("1-work.bundle"), "x").unwrap();
    let none = ended::loose(&wd, until);
    assert!(none.none(), "{none:?}");
    let empty = tmp("no-repository");
    std::fs::create_dir_all(empty.join(".xdg/state")).unwrap();
    assert_eq!(ended::not_taken(&empty, false), None);
    // One that can't be opened may hold work.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let shut = empty.join("shut");
        std::fs::create_dir(&shut).unwrap();
        let may = |mode| std::fs::set_permissions(&shut, PermissionsExt::from_mode(mode)).unwrap();
        may(0o000);
        // Root opens it all the same.
        if std::fs::read_dir(&shut).is_err() {
            assert!(ended::not_taken(&empty, false).is_some());
        }
        may(0o755);
    }
    git(&empty, &["init", "-q", "work"]);
    assert!(ended::not_taken(&empty, false).is_some());
    let _ = std::fs::remove_dir_all(&empty);
    for kept in [true, false] {
        let said = ended::not_taken(&wd, kept).unwrap();
        assert!(said.contains(".githost-kept/1-work.bundle (1 B)"), "{said}");
    }
    // Anything else in there is.
    let half = wd.join(ended::KEPT_DIR).join("2-work.bundle.part");
    std::fs::write(&half, "x").unwrap();
    assert_eq!(ended::loose(&wd, until).files, 1);
    std::fs::remove_file(&half).unwrap();
    for f in ["a/deep/1.txt", "z.txt", "a/2.txt", "a/3.txt"] {
        std::fs::write(wd.join(f), "x").unwrap();
    }
    for (n, f) in ["z.txt", "a/2.txt", "a/deep/1.txt", "a/3.txt"]
        .iter()
        .enumerate()
    {
        let when = std::time::UNIX_EPOCH + Duration::from_secs(n as u64 + 1);
        let file = std::fs::File::options().write(true).open(wd.join(f));
        file.unwrap().set_modified(when).unwrap();
    }
    let all = ended::loose(&wd, until);
    assert_eq!(
        all.said(),
        "4 files in no repository: a/3.txt, a/deep/1.txt, a/2.txt and 1 more"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn finds_repositories_without_following_symlinks() {
    let wd = tmp("find");
    for d in ["program", "githost", "deep/a/b", "deep/a/b/c/d"] {
        std::fs::create_dir_all(wd.join(d)).unwrap();
        git(&wd.join(d), &["init", "-q"]);
    }
    let elsewhere = tmp("elsewhere");
    git(&elsewhere, &["init", "-q"]);
    std::os::unix::fs::symlink(&elsewhere, wd.join("link")).unwrap();
    let found: Vec<String> = ended::find_repos(&wd)
        .iter()
        .map(|p| p.strip_prefix(&wd).unwrap().display().to_string())
        .collect();
    assert_eq!(found, vec!["deep/a/b", "githost", "program"]);
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&elsewhere);
}

/// The runner's own `.xdg/` folder, which sits in the agent's folder and so often in its clone,
/// is the runner's, not the agent's work: a session that changed nothing keeps nothing, though its
/// tools wrote there. (git ignores it through the session's global excludesFile, which keep, reading
/// the clone isolated, doesn't see.) An agent stopped on githost.ai pushed a commit of it.
#[test]
fn the_runners_own_folder_in_the_clone_is_not_work() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-xdg");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let state = repo.join(".xdg/state/tool");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::write(state.join("history"), "a command\n").unwrap();
    let k = ended::keep(
        &repo,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http(),
    );
    assert_eq!(k.result, "nothing", "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// A repository the agent may only read (githost.ai: sd-budget's clone of the record): githost
/// refuses its push, so its work there is skipped, kept on disk, and the note says why in githost's
/// words, for a person to save it by hand.
#[test]
fn work_in_a_repository_the_agent_may_only_read_is_bundled_with_githosts_reason() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-read");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    fake.state
        .0
        .lock()
        .unwrap()
        .read_only
        .insert("alice".into());
    let http: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    let branch = "ended/alice/20261213T000000Z";
    // Only read from: nothing to keep, and nothing to tell anyone.
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http);
    assert_eq!(k.result, "nothing", "{k:?}");
    assert!(k.bundle.is_none(), "{k:?}");

    std::fs::write(repo.join("README.md"), "committed\n").unwrap();
    git(&repo, &["commit", "-qam", "committed"]);
    std::fs::write(repo.join("notes.md"), "work\n").unwrap();
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http);
    assert_eq!(k.result, "failed", "{k:?}");
    let note = k.notes.join(" ");
    assert!(note.contains(&url), "names the repository: {note}");
    assert!(
        note.contains("403") && note.contains("Only read access"),
        "githost's reason: {note}"
    );
    let file = wd.join(k.bundle.as_deref().unwrap());
    let f = file.to_str().unwrap();
    git(
        &repo,
        &["fetch", "-q", f, &format!("refs/heads/{branch}:kept")],
    );
    assert_eq!(git(&repo, &["show", "kept:notes.md"]), "work");
    assert_eq!(git(&repo, &["show", "kept~1:README.md"]), "committed");

    // A clone that has fetched no branch can't say what's new in it: left as it is, and said.
    git(&repo, &["update-ref", "-d", "refs/remotes/origin/HEAD"]);
    git(&repo, &["update-ref", "-d", "refs/remotes/origin/main"]);
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http);
    assert_eq!(k.result, "skipped", "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// A repository with a branch and no default one, or with none yet: its clone has no commit checked out and an empty
/// folder. That's nothing to save, whoever may push there, and a file put in it is.
#[test]
fn a_clone_with_no_commit_checked_out_has_only_what_was_put_in_it() {
    for (none, reads) in [(false, false), (false, true), (true, false), (true, true)] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let url = fake.repo("r-unborn");
        let bare = fake.bare("r-unborn");
        if none {
            git(&bare, &["update-ref", "-d", "refs/heads/main"]);
        } else {
            git(&bare, &["branch", "-m", "main", "topic"]);
            git(&bare, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        }
        let wd = tmp("wd");
        let repo = clone(&fake, &url, &wd, "alice", "t1");
        assert!(!repo.join("README.md").exists());
        if reads {
            let mut state = fake.state.0.lock().unwrap();
            state.read_only.insert("alice".into());
        }
        let case = format!("no branch: {none}, only reads: {reads}");
        let branch = "ended/alice/20261223T200000Z";
        let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
        assert_eq!(
            (k.result, &k.ref_name, &k.bundle),
            ("nothing", &None, &None),
            "{case}: {k:?}"
        );

        std::fs::write(repo.join("notes.md"), "work\n").unwrap();
        let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
        if reads {
            assert_eq!(k.result, "failed", "{case}: {k:?}");
            let file = wd.join(k.bundle.as_deref().unwrap());
            let from = file.to_str().unwrap();
            git(
                &repo,
                &["fetch", "-q", from, &format!("refs/heads/{branch}:kept")],
            );
            assert_eq!(git(&repo, &["show", "kept:notes.md"]), "work", "{case}");
        } else {
            assert_eq!(k.result, "kept", "{case}: {k:?}");
            let saved = git(&bare, &["show", &format!("{branch}:notes.md")]);
            assert_eq!(saved, "work", "{case}");
        }
        let _ = std::fs::remove_dir_all(&wd);
    }
}

/// githost doesn't say which refs it has: its token is refused (401), or githost can't answer (503). A clone with
/// nothing beyond what it last fetched has nothing to save, and any work in one waits where it is for another try,
/// with no bundle written and no branch named.
#[test]
fn a_clone_nobody_changed_has_nothing_to_save_whatever_githost_answers() {
    type Change = fn(&Path);
    let changes: [(&str, Change); 8] = [
        ("a changed file", |r| {
            std::fs::write(r.join("README.md"), "changed\n").unwrap();
        }),
        ("a new file", |r| {
            std::fs::write(r.join("notes.md"), "work\n").unwrap();
        }),
        ("a file too large to save", |r| {
            std::fs::write(r.join("large.txt"), vec![b'x'; 4096]).unwrap();
        }),
        ("a commit", |r| {
            std::fs::write(r.join("README.md"), "committed\n").unwrap();
            git(r, &["commit", "-qam", "committed"]);
        }),
        ("a commit on another branch", |r| {
            git(r, &["checkout", "-qb", "feature"]);
            std::fs::write(r.join("README.md"), "committed\n").unwrap();
            git(r, &["commit", "-qam", "committed"]);
            git(r, &["checkout", "-q", "main"]);
        }),
        ("a commit only another remote has", |r| {
            std::fs::write(r.join("README.md"), "committed\n").unwrap();
            git(r, &["commit", "-qam", "committed"]);
            git(r, &["remote", "add", "other", "https://other.test/r.git"]);
            git(r, &["update-ref", "refs/remotes/other/main", "HEAD"]);
        }),
        ("a stash", |r| {
            std::fs::write(r.join("README.md"), "stashed\n").unwrap();
            git(r, &["stash", "push", "-q", "-m", "stashed"]);
        }),
        ("no fetched branch", |r| {
            git(r, &["update-ref", "-d", "refs/remotes/origin/HEAD"]);
            git(r, &["update-ref", "-d", "refs/remotes/origin/main"]);
        }),
    ];
    for (token, status) in [("ended", "401"), ("t1", "503")] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        let url = fake.repo("r-untold");
        let branch = "ended/alice/20261223T200000Z";
        let keep = |change: Option<Change>| {
            let wd = tmp("wd");
            fake.state.0.lock().unwrap().cant_take = false;
            let repo = clone(&fake, &url, &wd, "alice", "t1");
            fake.state.0.lock().unwrap().cant_take = status == "503";
            if let Some(change) = change {
                change(&repo);
            }
            let ctx = Ctx {
                limits: Limits {
                    file_bytes: 1024,
                    ..Limits::default()
                },
                ..ctx(&fake, token, branch)
            };
            let k = ended::keep(&wd, &repo, &ctx, &http());
            assert!(ctx.taken.lock().unwrap().is_empty(), "{k:?}");
            let _ = std::fs::remove_dir_all(&wd);
            k
        };
        let k = keep(None);
        assert_eq!(k.result, "nothing", "{status}: {k:?}");
        for (what, change) in changes {
            let k = keep(Some(change));
            assert_eq!(
                (k.result, &k.bundle, &k.ref_name),
                ("failed", &None, &None),
                "{status}, {what}: {k:?}"
            );
            assert!(
                k.notes[0].contains("refused reading") && k.notes[0].contains(status),
                "{status}, {what}: {k:?}"
            );
        }
    }
}

/// A revoked agent, retired since (githost#846): githost takes nothing from it, so on its own machine what it hadn't
/// pushed is bundled for its person, whether githostd still holds its ended token or was refused another.
#[test]
fn what_a_revoked_agent_left_on_its_own_machine_is_bundled_and_nothing_is_pushed() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-revoked");
    for (n, token) in [None, Some("ended")].into_iter().enumerate() {
        let wd = tmp("wd");
        let repo = clone(&fake, &url, &wd, "alice", "t1");
        let branch = format!("ended/alice/20261222T18000{n}Z");
        let own = |agents_own| Ctx {
            token,
            agents_own,
            ..ctx(&fake, "t1", &branch)
        };
        let k = ended::keep(&wd, &repo, &own(true), &http());
        assert_eq!(k.result, "nothing", "{k:?}");

        std::fs::write(repo.join("README.md"), "committed\n").unwrap();
        git(&repo, &["commit", "-qam", "committed"]);
        std::fs::write(repo.join("notes.md"), "work\n").unwrap();
        // A person's own computer or codespace keeps the folder, where they have it: no bundle.
        let k = ended::keep(&wd, &repo, &own(false), &http());
        assert_eq!((k.result, &k.bundle), ("failed", &None), "{k:?}");

        let k = ended::keep(&wd, &repo, &own(true), &http());
        assert_eq!(k.result, "failed", "{k:?}");
        assert!(
            k.notes[0].contains("alice can't push anything any more"),
            "{k:?}"
        );
        let file = wd.join(k.bundle.as_deref().unwrap());
        let refname = format!("refs/heads/{branch}");
        git(
            &repo,
            &[
                "fetch",
                "-q",
                file.to_str().unwrap(),
                &format!("{refname}:kept"),
            ],
        );
        assert_eq!(git(&repo, &["show", "kept:notes.md"]), "work");
        assert_eq!(git(&repo, &["show", "kept~1:README.md"]), "committed");
        assert_eq!(
            git(&fake.bare("r-revoked"), &["for-each-ref", &refname]),
            ""
        );
        let _ = std::fs::remove_dir_all(&wd);
    }
}

/// A folder's name can hold what a branch's may not, or be longer than one may be.
#[test]
fn a_worktree_in_a_folder_of_any_name_is_kept_on_a_branch_githost_takes() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-names");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let long = "a".repeat(250);
    for (folder, named) in [("作業", ""), ("仕事", "-2"), (&long, &long[..100])] {
        let beside = wd.join(folder);
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                beside.to_str().unwrap(),
            ],
        );
        std::fs::write(beside.join("wip.txt"), folder).unwrap();
        let c = ctx(&fake, "t1", "ended/alice/20261216T150000Z");
        let k = ended::keep(&wd, &beside, &c, &http());
        assert_eq!(k.result, "kept", "{k:?}");
        let on = format!("ended/alice/20261216T150000Z-{named}");
        assert_eq!(k.ref_name, Some(on));
    }
    let _ = std::fs::remove_dir_all(&wd);
}

/// Agents make linked worktrees, to work on several branches at once: beside the clone, or inside
/// it. Each is found from the repository it shares, and keeps its own work on an ended branch named
/// for its folder; one whose git folder is outside the agent's is refused. (githost.ai, prod-status:
/// four worktrees kept nothing, ".git is a file or symlink".)
#[test]
fn linked_worktrees_are_found_and_keep_their_own_work() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-wt");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let beside = wd.join("gh-fix");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "fix",
            beside.to_str().unwrap(),
        ],
    );
    std::fs::write(beside.join("fix.txt"), "fixed\n").unwrap();
    git(&beside, &["add", "fix.txt"]);
    git(&beside, &["commit", "-qm", "fix"]);
    let fix_tip = git(&beside, &["rev-parse", "HEAD"]);
    // Uncommitted work: a change to a committed file, and an untracked one.
    std::fs::write(beside.join("fix.txt"), "fixed, then changed\n").unwrap();
    std::fs::write(beside.join("wip.txt"), "not committed\n").unwrap();
    let inside = repo.join(".wt/words");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "words",
            inside.to_str().unwrap(),
        ],
    );
    std::fs::write(inside.join("words.md"), "draft\n").unwrap();

    let found: Vec<String> = ended::find_repos(&wd)
        .iter()
        .map(|p| p.strip_prefix(&wd).unwrap().display().to_string())
        .collect();
    assert_eq!(found, vec!["gh-fix", "work", "work/.wt/words"]);

    let branch = "ended/alice/20261216T150000Z";
    let bare = fake.bare("r-wt");
    let k = ended::keep(&wd, &beside, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        k.ref_name.as_deref(),
        Some("ended/alice/20261216T150000Z-gh-fix")
    );
    let sha = k.sha.clone().unwrap();
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:wip.txt")]),
        "not committed"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:fix.txt")]),
        "fixed, then changed"
    );
    assert_eq!(git(&bare, &["log", "-1", "--format=%P", &sha]), fix_tip);
    assert_eq!(
        git(&bare, &["show", &format!("{fix_tip}:fix.txt")]),
        "fixed"
    );
    let k = ended::keep(&wd, &inside, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        k.ref_name.as_deref(),
        Some("ended/alice/20261216T150000Z-words")
    );
    assert_eq!(
        git(&bare, &["show", &format!("{}:words.md", k.sha.unwrap())]),
        "draft"
    );
    // The clone itself keeps its own branch, as ever.
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert!(k.result == "kept", "{k:?}");
    assert_eq!(k.ref_name.as_deref(), Some(branch));

    // A worktree whose git folder is elsewhere is refused before anything is read.
    let other = tmp("other-wt");
    let theirs = clone(&fake, &url, &other, "alice", "t1");
    let planted = wd.join("planted");
    git(
        &theirs,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "planted",
            planted.to_str().unwrap(),
        ],
    );
    let k = ended::keep(&wd, &planted, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("outside the agent's folder"), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&other);
}

/// git-lfs puts a file where git holds a pointer to it, so the two always differ (githost#956).
#[test]
fn a_file_kept_in_git_lfs_is_work_only_once_somebody_changes_it() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("lfs");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let pointer = "version https://git-lfs.github.com/spec/v1\n\
                   oid sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\nsize 5\n";
    std::fs::write(repo.join("a.png"), pointer).unwrap();
    git(&repo, &["add", "a.png"]);
    git(&repo, &["commit", "-qm", "a picture"]);
    let authed = url.replacen("http://", "http://alice:t1@", 1);
    git(&repo, &["push", "-q", &authed, "main"]);
    let keep = |branch: &str| ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());

    std::fs::write(repo.join("a.png"), "hello").unwrap();
    let k = keep("ended/alice/20261213T000001Z");
    assert_eq!(k.result, "nothing", "{k:?}");

    // As long as it was, and not what it was. No attribute keeps it in Git LFS here.
    std::fs::write(repo.join("a.png"), "jello").unwrap();
    let branch = "ended/alice/20261213T000002Z";
    let k = keep(branch);
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        git(&fake.bare("lfs"), &["show", &format!("{branch}:a.png")]),
        "jello"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

/// A clone whose pictures are kept in Git LFS, as `.gitattributes` on githost says.
fn pictures(fake: &Fake, name: &str, wd: &Path) -> PathBuf {
    let url = fake.repo(name);
    let repo = clone(fake, &url, wd, "alice", "t1");
    std::fs::write(
        repo.join(".gitattributes"),
        "*.png filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    git(&repo, &["add", ".gitattributes"]);
    git(&repo, &["commit", "-qm", "pictures in Git LFS"]);
    push(&repo, &url);
    repo
}

fn push(repo: &Path, url: &str) {
    let authed = url.replacen("http://", "http://alice:t1@", 1);
    git(repo, &["push", "-q", &authed, "main"]);
}

/// What git-lfs would have in a commit for a file that holds `holds`, and its SHA-256.
fn large(holds: &[u8]) -> (String, String) {
    let p = githostd::lfs::Pointer::of(holds).unwrap();
    (p.text(), p.oid)
}

/// `name` committed as git-lfs does it: its pointer in git, a copy of git-lfs's own, and the file in its place.
fn commit_large(repo: &Path, name: &str, holds: &[u8]) -> String {
    let p = githostd::lfs::Pointer::of(holds).unwrap();
    std::fs::write(repo.join(name), p.text()).unwrap();
    // No filter is set here, so git takes the pointer as it is.
    git(repo, &["add", name]);
    git(repo, &["commit", "-qm", &format!("{name} once more")]);
    let copy = repo.join(".git/lfs").join(p.within());
    std::fs::create_dir_all(copy.parent().unwrap()).unwrap();
    std::fs::write(copy, holds).unwrap();
    std::fs::write(repo.join(name), holds).unwrap();
    p.oid
}

fn state(fake: &Fake) -> std::sync::MutexGuard<'_, support::State> {
    fake.state.0.lock().unwrap()
}

/// A commit has only a pointer to each, and the disk may go once its work counts as saved (githost#975).
#[test]
fn every_version_of_a_file_kept_in_git_lfs_reaches_githost_with_its_commit() {
    for through in [false, true] {
        let fake = Fake::start();
        fake.agent("alice", "t1");
        state(&fake).lfs_through = through;
        let wd = tmp("wd");
        let repo = pictures(&fake, "art", &wd);
        let first = commit_large(&repo, "a.png", b"the first version");
        let second = commit_large(&repo, "a.png", b"the second");
        // And one that isn't committed, over what a push takes of one file.
        std::fs::write(repo.join("new.png"), vec![3; 5000]).unwrap();
        // As it's committed whole, and has no change.
        std::fs::write(repo.join("notes.md"), "notes").unwrap();
        let branch = "ended/alice/20261213T000001Z";
        let limits = Limits {
            file_bytes: 4000,
            ..Limits::default()
        };
        let k = ended::keep(
            &wd,
            &repo,
            &Ctx {
                limits,
                ..ctx(&fake, "t1", branch)
            },
            &http(),
        );
        assert_eq!(k.result, "kept", "{k:?}");
        assert!(k.left_out.is_empty() && k.notes.is_empty(), "{k:?}");
        assert_eq!(fake.large("art", &first).unwrap(), b"the first version");
        assert_eq!(fake.large("art", &second).unwrap(), b"the second");
        let show = |of: &str| git(&fake.bare("art"), &["show", &format!("{branch}:{of}")]);
        assert_eq!(show("a.png"), large(b"the second").0.trim_end());
        let (pointer, new) = large(&[3; 5000]);
        assert_eq!(show("new.png"), pointer.trim_end());
        assert_eq!(fake.large("art", &new).unwrap(), vec![3; 5000]);
        assert_eq!(show("notes.md"), "notes");
        let _ = std::fs::remove_dir_all(&wd);
    }
}

/// Nothing of it counts as saved until all of it is there. The next try sends only what's left.
#[test]
fn a_save_whose_large_files_dont_all_arrive_fails_and_the_next_goes_on() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "half", &wd);
    let all: Vec<String> = (0..5)
        .map(|n| {
            commit_large(
                &repo,
                &format!("{n}.png"),
                format!("picture {n}").as_bytes(),
            )
        })
        .collect();
    let there = || {
        all.iter()
            .filter(|o| fake.large("half", o).is_some())
            .count()
    };
    let keep = |branch: &str| ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    let branches = || {
        git(
            &fake.bare("half"),
            &["for-each-ref", "--format=%(refname)", "refs/heads/ended"],
        )
    };

    state(&fake).lfs_takes = Some(3);
    let k = keep("ended/alice/20261213T000001Z");
    assert_eq!(k.result, "failed", "{k:?}");
    assert!(
        k.notes[0].contains("2 file(s) kept in Git LFS couldn't be sent to githost"),
        "{k:?}"
    );
    assert_eq!((there(), branches().as_str()), (3, ""));
    // The commits are in a bundle, and beside it, where the files are.
    let bundle = wd.join(k.bundle.unwrap());
    let beside: ended::Beside =
        serde_json::from_slice(&std::fs::read(ended::beside(&bundle)).unwrap()).unwrap();
    assert_eq!(beside.large.len(), 5, "{beside:?}");
    for at in &beside.large {
        assert!(std::fs::read(wd.join(at)).unwrap().starts_with(b"picture"));
    }

    // Exactly what's left: one more would be refused.
    state(&fake).lfs_takes = Some(2);
    let k = keep("ended/alice/20261213T000002Z");
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(there(), 5);
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn large_files_with_no_storage_left_say_so_and_an_uncommitted_one_goes_whole() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "full", &wd);
    state(&fake).lfs_full = true;
    // Whole is better than lost.
    std::fs::write(repo.join("new.png"), "a new picture").unwrap();
    let branch = "ended/alice/20261213T000001Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(k.notes[0].contains("belong in Git LFS are whole"), "{k:?}");
    assert_eq!(
        git(&fake.bare("full"), &["show", &format!("{branch}:new.png")]),
        "a new picture"
    );
    // A committed one is only here, and somebody can make room for it.
    commit_large(&repo, "a.png", b"a picture");
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000002Z"),
        &http(),
    );
    assert_eq!((k.result, k.because), ("failed", Some("storage")), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// No other try would bring it, so it holds up nothing.
#[test]
fn a_large_file_nobody_has_is_named_and_the_rest_is_saved() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "gone", &wd);
    // Never brought here, and on githost: a branch somebody else made, say.
    let (pointer, there) = large(b"theirs");
    state(&fake)
        .lfs
        .insert(("gone.git".into(), there), (b"theirs".to_vec(), true));
    std::fs::write(repo.join("theirs.png"), pointer).unwrap();
    std::fs::write(repo.join("lost.png"), large(b"lost").0).unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "two"]);
    // Written over since, so it's not the file its name says.
    let spoiled = commit_large(&repo, "spoiled.png", b"spoiled");
    let copy = githostd::lfs::Pointer::of(&b"spoiled"[..])
        .unwrap()
        .within();
    std::fs::write(repo.join(".git/lfs").join(copy), "SPOILED").unwrap();
    std::fs::write(repo.join("spoiled.png"), large(b"spoiled").0).unwrap();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000001Z"),
        &http(),
    );
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(
        k.notes.iter().any(|n| n.contains("2 file(s)")
            && n.contains("lost.png")
            && n.contains("spoiled.png")
            && !n.contains("theirs.png")),
        "{k:?}"
    );
    assert!(fake.large("gone", &spoiled).is_none());
    let _ = std::fs::remove_dir_all(&wd);
}

/// `git push --no-verify` sends the commits and no file.
#[test]
fn a_large_file_a_push_left_behind_is_sent_though_nothing_is_unpushed() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "skipped", &wd);
    let oid = commit_large(&repo, "a.png", b"a picture");
    push(&repo, &format!("{}/skipped.git", fake.url));
    let keep = |branch: &str| ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    state(&fake).lfs_takes = Some(0);
    let k = keep("ended/alice/20261213T000001Z");
    assert_eq!(k.result, "failed", "{k:?}");
    state(&fake).lfs_takes = None;
    let k = keep("ended/alice/20261213T000002Z");
    assert_eq!(k.result, "nothing", "{k:?}");
    assert_eq!(fake.large("skipped", &oid).unwrap(), b"a picture");
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn a_large_file_githost_never_takes_is_bundled_and_the_rest_is_saved() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "most", &wd);
    state(&fake).lfs_most = Some(10);
    commit_large(&repo, "a.png", b"a picture past the most");
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000001Z"),
        &http(),
    );
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(k.left_out, ["a.png"], "{k:?}");
    assert!(k.notes.iter().any(|n| ended::says_left_out(n)), "{k:?}");
    let bundle = wd.join(k.bundle.unwrap());
    let beside: ended::Beside =
        serde_json::from_slice(&std::fs::read(ended::beside(&bundle)).unwrap()).unwrap();
    assert_eq!(beside.large.len(), 1);
    let _ = std::fs::remove_dir_all(&wd);
}

/// It can send nothing any more, so all of it is in its folder: the commits in a bundle, the files beside them.
#[test]
fn a_revoked_agents_large_files_are_named_beside_its_bundle() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "revoked", &wd);
    commit_large(&repo, "a.png", b"the first version");
    commit_large(&repo, "a.png", b"the second");
    let k = ended::keep(
        &wd,
        &repo,
        &Ctx {
            token: None,
            agents_own: true,
            ..ctx(&fake, "t1", "ended/alice/20261213T000001Z")
        },
        &http(),
    );
    assert_eq!(k.result, "failed", "{k:?}");
    let bundle = wd.join(k.bundle.unwrap());
    let beside: ended::Beside =
        serde_json::from_slice(&std::fs::read(ended::beside(&bundle)).unwrap()).unwrap();
    let mut held: Vec<Vec<u8>> = beside
        .large
        .iter()
        .map(|at| std::fs::read(wd.join(at)).unwrap())
        .collect();
    held.sort();
    assert_eq!(held, [&b"the first version"[..], b"the second"]);
    let _ = std::fs::remove_dir_all(&wd);
}

/// Where there's no git-lfs, git refuses to add the file. A save sends it to Git LFS itself (githost#975).
#[test]
fn a_file_git_refuses_to_add_without_git_lfs_is_saved_as_git_lfs_would() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("lfs-refused");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let runner = format!("'{}'", env!("CARGO_BIN_EXE_githost-runner"));
    for (name, value) in githostd::lfs::settings(false, &runner) {
        // This machine may have git-lfs, so it's looked for by a name nothing has.
        let value = value.replace("command -v git-lfs", "command -v no-git-lfs");
        git(&repo, &["config", &format!("filter.lfs.{name}"), &value]);
    }
    std::fs::write(repo.join(".gitattributes"), "*.png filter=lfs -text\n").unwrap();
    git(&repo, &["add", ".gitattributes"]);
    git(&repo, &["commit", "-qm", "pictures are kept in Git LFS"]);
    let picture = "a picture ".repeat(300_000);
    std::fs::write(repo.join("a.png"), &picture).unwrap();
    let add = std::process::Command::new("git")
        .args(["add", "a.png"])
        .current_dir(&repo)
        // As a session's: a computer's own settings may call its git-lfs.
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&add.stderr);
    assert!(!add.status.success(), "{said}");
    assert!(said.contains("a.png belongs in Git LFS"), "{said}");

    let branch = "ended/alice/20261213T000001Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let saved = git(
        &fake.bare("lfs-refused"),
        &["show", &format!("{branch}:a.png")],
    );
    let (pointer, oid) = large(picture.as_bytes());
    assert_eq!(saved, pointer.trim_end());
    assert!(
        fake.large("lfs-refused", &oid)
            .is_some_and(|f| f == picture.as_bytes())
    );
    let _ = std::fs::remove_dir_all(&wd);
}

/// It can't go whole, and another try may send it: the disk has the only one (githost#975).
#[test]
fn an_uncommitted_file_too_large_to_go_whole_fails_the_save_until_its_sent() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "over", &wd);
    std::fs::write(repo.join("film.png"), vec![5; 5000]).unwrap();
    let keep = |branch: &str| {
        let limits = Limits {
            file_bytes: 4000,
            ..Limits::default()
        };
        let c = Ctx {
            limits,
            ..ctx(&fake, "t1", branch)
        };
        ended::keep(&wd, &repo, &c, &http())
    };
    state(&fake).lfs_takes = Some(0);
    let k = keep("ended/alice/20261213T000001Z");
    assert_eq!(k.result, "failed", "{k:?}");
    assert!(k.notes.iter().any(|n| n.contains("film.png")), "{k:?}");
    state(&fake).lfs_takes = None;
    let k = keep("ended/alice/20261213T000002Z");
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(k.left_out.is_empty(), "{k:?}");
    assert!(fake.large("over", &large(&[5; 5000]).1).is_some());
    let _ = std::fs::remove_dir_all(&wd);
}

/// It's here, and may be the only one there is, so it isn't one that nobody has.
#[test]
fn a_large_file_that_cant_be_read_fails_the_save() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "closed", &wd);
    commit_large(&repo, "a.png", b"a picture");
    std::fs::write(repo.join("a.png"), large(b"a picture").0).unwrap();
    let p = githostd::lfs::Pointer::of(&b"a picture"[..]).unwrap();
    let copy = repo.join(".git/lfs").join(p.within());
    std::fs::set_permissions(&copy, std::fs::Permissions::from_mode(0o000)).unwrap();
    // Whoever may read anything, as root may, can't try this.
    if std::fs::read(&copy).is_err() {
        let branch = "ended/alice/20261213T000001Z";
        let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
        assert_eq!(k.result, "failed", "{k:?}");
        assert!(k.notes[0].contains("it couldn't be read"), "{k:?}");
        assert!(!k.notes.iter().any(|n| n.contains("neither")), "{k:?}");
    }
    let _ = std::fs::remove_dir_all(&wd);
}

/// githost answers once for each file, however many paths hold it.
#[test]
fn the_same_large_file_at_two_paths_is_sent_once_and_both_are_saved() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "twice", &wd);
    std::fs::write(repo.join("a.png"), "one picture").unwrap();
    std::fs::write(repo.join("b.png"), "one picture").unwrap();
    state(&fake).lfs_takes = Some(1);
    let branch = "ended/alice/20261213T000001Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    for at in ["a.png", "b.png"] {
        assert_eq!(
            git(&fake.bare("twice"), &["show", &format!("{branch}:{at}")]),
            large(b"one picture").0.trim_end()
        );
    }
    let _ = std::fs::remove_dir_all(&wd);
}

/// An administrator removed it there, and the clone still has it: a save doesn't put it back.
#[test]
fn a_large_file_removed_from_githost_stays_removed_unless_new_work_has_it() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "removed", &wd);
    let oid = commit_large(&repo, "a.png", b"a picture");
    push(&repo, &format!("{}/removed.git", fake.url));
    state(&fake).lfs_removed.insert(oid.clone());
    let keep = |branch: &str| ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    let k = keep("ended/alice/20261213T000001Z");
    assert_eq!(k.result, "nothing", "{k:?}");
    assert!(
        k.notes
            .iter()
            .any(|n| n.contains("a.png") && n.contains("removed from githost")),
        "{k:?}"
    );
    assert!(fake.large("removed", &oid).is_none());
    // A commit of its own that names it, as a push of it would send it.
    std::fs::rename(repo.join("a.png"), repo.join("b.png")).unwrap();
    commit_large(&repo, "b.png", b"a picture");
    std::fs::write(repo.join("c.png"), "another").unwrap();
    commit_large(&repo, "c.png", b"another");
    let k = keep("ended/alice/20261213T000002Z");
    assert_eq!(k.result, "kept", "{k:?}");
    assert!(fake.large("removed", &large(b"another").1).is_some());
    let _ = std::fs::remove_dir_all(&wd);
}

/// What stopped a save is known by what githost answered, and not by a word in a file's name.
#[test]
fn a_file_named_storage_isnt_taken_for_storage_that_ran_out() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "named", &wd);
    commit_large(&repo, "storage limit.png", b"a picture");
    state(&fake).lfs_takes = Some(0);
    let branch = "ended/alice/20261213T000001Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!((k.result, k.because), ("failed", None), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// One that arrives too slowly has the time its size takes, and is then said to be what's slow.
#[test]
fn a_large_file_that_runs_out_of_time_says_so_and_holds_up_no_smaller_one() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "slow", &wd);
    let small = commit_large(&repo, "small.png", b"small");
    commit_large(&repo, "film.png", &[7; 9000]);
    state(&fake).lfs_slow_over = Some(1000);
    let c = Ctx {
        until: Instant::now() + Duration::from_secs(2),
        ..ctx(&fake, "t1", "ended/alice/20261213T000001Z")
    };
    let k = ended::keep(&wd, &repo, &c, &http());
    assert_eq!((k.result, k.because), ("failed", Some("slow")), "{k:?}");
    assert!(k.notes[0].contains("film.png"), "{k:?}");
    assert!(!k.notes[0].contains("small.png"), "{k:?}");
    assert!(fake.large("slow", &small).is_some());
    let _ = std::fs::remove_dir_all(&wd);
}

/// Side by side on a slow connection, none might finish in a try, and the next would begin each again.
#[test]
fn large_files_go_one_after_another() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let wd = tmp("wd");
    let repo = pictures(&fake, "alone", &wd);
    for n in 0..3u8 {
        commit_large(&repo, &format!("{n}.png"), &vec![n; (8 << 20) + 1]);
    }
    let branch = "ended/alice/20261213T000001Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(state(&fake).lfs_large_now, (0, 1));
    let _ = std::fs::remove_dir_all(&wd);
}
