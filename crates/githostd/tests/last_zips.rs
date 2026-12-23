//! What only a codespace has, as downloads, before githost deletes it (last_zips.rs, githost#925): real git, and no
//! githost to ask, since nothing is pushed.
use githostd::kept_zip::Out;
use githostd::last_zips::{self, Folder, From, Sent};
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
    Dir(d.canonicalize().unwrap())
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
    let from = From {
        codespace: "Quiet harbor",
        host: HOST,
        folders,
        saved: &[],
        apart,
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
    let out = Stored::default();
    let apart = [d.0.join(".claude"), d.0.join(".claude.json")];
    let (sent, failed) = send(&[home(&d.0)], &apart, &out);
    assert!(failed.is_empty(), "{failed:?}");
    assert_eq!(sent.len(), 1);
    let zip = out.read(&sent[0].name);
    assert!(zip.contains_key("files/.vimrc"));
    assert!(
        !zip.keys().any(|k| k.contains(".claude")),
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
    assert_eq!(names, ".gitignore\n.vimrc\nREADME.md");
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
    assert_eq!((sent.len(), sent[0].commits), (1, 0));
    let zip = out.read(&sent[0].name);
    assert!(zip.contains_key("files/work.txt"));
    assert!(!zip.keys().any(|k| k.contains(".git/")), "{:?}", zip.keys());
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
