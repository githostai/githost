//! Files kept in Git LFS, where an agent works (githost#956). git holds a pointer to each: its size and its
//! SHA-256. The program git-lfs puts the file in its place on disk, and a pointer in its place in a commit.
//!
//! git ignores a filter it has no settings for, and says nothing. So an agent whose git didn't know git-lfs would
//! see each of these files as changed, and commit it whole, into the history of everybody who clones.
//! [`settings`] are for the agent's own git: with git-lfs where it's installed, and where it isn't, a refusal
//! ([`clean`]) that says why.
//!
//! **A clone githost-runner makes brings pointers, and the files after** ([`ready`], then [`bring`]), so nobody waits
//! for them to begin. Up to [`LIMIT`] of them come by themselves. [`NOTE`], in the clone's `.git`, is there while any
//! of them isn't, and says which and what to do.

use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

type Res<T> = Result<T, String>;

/// A clone, a pull or a switch goes on when a file isn't on githost, leaving its pointer. git-lfs would stop there,
/// and an agent would have no repository for want of one picture.
pub const GO_ON: (&str, &str) = ("GIT_LFS_SKIP_DOWNLOAD_ERRORS", "1");

/// A clone brings pointers alone.
pub const POINTERS: (&str, &str) = ("GIT_LFS_SKIP_SMUDGE", "1");

/// How much a clone brings by itself, in all. A repository may hold far more than its agent's work needs, or its disk
/// has room for. Past this none come, so nobody has to work out which did.
const LIMIT: u64 = 1_000_000_000;

/// In a clone's `.git`, while a file kept in Git LFS isn't in it: which, and what to do, for whoever works there.
pub const NOTE: &str = "githost-large-files";
/// How it begins while they're on their way.
const COMING: &str =
    "githost-runner is bringing this repository's large files now, in the background.";
/// What's at a path until its file is there.
const POINTER_THERE: &str =
    "What's at the path of one that isn't here is a pointer: a few lines of text that name it.";

/// Files and folders named in a note, at most.
const NAMED: usize = 20;

/// A pointer is under this, as git-lfs has it.
pub const MAX_POINTER: usize = 1024;

/// What a pointer stands for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pointer {
    /// The file's SHA-256, in hex.
    pub oid: String,
    pub bytes: u64,
}

impl Pointer {
    /// As git-lfs writes one.
    pub fn text(&self) -> String {
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {}\n",
            self.oid, self.bytes
        )
    }

    /// The one that `file` would have.
    pub fn of(mut file: impl Read) -> std::io::Result<Pointer> {
        let (mut sha, mut bytes) = (Sha256::new(), 0);
        let mut some = vec![0; 1 << 16];
        loop {
            match file.read(&mut some)? {
                0 => break,
                n => {
                    sha.update(&some[..n]);
                    bytes += n as u64;
                }
            }
        }
        Ok(Pointer {
            oid: crate::util::hex(&sha.finalize()),
            bytes,
        })
    }

    /// Where git-lfs keeps its own copy, in the folder it keeps them in: `lfs` in a clone's git folder.
    pub fn copy(&self) -> std::path::PathBuf {
        ["objects", &self.oid[..2], &self.oid[2..4], &self.oid]
            .iter()
            .collect()
    }
}

/// The pointer that's all of `held`, if it's one.
pub fn pointer(held: &[u8]) -> Option<Pointer> {
    if held.len() >= MAX_POINTER {
        return None;
    }
    let text = std::str::from_utf8(held).ok()?;
    let mut lines = text.lines();
    let version = lines.next()?.strip_prefix("version ")?;
    if ![
        "https://git-lfs.github.com/spec/v1",
        "https://hawser.github.com/spec/v1",
    ]
    .contains(&version)
    {
        return None;
    }
    let (mut oid, mut bytes) = (None, None);
    for line in lines {
        match line.split_once(' ') {
            Some(("oid", v)) => oid = v.strip_prefix("sha256:"),
            Some(("size", v)) => bytes = v.parse().ok(),
            _ => {}
        }
    }
    let oid = oid.filter(|o| o.len() == 64 && o.bytes().all(|b| b.is_ascii_hexdigit()))?;
    Some(Pointer {
        oid: oid.to_ascii_lowercase(),
        bytes: bytes?,
    })
}

