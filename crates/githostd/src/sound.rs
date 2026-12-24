//! What can still be saved of a clone where some of git's own files can't be read (githost#993): a bad patch of disk
//! under a pack, an object another account made, or one a power cut left empty.
//!
//! [`ended::keep`](crate::ended::keep) reads a clone as if all of it can be, and comes here only when something
//! couldn't. Then each commit nobody pushed is read whole before any is sent, so what's saved is what holds together:
//! each branch as far back as its newest commit that does, and the files as they are in the folder.

use crate::ended::{open_itself, parents, tree_of};
use crate::memory::name_of;
use crate::parts::{held, oldest_first};
use gix::ObjectId;
use gix::objs::TreeRefIter;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long git's files are read to find which of them can't be.
const LOOK: Duration = Duration::from_secs(30);

/// What came before each commit, as git's logs of the branches say: all there is to go by where the commit that names its
/// parents can't be read. Only of commits made on top of another. An amend, a rebase or a reset replaces what was there,
/// perhaps to take a password out, and what was replaced is never saved for want of the new one.
#[derive(Default)]
pub struct Before {
    was: HashMap<ObjectId, Was>,
    /// Objects in files of their own that can't be read. They aren't asked for again: a disk may take many seconds to
    /// say no, each time.
    bad: HashSet<ObjectId>,
}

enum Was {
    Parent(ObjectId),
    /// It was amended, so its parents are those of the one it replaced.
    Amended(ObjectId),
}

impl Before {
    pub fn of(repo: &gix::Repository, bad: &[Bad]) -> Before {
        // gix looks for an object's own file before any pack it hasn't opened, and stops where that can't be read. Asked for
        // one that's nowhere, it opens them all, and looks there first from then on.
        let _ = repo.has_object(ObjectId::null(repo.object_hash()));
        let bad = bad
            .iter()
            .filter_map(|b| {
                let (rest, file) = b.name.rsplit_once('/')?;
                let (_, first) = rest.rsplit_once("objects/")?;
                ObjectId::from_hex(format!("{first}{file}").as_bytes()).ok()
            })
            // The same object may be in a pack too.
            .filter(|id| held(repo, id).is_err())
            .collect();
        let mut logs = Vec::new();
        let mut next = vec![repo.common_dir().join("logs/refs/heads")];
        while let Some(d) = next.pop() {
            for x in std::fs::read_dir(&d).into_iter().flatten().flatten() {
                match x.file_type() {
                    Ok(t) if t.is_dir() => next.push(x.path()),
                    Ok(t) if t.is_file() => logs.push(x.path()),
                    _ => {}
                }
            }
        }
        logs.push(repo.git_dir().join("logs/HEAD"));
        let mut all = HashMap::new();
        for log in logs {
            let Ok(text) = std::fs::read(&log) else {
                continue;
            };
            for line in text.split(|b| *b == b'\n') {
                let mut ids = line.split(|b| *b == b' ').map(ObjectId::from_hex);
                if let (Some(Ok(was)), Some(Ok(is))) = (ids.next(), ids.next())
                    && !was.is_null()
                    && was != is
                    && let Some(tab) = line.iter().position(|b| *b == b'\t')
                {
                    let how = &line[tab + 1..];
                    let made = [
                        &b"commit: "[..],
                        b"commit (merge): ",
                        b"commit (cherry-pick): ",
                        b"cherry-pick: ",
                        b"revert: ",
                    ];
                    // Not one that only moved the branch ahead, perhaps past many.
                    let merged = how.starts_with(b"merge ")
                        && how.windows(15).any(|w| w == b": Merge made by");
                    if merged || made.iter().any(|m| how.starts_with(m)) {
                        all.insert(is, Was::Parent(was));
                    } else if how.starts_with(b"commit (amend): ") {
                        all.insert(is, Was::Amended(was));
                    }
                }
            }
        }
        Before { was: all, bad }
    }

    /// Whether `id` is known not to be readable, without asking for it.
    pub fn is_bad(&self, id: &ObjectId) -> bool {
        self.bad.contains(id)
    }

    /// `c`'s parents, or what it replaced where it can't be read.
    pub fn parents(&self, repo: &gix::Repository, c: &ObjectId) -> Vec<ObjectId> {
        let mut at = *c;
        // One amended many times over goes back as many.
        for _ in 0..=self.was.len() {
            match self.was.get(&at) {
                _ if !self.is_bad(&at) && held(repo, &at).is_ok() => return parents(repo, &at),
                Some(Was::Parent(was)) => return vec![*was],
                Some(Was::Amended(was)) => at = *was,
                None => return Vec::new(),
            }
        }
        Vec::new()
    }
}

/// Which of the commits nobody pushed hold together.
pub struct Sound<'a> {
    repo: &'a gix::Repository,
    before: &'a Before,
    /// What githost has: not read, as nothing of it is sent.
    known: &'a HashSet<ObjectId>,
    /// Commits githost has.
    pushed: &'a HashSet<ObjectId>,
    /// Trees and files, and whether all of each could be read.
    objects: HashMap<ObjectId, bool>,
    commits: HashMap<ObjectId, bool>,
}

