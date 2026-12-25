//! What only a codespace has, as downloads, before githost deletes it (last_zips.rs, githost#925): real git, and no
//! githost to ask, since nothing is pushed.
#![allow(clippy::disallowed_methods)] // sys::command is for the programs githostd starts.
use githostd::ended::{Reach, sign_ins};
use githostd::kept_zip::Out;
use githostd::last_zips::{self, Folder, From, Sent};
use githostd::util::Real;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

const HOST: &str = "https://githost.test";
const NOTE: &str = "About these files.txt";

#[derive(Default)]
struct Stored {
    objects: RefCell<BTreeMap<String, Vec<u8>>>,
    away: bool,
}

impl Out for Stored {
    fn whole(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        if self.away {
            return Err("githost is away".into());
        }
        self.objects.borrow_mut().insert(name.into(), bytes.into());
        Ok(())
    }
    fn start(&self, _: &str) -> Result<String, String> {
        Err("too large for these tests".into())
    }
    fn piece(&self, _: &str, _: &str, _: usize, _: &[u8]) -> Result<String, String> {
        Err("too large for these tests".into())
    }
    fn complete(&self, _: &str, _: &str, _: &[String], _: u64) -> Result<(), String> {
        Err("too large for these tests".into())
    }
    fn abort(&self, _: &str, _: &str) {}
}

