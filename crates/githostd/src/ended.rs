//! Keeping an ended session's work: whatever it hadn't pushed, on one branch,
//! `ended/<agent>/<time>`, in each of its repositories on this githost.
//!
//! **Nothing the agent controls runs** (handover E32). The agent wrote this folder's `.git/config`,
//! hooks and attributes, so the runner never runs git here. It reads with gix, which runs no hooks,
//! no filter drivers and no fsmonitor, and nothing on the paths used below starts a process. It
//! walks the worktree itself without following symlinks, writes the objects as an undeltified pack
//! and pushes them over smart HTTP with the agent's own session token. The agent's config is read
//! only for remote URLs, and the runner pushes only to URLs on its own githost, so a planted URL
//! can't get the token sent anywhere else. Object stores that reach outside the folder
//! (alternates, a `.git` file or symlink, `commondir`) are refused, so one agent can't push
//! another's objects as its own.
//!
//! What lands: a single commit whose tree is the worktree as it was (tracked files, plus untracked
//! files that aren't ignored). Its first parent is HEAD and its further parents are the tips of
//! every other local branch, and every stash, that githost doesn't have, so one branch holds everything.
//! When the worktree is clean and only one branch's tip is unpushed, with no stash, it points at that tip.
//!
//! When githost refuses the push (too big, a write fault, githost away), the same pack goes into a
//! git bundle in the agent's folder, [`KEPT_DIR`], saved with it and named in the answer and the
//! next session's first words. A clone whose history githost no longer has (a rewritten remote)
//! has nothing githost holds to build on, so that bundle holds all of it; its size says so.
//!
//! A closed codespace's keep (program#474) is the same save with what githost gives it: the whole
//! ref, a credential for that push alone and the person as author, and no bundle, since githost
//! keeps the codespace's disk when a push is refused.

use crate::memory::{name_of, path_of};
use crate::util::Real;
use githost_commit::{Obj, encode_tree, pack};
use gix::ObjectId;
use gix::objs::Kind;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, String>;

fn e(x: impl std::fmt::Display) -> String {
    x.to_string()
}

/// Caps on what one ended worktree may add, so a folder full of build output can't fill memory.
#[derive(Clone, Copy)]
pub struct Limits {
    pub file_bytes: u64,
    pub total_bytes: u64,
    pub files: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            file_bytes: 50 << 20,
            total_bytes: 512 << 20,
            files: 200_000,
        }
    }
}

/// Who, where and why, for one ended session.
pub struct Ctx<'a> {
    /// githost's base URL, e.g. `http://127.0.0.1:7800`.
    pub host: &'a str,
    pub login: &'a str,
    /// The agent's commit identity, as githost gives it.
    pub name: &'a str,
    pub email: &'a str,
    /// The session token the agent's pushes use. None: githost gives it none any more, as for a revoked agent's, so
    /// what it hadn't pushed is bundled.
    pub token: Option<&'a str>,
    /// The branch, without `refs/heads/`: `ended/<login>/<yyyymmddThhmmssZ>`.
    pub branch: &'a str,
    /// One line for the commit message: which session, and why it ended.
    pub why: &'a str,
    /// Seconds since the epoch, for the commit.
    pub now: i64,
    pub limits: Limits,
    /// Until when a refusal that names a wait ("ask again in 2 s") is waited out and asked again.
    /// One for all the session's repositories, so many of them can't add up.
    pub until: Instant,
    /// Whether a refused push is kept as a bundle in the folder. Not for a codespace's keep, whose
    /// disk githost keeps instead.
    pub bundle: bool,
    /// Whether this disk is the agent's own machine, which goes with it: then a clone with no remote on githost, or
    /// that has fetched nothing, is read as well, and its work bundled. Elsewhere its person has the folder.
    pub agents_own: bool,
    /// The branches already pushed to in each repository, one for all of it: a second clone of the
    /// same repository gets a branch of its own, named for its folder, and doesn't replace the first.
    pub taken: &'a std::sync::Mutex<HashSet<String>>,
    /// Where the folder stays and is looked at again (agent_folders.rs): when to stop noting what its clones hold.
    /// One time for all of them, since what it takes comes out of the time to push.
    pub digests_until: Option<Instant>,
}

/// What happened to one repository.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Kept {
    /// The repository folder, relative to the agent's folder.
    pub repo: String,
    /// The githost URL it was pushed to, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// When this save began, ms: what changed in the clone after it isn't in it.
    pub began: i64,
    /// `kept` (pushed), `nothing` (all pushed, worktree clean), `skipped` (not read, or not githost's: see `notes`),
    /// or `failed`.
    pub result: &'static str,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// When githost refused the push: the bundle in the agent's folder (relative to it) holding
    /// just what wasn't pushed, and its size, so the work is found in one place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_bytes: Option<u64>,
    /// githost can't take this clone's work: its remote isn't on githost, or, for a keep in a codespace, githost
    /// refused the keep's token at its refs. Asked again, it would say the same.
    #[serde(skip)]
    pub elsewhere: bool,
    /// Where such a clone's remote is, its credentials left out.
    #[serde(skip)]
    pub remote: Option<String>,
    /// What the clone held as this save began (clone_state.rs), where its answer is looked at again. Never sent.
    #[serde(skip)]
    pub holds: Option<String>,
}

/// What became of a retired agent's work, as githost hears it (inbound.ts RetiredWork): `saved`, `left` where all that
/// wasn't is what githost can't take, or `later`, to try again. `all`: everything was looked at, and kept.
pub fn work_of(kept: &[Kept], all: bool) -> &'static str {
    if all {
        "saved"
    } else if !kept.is_empty()
        && kept
            .iter()
            .all(|k| k.elsewhere || matches!(k.result, "kept" | "nothing"))
    {
        "left"
    } else {
        "later"
    }
}

/// Why a folder counts as not kept when a search of it stopped short ([`Found::whole`]).
pub const TOO_MANY: &str = "there are too many folders to look in all of them for clones";

impl Kept {
    /// Whether it's to be named once its folder is asked about again: it's on a branch, or some of it isn't saved.
    pub fn stays_named(&self) -> bool {
        self.result == "kept"
            || (self.result == "nothing" && self.notes.iter().any(|n| says_left_out(n)))
    }

    /// The folder itself, and not one clone in it: what may be there wasn't kept, and `why`.
    pub fn folder_failed(why: String) -> Kept {
        Kept {
            repo: ".".into(),
            url: None,
            began: crate::util::now_ms(),
            result: "failed",
            ref_name: None,
            sha: None,
            notes: vec![why],
            bundle: None,
            bundle_bytes: None,
            elsewhere: false,
            remote: None,
            holds: None,
        }
    }
}

/// Where in an agent's folder an end keeps, as git bundles, what githost wouldn't take.
pub const KEPT_DIR: &str = ".githost-kept";

/// What a refused push left out of githost, written beside its bundle: a retired agent's person downloads the files
/// themselves too (kept_zip.rs), perhaps from a container that came up long after the session ended.
#[derive(Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Beside {
    /// The files, by where they are in the clone (as [`name_of`] writes it), whose contents githost doesn't have.
    pub changed: Vec<String>,
    /// What git ignores there and no build or install makes again, such as `.env`: in no bundle. A folder ends
    /// in `/`. The first [`IGNORED_NAMED`].
    pub ignored: Vec<String>,
}

/// Ignored files and folders a [`Beside`] names.
const IGNORED_NAMED: usize = 40;

/// Ignored names that a build, an install or a program's run makes again: not said to be left out.
const MADE_AGAIN: &[&str] = &[
    ".DS_Store",
    ".astro",
    ".cache",
    ".gradle",
    ".mypy_cache",
    ".next",
    ".nuxt",
    ".parcel-cache",
    ".pytest_cache",
    ".ruff_cache",
    ".svelte-kit",
    ".tox",
    ".turbo",
    ".venv",
    ".wrangler",
    "__pycache__",
    "bower_components",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
    "target",
    "tmp",
    "vendor",
    "venv",
];

