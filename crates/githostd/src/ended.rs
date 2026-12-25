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
//! githost takes 100 MB in one push, so more goes in several, to the one branch (parts.rs). A file too large for any
//! push is left out and named, and the rest is saved.
//!
//! What lands: a single commit whose tree is the worktree as it was (tracked files, plus untracked
//! files that aren't ignored). Its first parent is HEAD and its further parents are the tips of
//! every other local branch, and every stash, that githost doesn't have, so one branch holds everything.
//! When the worktree is clean and only one branch's tip is unpushed, with no stash, it points at that tip.
//!
//! When githost refuses the push (a write fault, storage used up, githost away), the same work goes into a
//! git bundle in the agent's folder, [`KEPT_DIR`], saved with it and named in the answer and the
//! next session's first words. A clone whose history githost no longer has (a rewritten remote)
//! has nothing githost holds to build on, so that bundle holds all of it; its size says so.
//!
//! A closed codespace's keep (program#474) is the same save with what githost gives it: the whole
//! ref, a credential for that push alone and the person as author, and no bundle, since githost
//! keeps the codespace's disk when a push is refused.

use crate::memory::{name_of, path_of};
use crate::parts::{By, Halfway, Part, Plan, Sizes, commit, hash, held};
use crate::sound::{Bad, Before, Sound};
use crate::util::Real;
use githost_commit::encode_tree;
use gix::ObjectId;
use gix::objs::Kind;
use gix::worktree::IndexPersistedOrInMemory;
use std::cell::Cell;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, String>;

pub(crate) fn e(x: impl std::fmt::Display) -> String {
    x.to_string()
}

/// Caps on what one ended worktree may add, so a folder full of build output can't fill memory.
#[derive(Clone, Copy)]
pub struct Limits {
    pub file_bytes: u64,
    pub total_bytes: u64,
    pub files: usize,
    /// Ignored files and folders a [`Beside`] names.
    pub ignored: usize,
    /// How much goes in one push.
    pub sizes: Sizes,
    /// This is the last try, so what can't be read now isn't waited for. Otherwise a disk that failed to read a file
    /// makes this a failed save, though all the rest is saved: the folder stays, to try that file again. One that
    /// nobody but its owner may read holds up nothing either way.
    pub past_unread: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            // What one push takes, less room for what goes with it (apps/git serve.ts MAX_PUSH_BODY, 100 MB).
            file_bytes: 90_000_000,
            total_bytes: 512 << 20,
            files: 200_000,
            ignored: 40,
            sizes: Sizes {
                push: 80_000_000,
                object: 91_000_000,
            },
            past_unread: false,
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
    /// Takes what would be bundled as it's written, in place of a file in the folder, so a full disk loses none of it.
    pub into: Option<&'a Takes<'a>>,
    /// Whether this disk is the agent's own machine, which goes with it: then a clone with no remote on githost, or
    /// that has fetched nothing, is read as well, and its work bundled. Elsewhere its person has the folder.
    pub agents_own: bool,
    /// The branches already pushed to in each repository, one for all of it: a second clone of the
    /// same repository gets a branch of its own, named for its folder, and doesn't replace the first.
    pub taken: &'a std::sync::Mutex<HashSet<String>>,
    /// Where the folder stays and is looked at again (agent_folders.rs): when to stop noting what its clones hold.
    /// One time for all of them, since what it takes comes out of the time to push.
    pub digests_until: Option<Instant>,
    /// Files and folders no save reads, wherever a clone has them: a codespace's sign-ins, where its person's whole
    /// home is a clone. One they've committed is in the commit all the same.
    pub apart: &'a [PathBuf],
}

/// Takes a clone's work: what's known of the clone, its files, and its commits. No commits: all it has is files left
/// out, or that couldn't be read. An error is why the work isn't taken.
pub type Takes<'a> = dyn Fn(&Kept, &Beside, Option<Bundle>) -> Res<()> + 'a;

/// A bundle to be written wherever it's wanted.
pub struct Bundle<'a> {
    /// The ref in it.
    pub refname: &'a str,
    /// The files kept in Git LFS that its commits have only pointers to.
    pub large: &'a [LargeFile],
    pub write: &'a mut dyn FnMut(&mut dyn Write) -> Res<()>,
}

/// A file kept in Git LFS that a commit nobody pushed has a pointer to.
pub struct LargeFile {
    pub is: crate::lfs::Pointer,
    /// Where the commit has it, from the clone's folder.
    pub path: PathBuf,
    /// Where on this disk its contents may be: git-lfs's own copy, then that path in the clone.
    pub at: Vec<PathBuf>,
}

fn counted<S: serde::Serializer>(files: &[String], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_u64(files.len() as u64)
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
    /// Why it failed, where somebody can do something about it (auth's codespace.ts CodespaceUnsavedFor).
    #[serde(skip)]
    pub because: Option<&'static str>,
    /// The files left out, as people read them: for their size, past the caps, or as they couldn't be read. An answer
    /// says how many, and its notes name the first few.
    #[serde(skip_serializing_if = "Vec::is_empty", serialize_with = "counted")]
    pub left_out: Vec<String>,
    /// The files and folders in it that couldn't be read, by where each is in the clone as [`name_of`] writes it.
    #[serde(skip)]
    pub unread: Vec<String>,
    /// What of those another try may read, and why not now: the save isn't done until they are, though all the rest is
    /// saved. An answer says it, so that the next try looks at this clone again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub again: Option<String>,
    /// Where such a clone's remote is, its credentials left out.
    #[serde(skip)]
    pub remote: Option<String>,
    /// Commits githost doesn't have, stashes with them.
    #[serde(skip)]
    pub commits: usize,
    /// The branches and stashes whose newest commits couldn't be read, and aren't in it, as people read them.
    #[serde(skip)]
    pub lost: Option<String>,
    /// What the clone held as this save began (clone_state.rs), where its answer is looked at again. Never sent.
    #[serde(skip)]
    pub holds: Option<String>,
}

/// What became of a retired agent's work, as githost hears it (inbound.ts RetiredWork): `saved`, `left` where all that
/// wasn't is what githost can't take, or `later`, to try again. `all`: everything was looked at, and kept.
pub fn work_of(kept: &[Kept], all: bool) -> &'static str {
    if all {
        "saved"
    } else if !kept.is_empty() && kept.iter().all(|k| k.elsewhere || k.is_done()) {
        "left"
    } else {
        "later"
    }
}

/// Why a folder counts as not kept when a search of it stopped short ([`Found::whole`]).
pub const TOO_MANY: &str = "there are too many folders to look in all of them for clones";

impl Kept {
    /// Whether another try has nothing to add.
    pub fn is_done(&self) -> bool {
        matches!(self.result, "kept" | "nothing") && self.again.is_none()
    }

    /// Whether it's to be named once its folder is asked about again: it's on a branch, or some of it isn't saved.
    pub fn stays_named(&self) -> bool {
        self.result == "kept"
            || (self.result == "nothing" && self.notes.iter().any(|n| says_left_out(n)))
    }