impl Stored {
    fn read(&self, name: &str) -> BTreeMap<String, Vec<u8>> {
        let objects = self.objects.borrow();
        let archive = rawzip::ZipArchive::from_slice(&objects[name]).unwrap();
        let mut entries = archive.entries();
        let mut out = BTreeMap::new();
        while let Some(x) = entries.next_entry().unwrap() {
            let name = x.file_path().try_normalize().unwrap().as_ref().to_owned();
            let local = archive.get_entry(x.wayfinder()).unwrap();
            let mut data = Vec::new();
            local
                .verifying_reader(flate2::bufread::DeflateDecoder::new(local.data()))
                .read_to_end(&mut data)
                .unwrap();
            out.insert(name, data);
        }
        out
    }
}

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn dir(name: &str) -> Dir {
    let d = std::env::temp_dir().join(format!("last-zips-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    Dir(d.real().unwrap())
}

fn put(at: PathBuf, text: &str) {
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::fs::write(at, text).unwrap();
}

fn git(at: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=mara", "-c", "user.email=mara@x"])
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(at)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

/// A clone at `at` of `heron/<name>`, all of it pushed.
fn clone(at: &Path, name: &str) {
    std::fs::create_dir_all(at).unwrap();
    git(at, &["init", "-q"]);
    let url = format!("{HOST}/heron/{name}.git");
    git(at, &["remote", "add", "origin", &url]);
    put(at.join("README.md"), "as pushed");
    put(at.join(".gitignore"), ".env\nnode_modules/\n");
    git(at, &["add", "."]);
    git(at, &["commit", "-qm", "first"]);
    git(at, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

fn commit(at: &Path, file: &str, text: &str) {
    put(at.join(file), text);
    git(at, &["add", file]);
    git(at, &["commit", "-qm", file]);
}

fn send(folders: &[Folder], apart: &[PathBuf], out: &Stored) -> (Vec<Sent>, Vec<String>) {
    send_as_far(last_zips::REACH, folders, apart, out)
}

fn send_as_far(
    reach: Reach,
    folders: &[Folder],
    apart: &[PathBuf],
    out: &Stored,
) -> (Vec<Sent>, Vec<String>) {
    let from = From {
        codespace: "Quiet harbor",
        host: HOST,
        folders,
        saved: &[],
        apart,
        reach,
        now: 1_766_000_000,
        stamp: "20261223T000000Z",
    };
    last_zips::send(&from, &ureq::Agent::new_with_defaults(), out)
}

fn home(path: &Path) -> Folder<'_> {
    Folder {
        login: "mara",
        agent: None,
        path,
        except: &[],
        home: true,
    }
}

#[test]
fn a_persons_work_and_an_agents_are_downloads_of_their_own() {
    let d = dir("both");
    let (person, agent) = (d.0.join("home"), d.0.join("agent"));
    clone(&person.join("pushed"), "pushed");
    let mine = person.join("harbor");
    clone(&mine, "harbor");
    commit(&mine, "one.txt", "1");
    commit(&mine, "two.txt", "2");
    put(mine.join("draft.txt"), "not committed");
    put(mine.join(".env"), "KEY=mine");
    put(mine.join("node_modules/a/index.js"), "installed");
    put(person.join("notes/plan.md"), "the plan");
    put(person.join(".claude/.credentials.json"), "a sign-in");
    put(person.join(".bash_history"), "typed");
    let theirs = agent.join("atlas");
    clone(&theirs, "atlas");
    commit(&theirs, "map.txt", "a map");

    let out = Stored::default();
    let folders = [
        home(&person),
        Folder {
            login: "mara/scout",
            agent: Some("mara/scout"),
            path: &agent,
            except: &[],
            home: false,
        },
    ];
    let (sent, failed) = send(&folders, &[], &out);
    assert!(failed.is_empty(), "{failed:?}");
    let said: Vec<_> = sent
        .iter()
        .map(|s| {
            assert_eq!(s.bytes, out.objects.borrow()[&s.name].len() as u64);
            (
                s.agent.as_deref(),
                s.repository.as_deref(),
                s.commits,
                s.files,
                s.missing,
            )
        })
        .collect();
    assert_eq!(
        said,
        [
            (None, Some("heron/harbor"), 2, 4, 0),
            (None, None, 0, 1, 0),
            (Some("mara/scout"), Some("heron/atlas"), 1, 1, 0),
        ],
        "and nothing for the clone that was all pushed"
    );

    let harbor = out.read(&sent[0].name);
    assert_eq!(
        harbor.keys().collect::<Vec<_>>(),
        [
            NOTE,
            "commits.bundle",
            "files/draft.txt",
            "files/one.txt",
            "files/two.txt",
            "ignored/.env"
        ]
    );
    assert_eq!(harbor["ignored/.env"], b"KEY=mine");
    let loose = out.read(&sent[1].name);
    assert_eq!(
        loose.keys().collect::<Vec<_>>(),
        [NOTE, "notes/plan.md"],
        "never what's hidden in the home"
    );
    assert!(
        !person.join(".githost-kept").exists() && !agent.join(".githost-kept").exists(),
        "the disk is as it was"
    );

    // In another clone, as its note says.
    let other = d.0.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let bundle = d.0.join("commits.bundle");
    std::fs::write(&bundle, &harbor["commits.bundle"]).unwrap();
    git(&d.0, &["clone", "-q", mine.to_str().unwrap(), "other"]);
    git(&other, &["reset", "-q", "--hard", "HEAD~2"]);
    let note = String::from_utf8(harbor[NOTE].clone()).unwrap();
    assert!(note.contains("Quiet harbor"), "{note}");
    let name = note
        .lines()
        .find_map(|l| l.trim().strip_prefix("git fetch /path/to/commits.bundle "))
        .unwrap();
    git(&other, &["fetch", "-q", bundle.to_str().unwrap(), name]);
    assert_eq!(
        git(&other, &["show", "FETCH_HEAD:draft.txt"]),
        "not committed"
    );
    assert_eq!(
        git(&other, &["log", "--format=%s", "-2", "FETCH_HEAD^"]),
        "two.txt\none.txt"
    );
}

#[test]
fn a_home_that_is_a_clone_gives_no_sign_in() {
    let d = dir("dotfiles");
    clone(&d.0, "dotfiles");
    put(d.0.join(".vimrc"), "set number");
    put(d.0.join(".claude/.credentials.json"), "a sign-in");
    put(d.0.join(".claude.json"), "an account");
    // Two they've committed: one pushed long ago and one not, both changed since.
    put(d.0.join(".netrc"), "as committed");
    git(&d.0, &["add", ".netrc"]);
    git(&d.0, &["commit", "-qm", "netrc"]);
    git(&d.0, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    commit(&d.0, ".git-credentials", "as committed");
    put(d.0.join(".netrc"), "a newer one");
    put(d.0.join(".git-credentials"), "a newer one");
    let out = Stored::default();
    let apart = sign_ins(&d.0);
    let (sent, failed) = send(&[home(&d.0)], &apart, &out);
    assert!(failed.is_empty(), "{failed:?}");
    assert_eq!(sent.len(), 1);
    let zip = out.read(&sent[0].name);
    assert!(zip.contains_key("files/.vimrc"));
    assert!(
        !zip.keys()
            .any(|k| k.contains(".claude") || k.contains(".netrc") || k.contains(".git-cred")),
        "{:?}",
        zip.keys()
    );
    // Nor in the commits: read whole, as a clone would.
    let bundle = d.0.join("b.bundle");
    std::fs::write(&bundle, &zip["commits.bundle"]).unwrap();
    git(
        &d.0,
        &[
            "fetch",
            "-q",
            bundle.to_str().unwrap(),
            "refs/heads/ended/mara/20261223T000000Z",
        ],
    );
    let names = git(&d.0, &["ls-tree", "-r", "--name-only", "FETCH_HEAD"]);
    assert_eq!(
        names,
        ".git-credentials\n.gitignore\n.netrc\n.vimrc\nREADME.md"
    );
    for name in [".netrc", ".git-credentials"] {
        let is = git(&d.0, &["show", &format!("FETCH_HEAD:{name}")]);
        assert_eq!(is, "as committed", "{name}");
    }
}

#[test]
fn a_claude_folder_that_is_a_clone_gives_no_sign_in() {
    let d = dir("claude");
    let at = d.0.join(".claude");
    clone(&at, "claude");
    put(at.join("agents/scout.md"), "a helper of theirs");
    put(at.join(".credentials.json"), "a sign-in");
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &sign_ins(&d.0), &out);
    assert!(failed.is_empty(), "{failed:?}");
    let zip = out.read(&sent[0].name);
    assert_eq!(
        zip.keys().collect::<Vec<_>>(),
        [NOTE, "commits.bundle", "files/agents/scout.md"]
    );
    let bundle = d.0.join("b.bundle");
    std::fs::write(&bundle, &zip["commits.bundle"]).unwrap();
    let name = "refs/heads/ended/mara/20261223T000000Z";
    git(&at, &["fetch", "-q", bundle.to_str().unwrap(), name]);
    assert_eq!(
        git(&at, &["ls-tree", "-r", "--name-only", "FETCH_HEAD"]),
        ".gitignore\nREADME.md\nagents/scout.md"
    );
}

/// Unreadable by whoever runs this, or None: root reads everything.
#[cfg(unix)]
fn closed(at: &Path) -> Option<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o000)).unwrap();
    let opens = std::fs::read_dir(at).is_ok() || std::fs::File::open(at).is_ok();
    (!opens).then_some(())
}

#[cfg(unix)]
#[test]
fn what_cannot_be_read_in_a_clone_is_said_and_the_rest_is_there() {
    use std::os::unix::fs::PermissionsExt;
    let d = dir("closed");
    // All that changed in one is a file that can't be read.
    let only = d.0.join("only");
    clone(&only, "only");
    put(only.join("README.md"), "changed");
    // Another has commits too, and a folder nobody can look in.
    let more = d.0.join("work");
    clone(&more, "work");
    commit(&more, "one.txt", "1");
    put(more.join("README.md"), "changed");
    put(more.join("shut/in.txt"), "in");
    let all = [
        only.join("README.md"),
        more.join("README.md"),
        more.join("shut"),
    ];
    if all.iter().any(|at| closed(at).is_none()) {
        return;
    }
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    std::fs::set_permissions(more.join("shut"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(failed.is_empty(), "{failed:?}");
    let said: Vec<_> = sent
        .iter()
        .map(|s| (s.commits, s.files, s.missing, s.files_only))
        .collect();
    assert_eq!(said, [(0, 0, 1, false), (1, 1, 2, false)]);
    let zip = out.read(&sent[1].name);
    let not_here = String::from_utf8(zip["Not here.txt"].clone()).unwrap();
    assert!(
        not_here.contains("files/README.md\n") && not_here.contains("files/shut\n"),
        "{not_here}"
    );
    // As it was committed, rather than deleted.
    let bundle = d.0.join("b.bundle");
    std::fs::write(&bundle, &zip["commits.bundle"]).unwrap();
    let name = "refs/heads/ended/mara/20261223T000000Z";
    git(&more, &["fetch", "-q", bundle.to_str().unwrap(), name]);
    assert_eq!(git(&more, &["show", "FETCH_HEAD:README.md"]), "as pushed");
}

#[test]
fn commits_go_straight_into_the_download_and_one_that_cannot_be_read_is_said() {
    let d = dir("damaged");
    let at = d.0.join("harbor");
    clone(&at, "harbor");
    commit(&at, "one.txt", "only in the first commit");
    commit(&at, "one.txt", "2");
    // A file where a bundle would be written: nothing is, so nothing is lost for want of room.
    put(d.0.join(".githost-kept"), "in the way");
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert!(failed.is_empty(), "{failed:?}");
    assert_eq!((sent[0].commits, sent[0].files_only), (2, false));

    // One of its objects is gone from the disk.
    let gone = git(&at, &["rev-parse", "HEAD~1:one.txt"]);
    let object = at.join(".git/objects").join(&gone[..2]).join(&gone[2..]);
    std::fs::remove_file(object).unwrap();
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert!(failed.is_empty(), "{failed:?}");
    let one = &sent[0];
    assert_eq!((one.commits, one.missing, one.files_only), (0, 1, false));
    let zip = out.read(&one.name);
    assert_eq!(zip["files/one.txt"], b"2");
    let says = |name: &str| String::from_utf8(zip[name].clone()).unwrap();
    assert!(says(NOTE).contains("Not all the commits of main could be read"));
    assert!(says("Not here.txt").contains(".git (git's own)"));
    // The files are in it as a commit too.
    let bundle = d.0.join("b.bundle");
    std::fs::write(&bundle, &zip["commits.bundle"]).unwrap();
    let name = "refs/heads/ended/mara/20261223T000000Z";
    git(&at, &["fetch", "-q", bundle.to_str().unwrap(), name]);
    assert_eq!(git(&at, &["show", "FETCH_HEAD:one.txt"]), "2");
}

/// What git-lfs would commit in place of `text`: its pointer; and where it keeps its own copy.
fn pointer_to(text: &str) -> (String, String) {
    let sha: String = Sha256::digest(text)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    (
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{sha}\nsize {}\n",
            text.len()
        ),
        format!("objects/{}/{}/{sha}", &sha[..2], &sha[2..4]),
    )
}

/// A codespace has git-lfs, which puts a file where git holds a pointer to it (githost#1010).
#[test]
fn a_file_git_lfs_put_in_place_is_a_change_only_once_somebody_changes_it() {
    let d = dir("lfs-in-place");
    let at = d.0.join("atlas");
    clone(&at, "atlas");
    commit(
        &at,
        ".gitattributes",
        "*.png filter=lfs diff=lfs merge=lfs -text\n",
    );
    let kept = at.join(".git/lfs");
    let names = ["map.png", "chart.png"];
    for name in names {
        let (pointer, copy) = pointer_to(name);
        // As git-lfs commits it, on a machine that may not have git-lfs.
        put(at.join(name), &pointer);
        git(&at, &["-c", "filter.lfs.clean=cat", "add", name]);
        git(&at, &["commit", "-qm", name]);
        put(kept.join(copy), name);
        put(at.join(name), name);
    }
    git(&at, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    let out = Stored::default();
    assert_eq!(send(&[home(&d.0)], &[], &out), (vec![], vec![]));

    // As long as it was, and not what it was.
    put(at.join("map.png"), "mop.png");
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert_eq!(failed, Vec::<String>::new());
    assert_eq!((sent[0].commits, sent[0].files), (0, 1));
    let zip = out.read(&sent[0].name);
    assert!(
        zip.iter()
            .any(|(at, holds)| at.ends_with("map.png") && holds == b"mop.png")
    );
    assert!(!zip.keys().any(|at| at.ends_with("chart.png")));
}

#[test]
fn files_kept_in_git_lfs_come_with_the_commits_that_only_point_to_them() {
    let d = dir("lfs");
    let at = d.0.join("atlas");
    clone(&at, "atlas");
    let kept = at.join(".git/lfs");
    // Two versions of one, both git-lfs's own; then its copy gone, and the file in its place; one nobody brought; and
    // one that's been cut short.
    let [old, new, placed, never, cut] = [
        "the old map",
        "the new map",
        "in its place",
        "elsewhere",
        "cut short",
    ]
    .map(|t| (t, pointer_to(t)));
    for (text, (pointer, copy)) in [&old, &new] {
        commit(&at, "map.png", pointer);
        put(kept.join(copy), text);
    }
    commit(&at, "chart.png", &placed.1.0);
    commit(&at, "far.png", &never.1.0);
    commit(&at, "cut.png", &cut.1.0);
    put(kept.join(&cut.1.1), "cut");
    put(at.join("chart.png"), placed.0);
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert_eq!(failed, Vec::<String>::new());
    assert_eq!((sent[0].commits, sent[0].missing), (5, 1));
    let zip = out.read(&sent[0].name);
    for (text, (_, copy)) in [&old, &new, &placed] {
        assert_eq!(zip[&format!("lfs/{copy}")], text.as_bytes());
    }
    let named = |name: &str| String::from_utf8(zip[name].clone()).unwrap();
    for (_, (_, copy)) in [&never, &cut] {
        assert!(!zip.contains_key(&format!("lfs/{copy}")));
    }
    assert!(named(NOTE).contains("git lfs checkout"));
    assert!(named(NOTE).contains("far.png"));
    assert!(!named(NOTE).contains("cut.png"));
    assert!(named("Not here.txt").contains("cut.png (kept in Git LFS)"));

    // Kept where the repository's settings say.
    let elsewhere = d.0.join(".lfs-kept");
    std::fs::rename(&kept, &elsewhere).unwrap();
    git(&at, &["config", "lfs.storage", "../../.lfs-kept"]);
    let out = Stored::default();
    let (sent, _) = send(&[home(&d.0)], &[], &out);
    let zip = out.read(&sent[0].name);
    assert_eq!(zip[&format!("lfs/{}", old.1.1)], old.0.as_bytes());
}

#[test]
fn work_never_pushed_anywhere_comes_back_as_its_note_says() {
    let d = dir("own");
    let at = d.0.join("home/own");
    std::fs::create_dir_all(&at).unwrap();
    git(&at, &["init", "-q"]);
    commit(&at, "mine.txt", "mine");
    put(at.join("draft.txt"), "not committed");
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0.join("home"))], &[], &out);
    assert!(failed.is_empty(), "{failed:?}");
    let zip = out.read(&sent[0].name);
    let note = String::from_utf8(zip[NOTE].clone()).unwrap();
    assert!(
        note.contains("in the repository in the folder `own` in the codespace Quiet harbor"),
        "{note}"
    );
    assert!(!note.contains("In a clone"), "{note}");

    let new = d.0.join("new");
    std::fs::create_dir_all(&new).unwrap();
    let bundle = d.0.join("commits.bundle");
    std::fs::write(&bundle, &zip["commits.bundle"]).unwrap();
    let typed: Vec<_> = note
        .lines()
        .filter_map(|l| l.strip_prefix("  git "))
        .collect();
    assert_eq!(typed.len(), 3, "{note}");
    for line in typed {
        let line = line.replace("/path/to/commits.bundle", bundle.to_str().unwrap());
        git(&new, &line.split(' ').collect::<Vec<_>>());
    }
    assert_eq!(
        git(&new, &["log", "--format=%s", "HEAD^"]),
        "mine.txt",
        "their commit, under the one with the draft"
    );
    for (file, text) in [("mine.txt", "mine"), ("draft.txt", "not committed")] {
        assert_eq!(std::fs::read_to_string(new.join(file)).unwrap(), text);
    }
}