pub(crate) fn made_again(name: &str) -> bool {
    MADE_AGAIN.contains(&name)
        || [".log", ".o", ".pyc", ".tsbuildinfo"]
            .iter()
            .any(|end| name.ends_with(end))
}

/// Where a bundle's [`Beside`] is.
pub fn beside(bundle: &Path) -> PathBuf {
    bundle.with_extension("json")
}

/// How a whole bundle's name ends there; one still being written ends otherwise.
const BUNDLE: &str = ".bundle";

/// Whether `name`, in [`KEPT_DIR`], is a whole bundle's or what's written beside one.
fn ends_as_kept(name: &str) -> bool {
    name.ends_with(BUNDLE) || name.ends_with(".json")
}

/// Room a bundle leaves free on the disk, so writing it never fills the disk the session's
/// memory is saved from.
const BUNDLE_HEADROOM: u64 = 256 << 20;

/// The pack that couldn't be pushed, as a git bundle (v2) in [`KEPT_DIR`]: `prereqs` are the
/// commits githost has that it builds on, and `refname` names `target`. `git fetch <bundle>
/// <refname>` in the clone (or any clone of the same repository) takes it back; the note says the
/// bundle's path from the clone, since it's in the folder beside it. Written beside and
/// renamed, so a bundle that's there is whole. Ok: its path relative to the folder, and its size.
fn write_bundle(
    workdir: &Path,
    name: &str,
    prereqs: &[ObjectId],
    target: ObjectId,
    refname: &str,
    pack: &[u8],
    left: &Beside,
) -> Res<(String, u64)> {
    let mut head = String::from("# v2 git bundle\n");
    for p in prereqs {
        head += &format!("-{p}\n");
    }
    head += &format!("{target} {refname}\n\n");
    let bytes = (head.len() + pack.len()) as u64;
    let dir = workdir.join(KEPT_DIR);
    let free = crate::disk::free(workdir);
    if free != u64::MAX && free < bytes.saturating_add(BUNDLE_HEADROOM) {
        return Err(format!(
            "no room for a bundle of it ({} needed, {} free)",
            crate::disk::human(bytes),
            crate::disk::human(free)
        ));
    }
    std::fs::create_dir_all(&dir).map_err(e)?;
    let file = dir.join(format!("{name}.bundle"));
    let part = dir.join(format!("{name}.bundle.part"));
    let wrote = (|| {
        use std::io::Write;
        // First, so a bundle that's there has it.
        std::fs::write(beside(&file), serde_json::to_vec(left)?)?;
        let mut f = std::fs::File::create(&part)?;
        f.write_all(head.as_bytes())?;
        f.write_all(pack)?;
        f.sync_all()?;
        std::fs::rename(&part, &file)
    })();
    if let Err(x) = wrote {
        let _ = std::fs::remove_file(&part);
        return Err(format!("its bundle couldn't be written: {x}"));
    }
    Ok((format!("{KEPT_DIR}/{name}.bundle"), bytes))
}