    /// The clone in `repo_dir`, with nothing read of it.
    fn none_yet(workdir: &Path, repo_dir: &Path) -> Kept {
        let rel = repo_dir.strip_prefix(workdir).unwrap_or(repo_dir);
        let mut k = Kept::folder_failed(String::new());
        if !rel.as_os_str().is_empty() {
            k.repo = rel.to_string_lossy().into_owned();
        }
        k.result = "skipped";
        k.notes.clear();
        k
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
            because: None,
            left_out: Vec::new(),
            unread: Vec::new(),
            again: None,
            remote: None,
            commits: 0,
            lost: None,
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
    /// in `/`. The first [`Limits::ignored`].
    pub ignored: Vec<String>,
    /// git-lfs's own copies, by where they are in the agent's folder, of the files that the commits have only pointers
    /// to.
    #[serde(default)]
    pub large: Vec<String>,
    /// githost refused it for something in it that looks like a key or a secret, which the agent's first words say
    /// (githost#902).
    #[serde(default)]
    pub keyed: bool,
}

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

/// Whether `bundle`, as [`bundles`] names it, was refused for something in it that looks like a key or a secret.
/// One from before that was written down says no.
pub fn keyed(workdir: &Path, bundle: &str) -> bool {
    std::fs::read(beside(&workdir.join(bundle)))
        .ok()
        .and_then(|b| serde_json::from_slice::<Beside>(&b).ok())
        .is_some_and(|b| b.keyed)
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

/// What couldn't be pushed, as a git bundle (v2) in [`KEPT_DIR`]: `prereqs` are the
/// commits githost has that it builds on, and `refname` names `target`. `git fetch <bundle>
/// <refname>` in the clone (or any clone of the same repository) takes it back; the note says the
/// bundle's path from the clone, since it's in the folder beside it. Written beside and
/// renamed, so a bundle that's there is whole. Ok: its path relative to the folder, and its size.
fn write_bundle(
    workdir: &Path,
    name: &str,
    prereqs: &[ObjectId],
    (target, refname): (ObjectId, &str),
    (plan, last): (&Plan, Option<&[u8]>),
    left: &Beside,
) -> Res<(String, u64)> {
    let dir = workdir.join(KEPT_DIR);
    let mut free = crate::disk::free(workdir);
    let mut looked = 0;
    // As it's written, a few MB at a time: how large it is isn't known before.
    let room = |bytes: u64| {
        if bytes >= looked + ROOM_LOOKED {
            looked = bytes;
            free = crate::disk::free(workdir);
        } else if looked > 0 {
            return Ok(());
        }
        looked = looked.max(1);
        if free != u64::MAX && free < BUNDLE_HEADROOM {
            return Err(format!(
                "no room for a bundle of it (past {} of it, {} free)",
                crate::disk::human(bytes),
                crate::disk::human(free)
            ));
        }
        Ok(())
    };
    std::fs::create_dir_all(&dir).map_err(e)?;
    let file = dir.join(format!("{name}.bundle"));
    let part = dir.join(format!("{name}.bundle.part"));
    let wrote = (|| -> Res<u64> {
        let said = |x: std::io::Error| format!("its bundle couldn't be written: {x}");
        // First, so a bundle that's there has it.
        std::fs::write(beside(&file), serde_json::to_vec(left).map_err(e)?).map_err(said)?;
        let f = std::io::BufWriter::new(std::fs::File::create(&part).map_err(said)?);
        let (mut f, bytes) = bundle_to(f, prereqs, (target, refname), (plan, last), room)?;
        f.flush().map_err(said)?;
        f.get_ref().sync_all().map_err(said)?;
        std::fs::rename(&part, &file).map_err(said)?;
        Ok(bytes)
    })();
    match wrote {
        Ok(bytes) => Ok((format!("{KEPT_DIR}/{name}.bundle"), bytes)),
        Err(why) => {
            let _ = std::fs::remove_file(&part);
            let _ = std::fs::remove_file(beside(&file));
            Err(why)
        }
    }
}

/// A bundle written to `out`: that, and its size. `room` is asked as it grows.
fn bundle_to<W: Write>(
    mut out: W,
    prereqs: &[ObjectId],
    (target, refname): (ObjectId, &str),
    (plan, last): (&Plan, Option<&[u8]>),
    room: impl FnMut(u64) -> Res<()>,
) -> Res<(W, u64)> {
    let mut head = String::from("# v2 git bundle\n");
    for p in prereqs {
        head += &format!("-{p}\n");
    }
    head += &format!("{target} {refname}\n\n");
    out.write_all(head.as_bytes())
        .map_err(|x| format!("its bundle couldn't be written: {x}"))?;
    let (out, bytes) = plan.write(out, last, room)?;
    Ok((out, bytes + head.len() as u64))
}

/// How much of a bundle is written between looks at the room there is.
const ROOM_LOOKED: u64 = 8 << 20;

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

/// The same of files that couldn't be read, after how many. The person's page reads it (left-work.ts `leftOutWords`).
const UNREAD: &str = "file(s) left out, or folder(s), as they couldn't be read";

/// How many files and folders one of `notes` says couldn't be read.
pub fn unread_in<'a>(notes: impl IntoIterator<Item = &'a str>) -> u64 {
    notes
        .into_iter()
        .filter_map(|n| {
            n.split_once(' ')
                .filter(|(_, rest)| rest.starts_with(UNREAD))
        })
        .filter_map(|(count, _)| count.parse::<u64>().ok())
        .sum()
}

/// Whether no other try will read it, while it is as it is: somebody closed it to this user, or its path is too long.
/// githost-runner never opens one for itself, with `sudo` or a change of its mode: who may read it is somebody's word,
/// and a save goes where many can (githost#985).
fn shut(e: &std::io::Error) -> bool {
    use std::io::ErrorKind::{InvalidFilename, PermissionDenied};
    matches!(e.kind(), PermissionDenied | InvalidFilename)
}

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
pub fn each_loose(workdir: &Path, until: Instant, found: impl FnMut(&Path)) -> bool {
    each_loose_but(workdir, until, |_| false, found)
}

/// [`each_loose`], passing over the files and folders `but` says, each by its whole path.
pub fn each_loose_but(
    workdir: &Path,
    until: Instant,
    but: impl Fn(&Path) -> bool,
    mut found: impl FnMut(&Path),
) -> bool {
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
            if but(&at) {
                continue;
            }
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

/// Which of what git keeps in a clone a save takes.
#[derive(Clone, Copy)]
enum Git<'a> {
    /// All of it. One that can't be read stops the save before anything is sent, or as it's sent.
    Whole,
    /// What holds together, where that couldn't be read whole: these are git's own files that can't be (sound.rs).
    Sound(&'a [Bad]),
}

/// Keep one repository's unpushed work. Never panics on a hostile folder: every refusal is a
/// `skipped` with a note.
pub fn keep(workdir: &Path, repo_dir: &Path, ctx: &Ctx, http: &ureq::Agent) -> Kept {
    let broken = Cell::new(false);
    let whole = crate::pages::past(|| {
        let k = keep_as(Git::Whole, workdir, repo_dir, ctx, http, &broken);
        // One that got there stands whatever failed since: all that was sent was checked against its name.
        let stands = !broken.get() && (k.result == "kept" || !crate::pages::failed());
        stands.then_some(k)
    });
    if let Some(k) = whole.flatten() {
        return k;
    }
    // Something of git's own couldn't be read: the rest is saved without it, and it's named.
    let bad = match contained(workdir, repo_dir) {
        Ok(git) => {
            let common = common_of(&git);
            crate::sound::bad_files(workdir, repo_dir, &git, &common)
        }
        Err(_) => Vec::new(),
    };
    broken.set(false);
    crate::pages::past(|| keep_as(Git::Sound(&bad), workdir, repo_dir, ctx, http, &broken))
        .unwrap_or_else(|| {
            let mut k = Kept::none_yet(workdir, repo_dir);
            k.result = "failed";
            k.notes.push(format!(
                "git's own files there couldn't be read; its work is still in {} on the disk",
                k.repo
            ));
            k
        })
}

/// The folder a clone shares with its linked worktrees, from its git folder: most often that one.
fn common_of(git: &Path) -> PathBuf {
    std::fs::read_to_string(git.join("commondir"))
        .map_or_else(|_| git.to_path_buf(), |to| git.join(to.trim()))
}

fn keep_as(
    of: Git,
    workdir: &Path,
    repo_dir: &Path,
    ctx: &Ctx,
    http: &ureq::Agent,
    broken: &Cell<bool>,
) -> Kept {
    let mut k = Kept::none_yet(workdir, repo_dir);
    // Before anything is read to save: what changes meanwhile then differs from it.
    k.holds = ctx
        .digests_until
        .and_then(|until| crate::clone_state::digest(workdir, repo_dir, until));
    match keep_inner(of, workdir, repo_dir, ctx, http, broken, &mut k) {
        Ok(()) => {
            if let Some(why) = &k.again {
                k.notes.insert(0, why.clone());
            }
        }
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
        let all = match std::fs::read_dir(&d) {
            Ok(all) => all,
            // Nothing in it is read, by whoever may not look in it.
            Err(x) if shut(&x) => continue,
            Err(x) => return Err(e(x)),
        };
        for x in all.flatten() {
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

/// `broken` is set where something of git's own couldn't be read, whatever the answer.
fn keep_inner(
    of: Git,
    workdir: &Path,
    repo_dir: &Path,
    ctx: &Ctx,
    http: &ureq::Agent,
    broken: &Cell<bool>,
    k: &mut Kept,
) -> Res<()> {
    let git_dir = contained(workdir, repo_dir)?;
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
    // Why githost didn't say which refs it has, in an answer that may pass: work here waits for the next try.
    let mut untold: Option<String> = None;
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
            // With no commit in it either, as a clone of an empty repository, whatever is in its folder is new.
            let bare = repo.head_id().is_err() && no_refs(&repo);
            if fetched.is_empty() && !bare && !keeping && !ctx.agents_own {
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
        // The clone is still looked at: one with nothing beyond what it last fetched from githost has nothing to save,
        // whatever githost says now. One that has fetched nothing from there can't show that.
        Some(Err(r)) => {
            let why = format!("githost refused reading {url}'s refs: {}", r.why);
            let fetched = fetched_from(&repo, ctx.host);
            if fetched.is_empty() {
                return Err(why);
            }
            untold = Some(why);
            fetched
        }
    };
    let haves: Vec<ObjectId> = advertised
        .iter()
        .map(|(_, o)| *o)
        .filter(|o| repo.has_object(*o))
        .collect();
    let hidden = commits_from(&repo, &haves);

    // Tips: HEAD first, then every local branch. Those that can't be read, by name.
    let mut lost: Vec<String> = Vec::new();
    let before = match of {
        Git::Whole => Before::default(),
        Git::Sound(bad) => Before::of(&repo, bad),
    };
    // What HEAD names, though that can't be read.
    let named_by_head = || (repo.head().ok()).and_then(|h| h.id().map(gix::Id::detach));
    let is_bad = |id: Option<ObjectId>| id.is_some_and(|id| before.is_bad(&id));
    let mut head = if is_bad(named_by_head()) {
        None
    } else {
        repo.head_id().ok().map(|i| i.detach())
    };
    let head_name = repo
        .head_name()
        .ok()
        .flatten()
        .map(|n| n.shorten().to_string());
    if head.is_none() && !repo.head().is_ok_and(|h| h.is_unborn()) {
        lost.push(head_name.clone().unwrap_or_else(|| "HEAD".into()));
        if matches!(of, Git::Whole) {
            broken.set(true);
            return Err(BROKEN.into());
        }
        head = named_by_head();
    }
    let mut tips: Vec<(String, ObjectId)> = Vec::new();
    if let Some(h) = head {
        tips.push((
            head_name
                .clone()
                .unwrap_or_else(|| "HEAD (detached)".into()),
            h,
        ));
    }
    match repo.references() {
        Ok(refs) => match refs.local_branches() {
            Ok(iter) => {
                for r in iter {
                    let Ok(mut r) = r else {
                        broken.set(true);
                        continue;
                    };
                    let name = r.name().shorten().to_string();
                    let id = if is_bad(r.target().try_id().map(ToOwned::to_owned)) {
                        None
                    } else {
                        r.peel_to_id().ok().map(gix::Id::detach)
                    };
                    match id {
                        Some(id) => {
                            if !tips.iter().any(|(_, t)| *t == id) {
                                tips.push((name, id));
                            }
                        }
                        None => {
                            if let Some(id) = r.target().try_id().map(ToOwned::to_owned)
                                && !tips.iter().any(|(_, t)| *t == id)
                            {
                                tips.push((name.clone(), id));
                            }
                            if !lost.contains(&name) {
                                lost.push(name);
                            }
                        }
                    }
                }
            }
            Err(_) => broken.set(true),
        },
        Err(_) => broken.set(true),
    }
    if !lost.is_empty() {
        broken.set(true);
    }
    // Work set aside is work too. A linked worktree shares its repository's stashes, kept with that.
    let mut stashed: Vec<(String, ObjectId)> = if repo.git_dir() != repo.common_dir() {
        Vec::new()
    } else {
        stashes(&repo)
            .into_iter()
            .filter(|(name, id)| {
                let there = repo.has_object(*id);
                if !there {
                    lost.push(name.clone());
                    broken.set(true);
                }
                there && !hidden.contains(id)
            })
            .collect()
    };
    // The folder's branch behind githost's (work pushed another way, through githost's tools,
    // never fetched): the snapshot is the folder as it was, and says so.
    if let (Some(b), Some(h)) = (&head_name, head)
        // Where some can't be read, that may be all there is to it.
        && matches!(of, Git::Whole)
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
    let mut unpushed: Vec<(String, ObjectId)> = tips
        .iter()
        .filter(|(_, t)| !hidden.contains(t))
        .cloned()
        .collect();

    // Objects githost certainly has, to leave out of the pack: the trees of pushed commits we touch.
    let mut known: HashSet<ObjectId> = HashSet::new();

    // And the commits githost has that what's sent builds on: a bundle's prerequisites.
    let mut prereqs: Vec<ObjectId> = Vec::new();
    let (mut new_commits, missing) = commits_between(
        &repo,
        unpushed.iter().chain(&stashed).map(|(_, t)| *t),
        &hidden,
        &before,
    );
    if missing.iter().any(|(_, stops)| !stops) {
        broken.set(true);
    }
    // Nothing is sent yet.
    if matches!(of, Git::Whole) && (broken.get() || crate::pages::failed()) {
        broken.set(true);
        return Err(BROKEN.into());
    }
    for (c, stops) in &missing {
        if *stops {
            k.notes.push(format!(
                "commit {c} is missing locally (a shallow clone?); the push may be refused"
            ));
        }
    }
    for c in &new_commits {
        for p in before.parents(&repo, c) {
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
    // Before HEAD moves to a commit that can be read.
    let staged = head
        .filter(|h| !before.is_bad(h))
        .and_then(|h| tree_of(&repo, &h));
    if let Git::Sound(_) = of {
        let sound = Sound::of(&repo, &new_commits, &known, &hidden, &before);
        let mut to = |tips: &mut Vec<(String, ObjectId)>| {
            let mut whole: Vec<(String, ObjectId)> = Vec::new();
            for (name, tip) in std::mem::take(tips) {
                if !sound.commit(&tip) && !lost.contains(&name) {
                    lost.push(name.clone());
                }
                for c in sound.newest(tip) {
                    if !hidden.contains(&c) && !whole.iter().any(|(_, t)| *t == c) {
                        whole.push((name.clone(), c));
                    }
                }
            }
            *tips = whole;
        };
        to(&mut unpushed);
        to(&mut stashed);
        // What the folder's files are compared with: its branch as far as it can be read, else as githost has it.
        head = match head {
            Some(h) if sound.commit(&h) => Some(h),
            h => h
                .and_then(|h| sound.newest(h).first().copied())
                .or_else(|| {
                    let its = format!("refs/heads/{}", head_name.as_ref()?);
                    let (_, tip) = advertised.iter().find(|(n, _)| *n == its)?;
                    tree_of(&repo, tip).map(|_| *tip)
                }),
        };
        let tips = unpushed.iter().chain(&stashed).map(|(_, t)| *t);
        new_commits = commits_between(&repo, tips, &hidden, &before).0;
        // Of each commit still sent, and of the one the files are compared with.
        prereqs.retain(|p| {
            head == Some(*p) || new_commits.iter().any(|c| parents(&repo, c).contains(p))
        });
        if let Some(h) = head
            && hidden.contains(&h)
            && let Some(t) = tree_of(&repo, &h)
        {
            mark_known(&repo, t, &mut known);
            if !prereqs.contains(&h) {
                prereqs.push(h);
            }
        }
    }
    k.commits = new_commits.len();
    // The worktree as it was.
    // The runner's own folder in the agent's (session_env's XDG folders) is never the agent's work,
    // though it often sits in the clone: git ignores it through the session's global config,
    // which this isolated read doesn't see.
    let apart = apart_in(repo_dir, workdir, ctx.apart);
    let head_tree = head.and_then(|h| tree_of(&repo, &h));
    let was = head_tree.map(|t| files_of(&repo, t)).unwrap_or_default();
    // Why something that's only on this disk couldn't be sent, where another try may do it.
    let mut unsent: Option<Unsent> = None;
    let own = OwnCopies::of(&repo, workdir);
    let mut noted = Vec::new();
    let index = match (crate::pages::read(|| repo.index_or_empty()), of) {
        (Some(Ok(index)), _) => IndexPersistedOrInMemory::Persisted(index),
        (_, Git::Whole) => {
            broken.set(true);
            return Err(BROKEN.into());
        }
        // Then what was staged isn't known, and what's tracked is what was last committed.
        (_, Git::Sound(_)) => IndexPersistedOrInMemory::InMemory(
            staged
                .or(head_tree)
                .and_then(|t| repo.index_from_tree(&t).ok())
                .unwrap_or_else(|| {
                    let none = gix::index::State::new(repo.object_hash());
                    gix::index::File::from_state(none, repo.index_path())
                }),
        ),
    };
    let mut snap = snapshot(
        &repo,
        &index,
        repo_dir,
        &apart,
        ctx.limits,
        Reads::All(&was, &BTreeMap::new()),
        &mut noted,
    )?;
    // What git-lfs would have put in Git LFS is, where that can be: in a commit it's there for good, in every clone.
    if refused.is_none() && untold.is_none() && !snap.large.is_empty() {
        let large = std::mem::take(&mut snap.large);
        let sent = to_lfs(repo_dir, &large, &snap.left_out, ctx, &url, http);
        let (whole, late) = (sent.whole, sent.late);
        unsent = late;
        if !sent.looked.is_empty() {
            noted.clear();
            // Before the next is made: each may hold half a gigabyte.
            snap.data.clear();
            snap = snapshot(
                &repo,
                &index,
                repo_dir,
                &apart,
                ctx.limits,
                Reads::All(&was, &sent.looked),
                &mut noted,
            )?;
        }
        let whole: Vec<String> = whole
            .iter()
            .filter(|n| !snap.left_out.contains(n))
            .map(|n| said_path(n))
            .collect();
        if !whole.is_empty() {
            noted.push(format!(
                "{} file(s) that belong in Git LFS are whole in this commit, as they couldn't be sent there: {}",
                whole.len(),
                named(&whole)
            ));
        }
    }
    k.notes.append(&mut noted);
    let left_out = std::mem::take(&mut snap.left_out);
    k.unread = std::mem::take(&mut snap.unread);
    let mut git_again = None;
    if let Git::Sound(bad) = of {
        // Nothing says which file it is where each can be read and one isn't what git wrote.
        match bad {
            [] if !lost.is_empty()
                || matches!(index, IndexPersistedOrInMemory::InMemory(_))
                || crate::pages::failed() =>
            {
                k.unread.push(".git".into())
            }
            bad => k.unread.extend(bad.iter().map(|b| b.name.clone())),
        }
        git_again = match bad.iter().find(|b| !shut(&b.why)) {
            Some(b) => Some(format!(
                "{} couldn't be read just now: {}",
                said_path(&b.name),
                b.why
            )),
            None if bad.is_empty() && crate::pages::failed() => {
                Some("some of git's own files there couldn't be read just now".into())
            }
            None => None,
        };
        lost.sort();
        lost.dedup();
        if !lost.is_empty() {
            let lost = named(&lost);
            k.notes.push(format!(
                "not all the commits of {lost} could be read, so the newest aren't in this: the files are, as they were \
                 in the folder"
            ));
            k.lost = Some(lost);
        }
    }
    if !k.unread.is_empty() {
        let goes = if ctx.agents_own {
            ", and go with the machine"
        } else {
            ""
        };
        let names: Vec<String> = k.unread.iter().map(|n| said_path(n)).collect();
        k.notes
            .push(format!("{} {UNREAD}{goes}: {}", names.len(), named(&names)));
    }
    k.left_out = left_out
        .iter()
        .chain(&k.unread)
        .map(|n| said_path(n))
        .collect();
    k.again = snap
        .again
        .take()
        .or(git_again)
        .filter(|_| !ctx.limits.past_unread);
    let mut left = Beside {
        large: Vec::new(),
        changed: snap
            .files
            .iter()
            .filter(|(path, (mode, id))| {
                mode & 0o170000 == 0o100000
                    && !known.contains(id)
                    && !left_out.contains(path)
                    && !k.unread.contains(path)
                    && !is_apart(&apart, path)
            })
            .map(|(path, _)| path.clone())
            .chain(left_out.iter().cloned())
            .collect(),
        ignored: std::mem::take(&mut snap.ignored),
        keyed: false,
    };
    let work = Work {
        ctx,
        head,
        head_name,
        unpushed,
        stashed,
        new_commits,
        known,
        snap,
    };
    let none = HashSet::new();
    let whole = work.ready(&repo, &none, &k.notes, broken)?;
    // No bundle and no branch for work githost may take on the next try. A file that was left out is work too.
    if let Some(why) = &untold
        && (whole.is_some() || k.notes.iter().any(|n| says_left_out(n)))
    {
        return Err(why.clone());
    }
    // The contents of the files the commits have only pointers to, before the commits: once those are on githost,
    // nothing would say that these aren't, and the disk may go. A push that skipped git-lfs left them out too.
    let mut large = match &whole {
        Some(whole) => (whole.plan.large_files()?.into_iter())
            .map(|(is, path)| Large {
                is,
                path,
                pushed: false,
            })
            .collect(),
        None => Vec::new(),
    };
    let mut never = false;
    if refused.is_none() && untold.is_none() {
        for (is, path) in large_at(&repo, &own, tips.iter().map(|(_, t)| *t)) {
            if !large.iter().any(|l| l.is.oid == is.oid) {
                large.push(Large {
                    is,
                    path,
                    pushed: true,
                });
            }
        }
        match send_large(&own, repo_dir, &large, ctx, &url, http, k) {
            Ok(all) => never = !all,
            Err(more) => unsent = Some(more.with(unsent)),
        }
    }
    let Some(whole) = whole else {
        if let Some(Unsent { why, said }) = unsent {
            k.because = because_of(why);
            return Err(format!("{said}. What's there is in {} on the disk", k.repo));
        }
        k.result = "nothing";
        k.notes.push(if refused.is_some() || untold.is_some() {
            "nothing was changed since it was last fetched".into()
        } else {
            "everything was pushed and the worktree was clean".into()
        });
        if let Some(into) = ctx.into
            && !(k.left_out.is_empty() && k.unread.is_empty())
        {
            into(k, &left, None)?;
        }
        return Ok(());
    };
    // Known by what stopped it, and never by its words, which name files.
    let unsent_for = unsent.as_ref().map(|u| because_of(u.why));
    let refused = refused.or(unsent.map(|u| u.said));

    // A linked worktree shares its repository's remote, and so would its ended branch, as does
    // another clone of the same repository: each gets one of its own, named for its folder.
    let folder: String = file_name(
        &repo_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
    )
    .chars()
    // With the time before it, one a disk still takes as a file's name, as a clone keeps a branch.
    .take(100)
    .collect();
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
    // A file no push can take, in a commit: the commit goes without it, so that all the rest does.
    let big = if refused.is_none() {
        whole.plan.too_large(ctx.limits.sizes)?
    } else {
        Vec::new()
    };
    let mut notes = k.notes.clone();
    let slim = if big.is_empty() {
        None
    } else {
        let without = big.iter().map(|(id, _, _)| *id).collect();
        notes.push(big_said(&big));
        for (_, name, _) in &big {
            let name = said_path(name);
            if !k.left_out.contains(&name) {
                k.left_out.push(name);
            }
        }
        let slim = work.ready(&repo, &without, &notes, broken)?;
        Some(slim)
    };
    // What was read through a page that failed isn't sent.
    if matches!(of, Git::Whole) && crate::pages::failed() {
        broken.set(true);
        return Err(BROKEN.into());
    }
    let sending = slim.as_ref().map_or(Some(&whole), Option::as_ref);
    let mut branch = String::new();
    let mut parts = 0;
    let pushed = match (refused, sending) {
        (Some(why), _) => {
            branch = next(&advertised);
            Err(why)
        }
        // It was all in files that no push takes.
        (None, None) => Ok(None),
        (None, Some(ready)) => send(
            &mut Sending {
                http,
                url: &url,
                ctx,
                git_dir: &git_dir,
                next: &next,
                branch: &mut branch,
                parts: &mut parts,
                again: k.again.is_some(),
            },
            ready,
            &advertised,
        )
        .map(Some),
    };
    let some = match parts {
        0 => String::new(),
        n => format!(
            "; {n} part{} of it {} at {branch}, and the next try goes on from there",
            if n == 1 { "" } else { "s" },
            if n == 1 { "is" } else { "are" }
        ),
    };
    if let Err(why) = &pushed {
        k.because = unsent_for.unwrap_or_else(|| because(why));
        left.keyed = k.because == Some("secrets");
    }
    if let Err(why) = &pushed
        && !ctx.bundle
    {
        // Not all of it was saved anywhere, so no ref or commit is said.
        return Err(if k.elsewhere {
            format!("{why}; its work is still in {} on the disk", k.repo)
        } else {
            format!(
                "{why}{some}; its work is still in {} on the disk, which is kept",
                k.repo
            )
        });
    }
    // Where the disk goes with the work, what no push takes is bundled too, with all it belongs to.
    if pushed.is_err() || (ctx.bundle && (never || !big.is_empty())) {
        if branch.is_empty() {
            branch = next(&advertised);
        }
        let refname = format!("refs/heads/{branch}");
        let name = file_name(&format!(
            "{}-{}",
            branch.rsplit('/').next().unwrap_or(&branch),
            k.repo
        ));
        let (target, last) = whole.last(None, 0)?;
        left.large = large
            .iter()
            // One that's only at its path in the clone is among the changed files already.
            .filter_map(|l| {
                let copy = own.copy(&l.is);
                // One that couldn't be read is named all the same: it may be the only one there is.
                within(workdir, &copy)
                    .filter(|_| crate::lfs_send::is_at(&l.is, &copy).unwrap_or(true))
            })
            .collect();
        if let Some(into) = ctx.into {
            k.ref_name = Some(branch);
            k.sha = Some(target.to_string());
            let large: Vec<LargeFile> = whole
                .plan
                .large_files()?
                .into_iter()
                .map(|(is, path)| {
                    let at = vec![lfs_folder(&repo).join(is.within()), repo_dir.join(&path)];
                    LargeFile { is, path, at }
                })
                .collect();
            let mut write = |out: &mut dyn Write| {
                let made = (&whole.plan, last.as_deref());
                bundle_to(out, &prereqs, (target, &refname), made, |_| Ok(())).map(|_| ())
            };
            let bundle = Bundle {
                refname: &refname,
                large: &large,
                write: &mut write,
            };
            into(k, &left, Some(bundle))?;
            return pushed.map(|_| ());
        }
        let wrote = write_bundle(
            workdir,
            &name,
            &prereqs,
            (target, &refname),
            (&whole.plan, last.as_deref()),
            &left,
        );
        let kept = wrote.map(|(path, bytes)| {
            // The bundle is in the agent's folder, beside the clone: the command is said from the clone,
            // where whoever reads it runs it.
            let up = if k.repo == "." {
                0
            } else {
                Path::new(&k.repo).components().count()
            };
            let from_clone = format!("{}{path}", "../".repeat(up));
            k.bundle = Some(path.clone());
            k.bundle_bytes = Some(bytes);
            format!(
                "in the agent's folder, at {path} ({}): `git fetch {from_clone} {refname}` in this clone takes it back",
                crate::disk::human(bytes)
            )
        });
        match (pushed, kept) {
            (Err(why), kept) => {
                k.ref_name = Some(branch.clone());
                k.sha = Some(target.to_string());
                return Err(match kept {
                    Ok(at) => {
                        k.notes.push(format!("kept instead {at}"));
                        format!("{why}{some}")
                    }
                    Err(b) => format!(
                        "{why}{some}; not kept: {b}. The work is still in {} in the agent's folder, as its memory last saved it",
                        k.repo
                    ),
                });
            }
            (Ok(target), kept) => {
                notes.push(match kept {
                    Ok(at) => format!("the whole of it, those files with it, is {at}"),
                    Err(b) => format!("those files are only on this disk: {b}"),
                });
                k.notes = notes;
                return settle(k, branch, target);
            }
        }
    }
    if let Ok(target) = pushed {
        k.notes = notes;
        return settle(k, branch, target);
    }
    Ok(())
}

/// A file that a commit has only a pointer to, and where it is in the clone.
struct Large {
    is: crate::lfs::Pointer,
    path: PathBuf,
    /// Only commits that are on githost already have it.
    pushed: bool,
}

/// Why files kept in Git LFS that are only on this disk aren't on githost yet, and how it's said.
struct Unsent {
    why: crate::lfs_send::Why,
    said: String,
}

impl Unsent {
    /// `names` couldn't be sent, for `why`.
    fn of(names: &[String], (why, said): (crate::lfs_send::Why, String)) -> Unsent {
        Unsent {
            why,
            said: format!(
                "{} file(s) kept in Git LFS couldn't be sent to githost ({said}): {}",
                names.len(),
                named(names)
            ),
        }
    }

    /// The one of the two that somebody has most to do about.
    fn with(self, other: Option<Unsent>) -> Unsent {
        match other {
            Some(other) if other.why > self.why => other,
            _ => self,
        }
    }
}

/// What a [`crate::lfs_send::Why`] comes to, as [`because`] says it.
fn because_of(why: crate::lfs_send::Why) -> Option<&'static str> {
    use crate::lfs_send::Why;
    match why {
        Why::Storage => Some("storage"),
        Why::Slow => Some("slow"),
        Why::Turn => Some("parts"),
        Why::Other => None,
    }
}

/// Where git-lfs keeps its own copies for a clone.
struct OwnCopies {
    at: PathBuf,
    /// Where the clone's settings have it keep them, if that's outside the agent's folder: nothing there is read.
    elsewhere: Option<String>,
}

impl OwnCopies {
    fn of(repo: &gix::Repository, workdir: &Path) -> OwnCopies {
        let usual = repo.common_dir().join("lfs");
        let at = lfs_folder(repo);
        if at == usual || within(workdir, &at).is_some() {
            OwnCopies {
                at,
                elsewhere: None,
            }
        } else {
            OwnCopies {
                at: usual,
                elsewhere: Some(at.display().to_string()),
            }
        }
    }

    fn copy(&self, p: &crate::lfs::Pointer) -> PathBuf {
        self.at.join(p.within())
    }
}

/// Where the file `p` names may be on this disk: git-lfs's own copy, or at `path` in the clone. By size alone, as it
/// may be large: whoever reads one looks whether it's the file. One that can't be looked at is among them.
fn places(own: &OwnCopies, repo_dir: &Path, p: &crate::lfs::Pointer, path: &Path) -> Vec<PathBuf> {
    [own.copy(p), repo_dir.join(path)]
        .into_iter()
        .filter(|at| match std::fs::symlink_metadata(at) {
            Ok(m) => m.is_file() && m.len() == p.bytes,
            Err(e) => !crate::lfs_send::is_gone(&e),
        })
        .collect()
}

/// Of the files kept in Git LFS that `tips` have pointers to, those git-lfs has its own copy of here. An agent's commits
/// may be on githost without them: `git push --no-verify` sends no file. Older versions, which only commits before the
/// tips have, aren't looked for.
fn large_at(
    repo: &gix::Repository,
    own: &OwnCopies,
    tips: impl Iterator<Item = ObjectId>,
) -> Vec<(crate::lfs::Pointer, PathBuf)> {
    // Most clones have none, and then nothing more is read.
    if match std::fs::read_dir(own.at.join("objects")) {
        Ok(mut some) => some.next().is_none(),
        Err(e) => crate::lfs_send::is_gone(&e),
    } {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, ObjectId)> = tips
        .filter_map(|t| Some((PathBuf::new(), tree_of(repo, &t)?)))
        .collect();
    while let Some((at, t)) = stack.pop() {
        if !seen.insert(t) {
            continue;
        }
        let Ok(o) = repo.find_object(t) else { continue };
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let Ok(name) = gix::path::from_bstr(en.filename) else {
                continue;
            };
            let (path, id) = (at.join(name), en.oid.to_owned());
            if en.mode.is_tree() {
                stack.push((path, id));
            } else if en.mode.is_blob()
                && seen.insert(id)
                && repo
                    .find_header(id)
                    .is_ok_and(|h| h.size() < crate::lfs::MAX_POINTER as u64)
                && let Ok(held) = repo.find_object(id)
                && let Some(p) = crate::lfs::pointer(&held.data)
                && !std::fs::symlink_metadata(own.copy(&p))
                    .is_err_and(|e| crate::lfs_send::is_gone(&e))
            {
                out.push((p, path));
            }
        }
    }
    out
}

/// The contents of `files`, sent to githost where it hasn't got them. → whether it has them all now, but for what
/// nobody can mend: those neither has, and those githost never takes, which are said in `k`. Why not, where another try
/// may do it.
fn send_large(
    own: &OwnCopies,
    repo_dir: &Path,
    files: &[Large],
    ctx: &Ctx,
    url: &str,
    http: &ureq::Agent,
    k: &mut Kept,
) -> Result<bool, Unsent> {
    use crate::lfs_send::{File, Not, Time, send};
    if files.is_empty() {
        return Ok(true);
    }
    let sending: Vec<File> = files
        .iter()
        .map(|l| File {
            is: l.is.clone(),
            at: places(own, repo_dir, &l.is, &l.path),
            pushed: l.pushed,
        })
        .collect();
    let time = Time {
        until: ctx.until,
        // Not where an uncommitted file, or another clone's, has had it: an end waits so long and no longer.
        first_by_size: Instant::now() < ctx.until,
    };
    let refname = format!("refs/heads/{}", ctx.branch);
    let not = send(http, url, ctx, &refname, &sending, time);
    let (mut gone, mut unsaid, mut removed) = (Vec::new(), Vec::new(), Vec::new());
    let (mut ever, mut why_ever) = (Vec::new(), String::new());
    let (mut yet, mut why_yet) = (Vec::new(), None);
    for l in files {
        let name = l.path.display().to_string();
        match not.get(&l.is.oid) {
            None => {}
            Some(Not::Anywhere) => gone.push(name),
            Some(Not::Said) => unsaid.push(name),
            Some(Not::Removed) => removed.push(name),
            Some(Not::Ever(why)) => {
                why_ever.clone_from(why);
                ever.push(name);
            }
            Some(Not::Yet(why, said)) => {
                more(&mut why_yet, *why, said);
                yet.push(name);
            }
        }
    }
    let nor_here = match &own.elsewhere {
        None => "in this clone".to_string(),
        Some(at) => format!("in this clone (its lfs.storage is {at}, which wasn't looked in)"),
    };
    if !gone.is_empty() {
        k.notes.push(format!(
            "{} file(s) kept in Git LFS are neither on githost nor {nor_here}, so only their pointers are saved: {}",
            gone.len(),
            named(&gone)
        ));
    }
    if !unsaid.is_empty() {
        k.notes.push(format!(
            "{} file(s) kept in Git LFS aren't {nor_here}, and githost couldn't say whether it has them: {}",
            unsaid.len(),
            named(&unsaid)
        ));
    }
    if !removed.is_empty() {
        k.notes.push(format!(
            "{} file(s) kept in Git LFS were removed from githost by an administrator, so they weren't sent again: {}",
            removed.len(),
            named(&removed)
        ));
    }
    let all = ever.is_empty();
    if !all {
        k.notes.push(format!(
            "{} {LEFT_OUT}, kept in Git LFS, which githost doesn't take ({why_ever}): {}",
            ever.len(),
            named(&ever)
        ));
        k.left_out.extend(ever);
    }
    match why_yet {
        None => Ok(all),
        Some(why) => Err(Unsent::of(&yet, why)),
    }
}

/// `why`, if it's more than what `so_far` has.
fn more(
    so_far: &mut Option<(crate::lfs_send::Why, String)>,
    why: crate::lfs_send::Why,
    said: &str,
) {
    if so_far.as_ref().is_none_or(|(w, _)| why > *w) {
        *so_far = Some((why, said.to_string()));
    }
}

/// `at`, by where it is in the agent's folder, as [`name_of`] writes it.
fn within(workdir: &Path, at: &Path) -> Option<String> {
    let at = at.real().ok()?;
    name_of(at.strip_prefix(workdir.real().ok()?).ok()?)
}

/// Files that were read whole for Git LFS, by name: the pointer of each that's there now, which is taken for it, or
/// why it couldn't be read.
type Looked = BTreeMap<String, std::io::Result<crate::lfs::Pointer>>;

/// What became of a clone's uncommitted files that belong in Git LFS.
struct ToLfs {
    /// Those that are there, and those too large to go whole that couldn't be read.
    looked: Looked,
    /// Those that aren't there.
    whole: Vec<String>,
    /// Why one that can't go whole with the rest isn't there yet.
    late: Option<Unsent>,
}

/// The files `large` of a clone, sent to Git LFS. Those that can go whole with the rest have a third of the time there
/// is. One of `left_out`, which can't, has all of it.
fn to_lfs(
    repo_dir: &Path,
    large: &[String],
    left_out: &[String],
    ctx: &Ctx,
    url: &str,
    http: &ureq::Agent,
) -> ToLfs {
    use crate::lfs_send::{File, Not, Time, send};
    let refname = format!("refs/heads/{}", ctx.branch);
    let left = ctx.until.saturating_duration_since(Instant::now());
    let mut out = ToLfs {
        looked: BTreeMap::new(),
        whole: Vec::new(),
        late: None,
    };
    let (mut late, mut why_late) = (Vec::new(), None);
    let (only, others): (Vec<&String>, Vec<&String>) =
        large.iter().partition(|n| left_out.contains(n));
    let third = Time {
        until: Instant::now() + left / 3,
        first_by_size: false,
    };
    let all = Time {
        until: ctx.until,
        first_by_size: Instant::now() < ctx.until,
    };
    for (names, time) in [(others, third), (only, all)] {
        let files: Vec<(&String, File)> = names
            .into_iter()
            .filter_map(|name| {
                let at = repo_dir.join(path_of(name));
                let is = match open_itself(&at).and_then(crate::lfs::Pointer::of) {
                    Ok(is) => is,
                    Err(e) => {
                        // One that goes whole is read again for that, which says so.
                        if left_out.contains(name) {
                            out.looked.insert(name.clone(), Err(e));
                        }
                        return None;
                    }
                };
                let at = vec![at];
                Some((
                    name,
                    File {
                        is,
                        at,
                        pushed: false,
                    },
                ))
            })
            .collect();
        let sending: Vec<File> = files.iter().map(|(_, f)| f.clone()).collect();
        let not = send(http, url, ctx, &refname, &sending, time);
        for (name, f) in files {
            match not.get(&f.is.oid) {
                None => {
                    out.looked.insert(name.clone(), Ok(f.is));
                }
                Some(Not::Yet(why, said)) if left_out.contains(name) => {
                    more(&mut why_late, *why, said);
                    late.push(said_path(name));
                }
                Some(_) => out.whole.push(name.clone()),
            }
        }
    }
    out.late = why_late.map(|why| Unsent::of(&late, why));
    out
}

/// Where git-lfs keeps its own copies for `repo`: the setting `lfs.storage`, from the git folder where it's relative.
fn lfs_folder(repo: &gix::Repository) -> PathBuf {
    let set = repo.config_snapshot().string("lfs.storage");
    let set = set.as_ref().and_then(|s| gix::path::from_bstr(s).ok());
    let own = Path::new("lfs");
    repo.common_dir().join(
        set.as_deref()
            .filter(|s| !s.as_os_str().is_empty())
            .unwrap_or(own),
    )
}

/// What was saved, where; or that nothing was, as all that's unpushed is in files left out.
fn settle(k: &mut Kept, branch: String, target: Option<ObjectId>) -> Res<()> {
    match target {
        Some(target) => {
            k.result = "kept";
            k.ref_name = Some(branch);
            k.sha = Some(target.to_string());
        }
        None => k.result = "nothing",
    }
    Ok(())
}

/// How a note says that committed files weren't saved, and what became of their commits.
fn big_said(big: &[(ObjectId, String, u64)]) -> String {
    let mut names: Vec<String> = big
        .iter()
        .map(|(_, name, size)| format!("{} ({})", said_path(name), crate::disk::human(*size)))
        .collect();
    names.sort();
    names.dedup();
    format!(
        "{} {LEFT_OUT}, too large for one push: {}. The commits that have {} are saved without {}, under new ids",
        names.len(),
        named(&names),
        if names.len() == 1 { "it" } else { "them" },
        if names.len() == 1 { "it" } else { "them" },
    )
}

/// A file's name as people read it, from as [`name_of`] writes it.
fn said_path(name: &str) -> String {
    path_of(name).display().to_string()
}

/// The first few of them, and how many more.
fn named(names: &[String]) -> String {
    let more = names.len().saturating_sub(NAMED);
    let mut out = names[..names.len().min(NAMED)].join(", ");
    if more > 0 {
        out += &format!(" and {more} more");
    }
    out
}

/// What a clone holds that githost doesn't, as read once: sent as it is, or without what no push takes.
struct Work<'a> {
    ctx: &'a Ctx<'a>,
    head: Option<ObjectId>,
    head_name: Option<String>,
    unpushed: Vec<(String, ObjectId)>,
    stashed: Vec<(String, ObjectId)>,
    new_commits: Vec<ObjectId>,
    known: HashSet<ObjectId>,
    snap: Snap,
}

/// The work as it's to be sent.
struct Ready<'a> {
    ctx: &'a Ctx<'a>,
    plan: Plan<'a>,
    /// The worktree's tree, and the commit's parents and message, where one is made on top. Else the one tip.
    top: Result<(ObjectId, Vec<ObjectId>, String), ObjectId>,
}

impl<'a> Work<'a> {
    /// None: there's nothing githost doesn't have. `without`: files to leave out wherever they are.
    fn ready(
        &'a self,
        repo: &'a gix::Repository,
        without: &HashSet<ObjectId>,
        notes: &[String],
        broken: &'a Cell<bool>,
    ) -> Res<Option<Ready<'a>>> {
        let mut plan = Plan::new(repo, &self.new_commits, &self.known, without, broken)?;
        let now = |id: &ObjectId, plan: &Plan| *plan.anew.get(id).unwrap_or(id);
        let head = self.head.map(|h| now(&h, &plan));
        let head_tree = head.and_then(|h| plan.tree_of(&h));
        let tree = build_tree(&self.snap, "", without, &mut plan)?;
        // With no commit checked out, as in a clone of a repository with no default branch yet, an empty folder is no
        // change: there's no tree to compare it with, and nothing in it to save.
        let dirty = match head {
            Some(_) => Some(tree) != head_tree,
            None => tree != ObjectId::empty_tree(gix::hash::Kind::Sha1),
        };
        let of = |tips: &[(String, ObjectId)], plan: &Plan| -> Vec<(String, ObjectId)> {
            tips.iter()
                .map(|(n, t)| (n.clone(), now(t, plan)))
                .collect()
        };
        let unpushed = of(&self.unpushed, &plan);
        let stashed = of(&self.stashed, &plan);
        if !dirty && stashed.is_empty() && unpushed.len() <= 1 {
            return Ok(unpushed.first().map(|(_, tip)| Ready {
                ctx: self.ctx,
                top: Err(*tip),
                plan,
            }));
        }
        plan.worktree(head, tree, &self.known)?;
        let mut parents: Vec<ObjectId> = head.into_iter().collect();
        for (_, t) in unpushed.iter().chain(&stashed) {
            if !parents.contains(t) {
                parents.push(*t);
            }
        }
        let mut msg = format!(
            "Ended work of {}, kept by the runner\n\n{}\n\n",
            self.ctx.login, self.ctx.why
        );
        msg += &format!(
            "HEAD: {}{}\n",
            self.head_name.as_deref().unwrap_or("(none)"),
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
        for n in notes {
            msg += &format!("Note: {n}\n");
        }
        Ok(Some(Ready {
            ctx: self.ctx,
            plan,
            top: Ok((tree, parents, msg)),
        }))
    }
}

impl Ready<'_> {
    fn by(&self) -> By<'_> {
        By {
            login: self.ctx.login,
            name: self.ctx.name,
            email: self.ctx.email,
        }
    }

    /// What the work is, whenever it's saved and whyever: the same for the same work.
    fn what(&self) -> String {
        match &self.top {
            Err(tip) => tip.to_string(),
            Ok((tree, parents, _)) => parents.iter().fold(tree.to_string(), |mut all, p| {
                all += &format!(" {p}");
                all
            }),
        }
    }

    /// The commit the branch ends at, after `parts` of it, the last at `before`; and its bytes where it's made here.
    fn last(&self, before: Option<ObjectId>, parts: usize) -> Res<(ObjectId, Option<Vec<u8>>)> {
        let (tree, mut parents, msg) = match &self.top {
            Ok(top) => top.clone(),
            Err(tip) if before.is_none() => return Ok((*tip, None)),
            // The tip as it is, joined to what brought it.
            Err(tip) => (
                self.plan.tree_of(tip).ok_or("its tip can't be read")?,
                vec![*tip],
                format!(
                    "Ended work of {}, kept by the runner\n\n{}\n\nUnpushed: {tip}\n",
                    self.ctx.login, self.ctx.why
                ),
            ),
        };
        parents.extend(before);
        let msg = match parts {
            0 => msg,
            _ => format!(
                "{msg}Sent in {} parts, as it was too large for one push: the last parent here is the part before.\n",
                parts + 1
            ),
        };
        let data = commit(&self.by(), tree, &parents, self.ctx.now, &msg);
        Ok((hash(Kind::Commit, &data)?, Some(data)))
    }
}

/// Whether githost would say `why` to this work on any branch: a rule there, a secret in it, no storage left. A new
/// branch gets no further, and each would leave the parts that got through once more.
fn anywhere(why: &str) -> bool {
    because(why).is_some() || why.contains(" protected: ")
}

/// What sending needs beside the work, and what it finds out.
struct Sending<'a, N> {
    http: &'a ureq::Agent,
    url: &'a str,
    ctx: &'a Ctx<'a>,
    git_dir: &'a Path,
    /// A branch of its own, none of those it's given.
    next: &'a N,
    branch: &'a mut String,
    /// The parts of it on githost once this ends.
    parts: &'a mut usize,
    /// Whether the same is to be saved again, for a file that couldn't be read ([`Kept::again`]).
    again: bool,
}