#[test]
fn a_clone_git_cannot_read_gives_its_files() {
    let d = dir("unreadable");
    let at = d.0.join("odd");
    clone(&at, "odd");
    put(at.join("work.txt"), "work");
    put(at.join(".git/objects/info/alternates"), "/elsewhere\n");
    let out = Stored::default();
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert!(failed.is_empty(), "{failed:?}");
    assert_eq!(
        (sent.len(), sent[0].commits, sent[0].files_only),
        (1, 0, true)
    );
    let zip = out.read(&sent[0].name);
    assert!(zip.contains_key("files/work.txt"));
    assert!(!zip.keys().any(|k| k.contains(".git/")), "{:?}", zip.keys());
}

#[test]
fn a_search_that_stops_short_is_said_with_what_it_found() {
    let d = dir("short");
    for name in ["a", "b/deep"] {
        clone(&d.0.join(name), "harbor");
        commit(&d.0.join(name), "one.txt", "1");
    }
    let out = Stored::default();
    let reach = Reach {
        folders: 2,
        ..last_zips::REACH
    };
    let (sent, failed) = send_as_far(reach, &[home(&d.0)], &[], &out);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(failed.len(), 1);
    assert!(failed[0].contains("too many folders"), "{failed:?}");
}

#[test]
fn one_that_could_not_be_sent_is_said_and_leaves_the_disk_as_it_was() {
    let d = dir("away");
    clone(&d.0.join("harbor"), "harbor");
    commit(&d.0.join("harbor"), "one.txt", "1");
    let out = Stored {
        away: true,
        ..Stored::default()
    };
    let (sent, failed) = send(&[home(&d.0)], &[], &out);
    assert!(sent.is_empty());
    assert_eq!(failed.len(), 1);
    assert!(failed[0].contains("githost is away"), "{failed:?}");
    assert!(!d.0.join(".githost-kept").exists());
}

#[test]
fn a_clone_is_on_githost_however_its_address_is_written() {
    let on = |url: &str| last_zips::on_githost("https://githost.test/", url);
    for url in [
        "https://githost.test/mona/atlas.git",
        "https://githost.test/mona/atlas/",
        "https://mona:made-up@githost.test/mona/atlas",
        "HTTPS://GitHost.test//mona/atlas.git/",
        "git@githost.test:mona/atlas.git",
        "ssh://git@githost.test/mona/atlas",
    ] {
        assert_eq!(on(url).as_deref(), Some("mona/atlas"), "{url}");
    }
    for url in [
        "https://githost.test.example/mona/atlas",
        "https://elsewhere.example/githost.test/mona/atlas",
        "/srv/git/mona/atlas",
    ] {
        assert_eq!(on(url), None, "{url}");
    }
}