impl<'a> Sound<'a> {
    pub fn of(
        repo: &'a gix::Repository,
        commits: &[ObjectId],
        known: &'a HashSet<ObjectId>,
        pushed: &'a HashSet<ObjectId>,
        before: &'a Before,
    ) -> Sound<'a> {
        let mut it = Sound {
            repo,
            before,
            known,
            pushed,
            objects: HashMap::new(),
            commits: HashMap::new(),
        };
        let stops = stops(repo);
        let read: Vec<ObjectId> = commits
            .iter()
            .filter(|c| !before.is_bad(c))
            .copied()
            .collect();
        for c in oldest_first(repo, &read) {
            let whole = held(repo, &c).is_ok()
                && tree_of(repo, &c).is_some_and(|t| it.object(t, true))
                && (stops.contains(&c) || parents(repo, &c).iter().all(|p| it.commit(p)));
            it.commits.insert(c, whole);
        }
        it
    }

    pub fn commit(&self, c: &ObjectId) -> bool {
        self.pushed.contains(c) || self.commits.get(c).copied().unwrap_or(false)
    }

    /// As deep as folders go, which a path's length limits.
    fn object(&mut self, id: ObjectId, tree: bool) -> bool {
        if self.known.contains(&id) {
            return true;
        }
        if let Some(whole) = self.objects.get(&id) {
            return *whole;
        }
        let whole = !self.before.is_bad(&id)
            && match held(self.repo, &id) {
                Err(_) => false,
                Ok(_) if !tree => true,
                Ok((_, data)) => TreeRefIter::from_bytes(&data, gix::hash::Kind::Sha1).all(|en| {
                    en.is_ok_and(|en| {
                        en.mode.is_commit() || self.object(en.oid.to_owned(), en.mode.is_tree())
                    })
                }),
            };
        self.objects.insert(id, whole);
        whole
    }

    /// `tip`, or the newest commits before it that hold together.
    pub fn newest(&self, tip: ObjectId) -> Vec<ObjectId> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut next = VecDeque::from([tip]);
        while let Some(c) = next.pop_front() {
            if !seen.insert(c) {
                continue;
            }
            if self.commit(&c) {
                out.push(c);
            } else {
                next.extend(self.before.parents(self.repo, &c));
            }
        }
        out
    }
}

/// The commits a shallow clone stops at, whose parents it never had.
pub fn stops(repo: &gix::Repository) -> HashSet<ObjectId> {
    match repo.shallow_commits() {
        Ok(Some(all)) => all.iter().copied().collect(),
        _ => HashSet::new(),
    }
}

/// One of git's own files, or folders, that can't be read.
pub struct Bad {
    /// Where it is in the clone, as [`name_of`] writes it.
    pub name: String,
    pub why: std::io::Error,
}

/// Those that say what the clone holds, each read to its end, until [`LOOK`] is over: small ones first.
pub fn bad_files(workdir: &Path, repo_dir: &Path, git: &Path, common: &Path) -> Vec<Bad> {
    let until = Instant::now() + LOOK;
    let mut bad = Vec::new();
    let mut files: BTreeSet<(u64, PathBuf)> = BTreeSet::new();
    let mut next: Vec<PathBuf> = ["HEAD", "index"].iter().map(|f| git.join(f)).collect();
    next.extend(
        [
            "HEAD",
            "packed-refs",
            "shallow",
            "refs",
            "logs/refs/stash",
            "objects",
        ]
        .iter()
        .map(|f| common.join(f)),
    );
    let named = |path: &Path| {
        // A linked worktree's git folder is in another clone.
        let at = path
            .strip_prefix(repo_dir)
            .or_else(|_| path.strip_prefix(workdir))
            .unwrap_or(path);
        name_of(at).unwrap_or_else(|| at.to_string_lossy().into_owned())
    };
    let mut fails = |path: &Path, why: std::io::Error| {
        if !crate::lfs_send::is_gone(&why) {
            let name = named(path);
            bad.push(Bad { name, why });
        }
    };
    while let Some(path) = next.pop() {
        let md = match std::fs::symlink_metadata(&path) {
            Ok(md) => md,
            Err(e) => {
                fails(&path, e);
                continue;
            }
        };
        if md.is_file() {
            files.insert((md.len(), path));
        } else if md.is_dir() {
            match std::fs::read_dir(&path).and_then(Iterator::collect::<Result<Vec<_>, _>>) {
                Ok(all) => next.extend(all.iter().map(std::fs::DirEntry::path)),
                Err(e) => fails(&path, e),
            }
        }
    }
    for (_, path) in files {
        if Instant::now() > until {
            break;
        }
        let read = open_itself(&path).and_then(|mut f| std::io::copy(&mut f, &mut std::io::sink()));
        if let Err(e) = read {
            fails(&path, e);
        }
    }
    bad.sort_by(|a, b| a.name.cmp(&b.name));
    bad.dedup_by(|a, b| a.name == b.name);
    bad
}