/// Why a try at sending ended.
enum Ended {
    /// It can't go on from where the last save stopped: the clone changed since, or githost won't add to that
    /// branch. All of it goes to a new one.
    Anew,
    /// The branch it named is another save's.
    Taken(String),
    Why(String),
}

impl From<String> for Ended {
    fn from(why: String) -> Self {
        Ended::Why(why)
    }
}

/// `ready` to githost, in as many pushes as it takes, going on from where one before this stopped. → where it ends.
fn send<N: Fn(&[(String, ObjectId)]) -> String>(
    to: &mut Sending<N>,
    ready: &Ready,
    advertised: &[(String, ObjectId)],
) -> Res<ObjectId> {
    let what = ready.what();
    if let Some(half) = Halfway::read(to.git_dir, to.url) {
        // Asked again for another clone's sake, or for a file that couldn't be read, a save has this saved. A public
        // repository doesn't say so to a push, and it would go to a branch of its own each time. One deleted since
        // stays deleted.
        if half.whole.as_deref() == Some(&what)
            && let Ok(at) = ObjectId::from_hex(half.sent.as_bytes())
        {
            *to.branch = half.branch;
            return Ok(at);
        }
        for from in half.tips() {
            *to.branch = half.branch.clone();
            match one_try(to, ready, Some(from)) {
                Ok(target) => return Ok(target),
                Err(Ended::Anew | Ended::Taken(_)) => {}
                Err(Ended::Why(why)) => return Err(why),
            }
        }
    }
    *to.branch = (to.next)(advertised);
    let why = match one_try(to, ready, None) {
        Ok(target) => return Ok(target),
        Err(Ended::Why(why)) => return Err(why),
        Err(Ended::Anew) => return Err("its branch couldn't be added to".into()),
        Err(Ended::Taken(why)) => why,
    };
    // Another save's push came between the look and this one. In a public repository no look shows saved work, so
    // the name itself is what's taken.
    let mut there = advertise(to.http, to.url, to.ctx).map_err(|_| why.clone())?;
    there.push((
        format!("refs/heads/{}", to.branch),
        ObjectId::null(gix::hash::Kind::Sha1),
    ));
    *to.branch = (to.next)(&there);
    match one_try(to, ready, None) {
        Ok(target) => Ok(target),
        Err(Ended::Why(why) | Ended::Taken(why)) => Err(why),
        Err(Ended::Anew) => Err(why),
    }
}