/// The bundles ends kept in an agent's folder ([`KEPT_DIR`]), oldest first: each one's path from the folder,
/// and its size.
pub fn bundles(workdir: &Path) -> Vec<(String, u64)> {
    let mut found: Vec<(String, u64)> = std::fs::read_dir(workdir.join(KEPT_DIR))
        .map(|d| {
            d.flatten()
                .filter_map(|x| {
                    let name = x.file_name().into_string().ok()?;
                    let len = x.metadata().ok()?.len();
                    name.ends_with(BUNDLE)
                        .then(|| (format!("{KEPT_DIR}/{name}"), len))
                })
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

/// What to tell a person of work in an ended agent's repositories that githost doesn't have. `kept` is
/// whether its last end saved all of it: bundles from an end before that stay until somebody deletes them.
pub fn not_taken(workdir: &Path, kept: bool) -> Option<String> {
    let bundles = bundles(workdir);
    let named: Vec<String> = bundles
        .iter()
        .map(|(n, len)| format!("{n} ({})", crate::disk::human(*len)))
        .collect();
    let named = named.join(", ");
    match (kept, bundles.is_empty()) {
        (true, true) => None,
        (true, false) => Some(format!(
            "work from its repositories that githost didn't take, as git bundles: {named}"
        )),
        // An end that couldn't push at all said so of a folder with nothing to push, too.
        (false, true) if no_repos(workdir) => None,
        (false, true) => Some("work in its repositories that wasn't all saved".into()),
        (false, false) => Some(format!(
            "work in its repositories that wasn't all saved. What githost didn't take is also there as git \
             bundles: {named}"
        )),
    }
}

/// A file name from free text: letters, digits, `-` and `_`, the rest as `-`.
fn file_name(s: &str) -> String {
    let n: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    n.trim_matches('-').to_string()
}

/// How far a search for clones goes.
#[derive(Clone, Copy)]
pub struct Reach {
    /// Folders below the first one looked in.
    pub depth: usize,
    /// Inside a clone too, for one cloned in another's folder.
    pub inside: bool,
    /// Folders opened, in all.
    pub folders: usize,
    pub time: Duration,
}

impl Reach {
    /// For a page someone waits on: where clones usually are.
    const NEAR: Reach = Reach {
        depth: 3,
        inside: false,
        folders: 20_000,
        time: Duration::from_secs(5),
    };
    /// For keeping work that would otherwise go with the disk: everywhere, within what a job may take.
    pub const FAR: Reach = Reach {
        depth: usize::MAX,
        inside: true,
        folders: 200_000,
        time: Duration::from_secs(30),
    };
}

/// The clones a search found, and whether it looked in every folder its depth allows. One it had no
/// permission to open doesn't count against that: it's another program's (a database's, say).
pub struct Found {
    pub repos: Vec<PathBuf>,
    pub whole: bool,
    /// Whether there was one it couldn't open.
    pub closed: bool,
}

/// Whether an agent's folder has no git repository in it. Not so where a folder in it couldn't be opened or the
/// search stopped short: work may be there.
pub fn no_repos(workdir: &Path) -> bool {
    let found = search(workdir, &[], Reach::FAR);
    found.whole && !found.closed && found.repos.is_empty()
}

/// Every git repository in an agent's folder: the folder itself or directories up to three deep
/// holding a `.git`, without following symlinks and without looking inside a repository.
pub fn find_repos(workdir: &Path) -> Vec<PathBuf> {
    search(workdir, &[], Reach::NEAR).repos
}

/// [`find_repos`] as far as `reach`, nearest folders first, leaving out the folders in `except` and all
/// that's in them, and `node_modules` and `target`.
pub fn search(workdir: &Path, except: &[PathBuf], reach: Reach) -> Found {
    let until = Instant::now() + reach.time;
    let mut out = Vec::new();
    let (mut whole, mut closed) = (true, false);
    let mut opened = 0;
    let mut next = VecDeque::from([(workdir.to_path_buf(), 0)]);
    while let Some((d, depth)) = next.pop_front() {
        if except.contains(&d) {
            continue;
        }
        if std::fs::symlink_metadata(d.join(".git")).is_ok() {
            out.push(d.clone());
            if !reach.inside {
                continue;
            }
        }
        if depth == reach.depth {
            continue;
        }
        if opened == reach.folders || Instant::now() > until {
            whole = false;
            break;
        }
        opened += 1;
        let rd = match std::fs::read_dir(&d) {
            Ok(rd) => rd,
            Err(e) => {
                closed |= e.kind() != std::io::ErrorKind::NotFound;
                continue;
            }
        };
        let mut dirs: Vec<PathBuf> = rd
            .filter_map(|x| x.ok())
            .filter(|x| x.file_type().is_ok_and(|t| t.is_dir()))
            .filter(|x| x.file_name() != "node_modules" && x.file_name() != "target")
            .filter(|x| x.file_name() != ".git")
            // A clone coming back from the saved memory, not whole yet.
            .filter(|x| {
                !x.file_name()
                    .to_string_lossy()
                    .ends_with(crate::memory::RESTORING)
            })
            .map(|x| x.path())
            .collect();
        // The disk lists them in any order: where a search stops short is the same each time.
        dirs.sort();
        next.extend(dirs.into_iter().map(|c| (c, depth + 1)));
    }
    // Linked worktrees are found from the repository they share: an agent makes them beside its
    // clone or inside it (where the walk doesn't look). Each names its own folder in
    // `.git/worktrees/<name>/gitdir`; those outside the agent's folder are left alone.
    let root = workdir.real().unwrap_or_else(|_| workdir.to_path_buf());
    let mut linked = Vec::new();
    for r in &out {
        let Ok(rd) = std::fs::read_dir(r.join(".git").join("worktrees")) else {
            continue;
        };
        for w in rd.flatten() {
            let Ok(text) = std::fs::read_to_string(w.path().join("gitdir")) else {
                continue;
            };
            let Some(dir) = Path::new(text.trim()).parent() else {
                continue;
            };
            if let Ok(dir) = dir.real()
                && dir.starts_with(&root)
                && std::fs::symlink_metadata(dir.join(".git")).is_ok_and(|m| m.is_file())
            {
                let dir = workdir.join(dir.strip_prefix(&root).unwrap_or(&dir));
                if !out.contains(&dir)
                    && !linked.contains(&dir)
                    && !except.iter().any(|x| dir.starts_with(x))
                {
                    linked.push(dir);
                }
            }
        }
    }
    out.extend(linked);
    out.sort();
    Found {
        repos: out,
        whole,
        closed,
    }
}

/// How a note says files of a repository weren't saved with the rest of its work.
const LEFT_OUT: &str = "file(s) left out";

/// Whether a repository's note says some of its files weren't saved, though the rest was.
pub fn says_left_out(note: &str) -> bool {
    note.contains(LEFT_OUT)
}

/// The files in an agent's folder that are in none of its repositories: no end saves them, so the folder
/// has the only copy.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Loose {
    pub files: usize,
    /// The newest few, newest first, by where they are in the folder.
    pub named: Vec<String>,
    /// Every folder was looked in. Otherwise there may be more.
    pub whole: bool,
}

/// Files `Loose` names.
pub const NAMED: usize = 3;

/// [`Loose`] in `workdir`, looked for until `until`: how many, and the newest by name.
pub fn loose(workdir: &Path, until: Instant) -> Loose {
    let mut newest: Vec<(std::time::SystemTime, String)> = Vec::new();
    let mut out = Loose::default();
    out.whole = each_loose(workdir, until, |at| {
        out.files += 1;
        let when = workdir
            .join(at)
            .symlink_metadata()
            .and_then(|m| m.modified());
        newest.push((
            when.unwrap_or(std::time::SystemTime::UNIX_EPOCH),
            // As githost shows a path, whatever this computer writes one with.
            at.display()
                .to_string()
                .replace(std::path::MAIN_SEPARATOR, "/"),
        ));
        newest.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        newest.truncate(NAMED);
    });
    out.named = newest.into_iter().map(|(_, name)| name).collect();
    out
}

/// Each file in `workdir` that's in none of its repositories, by where it is there, nearest first, until `until`; and
/// whether every folder was looked in, as one that can't be read may hold some. What's never the agent's work is passed
/// over: githost-runner's own folder, and the Finder's `.DS_Store`. So are the bundles an end kept, which [`not_taken`]
/// names.
pub fn each_loose(workdir: &Path, until: Instant, mut found: impl FnMut(&Path)) -> bool {
    let mut whole = true;
    let kept = workdir.join(KEPT_DIR);
    let mut opened = 0;
    let mut next = VecDeque::from([workdir.to_path_buf()]);
    while let Some(d) = next.pop_front() {
        if std::fs::symlink_metadata(d.join(".git")).is_ok() {
            continue;
        }
        if opened == Reach::FAR.folders || Instant::now() > until {
            return false;
        }
        opened += 1;
        let Ok(rd) = std::fs::read_dir(&d) else {
            whole = false;
            continue;
        };
        let mut entries = Vec::new();
        for x in rd {
            match x {
                Ok(x) => entries.push(x),
                Err(_) => whole = false,
            }
        }
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for x in entries {
            let name = x.file_name();
            if name == ".DS_Store"
                || (d == workdir && name == RUNNERS_OWN)
                || (d == kept && ends_as_kept(&name.to_string_lossy()))
            {
                continue;
            }
            let at = x.path();
            if x.file_type().is_ok_and(|t| t.is_dir()) {
                next.push_back(at);
                continue;
            }
            found(at.strip_prefix(workdir).unwrap_or(&at));
        }
    }
    whole
}

impl Loose {
    /// Nothing is there that only this folder has.
    pub fn none(&self) -> bool {
        self.files == 0 && self.whole
    }

    /// `40 files in no repository: a.txt, b.txt, c.txt and 37 more`.
    pub fn said(&self) -> String {
        if self.files == 0 {
            return "folders that couldn't be looked in, which may hold files".into();
        }
        let more = self.files - self.named.len();
        format!(
            "{}{} file{} in no repository: {}{}",
            if self.whole { "" } else { "at least " },
            self.files,
            if self.files == 1 { "" } else { "s" },
            self.named.join(", "),
            if more == 0 {
                String::new()
            } else {
                format!(" and {more} more")
            }
        )
    }
}

/// Every stash, newest first, as `git stash list` names them. Its log is read as the file git keeps, since
/// `refs/stash` itself is only the newest.
fn stashes(repo: &gix::Repository) -> Vec<(String, ObjectId)> {
    let Ok(log) = std::fs::read_to_string(repo.common_dir().join("logs/refs/stash")) else {
        return Vec::new();
    };
    log.lines()
        .rev()
        .filter_map(|l| ObjectId::from_hex(l.split(' ').nth(1)?.as_bytes()).ok())
        .enumerate()
        .map(|(n, id)| (format!("stash@{{{n}}}"), id))
        .collect()
}

/// Keep one repository's unpushed work. Never panics on a hostile folder: every refusal is a
/// `skipped` with a note.
pub fn keep(workdir: &Path, repo_dir: &Path, ctx: &Ctx, http: &ureq::Agent) -> Kept {
    let rel = repo_dir
        .strip_prefix(workdir)
        .unwrap_or(repo_dir)
        .to_string_lossy()
        .into_owned();
    let rel = if rel.is_empty() { ".".to_string() } else { rel };
    let mut k = Kept {
        repo: rel,
        url: None,
        began: crate::util::now_ms(),
        result: "skipped",
        ref_name: None,
        sha: None,
        notes: Vec::new(),
        bundle: None,
        bundle_bytes: None,
        elsewhere: false,
        remote: None,
        // Before anything is read to save: what changes meanwhile then differs from it.
        holds: ctx
            .digests_until
            .and_then(|until| crate::clone_state::digest(workdir, repo_dir, until)),
    };
    match keep_inner(workdir, repo_dir, ctx, http, &mut k) {
        Ok(()) => {}
        Err(m) => {
            if k.result != "skipped" {
                k.result = "failed";
            }
            // Why first: a page that says one note says why it wasn't kept, then where it went instead.
            k.notes.insert(0, m);
        }
    }
    k
}

/// Where a `.git` file points (`gitdir: <path>`, as a linked worktree's or a submodule's does),
/// resolved against the folder it's in.
fn gitdir_of(dot_git: &Path) -> Res<PathBuf> {
    let text = std::fs::read_to_string(dot_git).map_err(e)?;
    let to = text
        .strip_prefix("gitdir:")
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or(".git is a file that doesn't say `gitdir:`; not read")?;
    let to = Path::new(to);
    Ok(if to.is_absolute() {
        to.to_path_buf()
    } else {
        dot_git.parent().unwrap_or(Path::new(".")).join(to)
    })
}

/// Whether the folder is a linked worktree (or a submodule): its `.git` a file pointing elsewhere.
fn linked(repo_dir: &Path) -> bool {
    std::fs::symlink_metadata(repo_dir.join(".git")).is_ok_and(|m| m.is_file())
}

/// Refuse object stores that reach outside the agent's folder. A linked worktree's `.git` is a file
/// naming its git folder, whose `commondir` names the repository it shares objects and refs with:
/// all of them must be in the agent's folder too.
pub(crate) fn contained(workdir: &Path, repo_dir: &Path) -> Res<PathBuf> {
    let root = workdir.real().map_err(e)?;
    let dot_git = repo_dir.join(".git");
    let md = std::fs::symlink_metadata(&dot_git).map_err(e)?;
    let inside = |p: &Path, what: &str| -> Res<PathBuf> {
        let c = p.real().map_err(e)?;
        if c.starts_with(&root) {
            Ok(c)
        } else {
            Err(format!(
                "{what} resolves outside the agent's folder; not read"
            ))
        }
    };
    let (git, common) = if md.is_dir() {
        if std::fs::symlink_metadata(dot_git.join("commondir")).is_ok() {
            return Err(
                ".git/commondir exists: its objects could come from outside the agent's folder; not read"
                    .into(),
            );
        }
        (dot_git.clone(), dot_git.clone())
    } else if md.is_file() {
        let git = inside(&gitdir_of(&dot_git)?, "the git folder its .git names")?;
        let common = match std::fs::read_to_string(git.join("commondir")) {
            Ok(c) => inside(&git.join(c.trim()), "its commondir")?,
            Err(_) => git.clone(),
        };
        (git, common)
    } else {
        return Err(".git is a symlink; not read".into());
    };
    for f in ["objects/info/alternates", "objects/info/http-alternates"] {
        if std::fs::symlink_metadata(common.join(f)).is_ok() {
            return Err(format!(
                ".git/{f} exists: its objects could come from outside the agent's folder; not read"
            ));
        }
    }
    for (p, d) in [
        (common.join("objects"), "objects"),
        (common.join("refs"), "refs"),
        (git.clone(), "."),
    ] {
        inside(&p, &format!(".git/{d}"))?;
    }
    // Nor anything in them: a link at one ref or one folder of objects reaches out as well.
    let mut dirs = vec![common, git.clone()];
    while let Some(d) = dirs.pop() {
        for x in std::fs::read_dir(&d).map_err(e)?.flatten() {
            let t = x.file_type().map_err(e)?;
            if t.is_symlink() {
                inside(&x.path(), &x.path().display().to_string())?;
            } else if t.is_dir() {
                dirs.push(x.path());
            }
        }
    }
    Ok(git)
}

/// `scheme://host[:port]` of a URL, for comparing with githost's own.
fn origin_of(url: &gix::Url) -> Option<String> {
    let scheme = url.scheme.as_str();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = url.host()?;
    Some(match url.port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

pub(crate) fn githost_url(repo: &gix::Repository, host: &str) -> Option<String> {
    let host = host.trim_end_matches('/');
    let mut names: Vec<String> = repo.remote_names().iter().map(|n| n.to_string()).collect();
    names.sort_by_key(|n| (n != "origin", n.clone()));
    for n in names {
        let Ok(r) = repo.find_remote(n.as_str()) else {
            continue;
        };
        for dir in [gix::remote::Direction::Push, gix::remote::Direction::Fetch] {
            if let Some(u) = r.url(dir)
                && origin_of(u).as_deref() == Some(host)
            {
                let path = u.path.to_string();
                return Some(format!(
                    "{host}{}",
                    if path.starts_with('/') {
                        path
                    } else {
                        format!("/{path}")
                    }
                ));
            }
        }
    }
    None
}

/// The clone's first remote's URL (`origin` first), its user and password left out.
fn remote_of(repo: &gix::Repository) -> Option<String> {
    let mut names: Vec<String> = repo.remote_names().iter().map(|n| n.to_string()).collect();
    names.sort_by_key(|n| (n != "origin", n.clone()));
    let r = repo.find_remote(names.first()?.as_str()).ok()?;
    let mut u = r.url(gix::remote::Direction::Fetch)?.clone();
    u.user = None;
    u.password = None;
    Some(u.to_bstring().to_string())
}

fn keep_inner(
    workdir: &Path,
    repo_dir: &Path,
    ctx: &Ctx,
    http: &ureq::Agent,
    k: &mut Kept,
) -> Res<()> {
    contained(workdir, repo_dir)?;
    let repo = gix::open_opts(repo_dir, gix::open::Options::isolated())
        .map_err(|x| format!("not readable as a git repository: {x}"))?;
    // A codespace's keep reads a clone githost can't take as well, from what it last fetched: one
    // with nothing unpushed is `nothing`, and one with work is `failed`, since that work is only here. So does an
    // end on the agent's own machine, which bundles that work.
    let keeping = !ctx.bundle;
    let found = githost_url(&repo, ctx.host);
    let Some(url) = found
        .clone()
        .or_else(|| (keeping || ctx.agents_own).then(String::new))
    else {
        k.elsewhere = true;
        return Err(format!("no remote on {}; left on disk", ctx.host));
    };
    k.url = found.clone();
    k.result = "failed";

    // Why githost won't take a push here, once it has said so.
    let mut refused: Option<String> = None;
    let advertised = match found
        .as_ref()
        .map(|_| patiently(ctx.until, || advertise(http, &url, ctx)))
    {
        None => {
            refused = Some(format!(
                "its remote isn't on {}, so its work is only on this disk",
                ctx.host
            ));
            k.elsewhere = true;
            k.remote = remote_of(&repo);
            fetched(&repo)
        }
        Some(Ok(a)) => a,
        // Not this agent's to write (read only in its grant, or not at all). What the clone last
        // fetched stands for what githost has: a clone only read from has nothing to keep, and work
        // made in one goes into a bundle, for a person to save. githost's refusal is the authority.
        Some(Err(Refused {
            status: Some(403 | 404),
            why,
            ..
        })) => {
            let why = format!("githost won't take a push to {url} from here ({why})");
            k.elsewhere = keeping;
            let fetched = fetched(&repo);
            if fetched.is_empty() && !keeping && !ctx.agents_own {
                k.result = "skipped";
                return Err(format!(
                    "{why}: its work there is left on disk, for a person to save"
                ));
            }
            refused = Some(why);
            fetched
        }
        // The agent's access ended with its tokens, as a revoked one's does. On its own machine nobody else gets at
        // its work until it's bundled (githost#846).
        Some(Err(Refused {
            status: Some(401), ..
        })) if ctx.agents_own && ctx.bundle => {
            refused = Some(format!("{} {NO_ACCESS}", ctx.login));
            fetched(&repo)
        }
        Some(Err(r)) => return Err(format!("githost refused reading {url}'s refs: {}", r.why)),
    };
    let haves: Vec<ObjectId> = advertised
        .iter()
        .map(|(_, o)| *o)
        .filter(|o| repo.has_object(*o))
        .collect();
    let hidden = commits_from(&repo, &haves);

    // Tips: HEAD first, then every local branch.
    let head = repo.head_id().ok().map(|i| i.detach());
    let head_name = repo
        .head_name()
        .ok()
        .flatten()
        .map(|n| n.shorten().to_string());
    let mut tips: Vec<(String, ObjectId)> = Vec::new();
    if let Some(h) = head {
        tips.push((
            head_name
                .clone()
                .unwrap_or_else(|| "HEAD (detached)".into()),
            h,
        ));
    }
    if let Ok(refs) = repo.references()
        && let Ok(iter) = refs.local_branches()
    {
        for mut r in iter.flatten() {
            let name = r.name().shorten().to_string();
            if let Ok(id) = r.peel_to_id() {
                let id = id.detach();
                if !tips.iter().any(|(_, t)| *t == id) {
                    tips.push((name, id));
                }
            }
        }
    }
    // Work set aside is work too. A linked worktree shares its repository's stashes, kept with that.
    let stashed: Vec<(String, ObjectId)> = if repo.git_dir() != repo.common_dir() {
        Vec::new()
    } else {
        stashes(&repo)
            .into_iter()
            .filter(|(_, id)| repo.has_object(*id) && !hidden.contains(id))
            .collect()
    };
    // The folder's branch behind githost's (work pushed another way, through githost's tools,
    // never fetched): the snapshot is the folder as it was, and says so.
    if let (Some(b), Some(h)) = (&head_name, head)
        && let Some((_, rid)) = advertised
            .iter()
            .find(|(n, _)| *n == format!("refs/heads/{b}"))
        && *rid != h
        && !(repo.has_object(*rid) && commits_from(&repo, &[h]).contains(rid))
    {
        k.notes.push(format!(
            "githost's {b} is at {rid}, which this folder's clone doesn't have: commits pushed another way aren't in this snapshot"
        ));
    }
    let unpushed: Vec<(String, ObjectId)> = tips
        .iter()
        .filter(|(_, t)| !hidden.contains(t))
        .cloned()
        .collect();

    // Objects githost certainly has, to leave out of the pack: the trees of pushed commits we touch.
    let mut known: HashSet<ObjectId> = HashSet::new();
    let mut objects: Vec<Obj> = Vec::new();
    let mut queued: HashSet<ObjectId> = HashSet::new();

    // And the commits githost has that what's sent builds on: a bundle's prerequisites.
    let mut prereqs: Vec<ObjectId> = Vec::new();
    let new_commits = commits_between(
        &repo,
        unpushed.iter().chain(&stashed).map(|(_, t)| *t),
        &hidden,
        k,
    );
    for c in &new_commits {
        for p in parents(&repo, c) {
            if hidden.contains(&p)
                && let Some(t) = tree_of(&repo, &p)
            {
                mark_known(&repo, t, &mut known);
                if !prereqs.contains(&p) {
                    prereqs.push(p);
                }
            }
        }
    }
    if let Some(h) = head
        && hidden.contains(&h)
        && let Some(t) = tree_of(&repo, &h)
    {
        mark_known(&repo, t, &mut known);
        if !prereqs.contains(&h) {
            prereqs.push(h);
        }
    }
    for c in &new_commits {
        add_object(&repo, *c, &known, &mut queued, &mut objects)?;
        if let Some(t) = tree_of(&repo, c) {
            add_tree(&repo, t, &known, &mut queued, &mut objects)?;
        }
    }

    // The worktree as it was.
    // The runner's own folder in the agent's (session_env's XDG folders) is never the agent's work,
    // though it often sits in the clone: git ignores it through the session's global config,
    // which this isolated read doesn't see.
    let runners = runners_in(workdir, repo_dir);
    let mut snap = snapshot(
        &repo,
        repo_dir,
        runners.as_deref(),
        ctx.limits,
        true,
        &mut k.notes,
    )?;
    let mut snap_objs = Vec::new();
    let snap_tree = build_tree(&snap, "", &mut snap_objs)?;
    let left = Beside {
        changed: snap
            .files
            .iter()
            .filter(|(_, (mode, id))| mode & 0o170000 == 0o100000 && !known.contains(id))
            .map(|(path, _)| path.clone())
            .chain(std::mem::take(&mut snap.left_out))
            .collect(),
        ignored: std::mem::take(&mut snap.ignored),
    };
    let head_tree = head.and_then(|h| tree_of(&repo, &h));
    let dirty = Some(snap_tree) != head_tree;

    let target = if !dirty && stashed.is_empty() && unpushed.len() == 1 {
        unpushed[0].1
    } else if !dirty && stashed.is_empty() && unpushed.is_empty() {
        k.result = "nothing";
        k.notes.push(match refused {
            Some(_) => "nothing was changed since it was last fetched".into(),
            None => "everything was pushed and the worktree was clean".into(),
        });
        return Ok(());
    } else {
        for o in snap_objs {
            if !known.contains(&o.id) && queued.insert(o.id) {
                objects.push(o);
            }
        }
        let mut parent_ids: Vec<ObjectId> = head.into_iter().collect();
        for (_, t) in unpushed.iter().chain(&stashed) {
            if !parent_ids.contains(t) {
                parent_ids.push(*t);
            }
        }
        let mut msg = format!(
            "Ended work of {}, kept by the runner\n\n{}\n\n",
            ctx.login, ctx.why
        );
        msg += &format!(
            "HEAD: {}{}\n",
            head_name.as_deref().unwrap_or("(none)"),
            head.map(|h| format!(" {h}")).unwrap_or_default()
        );
        msg += &format!(
            "Uncommitted changes: {}\n",
            if dirty {
                "yes, in this commit's tree"
            } else {
                "none"
            }
        );
        for (n, t) in &unpushed {
            msg += &format!("Unpushed: {n} {t}\n");
        }
        for (n, t) in &stashed {
            msg += &format!("Stashed: {n} {t} (`git stash store {t}` puts it back)\n");
        }
        for n in &k.notes {
            msg += &format!("Note: {n}\n");
        }
        let mut data = format!("tree {snap_tree}\n");
        for p in &parent_ids {
            data += &format!("parent {p}\n");
        }
        let who = format!("{} <{}> {} +0000", ctx.name, ctx.email, ctx.now);
        data += &format!(
            "author {who}\ncommitter githost-runner <githost-runner@localhost> {} +0000\n\n{msg}",
            ctx.now
        );
        let id = hash(Kind::Commit, data.as_bytes())?;
        objects.push(Obj {
            kind: Kind::Commit,
            data: data.into_bytes(),
            id,
        });
        id
    };

    // A linked worktree shares its repository's remote, and so would its ended branch, as does
    // another clone of the same repository: each gets one of its own, named for its folder.
    let folder = file_name(
        &repo_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
    );
    let first = if linked(repo_dir) {
        format!("{}-{folder}", ctx.branch)
    } else {
        ctx.branch.to_string()
    };
    // Its name is a second's, and an agent's work may be saved from two machines in the same one: a branch that's
    // there already is another save's, so this one takes a name of its own.
    let next = |there: &[(String, ObjectId)]| {
        let mut taken = ctx
            .taken
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let is_taken = |taken: &HashSet<String>, b: &str| {
            taken.contains(&format!("{url} {b}"))
                || there.iter().any(|(n, _)| *n == format!("refs/heads/{b}"))
        };
        let mut branch = first.clone();
        if is_taken(&taken, &branch) {
            branch = format!("{}-{folder}", ctx.branch);
        }
        let named = branch.clone();
        let mut n = 2;
        while is_taken(&taken, &branch) {
            branch = format!("{named}-{n}");
            n += 1;
        }
        taken.insert(format!("{url} {branch}"));
        branch
    };
    let mut branch = next(&advertised);
    let (p, _) = pack(&objects)?;
    let send = |branch: &str| {
        let refname = format!("refs/heads/{branch}");
        patiently(ctx.until, || push(http, &url, ctx, &refname, target, &p)).map_err(|r| r.why)
    };
    // Refused (too big for githost, a write fault, githost away): the same commits go into a
    // bundle in the folder, which is saved with it, so they're in one file someone can fetch from.
    let pushed = match refused {
        Some(why) => Err(why),
        None => send(&branch).or_else(|why| {
            // The other save's push came between the look and this one.
            let there = advertise(http, &url, ctx).map_err(|_| why.clone())?;
            if !there
                .iter()
                .any(|(n, _)| *n == format!("refs/heads/{branch}"))
            {
                return Err(why);
            }
            branch = next(&there);
            send(&branch)
        }),
    };
    let refname = format!("refs/heads/{branch}");
    if let Err(why) = &pushed
        && !ctx.bundle
    {
        // Nothing was saved anywhere, so no ref or commit is said.
        return Err(if k.elsewhere {
            format!("{why}; its work is still in {} on the disk", k.repo)
        } else {
            format!(
                "{why}; its work is still in {} on the disk, which is kept",
                k.repo
            )
        });
    }
    if let Err(why) = pushed {
        let name = file_name(&format!(
            "{}-{}",
            branch.rsplit('/').next().unwrap_or(&branch),
            k.repo
        ));
        k.ref_name = Some(branch);
        k.sha = Some(target.to_string());
        return Err(
            match write_bundle(workdir, &name, &prereqs, target, &refname, &p, &left) {
                Ok((path, bytes)) => {
                    // The bundle is in the agent's folder, beside the clone: the command is said from the clone,
                    // where whoever reads it runs it.
                    let up = if k.repo == "." {
                        0
                    } else {
                        Path::new(&k.repo).components().count()
                    };
                    let from_clone = format!("{}{path}", "../".repeat(up));
                    k.notes.push(format!(
                        "kept instead in the agent's folder, at {path} ({}): `git fetch {from_clone} {refname}` in this clone takes it back",
                        crate::disk::human(bytes)
                    ));
                    k.bundle = Some(path);
                    k.bundle_bytes = Some(bytes);
                    why
                }
                Err(b) => format!(
                    "{why}; not kept: {b}. The work is still in {} in the agent's folder, as its memory last saved it",
                    k.repo
                ),
            },
        );
    }
    k.result = "kept";
    k.ref_name = Some(branch);
    k.sha = Some(target.to_string());
    Ok(())
}

/// The branches the clone last fetched, whichever remote they came from.
fn fetched(repo: &gix::Repository) -> Vec<(String, ObjectId)> {
    let Ok(refs) = repo.references() else {
        return Vec::new();
    };
    let Ok(iter) = refs.remote_branches() else {
        return Vec::new();
    };
    iter.flatten()
        .filter_map(|mut r| {
            let name = r.name().as_bstr().to_string();
            r.peel_to_id().ok().map(|id| (name, id.detach()))
        })
        .collect()
}

fn hash(kind: Kind, data: &[u8]) -> Res<ObjectId> {
    gix::objs::compute_hash(gix::hash::Kind::Sha1, kind, data).map_err(e)
}

/// The runner's own folder in the agent's, by where it is in the clone at `repo_dir`; none where it's outside.
fn runners_in(workdir: &Path, repo_dir: &Path) -> Option<String> {
    let own = workdir.join(RUNNERS_OWN);
    own.strip_prefix(repo_dir).ok().and_then(name_of)
}

/// The files in the clone at `repo_dir` that are too large, or too many, for [`keep`] to save with the rest, by where
/// each is in it: so they're only on this disk.
pub fn left_out(workdir: &Path, repo_dir: &Path, limits: Limits) -> Res<Vec<PathBuf>> {
    contained(workdir, repo_dir)?;
    let repo = gix::open_opts(repo_dir, gix::open::Options::isolated()).map_err(e)?;
    let runners = runners_in(workdir, repo_dir);
    let snap = snapshot(
        &repo,
        repo_dir,
        runners.as_deref(),
        limits,
        false,
        &mut Vec::new(),
    )?;
    Ok(snap.left_out.iter().map(|p| path_of(p)).collect())
}

/// What the agent's pushes sign in with. Without a token, refused as githost refuses one that has ended.
fn basic(ctx: &Ctx) -> Result<String, Refused> {
    let Some(token) = ctx.token else {
        return Err(Refused {
            status: Some(401),
            why: NO_ACCESS.into(),
            again_in: None,
        });
    };
    Ok(format!(
        "Basic {}",
        b64(format!("{}:{token}", ctx.login).as_bytes())
    ))
}

/// Why githost takes nothing from an agent whose tokens have ended.
const NO_ACCESS: &str = "can't push anything any more";

pub fn b64(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                s.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

/// Split a pkt-line stream into its data lines (flushes dropped).
fn pkt_lines(mut b: &[u8]) -> Res<Vec<Vec<u8>>> {
    let mut out = Vec::new();
    while b.len() >= 4 {
        let n = usize::from_str_radix(std::str::from_utf8(&b[..4]).map_err(e)?, 16).map_err(e)?;
        if n < 4 {
            b = &b[4..];
            continue;
        }
        if b.len() < n {
            return Err("truncated pkt-line".into());
        }
        out.push(b[4..n].to_vec());
        b = &b[n..];
    }
    Ok(out)
}

/// githost's refs for the repository: (name, id), as receive-pack advertises them.
/// What githost answered, or why not: a refusal keeps its status and the first line of its reason
/// ("stopped", "not in the grant"), which a bare status hides.
type Response = ureq::http::Response<ureq::Body>;
/// A refusal: githost's status when it answered one, and why.
struct Refused {
    status: Option<u16>,
    why: String,
    /// How long githost said to wait before asking again, when it did: it took nothing, and may
    /// shortly (a deploy changing over, too many requests).
    again_in: Option<Duration>,
}

/// No answer worth asking again for: a broken connection, or one that can't be read.
fn broken(why: impl std::fmt::Display) -> Refused {
    Refused {
        status: None,
        why: why.to_string(),
        again_in: None,
    }
}

/// `ask`, again after each wait githost names, until `until`. The last refusal stands.
fn patiently<T>(until: Instant, mut ask: impl FnMut() -> Result<T, Refused>) -> Result<T, Refused> {
    loop {
        match ask() {
            Err(Refused {
                again_in: Some(wait),
                ..
            // Against the time left, never added to the clock: an answer may name any number.
            }) if wait.max(AGAIN_AT_LEAST) < until.saturating_duration_since(Instant::now()) => {
                std::thread::sleep(wait.max(AGAIN_AT_LEAST));
            }
            answer => return answer,
        }
    }
}

/// The least wait between two tries, whatever githost says.
const AGAIN_AT_LEAST: Duration = Duration::from_secs(1);

/// The wait a push's report names. git reads only the status of a push's answer, so githost puts a
/// refusal in the report, under a 200: "unpack githost: <why>; push again in 2 s" (the git front's
/// toldInReport).
fn push_again_in(report: &[String]) -> Option<Duration> {
    let said = report.iter().find_map(|l| l.strip_prefix("unpack "))?;
    let (_, wait) = said.rsplit_once("; push again in ")?;
    wait.strip_suffix(" s")?
        .parse()
        .ok()
        .map(Duration::from_secs)
}

fn answered(r: Result<Response, ureq::Error>) -> Result<Response, Refused> {
    let mut r = match r {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(s)) => {
            return Err(Refused {
                status: Some(s),
                why: format!("http status {s}"),
                again_in: None,
            });
        }
        Err(x) => return Err(broken(x)),
    };
    let status = r.status().as_u16();
    if status < 400 {
        return Ok(r);
    }
    let again_in = r
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok()?.trim().parse().ok())
        .map(Duration::from_secs);
    let body = r.body_mut().read_to_string().unwrap_or_default();
    let why: String = body
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    Err(Refused {
        status: Some(status),
        why: if why.is_empty() {
            format!("http status {status}")
        } else {
            format!("http status {status}: {why}")
        },
        again_in,
    })
}

fn advertise(http: &ureq::Agent, url: &str, ctx: &Ctx) -> Result<Vec<(String, ObjectId)>, Refused> {
    let u = format!("{url}/info/refs?service=git-receive-pack");
    let mut r = answered(http.get(&u).header("Authorization", basic(ctx)?).call())?;
    let mut body = Vec::new();
    r.body_mut()
        .as_reader()
        .read_to_end(&mut body)
        .map_err(broken)?;
    let mut out = Vec::new();
    for l in pkt_lines(&body).map_err(broken)? {
        if l.starts_with(b"#") || l.len() < 40 {
            continue;
        }
        if let Ok(id) = ObjectId::from_hex(&l[..40])
            && !id.is_null()
        {
            let rest = String::from_utf8_lossy(&l[40..]);
            let name = rest
                .trim_start()
                .split(['\0', '\n', ' '])
                .next()
                .unwrap_or("")
                .to_string();
            out.push((name, id));
        }
    }
    Ok(out)
}

fn push(
    http: &ureq::Agent,
    url: &str,
    ctx: &Ctx,
    refname: &str,
    new: ObjectId,
    pack: &[u8],
) -> Result<(), Refused> {
    let zero = "0".repeat(40);
    let mut body = githost_wire::pkt(
        format!("{zero} {new} {refname}\0report-status agent=githostd/0.1\n").as_bytes(),
    );
    body.extend_from_slice(b"0000");
    body.extend_from_slice(pack);
    let mut r = answered(
        http.post(format!("{url}/git-receive-pack"))
            .header("Authorization", basic(ctx)?)
            .header("Content-Type", "application/x-git-receive-pack-request")
            .send(&body[..]),
    )
    .map_err(|r| Refused {
        why: format!("githost refused the push to {url}: {}", r.why),
        ..r
    })?;
    let mut out = Vec::new();
    r.body_mut()
        .as_reader()
        .read_to_end(&mut out)
        .map_err(broken)?;
    let lines = pkt_lines(&out).map_err(broken)?;
    let text: Vec<String> = lines
        .iter()
        .map(|l| String::from_utf8_lossy(l).trim_end().to_string())
        .collect();
    if text.iter().any(|l| l == "unpack ok") && text.iter().any(|l| l == &format!("ok {refname}")) {
        Ok(())
    } else {
        Err(Refused {
            status: None,
            why: format!("githost didn't take the push to {url}: {}", text.join("; ")),
            again_in: push_again_in(&text),
        })
    }
}

fn parents(repo: &gix::Repository, c: &ObjectId) -> Vec<ObjectId> {
    match repo.find_object(*c) {
        Ok(o) if o.kind == Kind::Commit => {
            gix::objs::CommitRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1)
                .parent_ids()
                .collect()
        }
        _ => Vec::new(),
    }
}

fn tree_of(repo: &gix::Repository, c: &ObjectId) -> Option<ObjectId> {
    let o = repo.find_object(*c).ok()?;
    if o.kind != Kind::Commit {
        return None;
    }
    gix::objs::CommitRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1)
        .tree_id()
        .ok()
}

/// Every commit reachable from `from` that exists locally.
fn commits_from(repo: &gix::Repository, from: &[ObjectId]) -> HashSet<ObjectId> {
    let mut seen = HashSet::new();
    let mut stack: Vec<ObjectId> = from.to_vec();
    while let Some(c) = stack.pop() {
        if !seen.insert(c) {
            continue;
        }
        stack.extend(parents(repo, &c));
    }
    seen
}

/// Commits reachable from `tips` but not from `hidden`, newest first; a missing parent (a shallow
/// clone) ends the walk there with a note.
fn commits_between(
    repo: &gix::Repository,
    tips: impl Iterator<Item = ObjectId>,
    hidden: &HashSet<ObjectId>,
    k: &mut Kept,
) -> Vec<ObjectId> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut stack: Vec<ObjectId> = tips.collect();
    while let Some(c) = stack.pop() {
        if hidden.contains(&c) || !seen.insert(c) {
            continue;
        }
        if !repo.has_object(c) {
            k.notes.push(format!(
                "commit {c} is missing locally (a shallow clone?); the push may be refused"
            ));
            continue;
        }
        out.push(c);
        stack.extend(parents(repo, &c));
    }
    out
}