/// Whether `file` holds what `of` stands for. Read a little at a time: it may be large.
pub fn is_file_of(of: &Pointer, mut file: impl Read) -> bool {
    let mut sha = Sha256::new();
    let mut some = vec![0; 1 << 16];
    loop {
        match file.read(&mut some) {
            Ok(0) => return crate::util::hex(&sha.finalize()) == of.oid,
            Ok(n) => sha.update(&some[..n]),
            Err(_) => return false,
        }
    }
}

/// Whether git finds git-lfs, given `path` as its PATH. git is asked, since Windows' has git-lfs in a folder of its own.
pub fn installed(path: &str) -> bool {
    Command::new("git")
        .args(["lfs", "version"])
        .env("PATH", path)
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|o| o.status.success())
}

/// What an agent's own git is told of git-lfs, each a setting's name and value. `runner` is githost-runner, as a
/// shell reads it.
///
/// With it installed, they're what `git lfs install` writes. Without, `git add` of such a file is refused by
/// [`clean`], until somebody installs git-lfs: each command looks for it again.
pub fn settings(installed: bool, runner: &str) -> Vec<(&'static str, String)> {
    if installed {
        return vec![
            ("clean", "git-lfs clean -- %f".into()),
            ("smudge", "git-lfs smudge -- %f".into()),
            ("process", "git-lfs filter-process".into()),
            ("required", "true".into()),
        ];
    }
    let or = |with: &str, without: &str| {
        format!(
            "if command -v git-lfs >/dev/null 2>&1; then git-lfs {with} -- %f; else {without}; fi"
        )
    };
    vec![
        ("clean", or("clean", &format!("{runner} lfs-clean %f"))),
        ("smudge", or("smudge", "cat")),
        ("required", "true".into()),
    ]
}

/// `githost-runner lfs-system`: [`settings`] for every git on this machine, as its image is built (Dockerfile). An
/// agent's git has its own. This is for a person's terminal, whose git would otherwise commit such a file whole and say
/// nothing. Whatever a base image had there goes, since it may call a git-lfs that's no longer there.
pub fn for_every_git() -> Res<()> {
    let git = |args: &[&str]| {
        Command::new("git")
            .args(["config", "--system"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())
    };
    // Refused where there's no such section, which is as well.
    git(&["--remove-section", "filter.lfs"])?;
    let runner = std::env::current_exe().map_err(|e| e.to_string())?;
    for (name, value) in settings(false, &format!("'{}'", runner.display())) {
        let set = git(&[&format!("filter.lfs.{name}"), &value])?;
        if !set.status.success() {
            return Err(String::from_utf8_lossy(&set.stderr).trim().to_string());
        }
    }
    Ok(())
}

/// `githost-runner lfs-clean <path>`: git's filter for a file on its way into a commit, where there's no git-lfs. A
/// pointer goes in as it is. So does a file git already holds whole, since refusing that would stop even
/// `git status` in a repository where somebody once committed one. Any other is refused. Its exit status.
///
/// A running session keeps this command through an upgrade of githost-runner, so a newer one goes on answering it.
pub fn clean(path: &str, mut from: impl Read, mut to: impl Write) -> i32 {
    let mut head = Vec::new();
    if let Err(e) = from
        .by_ref()
        .take(MAX_POINTER as u64)
        .read_to_end(&mut head)
    {
        eprintln!("{path}: {e}");
        return 1;
    }
    // An empty file is its own pointer, as git-lfs has it.
    if !head.is_empty() && pointer(&head).is_none() && !held_whole(path) {
        // On githost's own machine a save doesn't send what git-lfs would have put aside (githost#975).
        let what_to_do = if Path::new(crate::runner::IMAGE_ENV).exists() {
            "leave the file where it is, uncommitted, and commit your other files by name. When an agent ends, what it \
             left uncommitted is saved with the rest of its work, this file whole. An agent tells the person it works \
             for, who can add the file from a computer that has git-lfs (https://git-lfs.com)."
        } else {
            "install git-lfs (https://git-lfs.com), or ask the person whose computer this is to, then add the file \
             again. Until then, add your other files by name and commit those."
        };
        eprintln!(
            "{path} belongs in Git LFS (.gitattributes says so), and git-lfs isn't installed here. Added without it, \
             the whole file would stay in the repository's history for everybody who clones it, for good.\n\
             What to do: {what_to_do} Changing .gitattributes to get past this would do the harm it's there to prevent."
        );
        return 1;
    }
    match to
        .write_all(&head)
        .and_then(|()| std::io::copy(&mut from, &mut to))
        .and_then(|_| to.flush())
    {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{path}: {e}");
            1
        }
    }
}