/// Why a save that has nothing against it stopped where it is.
const TOO_LARGE_AT_ONCE: &str = "it's too large to save all at once";

/// What `why` comes to, where somebody can do something about it: githost's own words for each (apps/repo
/// git-receive.ts STORAGE_LIMIT and PUSH_DECLINED).
fn because(why: &str) -> Option<&'static str> {
    if why.contains("storage limit") {
        Some("storage")
    } else if why.contains("push declined due to repository rule violations") {
        Some("secrets")
    } else if why.contains(TOO_LARGE_AT_ONCE) {
        Some("parts")
    } else {
        None
    }
}

fn one_try<N>(
    to: &mut Sending<N>,
    ready: &Ready,
    from: Option<ObjectId>,
) -> Result<ObjectId, Ended> {
    *to.parts = 0;
    let refname = format!("refs/heads/{}", to.branch);
    // Where the branch is, once what's made here has got to it.
    let mut at: Option<ObjectId> = None;
    let mut first = true;
    let target = ready.plan.send(
        &ready.by(),
        to.ctx.limits.sizes,
        &|before, parts| ready.last(before, parts),
        |part: Part| {
            if let Some(from) = from
                && at.is_none()
            {
                if part.tip == from && !part.last {
                    at = Some(from);
                    *to.parts = part.before + 1;
                    return Ok(());
                }
                return if part.last { Err(Ended::Anew) } else { Ok(()) };
            }
            // One push at least each time, so every try gets further.
            if !first && Instant::now() > to.ctx.until {
                return Err(Ended::Why(TOO_LARGE_AT_ONCE.into()));
            }
            if !part.last || at.is_some() {
                Halfway {
                    url: to.url.to_string(),
                    branch: to.branch.clone(),
                    at: at.map(|a| a.to_string()),
                    sent: part.tip.to_string(),
                    whole: None,
                }
                .note(to.git_dir);
            }
            let sent = patiently(to.ctx.until, || {
                push(to.http, to.url, to.ctx, &refname, at, part.tip, &part.pack)
            });
            match sent {
                Ok(()) => {}
                Err(r) if r.not_there && first && from.is_some() && !anywhere(&r.why) => {
                    return Err(Ended::Anew);
                }
                Err(r) if r.not_there && first && from.is_none() => {
                    return Err(Ended::Taken(r.why));
                }
                Err(r) => return Err(Ended::Why(r.why)),
            }
            first = false;
            at = Some(part.tip);
            *to.parts = part.before + 1;
            if !part.last {
                Halfway {
                    url: to.url.to_string(),
                    branch: to.branch.clone(),
                    at: Some(part.tip.to_string()),
                    sent: part.tip.to_string(),
                    whole: None,
                }
                .note(to.git_dir);
            }
            Ok(())
        },
    )?;
    if to.ctx.bundle && !to.again {
        Halfway::done(to.git_dir);
    } else {
        Halfway {
            url: to.url.to_string(),
            branch: to.branch.clone(),
            at: None,
            sent: target.to_string(),
            whole: Some(ready.what()),
        }
        .note(to.git_dir);
    }
    Ok(target)
}