fn mark_known(repo: &gix::Repository, tree: ObjectId, known: &mut HashSet<ObjectId>) {
    let mut stack = vec![tree];
    while let Some(t) = stack.pop() {
        if !known.insert(t) {
            continue;
        }
        let Ok(o) = repo.find_object(t) else { continue };
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            if en.mode.is_tree() {
                stack.push(en.oid.to_owned());
            } else if !en.mode.is_commit() {
                known.insert(en.oid.to_owned());
            }
        }
    }
}

fn add_object(
    repo: &gix::Repository,
    id: ObjectId,
    known: &HashSet<ObjectId>,
    queued: &mut HashSet<ObjectId>,
    out: &mut Vec<Obj>,
) -> Res<bool> {
    if known.contains(&id) || !queued.insert(id) {
        return Ok(false);
    }
    let o = repo
        .find_object(id)
        .map_err(|x| format!("object {id}: {x}"))?;
    out.push(Obj {
        kind: o.kind,
        data: o.data.clone(),
        id,
    });
    Ok(true)
}

fn add_tree(
    repo: &gix::Repository,
    tree: ObjectId,
    known: &HashSet<ObjectId>,
    queued: &mut HashSet<ObjectId>,
    out: &mut Vec<Obj>,
) -> Res<()> {
    let mut stack = vec![tree];
    while let Some(t) = stack.pop() {
        if !add_object(repo, t, known, queued, out)? {
            continue;
        }
        let o = repo.find_object(t).map_err(e)?;
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let id = en.oid.to_owned();
            if en.mode.is_tree() {
                stack.push(id);
            } else if !en.mode.is_commit() {
                add_object(repo, id, known, queued, out)?;
            }
        }
    }
    Ok(())
}