/// Whether git's index holds the file at `path` itself, and not a pointer to it. git runs a filter at the top of the
/// working tree, with paths from there.
fn held_whole(path: &str) -> bool {
    let name = format!(":{path}");
    let git = |what: &str| {
        std::process::Command::new("git")
            .args(["cat-file", what, &name])
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
    };
    let Some(bytes) = git("-s")
        .and_then(|b| String::from_utf8(b).ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    else {
        return false;
    };
    bytes >= MAX_POINTER || git("blob").is_some_and(|held| pointer(&held).is_none())
}

/// git in a clone, as githost-runner runs it there, with `env`. It knows git-lfs whether or not the person's own settings
/// do: without them, git-lfs's own git would stage each file whole.
fn git_in(work: &Path, env: &[(String, String)], args: &[&str]) -> Command {
    let mut c = Command::new("git");
    c.args(crate::clones::UNTRUSTED)
        .args(crate::clones::no_hooks());
    for (k, v) in settings(true, "") {
        c.args(["-c", &format!("filter.lfs.{k}={v}")]);
    }
    c.args(args)
        .current_dir(work)
        .env(crate::clones::PROTOCOLS.0, crate::clones::PROTOCOLS.1)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    c
}

/// A clone just made with [`POINTERS`], before anybody works in it: where it uses Git LFS, git-lfs's own hooks, without
/// which a push would send a pointer and never its file, and the note that its files are still to come.
pub fn ready(work: &Path) {
    let git_dir = work.join(".git");
    // It fails where nothing matches, and where nothing has been committed.
    let attributes = ["grep", "-q", "filter=lfs", "HEAD", "--", "*.gitattributes"];
    if crate::clones::git(&git_dir, &attributes, &[], None).is_err() {
        return;
    }
    // The clone is good without its note, on a disk too full to write one.
    let note = |said: &str| {
        let _ = std::fs::write(git_dir.join(NOTE), format!("{said}\n{POINTER_THERE}\n"));
    };
    if !installed(&std::env::var("PATH").unwrap_or_default()) {
        return note(
            "This repository keeps files in Git LFS, and git-lfs isn't installed here. With it (https://git-lfs.com), \
             `git lfs pull` brings them.",
        );
    }
    // Its own folder, over any the person's settings name for all their repositories.
    let hooks = format!("core.hooksPath={}", git_dir.join("hooks").display());
    let done = git_in(work, &[], &["-c", &hooks, "lfs", "update"]).output();
    let failed = match &done {
        Ok(o) if o.status.success() => return note(COMING),
        Ok(o) => String::from_utf8_lossy(&o.stderr).trim().to_string(),
        Err(e) => e.to_string(),
    };
    note(&format!(
        "This repository keeps files in Git LFS, and git-lfs couldn't be set up in this clone ({failed}). Before you \
         push one, run `git lfs update` here. `git lfs pull` brings them."
    ));
}

/// Whether the files of the clone at `work` are still to be brought.
pub fn to_come(work: &Path) -> bool {
    std::fs::read_to_string(work.join(".git").join(NOTE)).is_ok_and(|n| n.starts_with(COMING))
}

/// One file kept in Git LFS, as `git lfs ls-files` tells of it.
#[derive(serde::Deserialize)]
struct Listed {
    name: String,
    size: u64,
    oid: String,
}

impl Listed {
    /// git-lfs's own copy of it, where there is one.
    fn copy(&self, work: &Path) -> PathBuf {
        work.join(".git/lfs/objects")
            .join(&self.oid[..2])
            .join(&self.oid[2..4])
            .join(&self.oid)
    }

    /// Its pointer is at its path still. What git-lfs itself says (`checkout`) counts one somebody changed or deleted
    /// since as not there either.
    fn away(&self, work: &Path) -> bool {
        let mut held = Vec::new();
        crate::ended::open_itself(&work.join(crate::memory::path_of(&self.name)))
            .and_then(|f| f.take(MAX_POINTER as u64).read_to_end(&mut held))
            .is_ok_and(|_| pointer(&held).is_some_and(|p| p.oid == self.oid))
    }

    /// The file itself is at its path, as nobody has changed it.
    fn came(&self, work: &Path) -> bool {
        let at = work.join(crate::memory::path_of(&self.name));
        let of = Pointer {
            oid: self.oid.clone(),
            bytes: self.size,
        };
        crate::ended::open_itself(&at)
            .is_ok_and(|f| f.metadata().is_ok_and(|m| m.len() == of.bytes) && is_file_of(&of, f))
    }
}

/// Pointers put back where git-lfs was stopped as it wrote a file in its place, which left the start of it there. It
/// would be taken for somebody's change, and never come. Known by git-lfs's own copy, which is whole or not there.
fn cut_short(work: &Path, files: &[Listed]) {
    for f in files
        .iter()
        .filter(|f| f.oid.len() == 64 && f.oid.is_ascii())
    {
        let file = work.join(crate::memory::path_of(&f.name));
        let short = crate::ended::open_itself(&file).is_ok_and(|there| {
            there.metadata().is_ok_and(|m| m.len() < f.size) && begins(&f.copy(work), there)
        });
        if short {
            // Not through a link, and the index is left alone: somebody's git may have it.
            let _ = git_in(work, &[], &["checkout-index", "-q", "-f", "--", &f.name])
                .env(POINTERS.0, POINTERS.1)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// Whether the file at `whole` begins with all that `start` holds.
fn begins(whole: &Path, start: impl Read) -> bool {
    let Ok(whole) = crate::ended::open_itself(whole) else {
        return false;
    };
    let (mut whole, mut start) = (BufReader::new(whole), BufReader::new(start));
    loop {
        let (Ok(a), Ok(b)) = (whole.fill_buf(), start.fill_buf()) else {
            return false;
        };
        if b.is_empty() {
            return true;
        }
        let n = a.len().min(b.len());
        if n == 0 || a[..n] != b[..n] {
            return false;
        }
        whole.consume(n);
        start.consume(n);
    }
}

fn listed(work: &Path) -> Res<Vec<Listed>> {
    #[derive(serde::Deserialize)]
    struct Files {
        files: Option<Vec<Listed>>,
    }
    let o = git_in(work, &[], &["lfs", "ls-files", "--json"])
        .output()
        .map_err(|e| format!("git lfs ls-files: {e}"))?;
    if !o.status.success() {
        let said = String::from_utf8_lossy(&o.stderr);
        return Err(format!("git lfs ls-files: {}", said.trim()));
    }
    let files: Files =
        serde_json::from_slice(&o.stdout).map_err(|e| format!("git lfs ls-files: {e}"))?;
    Ok(files.files.unwrap_or_default())
}

/// How a clone's files came.
#[derive(Debug, PartialEq, Eq)]
pub enum Came {
    /// There were none to bring.
    Nothing,
    All(u64),
    /// Not all of them, and the note says which: how many of how many bytes aren't there.
    Not(usize, u64),
}

/// The files of the clone at `work` whose note says they're to come, with `env`'s credentials. Somebody may be working
/// there: git-lfs replaces a pointer nobody has changed, and nothing else. `keep`: git-lfs's own copies stay too. Without
/// them it fetches one again when it's next asked for it, and the clone is half as large to save. Only copies of what was
/// asked for go, since those are on githost: one of what somebody commits meanwhile may be the only one there is.
/// Stopped partway, as by its session's sleep, it's an error and the note stays as it was: the next wake asks again.
pub fn bring(
    work: &Path,
    env: &[(String, String)],
    keep: bool,
    live: &dyn Fn() -> bool,
) -> Res<Came> {
    if !to_come(work) {
        return Ok(Came::Nothing);
    }
    let note = work.join(".git").join(NOTE);
    let write = |said: String| std::fs::write(&note, said).map_err(|e| format!("{NOTE}: {e}"));
    let files = match listed(work) {
        Ok(files) => files,
        Err(e) => {
            write(format!(
                "This repository keeps files in Git LFS, and githost-runner couldn't tell how much: {e}\n\
                 `git lfs pull` brings them.\n{POINTER_THERE}\n"
            ))?;
            return Err(e);
        }
    };
    cut_short(work, &files);
    let asked: Vec<&Listed> = files.iter().filter(|f| f.away(work)).collect();
    let bytes = bytes_of(&asked);
    if bytes > LIMIT {
        write(too_much(&asked, bytes))?;
        return Ok(Came::Not(asked.len(), bytes));
    }
    let failed = pull(work, env, live)?;
    let away: Vec<&Listed> = asked.iter().copied().filter(|f| f.away(work)).collect();
    seen(work, &asked);
    if !keep {
        for f in asked.iter().filter(|f| f.oid.len() == 64) {
            let _ = std::fs::remove_file(f.copy(work));
        }
    }
    if away.is_empty() {
        std::fs::remove_file(&note).map_err(|e| format!("{NOTE}: {e}"))?;
        return Ok(Came::All(bytes));
    }
    write(missing(&away, failed.as_deref()))?;
    Ok(Came::Not(away.len(), bytes_of(&away)))
}

/// git's index told that those of `files` that came are as git holds them. git-lfs does that itself, unless somebody's
/// git held the index just then, and says nothing: each would show as changed from then on, since the index has its
/// pointer's size. git takes a file it's named for a change to stage, so only one that's what its pointer stands for is
/// named, and its pointer is what's staged.
fn seen(work: &Path, files: &[&Listed]) {
    for _ in 0..20 {
        if !work.join(".git/index.lock").exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    let Ok(changed) = git_in(work, &[], &["diff-files", "--name-only", "-z"]).output() else {
        return;
    };
    let changed: BTreeSet<&[u8]> = changed.stdout.split(|b| *b == 0).collect();
    let names: String = files
        .iter()
        .filter(|f| changed.contains(f.name.as_bytes()) && f.came(work))
        .map(|f| format!("{}\0", f.name))
        .collect();
    if names.is_empty() {
        return;
    }
    let refresh = ["update-index", "-q", "--refresh", "-z", "--stdin"];
    let Ok(mut child) = git_in(work, &[], &refresh)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut to) = child.stdin.take() {
        let _ = to.write_all(names.as_bytes());
    }
    let _ = child.wait();
}

/// `git lfs pull`, stopped when `live` says so. What it said when not every file came. One that something else stopped is
/// an error: a session's sleep stops whatever works in its folder.
fn pull(work: &Path, env: &[(String, String)], live: &dyn Fn() -> bool) -> Res<Option<String>> {
    let mut pull = git_in(work, env, &["lfs", "pull"]);
    pull.env(GO_ON.0, GO_ON.1)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // A group of its own: git ends alone, and leaves the git-lfs it began writing in a folder that's being saved.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut pull, 0);
    let mut child = pull.spawn().map_err(|e| format!("git lfs pull: {e}"))?;
    let stderr = child.stderr.take();
    let said = std::thread::spawn(move || {
        let mut said = Vec::new();
        if let Some(mut e) = stderr {
            let _ = e.read_to_end(&mut said);
        }
        String::from_utf8_lossy(&said).into_owned()
    });
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| format!("git lfs pull: {e}"))? {
            break status;
        }
        if !live() {
            end(&mut child);
            return Err("its session ended or slept first".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    // git says 128 and the signal's number where what it ran was stopped, and 128 for its own errors.
    if !status.success() && (status.code().is_none_or(|c| c > 128) || !live()) {
        return Err("git lfs pull was stopped".into());
    }
    let said = said.join().unwrap_or_default();
    Ok((!status.success()).then_some(said))
}

/// A pull stopped, with what it started. Asked first, so that git takes its lock on the index away.
fn end(child: &mut Child) {
    #[cfg(unix)]
    {
        let all = -(child.id() as i32);
        unsafe { libc::kill(all, libc::SIGTERM) };
        for _ in 0..20 {
            if !matches!(child.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        unsafe { libc::kill(all, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// One file at two paths is fetched once.
fn bytes_of(files: &[&Listed]) -> u64 {
    let each: BTreeMap<&str, u64> = files.iter().map(|f| (f.oid.as_str(), f.size)).collect();
    each.values().sum()
}

fn count(n: usize) -> String {
    format!("{n} {}", if n == 1 { "file" } else { "files" })
}

/// In thousands, as githost's pages count.
fn size(bytes: u64) -> String {
    let (unit, over) = match bytes {
        0..1_000 => return format!("{bytes} B"),
        1_000..1_000_000 => ("kB", 1e3),
        1_000_000..1_000_000_000 => ("MB", 1e6),
        _ => ("GB", 1e9),
    };
    let n = format!("{:.1}", bytes as f64 / over);
    format!("{} {unit}", n.strip_suffix(".0").unwrap_or(&n))
}

/// The note where there's more than comes by itself: how much, by the folders at the top.
fn too_much(away: &[&Listed], bytes: u64) -> String {
    let mut folders: BTreeMap<&str, Vec<&Listed>> = BTreeMap::new();
    for f in away {
        let folder = f.name.split_once('/').map_or("", |(top, _)| top);
        folders.entry(folder).or_default().push(f);
    }
    let mut folders: Vec<(&str, usize, u64)> = folders
        .into_iter()
        .map(|(name, files)| (name, files.len(), bytes_of(&files)))
        .collect();
    folders.sort_by_key(|(_, _, bytes)| std::cmp::Reverse(*bytes));
    let mut said = format!(
        "This repository keeps {}, {}, in Git LFS: more than githost-runner brings by itself, so none came.\n\
         {POINTER_THERE}\n\
         To bring the ones you need, by folder or by name: git lfs pull --include 'folder/**'\n\
         Once you have all you need, you can delete this note.\n\n",
        count(away.len()),
        size(bytes)
    );
    for (name, files, bytes) in folders.iter().take(NAMED) {
        let at = if name.is_empty() {
            "at the top".into()
        } else {
            format!("{name}/")
        };
        said += &format!("- {at}: {}, {}\n", count(*files), size(*bytes));
    }
    if folders.len() > NAMED {
        said += &format!("- and {} more folders\n", folders.len() - NAMED);
    }
    said
}

/// The note where some were asked for and didn't come.
fn missing(away: &[&Listed], failed: Option<&str>) -> String {
    let mut said = format!(
        "{} kept in Git LFS didn't come.\n{POINTER_THERE}\n\
         Try again with: git lfs pull. Once they're here, delete this note.\n\
         One that isn't on githost has to be sent by somebody who has it, from their clone: git lfs push --all <address>\n\n",
        count(away.len())
    );
    let names: BTreeSet<&str> = away.iter().map(|f| f.name.as_str()).collect();
    for name in names.iter().take(NAMED) {
        said += &format!("- {name}\n");
    }
    if names.len() > NAMED {
        said += &format!("- and {} more\n", names.len() - NAMED);
    }
    if let Some(why) = failed.map(str::trim).filter(|w| !w.is_empty()) {
        let last: Vec<&str> = why.lines().rev().take(3).collect();
        said += "\nWhat git-lfs said:\n";
        for line in last.into_iter().rev() {
            said += &format!("{line}\n");
        }
    }
    said
}

/// The settings as a section of a git config file, each value quoted by `quoted`.
pub fn section(settings: &[(&'static str, String)], quoted: impl Fn(&str) -> String) -> String {
    let lines: String = settings
        .iter()
        .map(|(k, v)| format!("\t{k} = {}\n", quoted(v)))
        .collect();
    format!("[filter \"lfs\"]\n{lines}")
}

/// Whether the file at `path`, of `len` bytes, is the one `held` (what git holds of it) is a pointer to.
pub fn stands_for(held: &[u8], path: &Path, len: u64) -> bool {
    pointer(held).is_some_and(|p| {
        p.bytes == len && crate::ended::open_itself(path).is_ok_and(|f| is_file_of(&p, f))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    fn written(oid: &str, size: &str) -> String {
        format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
    }

    #[test]
    fn a_pointer_is_read_and_nothing_else_is_taken_for_one() {
        let p = pointer(written(OID, "5").as_bytes()).unwrap();
        assert_eq!((p.oid.as_str(), p.bytes), (OID, 5));
        assert!(is_file_of(&p, &b"hello"[..]));
        assert!(!is_file_of(&p, &b"hellp"[..]));
        assert_eq!(pointer(b""), None);
        assert_eq!(pointer(b"hello"), None);
        assert_eq!(pointer(written("beef", "5").as_bytes()), None);
        assert_eq!(pointer(written(OID, "many").as_bytes()), None);
        assert_eq!(
            pointer((written(OID, "5") + &"x".repeat(2000)).as_bytes()),
            None
        );
    }
}