/// Whether the clone holds no ref at all: no branch, tag or stash, its own or fetched. One that can't be read does.
fn no_refs(repo: &gix::Repository) -> bool {
    repo.references()
        .is_ok_and(|refs| refs.all().is_ok_and(|mut all| all.next().is_none()))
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

/// Where a person is signed in, in their `home`: what no save of a codespace reads (`Ctx::apart`).
pub fn sign_ins(home: &Path) -> Vec<PathBuf> {
    [
        ".aws/credentials",
        ".aws/sso",
        ".claude",
        // Where `.claude` is a clone itself.
        ".claude/.credentials.json",
        ".claude.json",
        ".config/gcloud",
        ".config/gh",
        ".docker/config.json",
        ".git-credentials",
        ".netrc",
        ".npmrc",
        ".ssh",
    ]
    .map(|at| home.join(at))
    .into()
}

/// Whether `rel` is one of `apart`, or in one that's a folder.
fn is_apart(apart: &[String], rel: &str) -> bool {
    apart.iter().any(|a| {
        rel.strip_prefix(a.as_str())
            .is_some_and(|rest| rest.is_empty() || (!a.is_empty() && rest.starts_with('/')))
    })
}

/// What isn't read in the clone at `repo_dir`, by where it is in it: the runner's own folder in the agent's, and `apart`.
fn apart_in(repo_dir: &Path, workdir: &Path, apart: &[PathBuf]) -> Vec<String> {
    std::iter::once(&workdir.join(RUNNERS_OWN))
        .chain(apart)
        .filter_map(|p| p.strip_prefix(repo_dir).ok().and_then(name_of))
        .collect()
}

/// Those it last fetched from `host`: what another remote has, githost may not.
fn fetched_from(repo: &gix::Repository, host: &str) -> Vec<(String, ObjectId)> {
    let host = host.trim_end_matches('/');
    let its: Vec<String> = repo
        .remote_names()
        .iter()
        .filter(|n| {
            repo.find_remote(n.to_string().as_str())
                .ok()
                .and_then(|r| origin_of(r.url(gix::remote::Direction::Fetch)?))
                .is_some_and(|from| from == host)
        })
        .map(|n| format!("refs/remotes/{n}/"))
        .collect();
    let mut all = fetched(repo);
    all.retain(|(name, _)| its.iter().any(|i| name.starts_with(i.as_str())));
    all
}

/// The files in the clone at `repo_dir` that are too large, or too many, for [`keep`] to save with the rest, by where
/// each is in it: so they're only on this disk.
pub fn left_out(workdir: &Path, repo_dir: &Path, limits: Limits) -> Res<Vec<PathBuf>> {
    crate::pages::read(|| too_many_or_large(workdir, repo_dir, limits)).ok_or(BROKEN)?
}

fn too_many_or_large(workdir: &Path, repo_dir: &Path, limits: Limits) -> Res<Vec<PathBuf>> {
    contained(workdir, repo_dir)?;
    let repo = gix::open_opts(repo_dir, gix::open::Options::isolated()).map_err(e)?;
    let apart = apart_in(repo_dir, workdir, &[]);
    let head = repo
        .head_id()
        .ok()
        .and_then(|h| tree_of(&repo, &h.detach()));
    let was = head.map(|t| files_of(&repo, t)).unwrap_or_default();
    let index = repo.index_or_empty().map_err(e)?;
    let snap = snapshot(
        &repo,
        &index,
        repo_dir,
        &apart,
        limits,
        Reads::Names(&was),
        &mut Vec::new(),
    )?;
    Ok(snap.left_out.iter().map(|p| path_of(p)).collect())
}

/// Why a save stops, to go on with what holds together ([`Git::Sound`]). Nobody hears it.
const BROKEN: &str = "some of git's own files there couldn't be read";

/// What the agent's pushes sign in with. Without a token, refused as githost refuses one that has ended.
pub(crate) fn basic(ctx: &Ctx) -> Result<String, Refused> {
    let Some(token) = ctx.token else {
        return Err(Refused {
            status: Some(401),
            why: NO_ACCESS.into(),
            again_in: None,
            not_there: false,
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
pub(crate) type Response = ureq::http::Response<ureq::Body>;
/// A refusal: githost's status when it answered one, and why.
pub(crate) struct Refused {
    pub(crate) status: Option<u16>,
    pub(crate) why: String,
    /// How long githost said to wait before asking again, when it did: it took nothing, and may
    /// shortly (a deploy changing over, too many requests).
    again_in: Option<Duration>,
    /// githost took the push and wouldn't move this ref: it isn't where the push said, or isn't this pusher's.
    not_there: bool,
}

impl Refused {
    pub(crate) fn said(why: String) -> Refused {
        broken(why)
    }
}

/// No answer worth asking again for: a broken connection, or one that can't be read.
fn broken(why: impl std::fmt::Display) -> Refused {
    Refused {
        status: None,
        why: why.to_string(),
        again_in: None,
        not_there: false,
    }
}

/// `ask`, again after each wait githost names, until `until`. The last refusal stands.
pub(crate) fn patiently<T>(
    until: Instant,
    mut ask: impl FnMut() -> Result<T, Refused>,
) -> Result<T, Refused> {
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

pub(crate) fn answered(r: Result<Response, ureq::Error>) -> Result<Response, Refused> {
    let mut r = match r {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(s)) => {
            return Err(Refused {
                status: Some(s),
                why: format!("http status {s}"),
                again_in: None,
                not_there: false,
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
    // As Git LFS's are: `{"message": "…"}`.
    let body = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| Some(v.get("message")?.as_str()?.to_string()))
        .unwrap_or(body);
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
        not_there: false,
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
    old: Option<ObjectId>,
    new: ObjectId,
    pack: &[u8],
) -> Result<(), Refused> {
    let old = old.unwrap_or(ObjectId::null(gix::hash::Kind::Sha1));
    let mut body = githost_wire::pkt(
        format!("{old} {new} {refname}\0report-status agent=githostd/0.1\n").as_bytes(),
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
            not_there: text.iter().any(|l| l == "unpack ok")
                && text
                    .iter()
                    .any(|l| l.starts_with(&format!("ng {refname} "))),
        })
    }
}

pub(crate) fn parents(repo: &gix::Repository, c: &ObjectId) -> Vec<ObjectId> {
    match repo.find_object(*c) {
        Ok(o) if o.kind == Kind::Commit => {
            gix::objs::CommitRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1)
                .parent_ids()
                .collect()
        }
        _ => Vec::new(),
    }
}

pub(crate) fn tree_of(repo: &gix::Repository, c: &ObjectId) -> Option<ObjectId> {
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

/// Commits reachable from `tips` but not from `hidden`, newest first, and those that aren't there: each ends the walk,
/// with whether that's where a shallow clone stops.
fn commits_between(
    repo: &gix::Repository,
    tips: impl Iterator<Item = ObjectId>,
    hidden: &HashSet<ObjectId>,
    before: &Before,
) -> (Vec<ObjectId>, Vec<(ObjectId, bool)>) {
    let stops = crate::sound::stops(repo);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut missing = Vec::new();
    let mut stack: Vec<(ObjectId, bool)> = tips.map(|t| (t, false)).collect();
    while let Some((c, stopped)) = stack.pop() {
        if hidden.contains(&c) || !seen.insert(c) {
            continue;
        }
        if !repo.has_object(c) {
            missing.push((c, stopped));
            stack.extend(before.parents(repo, &c).into_iter().map(|p| (p, false)));
            continue;
        }
        out.push(c);
        let stopped = stops.contains(&c);
        stack.extend(before.parents(repo, &c).into_iter().map(|p| (p, stopped)));
    }
    (out, missing)
}

fn mark_known(repo: &gix::Repository, tree: ObjectId, known: &mut HashSet<ObjectId>) {
    let mut stack = vec![tree];
    while let Some(t) = stack.pop() {
        if !known.insert(t) {
            continue;
        }
        let Ok((_, data)) = held(repo, &t) else {
            continue;
        };
        for en in gix::objs::TreeRefIter::from_bytes(&data, gix::hash::Kind::Sha1).flatten() {
            if en.mode.is_tree() {
                stack.push(en.oid.to_owned());
            } else if !en.mode.is_commit() {
                known.insert(en.oid.to_owned());
            }
        }
    }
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
    /// New and changed files that its `.gitattributes` keep in Git LFS, and that aren't pointers.
    large: Vec<String>,
    /// As in [`Kept::unread`], outermost only.
    unread: Vec<String>,
    /// As in [`Kept::again`].
    again: Option<String>,
}

/// Read the worktree: tracked paths from the index, plus untracked paths that aren't ignored.
/// Symlinks are recorded as links, never followed; nested repositories are left out.
/// The runner's folder inside each agent's folder: see session_env.
pub const RUNNERS_OWN: &str = ".xdg";

/// Whether [`snapshot`] takes what's in the files, or only which there are and which the limits leave out: then the
/// ids of those changed since HEAD aren't known. Either way with HEAD's files, by name: one that's as it was there is
/// taken as that, at any size, and counts toward no limit, since it's in the clone's history already.
#[derive(Clone, Copy)]
enum Reads<'a> {
    /// With what came of sending files to Git LFS.
    All(&'a Files, &'a Looked),
    Names(&'a Files),
}

/// Files by where each is in the clone, as [`name_of`] writes it: its mode and contents.
type Files = BTreeMap<String, (u32, ObjectId)>;

/// Every file in `tree`.
fn files_of(repo: &gix::Repository, tree: ObjectId) -> Files {
    let mut out = Files::new();
    let mut stack = vec![(gix::bstr::BString::default(), tree)];
    while let Some((at, t)) = stack.pop() {
        let Ok(o) = repo.find_object(t) else { continue };
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let mut path = at.clone();
            if !path.is_empty() {
                path.push(b'/');
            }
            path.extend_from_slice(en.filename);
            if en.mode.is_tree() {
                stack.push((path, en.oid.to_owned()));
            } else if !en.mode.is_commit()
                && let Ok(p) = gix::path::from_bstring(path)
                && let Some(name) = name_of(&p)
            {
                out.insert(name, (u32::from(en.mode.value()), en.oid.to_owned()));
            }
        }
    }
    out
}

/// Whether the file at `path`, of `len` bytes, holds what `id` does. Read a little at a time: it may be large.
fn holds(repo: &gix::Repository, path: &Path, len: u64, id: ObjectId) -> bool {
    if !repo.find_header(id).is_ok_and(|h| h.size() == len) {
        return false;
    }
    let Ok(mut f) = open_itself(path) else {
        return false;
    };
    let mut sha = gix::hash::hasher(gix::hash::Kind::Sha1);
    sha.update(format!("blob {len}\0").as_bytes());
    let mut some = vec![0; 1 << 16];
    loop {
        match f.read(&mut some) {
            Ok(0) => return sha.try_finalize().is_ok_and(|is| is == id),
            Ok(n) => sha.update(&some[..n]),
            Err(_) => return false,
        }
    }
}

/// Whether the file at `path`, of `len` bytes, is the one kept in Git LFS that `id` holds a pointer to: git-lfs put it
/// there, and nobody has changed it since.
fn kept_in_lfs(repo: &gix::Repository, path: &Path, len: u64, id: ObjectId) -> bool {
    repo.find_header(id)
        .is_ok_and(|h| h.kind() == Kind::Blob && h.size() < 1024)
        && repo
            .find_object(id)
            .is_ok_and(|held| crate::lfs::stands_for(&held.data, path, len))
}

/// Whether the file at `path`, of `len` bytes, is a pointer and nothing else.
fn is_pointer(path: &Path, len: u64) -> bool {
    let mut held = Vec::new();
    len < crate::lfs::MAX_POINTER as u64
        && open_itself(path).is_ok_and(|mut f| f.read_to_end(&mut held).is_ok())
        && crate::lfs::pointer(&held).is_some()
}

fn snapshot(
    repo: &gix::Repository,
    index: &gix::index::File,
    root: &Path,
    apart: &[String],
    lim: Limits,
    reads: Reads,
    notes: &mut Vec<String>,
) -> Res<Snap> {
    let none = BTreeMap::new();
    let (was, reads, looked) = match reads {
        Reads::All(was, looked) => (was, true, looked),
        Reads::Names(was) => (was, false, &none),
    };
    let mut attributes = repo
        .attributes_only(
            index,
            gix::worktree::stack::state::attributes::Source::WorktreeThenIdMapping,
        )
        .map_err(e)?;
    let mut filter = attributes.selected_attribute_matches(["filter"]);
    let mut keeps_in_lfs = |rel: &str| {
        gix::path::into_bstr(path_of(rel)).is_ok_and(|named| {
            attributes
                .at_entry(named.as_ref(), None)
                .is_ok_and(|at| at.matching_attributes(&mut filter))
                && filter
                    .iter_selected()
                    .any(|m| m.assignment.state.as_bstr().is_some_and(|v| v == "lfs"))
        })
    };
    let mut snap = Snap {
        files: BTreeMap::new(),
        data: BTreeMap::new(),
        ignored: Vec::new(),
        left_out: Vec::new(),
        large: Vec::new(),
        unread: Vec::new(),
        again: None,
    };
    let mut total: u64 = 0;
    let mut tracked: HashSet<String> = HashSet::new();
    let mut gitlinks: BTreeMap<String, ObjectId> = BTreeMap::new();
    for en in index.entries() {
        let Some(p) = name_of(&gix::path::from_bstr(en.path(index)).map_err(e)?) else {
            continue;
        };
        if en.mode == gix::index::entry::Mode::COMMIT {
            gitlinks.insert(p.clone(), en.id);
        }
        tracked.insert(p);
    }
    let mut excludes = repo
        .excludes(
            index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .map_err(e)?;
    let mut skipped_big = Vec::new();
    let mut skipped_cap = Vec::new();
    // Files and folders that are there and can't be read: said, as what they hold is only on this disk.
    let unread = std::cell::RefCell::new(Vec::new());
    let again = std::cell::RefCell::new(None);
    // Whether it's there.
    let missed = |rel: &str, e: &std::io::Error| {
        use std::io::ErrorKind::{NotADirectory, NotFound};
        // A link in its path that leads round to itself is no file either.
        #[cfg(unix)]
        let round = e.raw_os_error() == Some(libc::ELOOP);
        #[cfg(windows)]
        let round = false;
        let there = !round && !matches!(e.kind(), NotFound | NotADirectory);
        if there {
            unread.borrow_mut().push(rel.to_string());
            if !shut(e) {
                again.borrow_mut().get_or_insert_with(|| {
                    format!("{} couldn't be read just now: {e}", said_path(rel))
                });
            }
        }
        there
    };
    let mut nested = Vec::new();
    let mut ignored: Vec<String> = Vec::new();

    let mut read_file = |rel: &str, snap: &mut Snap, total: &mut u64| -> Res<()> {
        let path = root.join(path_of(rel));
        // One that's there and can't be read stays as it was last committed: nobody deleted it.
        let as_it_was = |snap: &mut Snap, e: &std::io::Error| {
            if missed(rel, e)
                && let Some(before) = was.get(rel)
            {
                snap.files.insert(rel.to_string(), *before);
            }
        };
        let md = match std::fs::symlink_metadata(&path) {
            Ok(md) => md,
            Err(e) => {
                as_it_was(snap, &e);
                return Ok(());
            }
        };
        let (mode, data) = if md.file_type().is_symlink() {
            match std::fs::read_link(&path) {
                Ok(t) => (0o120000, t.as_os_str().as_encoded_bytes().to_vec()),
                Err(e) => {
                    as_it_was(snap, &e);
                    return Ok(());
                }
            }
        } else if md.is_file() {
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
            let before = was.get(rel).filter(|(m, _)| m & 0o170000 == 0o100000);
            if let Some((_, id)) = before
                && (holds(repo, &path, md.len(), *id) || kept_in_lfs(repo, &path, md.len(), *id))
            {
                snap.files.insert(rel.to_string(), (mode, *id));
                return Ok(());
            }
            match looked.get(rel) {
                Some(Ok(p)) => {
                    let data = p.text().into_bytes();
                    let id = hash(Kind::Blob, &data)?;
                    snap.files.insert(rel.to_string(), (mode, id));
                    snap.data.insert(id, data);
                    return Ok(());
                }
                Some(Err(e)) => {
                    as_it_was(snap, e);
                    return Ok(());
                }
                None => {}
            }
            // Before its size: one that can't be opened can't be downloaded either.
            let mut file = match open_itself(&path) {
                Ok(f) => f,
                Err(e) => {
                    as_it_was(snap, &e);
                    return Ok(());
                }
            };
            if reads && md.len() > 0 && keeps_in_lfs(rel) && !is_pointer(&path, md.len()) {
                snap.large.push(rel.to_string());
            }
            let big = md.len() > lim.file_bytes;
            if big || *total + md.len() > lim.total_bytes || snap.files.len() >= lim.files {
                if big {
                    skipped_big.push(rel.to_string());
                } else {
                    skipped_cap.push(rel.to_string());
                }
                snap.left_out.push(rel.to_string());
                // As it was last committed, rather than as if it had been deleted.
                if let Some(as_it_was) = before {
                    snap.files.insert(rel.to_string(), *as_it_was);
                }
                return Ok(());
            }
            if !reads {
                *total += md.len();
                let unknown = ObjectId::null(gix::hash::Kind::Sha1);
                snap.files.insert(rel.to_string(), (mode, unknown));
                return Ok(());
            }
            let mut data = Vec::new();
            if let Err(e) = file.read_to_end(&mut data) {
                as_it_was(snap, &e);
                return Ok(());
            }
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
        // One that's apart stays as it was committed: what's in it now isn't read.
        if is_apart(apart, rel) {
            if let Some(as_it_was) = was.get(rel) {
                snap.files.insert(rel.clone(), *as_it_was);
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
        let here = if dir.is_empty() { "." } else { &dir };
        match std::fs::read_dir(&abs) {
            Ok(rd) => {
                for x in rd {
                    match x {
                        Ok(x) => names.push(x),
                        Err(e) => _ = missed(here, &e),
                    }
                }
            }
            Err(e) => _ = missed(here, &e),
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
            if apart.contains(&rel) {
                continue;
            }
            let ft = match ent.file_type() {
                Ok(ft) => ft,
                Err(e) => {
                    missed(&rel, &e);
                    continue;
                }
            };
            let named = gix::path::into_bstr(path_of(&rel)).map_err(e)?.into_owned();
            if ft.is_dir() {
                if gitlinks.contains_key(&rel) {
                    continue;
                }
                let excluded = excludes
                    .at_entry(&named, Some(gix::index::entry::Mode::DIR))
                    .map(|p| p.is_excluded())
                    .unwrap_or(false);
                if excluded {
                    if !made_again(&name) && ignored.len() < lim.ignored {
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
                } else if !made_again(&name) && ignored.len() < lim.ignored {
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
    let names = |left: &[String]| {
        let left: Vec<String> = left.iter().map(|n| said_path(n)).collect();
        named(&left)
    };
    if !skipped_big.is_empty() {
        notes.push(format!(
            "{} {LEFT_OUT}, over {} MB each: {}",
            skipped_big.len(),
            lim.file_bytes / 1_000_000,
            names(&skipped_big)
        ));
    }
    if !skipped_cap.is_empty() {
        notes.push(format!(
            "{} {LEFT_OUT}, past the {} MB / {} file cap: {}",
            skipped_cap.len(),
            lim.total_bytes / 1_000_000,
            lim.files,
            names(&skipped_cap)
        ));
    }
    let mut unread: Vec<String> = unread.into_inner();
    unread.sort();
    unread.dedup();
    // A folder says it for all that's in it.
    snap.unread = unread
        .iter()
        .filter(|n| {
            !n.match_indices('/')
                .any(|(at, _)| unread.iter().any(|u| *u == n[..at]))
        })
        .cloned()
        .collect();
    snap.again = again.into_inner();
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

/// Build the tree for directory `prefix` (`""` for the root) from the snapshot, less what's in `without`, putting the
/// new trees and blobs in `plan`.
fn build_tree<'a>(
    snap: &'a Snap,
    prefix: &str,
    without: &HashSet<ObjectId>,
    plan: &mut Plan<'a>,
) -> Res<ObjectId> {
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
            None if without.contains(id) => {}
            None => {
                entries.push((rest.to_string(), *mode, *id));
                if let Some(data) = snap.data.get(id) {
                    plan.files.insert(*id, data);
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
        let id = build_tree(snap, &sub, without, plan)?;
        entries.push((d, 0o040000, id));
    }
    let mut named = Vec::with_capacity(entries.len());
    for (n, mode, id) in &entries {
        let name = gix::path::into_bstr(path_of(n)).map_err(e)?.into_owned();
        named.push((name, *mode, *id));
    }
    plan.make(Kind::Tree, encode_tree(named.into_iter())?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// githost/githost#985
    #[test]
    fn a_save_waits_for_a_file_another_try_may_read_and_for_no_other() {
        // Refused by its mode, and a path too long to open.
        #[cfg(unix)]
        for (no, never) in [
            (libc::EACCES, true),
            (libc::EPERM, true),
            (libc::ENAMETOOLONG, true),
            (libc::EIO, false),
            (libc::EMFILE, false),
            (libc::ESTALE, false),
        ] {
            let error = std::io::Error::from_raw_os_error(no);
            assert_eq!(shut(&error), never, "{error}");
        }
        let kept = |again: Option<&str>| Kept {
            result: "kept",
            again: again.map(str::to_string),
            ..Kept::folder_failed(String::new())
        };
        let (done, waits) = (kept(None), kept(Some("a.bin couldn't be read just now")));
        assert!(done.is_done() && !waits.is_done());
        assert_eq!(work_of(&[done, waits], false), "later");
    }

    /// One is opened and never read to its end before it's sent, so a disk that fails partway shows only then.
    #[test]
    fn a_large_file_that_fails_partway_is_named_as_one_that_couldnt_be_read_and_holds_up_nothing() {
        let root = std::env::temp_dir().join(format!("githostd-partway-{}", std::process::id()));
        let repo = gix::init(&root).unwrap();
        std::fs::write(root.join("a.bin"), [0; 64]).unwrap();
        std::fs::write(root.join("notes.md"), "notes").unwrap();
        let lim = Limits {
            file_bytes: 32,
            ..Limits::default()
        };
        let before = (0o100644, ObjectId::null(gix::hash::Kind::Sha1));
        let was = Files::from([("a.bin".to_string(), before)]);
        let look = |looked: &Looked| {
            let mut notes = Vec::new();
            let snap = snapshot(
                &repo,
                &repo.index_or_empty().unwrap(),
                &root,
                &[],
                lim,
                Reads::All(&was, looked),
                &mut notes,
            );
            (snap.unwrap(), notes)
        };
        let (snap, notes) = look(&Looked::new());
        assert_eq!(snap.left_out, ["a.bin"]);
        assert!(snap.again.is_none() && says_left_out(&notes[0]));
        let failed = std::io::Error::other("the disk said no");
        let (snap, notes) = look(&Looked::from([("a.bin".to_string(), Err(failed))]));
        assert!(snap.left_out.is_empty() && notes.is_empty(), "{notes:?}");
        assert_eq!(snap.unread, ["a.bin"]);
        let again = snap.again.unwrap();
        assert!(again.contains("a.bin couldn't be read just now"), "{again}");
        assert_eq!(snap.files["a.bin"], before);
        assert!(snap.files.contains_key("notes.md"));
        std::fs::remove_dir_all(&root).unwrap();
    }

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