/// A worktree file as git would record it: (mode, object id), with its data kept for the pack.
struct Snap {
    /// By where each is in the clone, as [`name_of`] writes it: a name may be any bytes.
    files: BTreeMap<String, (u32, ObjectId)>,
    data: BTreeMap<ObjectId, Vec<u8>>,
    /// As in [`Beside`].
    ignored: Vec<String>,
    /// Files past the [`Limits`], by where each is in the clone as [`name_of`] writes it.
    left_out: Vec<String>,
}

/// Read the worktree: tracked paths from the index, plus untracked paths that aren't ignored.
/// Symlinks are recorded as links, never followed; nested repositories are left out.
/// The runner's folder inside each agent's folder: see session_env.
pub const RUNNERS_OWN: &str = ".xdg";

///
/// Without `reads`, only which files there are and which the limits leave out: their contents and ids aren't known.
fn snapshot(
    repo: &gix::Repository,
    root: &Path,
    runners: Option<&str>,
    lim: Limits,
    reads: bool,
    notes: &mut Vec<String>,
) -> Res<Snap> {
    let index = repo.index_or_empty().map_err(e)?;
    let mut snap = Snap {
        files: BTreeMap::new(),
        data: BTreeMap::new(),
        ignored: Vec::new(),
        left_out: Vec::new(),
    };
    let mut total: u64 = 0;
    let mut tracked: HashSet<String> = HashSet::new();
    let mut gitlinks: BTreeMap<String, ObjectId> = BTreeMap::new();
    for en in index.entries() {
        let Some(p) = name_of(&gix::path::from_bstr(en.path(&index)).map_err(e)?) else {
            continue;
        };
        if en.mode == gix::index::entry::Mode::COMMIT {
            gitlinks.insert(p.clone(), en.id);
        }
        tracked.insert(p);
    }
    let mut excludes = repo
        .excludes(
            &index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .map_err(e)?;
    let mut skipped_big = 0usize;
    let mut skipped_cap = 0usize;
    // Files and folders that are there and can't be read: said, as what they hold is only on this disk.
    let unread = std::cell::Cell::new(0usize);
    let missed = |e: &std::io::Error| {
        use std::io::ErrorKind::{NotADirectory, NotFound};
        if !matches!(e.kind(), NotFound | NotADirectory) {
            unread.set(unread.get() + 1);
        }
    };
    let mut nested = Vec::new();
    let mut ignored: Vec<String> = Vec::new();

    let mut read_file = |rel: &str, snap: &mut Snap, total: &mut u64| -> Res<()> {
        let path = root.join(path_of(rel));
        let md = match std::fs::symlink_metadata(&path) {
            Ok(md) => md,
            Err(e) => {
                missed(&e);
                return Ok(());
            }
        };
        let (mode, data) = if md.file_type().is_symlink() {
            let t = std::fs::read_link(&path).map_err(e)?;
            (0o120000, t.as_os_str().as_encoded_bytes().to_vec())
        } else if md.is_file() {
            if md.len() > lim.file_bytes {
                skipped_big += 1;
                snap.left_out.push(rel.to_string());
                return Ok(());
            }
            if *total + md.len() > lim.total_bytes || snap.files.len() >= lim.files {
                skipped_cap += 1;
                snap.left_out.push(rel.to_string());
                return Ok(());
            }
            // Windows keeps no executable bit: every file there is a plain one.
            #[cfg(unix)]
            let mode = {
                use std::os::unix::fs::PermissionsExt;
                if md.permissions().mode() & 0o111 != 0 {
                    0o100755
                } else {
                    0o100644
                }
            };
            #[cfg(windows)]
            let mode = 0o100644;
            if !reads {
                *total += md.len();
                let unknown = ObjectId::null(gix::hash::Kind::Sha1);
                snap.files.insert(rel.to_string(), (mode, unknown));
                return Ok(());
            }
            let mut f = open_itself(&path).map_err(e)?;
            let mut data = Vec::new();
            f.read_to_end(&mut data).map_err(e)?;
            (mode, data)
        } else {
            return Ok(());
        };
        *total += data.len() as u64;
        let id = hash(Kind::Blob, &data)?;
        snap.files.insert(rel.to_string(), (mode, id));
        snap.data.insert(id, data);
        Ok(())
    };

    // Tracked paths, as they are now (deleted ones drop out).
    let mut tracked_sorted: Vec<&String> = tracked.iter().collect();
    tracked_sorted.sort();
    for rel in tracked_sorted {
        if let Some(id) = gitlinks.get(rel) {
            if root.join(path_of(rel)).is_dir() {
                snap.files.insert(rel.clone(), (0o160000, *id));
            }
            continue;
        }
        read_file(rel, &mut snap, &mut total)?;
    }

    // Untracked paths that aren't ignored.
    let mut stack: Vec<String> = vec![String::new()];
    while let Some(dir) = stack.pop() {
        let abs = if dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(path_of(&dir))
        };
        let mut names = Vec::new();
        match std::fs::read_dir(&abs) {
            Ok(rd) => {
                for x in rd {
                    match x {
                        Ok(x) => names.push(x),
                        Err(e) => missed(&e),
                    }
                }
            }
            Err(e) => missed(&e),
        }
        names.sort_by_key(|x| x.file_name());
        for ent in names {
            let Some(name) = name_of(Path::new(&ent.file_name())) else {
                continue;
            };
            if name == ".git" {
                continue;
            }
            let rel = if dir.is_empty() {
                name.clone()
            } else {
                format!("{dir}/{name}")
            };
            let ft = match ent.file_type() {
                Ok(ft) => ft,
                Err(e) => {
                    missed(&e);
                    continue;
                }
            };
            let named = gix::path::into_bstr(path_of(&rel)).map_err(e)?.into_owned();
            if ft.is_dir() {
                if gitlinks.contains_key(&rel) || runners == Some(rel.as_str()) {
                    continue;
                }
                let excluded = excludes
                    .at_entry(&named, Some(gix::index::entry::Mode::DIR))
                    .map(|p| p.is_excluded())
                    .unwrap_or(false);
                if excluded {
                    if !made_again(&name) && ignored.len() < IGNORED_NAMED {
                        ignored.push(format!("{rel}/"));
                    }
                    continue;
                }
                if std::fs::symlink_metadata(ent.path().join(".git")).is_ok() {
                    nested.push(rel);
                    continue;
                }
                stack.push(rel);
            } else if !tracked.contains(&rel) {
                let excluded = excludes
                    .at_entry(&named, None)
                    .map(|p| p.is_excluded())
                    .unwrap_or(false);
                if !excluded {
                    read_file(&rel, &mut snap, &mut total)?;
                } else if !made_again(&name) && ignored.len() < IGNORED_NAMED {
                    ignored.push(rel);
                }
            }
        }
    }
    ignored.sort();
    snap.ignored = ignored
        .iter()
        .map(|n| path_of(n).to_string_lossy().into_owned())
        .collect();
    if skipped_big > 0 {
        notes.push(format!(
            "{skipped_big} {LEFT_OUT}, over {} MiB each",
            lim.file_bytes >> 20
        ));
    }
    if skipped_cap > 0 {
        notes.push(format!(
            "{skipped_cap} {LEFT_OUT}, past the {} MiB / {} file cap",
            lim.total_bytes >> 20,
            lim.files
        ));
    }
    if unread.get() > 0 {
        notes.push(format!(
            "{} {LEFT_OUT}, or folder(s), as they couldn't be read",
            unread.get()
        ));
    }
    if !nested.is_empty() {
        let shown: Vec<String> = nested
            .iter()
            .map(|n| path_of(n).display().to_string())
            .collect();
        notes.push(format!(
            "nested repositories left out (kept on their own): {}",
            shown.join(", ")
        ));
    }
    Ok(snap)
}

/// Open a file to read, and not through a link put there since it was looked at.
pub(crate) fn open_itself(path: &Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        o.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    o.open(path)
}

/// Build the tree for directory `prefix` (`""` for the root) from the snapshot, pushing the new
/// trees and blobs onto `out`.
fn build_tree(snap: &Snap, prefix: &str, out: &mut Vec<Obj>) -> Res<ObjectId> {
    let mut entries: Vec<(String, u32, ObjectId)> = Vec::new();
    let mut subdirs: Vec<String> = Vec::new();
    let start = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    for (path, (mode, id)) in snap.files.range(start.clone()..) {
        let Some(rest) = path.strip_prefix(&start) else {
            break;
        };
        match rest.split_once('/') {
            Some((d, _)) => {
                if subdirs.last().map(|s| s.as_str()) != Some(d) {
                    subdirs.push(d.to_string());
                }
            }
            None => {
                entries.push((rest.to_string(), *mode, *id));
                if let Some(data) = snap.data.get(id) {
                    out.push(Obj {
                        kind: Kind::Blob,
                        data: data.clone(),
                        id: *id,
                    });
                }
            }
        }
    }
    subdirs.dedup();
    for d in subdirs {
        let sub = if prefix.is_empty() {
            d.clone()
        } else {
            format!("{prefix}/{d}")
        };
        let id = build_tree(snap, &sub, out)?;
        entries.push((d, 0o040000, id));
    }
    let mut named = Vec::with_capacity(entries.len());
    for (n, mode, id) in &entries {
        let name = gix::path::into_bstr(path_of(n)).map_err(e)?.into_owned();
        named.push((name, *mode, *id));
    }
    let data = encode_tree(named.into_iter())?;
    let id = hash(Kind::Tree, &data)?;
    out.push(Obj {
        kind: Kind::Tree,
        data,
        id,
    });
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_waits_only_for_what_githost_could_still_take() {
        let one = |result: &'static str, elsewhere: bool| Kept {
            result,
            elsewhere,
            ..Kept::folder_failed(String::new())
        };
        let (kept, nothing) = (one("kept", false), one("nothing", false));
        assert_eq!(work_of(&[], true), "saved");
        assert_eq!(work_of(&[kept.clone(), nothing], true), "saved");
        assert_eq!(work_of(&[kept.clone(), one("failed", true)], false), "left");
        // Refused, or not back from the saved folder; and a clone that can't be read.
        for left in [one("failed", false), one("skipped", false)] {
            assert_eq!(
                work_of(&[kept.clone(), one("failed", true), left], false),
                "later"
            );
        }
        assert_eq!(work_of(&[], false), "later");
    }
}
