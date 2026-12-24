//! What an agent has changed, for the page a person is with it on (program#474): each clone in its folder
//! against where its branch left the default one, so work already committed and pushed on a branch counts as much
//! as what it's typing now.
//!
//! The agent wrote its clones' settings, hooks and attributes, so git never runs here, as in ended.rs: a filter
//! they name would run as githostd. It's all read with gix, which runs none of them. A tracked file is read only
//! when its size or time isn't what the index has, so a look at a large clone costs its index and its folders.

use crate::ended::{RUNNERS_OWN, contained, find_repos, githost_url};
use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::objs::Kind;
use gix_imara_diff::{Algorithm, BasicLineDiffPrinter, Diff, InternedInput, UnifiedDiffConfig};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path};
use std::time::UNIX_EPOCH;

type Res<T> = Result<T, String>;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// Clones looked at.
const MAX_CLONES: usize = 8;
/// Files and commits answered for each clone.
const MAX_FILES: usize = 300;
const MAX_COMMITS: usize = 50;
/// Commits no remote has, counted before the look stops.
const MAX_UNPUSHED: usize = 1_000;
/// New files git doesn't know, counted before the look stops: a folder of build output nobody ignored.
const MAX_NEW: usize = 5_000;
/// A file bigger than this is listed with no count of its lines, and has no diff.
const MAX_READ: u64 = 4 << 20;
/// Changed files' bytes read to tell what they hold, in one look at every clone. The rest are listed as changed, and
/// their clone says it's `unsure`.
const MAX_LOOK: u64 = 64 << 20;
/// One file's diff, at most.
const MAX_DIFF: usize = 512 << 10;

/// The id of what a path holds, and never its bytes: a folder of data nobody ignored is more than there's memory for.
/// None for one too big to read, which counts as changed.
type Held = Option<ObjectId>;

/// A clone as the look needs it.
struct Clone {
    repo: gix::Repository,
    /// The default branch as last fetched, by name, and the tree where this branch left it.
    against: Option<String>,
    fork: Option<ObjectId>,
    base: HashMap<String, ObjectId>,
}

/// Every file in `commit`'s tree, by path. Submodules aren't files.
fn files_of(repo: &gix::Repository, commit: ObjectId) -> Res<HashMap<String, ObjectId>> {
    let tree = repo
        .find_object(commit)
        .map_err(e)?
        .peel_to_tree()
        .map_err(e)?
        .id;
    let mut out = HashMap::new();
    let mut stack = vec![(String::new(), tree)];
    while let Some((at, id)) = stack.pop() {
        let o = repo.find_object(id).map_err(e)?;
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let path = format!("{at}{}", en.filename.to_str_lossy());
            if en.mode.is_tree() {
                stack.push((format!("{path}/"), en.oid.to_owned()));
            } else if !en.mode.is_commit() {
                out.insert(path, en.oid.to_owned());
            }
        }
    }
    Ok(out)
}

fn opened(root: &Path, dir: &Path) -> Res<Clone> {
    contained(root, dir)?;
    let mut repo = gix::open_opts(dir, gix::open::Options::isolated()).map_err(e)?;
    repo.object_cache_size_if_unset(8 << 20);
    let head = repo.head_id().ok().map(|i| i.detach());
    let found = ["origin/HEAD", "origin/main", "origin/master"]
        .iter()
        .find_map(|r| {
            let mut at = repo.find_reference(&format!("refs/remotes/{r}")).ok()?;
            // origin/HEAD says which branch it stands for.
            let name = match at.target() {
                gix::refs::TargetRef::Symbolic(n) => n.shorten().to_string(),
                gix::refs::TargetRef::Object(_) => (*r).to_string(),
            };
            let tip = at.peel_to_id().ok()?.detach();
            let fork = repo.merge_base(head?, tip).ok()??.detach();
            Some((name, fork))
        });
    let (against, fork) = found.map_or((None, None), |(n, f)| (Some(n), Some(f)));
    let base = fork.map_or(Ok(HashMap::new()), |f| files_of(&repo, f))?;
    Ok(Clone {
        repo,
        against,
        fork,
        base,
    })
}

/// A file's bytes on disk now; none when it isn't one, or isn't there. Never through a link: a link's own are where
/// it points. `Err` for one bigger than `most`, or that can't be read.
fn read(path: &Path, most: u64) -> Option<Result<Vec<u8>, ()>> {
    use std::io::Read;
    let md = std::fs::symlink_metadata(path).ok()?;
    if md.file_type().is_symlink() {
        let to = std::fs::read_link(path).ok()?;
        return Some(Ok(to.as_os_str().as_encoded_bytes().to_vec()));
    }
    if !md.is_file() {
        return None;
    }
    if md.len() > most {
        return Some(Err(()));
    }
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NOFOLLOW);
    }
    let mut b = Vec::new();
    match o.open(path).and_then(|f| f.take(most).read_to_end(&mut b)) {
        Ok(_) => Some(Ok(b)),
        // Gone meanwhile: the agent is working.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        // There all the same, and changed: not deleted, as it would be said to be (githost#985).
        Err(_) => Some(Err(())),
    }
}

/// Tells what files on disk hold, one at a time, until the look has read all it may.
struct Reader {
    left: u64,
    cut: bool,
}

impl Reader {
    fn held(&mut self, path: &Path) -> Option<Held> {
        match read(path, MAX_READ.min(self.left))? {
            Ok(b) => {
                self.left -= (b.len() as u64).min(self.left);
                Some(gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, &b).ok())
            }
            Err(()) => {
                self.cut |= self.left < MAX_READ;
                Some(None)
            }
        }
    }
}

/// Whether every folder on the way to `path` is one of the clone's own, and no link put in its place. `seen` keeps
/// what's known of each.
fn within(dir: &Path, path: &str, seen: &mut HashMap<String, bool>) -> bool {
    let Some((at, _)) = path.rsplit_once('/') else {
        return true;
    };
    if let Some(known) = seen.get(at) {
        return *known;
    }
    let is =
        within(dir, at, seen) && std::fs::symlink_metadata(dir.join(at)).is_ok_and(|m| m.is_dir());
    seen.insert(at.to_owned(), is);
    is
}

/// The clone's files now: what the index holds, read again only where the disk isn't as the index last saw it, and
/// the files git doesn't know and wasn't told to ignore.
fn now(
    c: &Clone,
    dir: &Path,
    new: &mut HashSet<String>,
    reader: &mut Reader,
) -> Res<BTreeMap<String, Held>> {
    let index = c.repo.index_or_empty().map_err(e)?;
    // A file written in the same moment as the index may have changed without its time saying so.
    let written = std::fs::metadata(dir.join(".git/index"))
        .and_then(|m| m.modified())
        .ok();
    let mut out = BTreeMap::new();
    let mut known = HashSet::new();
    let mut links = HashSet::new();
    let mut folders = HashMap::new();
    for en in index.entries() {
        let path = en.path(&index).to_str_lossy().into_owned();
        if en.mode == gix::index::entry::Mode::COMMIT {
            links.insert(path);
            continue;
        }
        let at = dir.join(&path);
        known.insert(path.clone());
        if !within(dir, &path, &mut folders) {
            continue;
        }
        let Ok(md) = gix::index::fs::Metadata::from_path_no_follow(&at) else {
            continue;
        };
        let same = gix::index::entry::Stat::from_fs(&md).is_ok_and(|s| {
            s.size == en.stat.size
                && s.mtime == en.stat.mtime
                && md.modified().zip(written).is_some_and(|(m, w)| m < w)
        });
        if same {
            out.insert(path, Some(en.id));
        } else if let Some(h) = reader.held(&at) {
            out.insert(path, h);
        }
    }
    let mut ignored = c
        .repo
        .excludes(
            &index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .map_err(e)?;
    let mut stack = vec![String::new()];
    while let Some(at) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(dir.join(&at)) else {
            continue;
        };
        for x in rd.flatten() {
            let name = x.file_name().to_string_lossy().into_owned();
            let path = format!("{at}{name}");
            let Ok(t) = x.file_type() else { continue };
            if name == ".git"
                || known.contains(&path)
                || links.contains(&path)
                || path == RUNNERS_OWN
            {
                continue;
            }
            let mode = t.is_dir().then_some(gix::index::entry::Mode::DIR);
            if ignored
                .at_entry(path.as_str(), mode)
                .is_ok_and(|p| p.is_excluded())
            {
                continue;
            }
            if t.is_dir() {
                // A clone inside a clone is its own.
                if std::fs::symlink_metadata(x.path().join(".git")).is_err() {
                    stack.push(format!("{path}/"));
                }
            } else if new.len() < MAX_NEW
                && let Some(h) = reader.held(&x.path())
            {
                new.insert(path.clone());
                out.insert(path, h);
            }
        }
    }
    Ok(out)
}

/// Both sides as text, for a diff: what git has, and what's on disk now. None where either is too big or isn't text.
fn texts(c: &Clone, was: Option<ObjectId>, is: Option<&Path>) -> Option<(String, String)> {
    let was = match was {
        None => vec![],
        Some(id) if c.repo.find_header(id).ok()?.size() <= MAX_READ => {
            c.repo.find_object(id).ok()?.data.clone()
        }
        Some(_) => return None,
    };
    let is = match is.and_then(|p| read(p, MAX_READ)) {
        None => vec![],
        Some(b) => b.ok()?,
    };
    Some((text(was)?, text(is)?))
}

/// When a file last changed, in milliseconds; null once it's gone.
fn mtime(p: &Path) -> serde_json::Value {
    std::fs::symlink_metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(serde_json::Value::Null, |d| (d.as_millis() as u64).into())
}

/// The commits HEAD has and `hidden` don't, newest first, at most `most`.
fn since(c: &Clone, hidden: Vec<ObjectId>, most: usize) -> Vec<ObjectId> {
    let Ok(head) = c.repo.head_id() else {
        return vec![];
    };
    c.repo
        .rev_walk([head.detach()])
        .with_hidden(hidden)
        .sorting(gix::revision::walk::Sorting::ByCommitTime(
            gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
        ))
        .all()
        .map(|w| w.flatten().take(most).map(|i| i.id).collect())
        .unwrap_or_default()
}

/// The commits here that no remote had when last asked, and the newest one HEAD stands on that a remote has: none
/// where there's no remote, or it has none of this.
fn unpushed(c: &Clone) -> (Vec<ObjectId>, Option<ObjectId>) {
    let mut remote = vec![];
    if let Ok(refs) = c.repo.references()
        && let Ok(iter) = refs.remote_branches()
    {
        remote.extend(
            iter.flatten()
                .filter_map(|mut r| r.peel_to_id().ok().map(|i| i.detach())),
        );
    }
    let here = since(c, remote, MAX_UNPUSHED);
    let had = match here.last() {
        None => c.repo.head_id().ok().map(|i| i.detach()),
        // The first parent of one that isn't pushed, down to one that is.
        Some(_) if here.len() < MAX_UNPUSHED => {
            let set: HashSet<_> = here.iter().copied().collect();
            let mut at = c.repo.head_id().ok().map(|i| i.detach());
            while let Some(id) = at.filter(|i| set.contains(i)) {
                at = c
                    .repo
                    .find_commit(id)
                    .ok()
                    .and_then(|k| k.parent_ids().next().map(|p| p.detach()));
            }
            at
        }
        Some(_) => c.fork,
    };
    (here, had)
}

/// Its commits since it left the default branch, newest first, and whether a remote had each when last asked.
fn commits(c: &Clone, here: &[ObjectId]) -> Vec<serde_json::Value> {
    let Some(fork) = c.fork else {
        return vec![];
    };
    let unpushed: HashSet<&ObjectId> = here.iter().collect();
    since(c, vec![fork], MAX_COMMITS)
        .into_iter()
        .filter_map(|id| {
            let k = c.repo.find_commit(id).ok()?;
            let subject = k.message().ok()?.summary().to_str_lossy().into_owned();
            let by = k.author().ok()?.name.to_str_lossy().into_owned();
            Some(serde_json::json!({
                "by": by, "id": id.to_string(), "at": k.time().ok()?.seconds * 1000, "subject": subject,
                "pushed": !unpushed.contains(&id),
            }))
        })
        .collect()
}

/// A file changed, before its lines are counted.
struct Changed {
    path: String,
    /// What it held where the branch left the default one.
    base: Option<ObjectId>,
    /// Its old name, where it only moved.
    was: Option<String>,
    gone: bool,
    new: bool,
    committed: bool,
    pushed: bool,
    mtime: serde_json::Value,
    /// What the last commit has of it.
    head: Option<ObjectId>,
}

fn one(root: &Path, dir: &Path, reader: &mut Reader) -> Res<serde_json::Value> {
    let c = opened(root, dir)?;
    let mut new = HashSet::new();
    let now = now(&c, dir, &mut new, reader)?;
    let unsure = std::mem::take(&mut reader.cut);
    let head = match c.repo.head_id() {
        Ok(h) => files_of(&c.repo, h.detach())?,
        Err(_) => HashMap::new(),
    };
    let (here, had) = unpushed(&c);
    // What a remote had of this branch when last asked: a file is pushed when it's the same there, gone included.
    let there = match had {
        Some(h) if Some(h) == c.fork => c.base.clone(),
        Some(h) => files_of(&c.repo, h)?,
        None => HashMap::new(),
    };
    let pushed = |path: &str, is: Option<ObjectId>| had.is_some() && there.get(path).copied() == is;
    // A file moved whole: its old name, for the first new one that holds what it held.
    let mut left: HashMap<ObjectId, &String> = c
        .base
        .iter()
        .filter(|(p, _)| !now.contains_key(*p))
        .map(|(p, i)| (*i, p))
        .collect();
    let mut moved = HashSet::new();
    let mut files = Vec::new();
    for (path, h) in &now {
        let base = c.base.get(path).copied();
        if base.is_some() && base == *h {
            continue;
        }
        let was = if base.is_none() {
            h.and_then(|i| left.remove(&i))
        } else {
            None
        };
        moved.extend(was.cloned());
        files.push(Changed {
            base,
            was: was.cloned(),
            gone: false,
            new: new.contains(path),
            committed: h.is_some() && head.get(path).copied() == *h,
            pushed: h.is_some() && pushed(path, *h),
            mtime: mtime(&dir.join(path)),
            head: head.get(path).copied(),
            path: path.clone(),
        });
    }
    for (path, base) in &c.base {
        if !now.contains_key(path) && !moved.contains(path) {
            files.push(Changed {
                base: Some(*base),
                was: None,
                gone: true,
                new: false,
                committed: !head.contains_key(path),
                pushed: pushed(path, None),
                mtime: serde_json::Value::Null,
                head: head.get(path).copied(),
                path: path.clone(),
            });
        }
    }
    let truncated = files.len() > MAX_FILES || new.len() >= MAX_NEW;
    let unpushed_files = files.iter().filter(|f| !f.pushed).count();
    // Newest first: what it's on now is what someone looking in wants.
    let newest = |a: &Changed, b: &Changed| {
        b.mtime
            .as_u64()
            .cmp(&a.mtime.as_u64())
            .then_with(|| a.path.cmp(&b.path))
    };
    if files.len() > MAX_FILES {
        // What's only here is what a cut mustn't lose.
        files.sort_by(|a, b| a.pushed.cmp(&b.pushed).then_with(|| newest(a, b)));
        files.truncate(MAX_FILES);
    }
    files.sort_by(newest);
    // Only what's answered has its lines counted, one file in memory at a time.
    let files: Vec<_> = files
        .into_iter()
        .map(|f| {
            let at = dir.join(&f.path);
            let count = if f.was.is_some() {
                Some((0, 0))
            } else {
                lines(&c, f.base, (!f.gone).then_some(at.as_path()))
            };
            // Beside what's committed since the branch began, what isn't yet: the same lines where nothing was.
            let loose = if f.committed {
                None
            } else if f.head == f.base {
                count
            } else {
                lines(&c, f.head, (!f.gone).then_some(at.as_path()))
            };
            serde_json::json!({
                "path": f.path, "was": f.was, "added": count.map(|n| n.0), "deleted": count.map(|n| n.1),
                "loose": loose.map(|n| serde_json::json!({ "added": n.0, "deleted": n.1 })),
                "gone": f.gone, "new": f.new, "committed": f.committed, "pushed": f.pushed, "mtime": f.mtime,
            })
        })
        .collect();
    let rel = dir.strip_prefix(root).unwrap_or(dir);
    Ok(serde_json::json!({
        // As githost writes a path, `/` between its folders, on Windows too.
        "path": rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
        "branch": c.repo.head_name().ok().flatten().map(|n| n.shorten().to_string()),
        "against": c.against,
        "files": files,
        "commits": commits(&c, &here),
        // What only this computer has, however much the lists were cut. A pushed change that's since been undone isn't a
        // file here, as it isn't one above: its commit is counted once it's committed.
        "unpushed": { "files": unpushed_files, "commits": here.len() },
        "truncated": truncated,
        // Too much to compare, so some of these may be as they were.
        "unsure": unsure,
    }))
}

/// The work in a clone that no remote had when it was last fetched (left_here.rs).
pub(crate) struct Pending {
    /// `owner/name` on this githost; none for one from elsewhere, or with no remote.
    pub repository: Option<String>,
    pub branch: Option<String>,
    /// On any branch here, not only the one it's on.
    pub commits: usize,
    /// What its branch lacks of the same one at `origin`.
    pub behind: usize,
    /// Changed, new or gone since its last commit.
    pub files: usize,
    pub stashes: usize,
    /// There was too much to compare or to count, so these are about right.
    pub unsure: bool,
}

/// How many commits `tips` have that `hidden` don't, at most `MAX_UNPUSHED`. A history that can't be read is an error,
/// never none.
fn count(repo: &gix::Repository, tips: Vec<ObjectId>, hidden: Vec<ObjectId>) -> Res<usize> {
    if tips.is_empty() {
        return Ok(0);
    }
    let mut n = 0;
    for c in repo
        .rev_walk(tips)
        .with_hidden(hidden)
        .all()
        .map_err(e)?
        .take(MAX_UNPUSHED)
    {
        c.map_err(e)?;
        n += 1;
    }
    Ok(n)
}

/// [`pending_in`], where git's files there can be read.
pub(crate) fn pending(
    root: &Path,
    dir: &Path,
    host: &str,
    counted: &mut HashSet<std::path::PathBuf>,
) -> Res<Pending> {
    crate::pages::read(|| pending_in(root, dir, host, counted))
        .ok_or("git's files there couldn't be read")?
}

/// What `dir`'s clone has that no remote does. Its branches and stashes are counted for the first folder that shares
/// them (`counted`), as linked worktrees do.
fn pending_in(
    root: &Path,
    dir: &Path,
    host: &str,
    counted: &mut HashSet<std::path::PathBuf>,
) -> Res<Pending> {
    contained(root, dir)?;
    let mut repo = gix::open_opts(dir, gix::open::Options::isolated()).map_err(e)?;
    repo.object_cache_size_if_unset(8 << 20);
    let head = repo.head_id().ok().map(|i| i.detach());
    let name = repo.head_name().map_err(e)?;
    let branch = name.map(|n| n.shorten().to_string());
    let (mut local, mut remote) = (vec![], vec![]);
    {
        let refs = repo.references().map_err(e)?;
        for r in refs.local_branches().map_err(e)? {
            local.push(r.map_err(e)?.peel_to_id().map_err(e)?.detach());
        }
        for r in refs.remote_branches().map_err(e)? {
            // One whose commit was never fetched says nothing of what's here.
            if let Ok(id) = r.map_err(e)?.peel_to_id() {
                remote.push(id.detach());
            }
        }
    }
    let common = repo.common_dir().canonicalize().map_err(e)?;
    let first = counted.insert(common.clone());
    let mut tips = if first { local } else { vec![] };
    if first || branch.is_none() {
        tips.extend(head);
    }
    let commits = count(&repo, tips, remote)?;
    let behind = match (
        head,
        branch.as_ref().and_then(|b| {
            repo.find_reference(&format!("refs/remotes/origin/{b}"))
                .ok()?
                .peel_to_id()
                .ok()
                .map(|i| i.detach())
        }),
    ) {
        (Some(h), Some(there)) => count(&repo, vec![there], vec![h])?,
        _ => 0,
    };
    let stashes = if first && common.join("logs/refs/stash").exists() {
        std::fs::read(common.join("logs/refs/stash"))
            .map_err(e)?
            .iter()
            .filter(|b| **b == b'\n')
            .count()
    } else {
        usize::from(first && repo.find_reference("refs/stash").is_ok())
    };
    let was = head.map_or(Ok(HashMap::new()), |h| files_of(&repo, h))?;
    let repository = githost_url(&repo, host).and_then(|u| {
        let path = u.strip_prefix(host.trim_end_matches('/'))?;
        Some(
            path.trim_start_matches('/')
                .trim_end_matches(".git")
                .to_string(),
        )
    });
    let mut reader = Reader {
        left: MAX_LOOK,
        cut: false,
    };
    let mut new = HashSet::new();
    let c = Clone {
        repo,
        against: None,
        fork: None,
        base: HashMap::new(),
    };
    let is = now(&c, dir, &mut new, &mut reader)?;
    let changed = is
        .iter()
        .filter(|(p, h)| h.is_none() || was.get(*p).copied() != **h)
        .count();
    let gone = was.keys().filter(|p| !is.contains_key(*p)).count();
    Ok(Pending {
        repository,
        branch,
        commits,
        behind,
        files: changed + gone,
        stashes,
        unsure: reader.cut || new.len() >= MAX_NEW || commits >= MAX_UNPUSHED,
    })
}

/// How many lines a file gained and lost.
fn lines(c: &Clone, was: Option<ObjectId>, is: Option<&Path>) -> Option<(u32, u32)> {
    let (a, b) = texts(c, was, is)?;
    let input = InternedInput::new(a.as_str(), b.as_str());
    let d = Diff::compute(Algorithm::Histogram, &input);
    Some((d.count_additions(), d.count_removals()))
}

/// Every clone in the folder, with its files changed and its commits since it left the default branch: what
/// `GET /changes` answers. One that can't be read (its git folder reaches outside the agent's) is left out.
pub fn changes(folder: &Path) -> serde_json::Value {
    let Ok(root) = folder.canonicalize() else {
        return serde_json::json!({ "clones": [] });
    };
    let mut reader = Reader {
        left: MAX_LOOK,
        cut: false,
    };
    let clones: Vec<_> = find_repos(&root)
        .iter()
        .take(MAX_CLONES)
        .filter_map(|d| crate::pages::read(|| one(&root, d, &mut reader))?.ok())
        .collect();
    serde_json::json!({ "clones": clones })
}

/// `GET /diff?path=<clone>&file=<path in it>`: one file's changes as a unified diff's hunks, and whether it was
/// cut. With `loose=1`, only what no commit has of it yet. Empty for one that isn't text. `None` for a clone the
/// folder doesn't have or a path that leaves it.
pub fn diff(folder: &Path, clone: &str, file: &str, loose: bool) -> Option<(Vec<u8>, bool)> {
    let plain = |p: &str| {
        Path::new(p)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    };
    if file.is_empty() || !plain(file) || !plain(clone) || file.split('/').any(|p| p == ".git") {
        return None;
    }
    let root = folder.canonicalize().ok()?;
    let dir = find_repos(&root)
        .into_iter()
        .find(|d| d.strip_prefix(&root).is_ok_and(|r| r == Path::new(clone)))?;
    crate::pages::read(|| diff_in(&root, &dir, file, loose))?
}

fn diff_in(root: &Path, dir: &Path, file: &str, loose: bool) -> Option<(Vec<u8>, bool)> {
    let c = opened(root, dir).ok()?;
    // A folder on the way that's a link would read somewhere else.
    let at = dir.join(file);
    let is = within(dir, file, &mut HashMap::new()).then_some(at.as_path());
    let was = if loose {
        let head = c.repo.head_id().ok().map(|h| h.detach());
        head.and_then(|h| files_of(&c.repo, h).ok()?.get(file).copied())
    } else {
        c.base.get(file).copied()
    };
    let Some((a, b)) = texts(&c, was, is) else {
        return Some((vec![], false));
    };
    let (out, cut) = unified(&a, &b);
    Some((out.into_bytes(), cut))
}

/// From `a` to `b` as a unified diff's hunks, and whether it was cut.
pub(crate) fn unified(a: &str, b: &str) -> (String, bool) {
    let input = InternedInput::new(a, b);
    let mut d = Diff::compute(Algorithm::Histogram, &input);
    d.postprocess_lines(&input);
    let mut out = d
        .unified_diff(
            &BasicLineDiffPrinter(&input.interner),
            UnifiedDiffConfig::default(),
            &input,
        )
        .to_string();
    let cut = out.len() > MAX_DIFF;
    if cut {
        let end = out.floor_char_boundary(MAX_DIFF);
        out.truncate(out[..end].rfind('\n').map_or(0, |i| i + 1));
    }
    (out, cut)
}

/// Which of `paths`, files in `folder` by their names from it, git is told to ignore in the clone each is in. One
/// that git has all the same isn't, and nor is one outside every clone, or in a clone that can't be read.
pub(crate) fn ignored_in(folder: &Path, paths: &[String]) -> HashSet<String> {
    let mut out = HashSet::new();
    for dir in find_repos(folder).iter().take(MAX_CLONES) {
        let Ok(rel) = dir.strip_prefix(folder) else {
            continue;
        };
        let theirs: Vec<(&String, String)> = paths
            .iter()
            .filter_map(|p| {
                let inside = Path::new(p).strip_prefix(rel).ok()?;
                let parts: Vec<_> = inside
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect();
                Some((p, parts.join("/")))
            })
            .collect();
        if theirs.is_empty() {
            continue;
        }
        let found = crate::pages::read(|| {
            contained(folder, dir).ok()?;
            let repo = gix::open_opts(dir, gix::open::Options::isolated()).ok()?;
            let index = repo.index_or_empty().ok()?;
            let mut ignored = repo
                .excludes(
                    &index,
                    None,
                    gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
                )
                .ok()?;
            Some(
                theirs
                    .iter()
                    .filter(|(_, at)| {
                        index.entry_by_path(at.as_str().into()).is_none()
                            && ignored
                                .at_entry(at.as_str(), None)
                                .is_ok_and(|p| p.is_excluded())
                    })
                    .map(|(p, _)| (*p).clone())
                    .collect::<Vec<_>>(),
            )
        });
        out.extend(found.flatten().unwrap_or_default());
    }
    out
}

/// A clone followed while its agent works (follow.rs): which of its files count, and what git has of them.
pub(crate) struct Watched {
    root: std::path::PathBuf,
    dir: std::path::PathBuf,
    /// None once a page of git's files there couldn't be read: they're opened again, as gix would go on with what it
    /// mapped then, and with whatever it made of it.
    clone: RefCell<Option<Clone>>,
}

/// Of a file whose lines are followed, at most.
const MAX_FOLLOWED: u64 = 1 << 20;

impl Watched {
    /// The clones in the agent's folder.
    pub fn all(folder: &Path) -> Vec<Watched> {
        let Ok(root) = folder.canonicalize() else {
            return vec![];
        };
        find_repos(&root)
            .into_iter()
            .take(MAX_CLONES)
            .filter_map(|dir| {
                let clone = crate::pages::read(|| opened(&root, &dir))?.ok()?;
                Some(Watched {
                    root: root.clone(),
                    dir,
                    clone: RefCell::new(Some(clone)),
                })
            })
            .collect()
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// What `f` makes of the clone. None where git's files there can't be read just now.
    fn read<T>(&self, f: impl FnOnce(&Clone) -> Option<T>) -> Option<T> {
        let mut clone = self.clone.borrow_mut();
        let out = crate::pages::read(|| {
            if clone.is_none() {
                *clone = Some(opened(&self.root, &self.dir).ok()?);
            }
            f(clone.as_ref()?)
        });
        if out.is_none() {
            *clone = None;
        }
        out.flatten()
    }

    /// A path in the clone as one in the agent's folder.
    pub fn path_in(&self, folder: &Path, path: &str) -> String {
        let root = folder.canonicalize().unwrap_or_else(|_| folder.into());
        let at = self.dir.join(path);
        crate::follow::in_folder(&at.to_string_lossy(), &root)
    }

    /// `f` with a way to tell whether git is told to ignore a path, which holds only for paths it doesn't have.
    fn with_ignored<T>(
        &self,
        f: impl FnOnce(&mut dyn FnMut(&str, bool) -> bool) -> T,
    ) -> Option<T> {
        self.read(|c| {
            let index = c.repo.index_or_empty().ok()?;
            let mut ignored = c
                .repo
                .excludes(
                    &index,
                    None,
                    gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
                )
                .ok()?;
            Some(f(&mut |path, folder| {
                let mode = folder.then_some(gix::index::entry::Mode::DIR);
                path == RUNNERS_OWN
                    || path.split('/').any(|p| p == ".git")
                    || ignored.at_entry(path, mode).is_ok_and(|p| p.is_excluded())
            }))
        })
    }

    /// The folder `at` and those in it that git isn't told to ignore, each ending in `/` (none for the clone's own).
    /// An ignored folder that holds something git has is left out.
    #[cfg(target_os = "linux")]
    pub fn folders(&self, at: &str) -> Vec<String> {
        self.walk(at).0
    }

    pub fn files_under(&self, at: &str) -> Vec<String> {
        self.walk(at).1
    }

    fn walk(&self, at: &str) -> (Vec<String>, Vec<String>) {
        self.with_ignored(|ignored| {
            let (mut folders, mut files) = (vec![], vec![]);
            let mut stack = vec![at.to_string()];
            if !at.is_empty() && ignored(at.trim_end_matches('/'), true) {
                return (folders, files);
            }
            while let Some(at) = stack.pop() {
                for x in std::fs::read_dir(self.dir.join(&at))
                    .into_iter()
                    .flatten()
                    .flatten()
                {
                    let path = format!("{at}{}", x.file_name().to_string_lossy());
                    let Ok(t) = x.file_type() else { continue };
                    if !t.is_dir() {
                        files.push(path);
                    } else if !ignored(&path, true)
                        // A clone inside a clone is its own.
                        && std::fs::symlink_metadata(x.path().join(".git")).is_err()
                    {
                        stack.push(format!("{path}/"));
                    }
                }
                folders.push(at);
            }
            (folders, files)
        })
        .unwrap_or_default()
    }

    /// Whether a file is one the agent's work is in: git has it, or isn't told to ignore it.
    pub fn counts(&self, path: &str) -> bool {
        self.blob(path).is_some()
            || self
                .with_ignored(|ignored| !ignored(path, false))
                .unwrap_or(false)
    }

    fn blob(&self, path: &str) -> Option<ObjectId> {
        self.read(|c| {
            let index = c.repo.index_or_empty().ok()?;
            index.entry_by_path(path.into()).map(|en| en.id)
        })
    }

    /// What a file holds. None when it's gone, and `Some(None)` when that isn't text, or is too long to follow.
    pub fn on_disk(&self, path: &str) -> Option<Option<String>> {
        // A folder on the way that's a link would read somewhere else.
        if !within(&self.dir, path, &mut HashMap::new()) {
            return None;
        }
        Some(
            read(&self.dir.join(path), MAX_FOLLOWED)?
                .ok()
                .and_then(text),
        )
    }

    /// What git has of it: nothing for a file it hasn't heard of. None when that isn't text, or is too long.
    pub fn in_git(&self, path: &str) -> Option<String> {
        let Some(id) = self.blob(path) else {
            return Some(String::new());
        };
        self.read(|c| {
            if c.repo.find_header(id).ok()?.size() > MAX_FOLLOWED {
                return None;
            }
            text(c.repo.find_object(id).ok()?.data.clone())
        })
    }

    /// The files that hold something git doesn't have, and what.
    pub fn differing(&self) -> Vec<(String, Option<String>)> {
        let mut new = HashSet::new();
        let mut reader = Reader {
            left: MAX_LOOK,
            cut: false,
        };
        self.read(|c| now(c, &self.dir, &mut new, &mut reader).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|(path, held)| self.blob(path) != *held || held.is_none())
            .map(|(path, _)| {
                let is = self.on_disk(&path).flatten();
                (path, is)
            })
            .collect()
    }
}

/// None when it isn't text.
fn text(b: Vec<u8>) -> Option<String> {
    (!b.iter().take(8000).any(|x| *x == 0)).then(|| String::from_utf8_lossy(&b).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn run(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .args([
                "-c",
                "user.name=a",
                "-c",
                "user.email=a@example.invalid",
                "-c",
                "init.defaultBranch=main",
                // As the runner sets it for an agent's own git: Git for Windows would write other line endings.
                "-c",
                "core.autocrlf=false",
            ])
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(
            ok.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&ok.stderr)
        );
    }

    /// The agent's folder in a test's own, which goes when the test ends.
    struct Made {
        agent: PathBuf,
        _test: crate::util::TestDir,
    }

    impl std::ops::Deref for Made {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.agent
        }
    }

    /// A folder with one clone, `acme/app`, on a branch of its own with a commit and work not committed.
    fn made(name: &str) -> Made {
        let test = crate::util::TestDir::new(&format!("changes-{name}"));
        let t = test.to_path_buf();
        // Beside the agent's folder, or it would be one of its clones.
        let origin = t.join("origin");
        let t = t.join("agent");
        std::fs::create_dir_all(&origin).unwrap();
        run(&origin, &["init", "-q"]);
        std::fs::write(origin.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(origin.join("old.txt"), "kept\nas\nit\nwas\n").unwrap();
        run(&origin, &["add", "."]);
        run(&origin, &["commit", "-qm", "First"]);
        std::fs::create_dir_all(t.join("acme")).unwrap();
        run(&t, &["clone", "-q", origin.to_str().unwrap(), "acme/app"]);
        let app = t.join("acme/app");
        run(&app, &["checkout", "-qb", "fix"]);
        run(&app, &["mv", "old.txt", "new.txt"]);
        run(&app, &["commit", "-qm", "Rename it"]);
        std::fs::write(app.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(app.join("héllo.txt"), "hi").unwrap();
        Made {
            agent: t,
            _test: test,
        }
    }

    #[test]
    fn a_clones_work_is_all_of_it_since_it_left_the_default_branch() {
        let t = made("since");
        let v = changes(&t);
        let c = &v["clones"][0];
        assert_eq!(
            (c["path"].as_str(), c["branch"].as_str()),
            (Some("acme/app"), Some("fix"))
        );
        assert_eq!(c["against"], "origin/main");
        let file = |p: &str| {
            c["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == p)
                .unwrap_or_else(|| panic!("{p}: {c}"))
                .clone()
        };
        let a = file("a.txt");
        assert_eq!(
            (&a["added"], &a["deleted"], &a["committed"]),
            (&1.into(), &1.into(), &false.into())
        );
        let n = file("new.txt");
        assert_eq!(
            (&n["was"], &n["committed"]),
            (&"old.txt".into(), &true.into())
        );
        let h = file("héllo.txt");
        assert_eq!((&h["new"], &h["added"]), (&true.into(), &1.into()));
        assert_eq!(c["commits"][0]["subject"], "Rename it");
        assert_eq!(c["commits"][0]["pushed"], false);
        assert_eq!(c["commits"][0]["by"], "a");
    }

    /// One line changed after a commit that changed another: the page says one line isn't committed, not two.
    #[test]
    fn a_file_with_more_than_its_commit_says_what_the_commit_lacks() {
        let t = made("loose");
        let app = t.join("acme/app");
        let a = || {
            let v = changes(&t);
            let files = v["clones"][0]["files"].as_array().unwrap().clone();
            files.into_iter().find(|f| f["path"] == "a.txt").unwrap()
        };
        assert_eq!(
            a()["loose"],
            serde_json::json!({ "added": 1, "deleted": 1 })
        );
        run(&app, &["commit", "-qam", "Shout"]);
        assert_eq!(a()["loose"], serde_json::Value::Null);
        std::fs::write(app.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        let v = a();
        assert_eq!(v["loose"], serde_json::json!({ "added": 1, "deleted": 0 }));
        assert_eq!((&v["added"], &v["deleted"]), (&2.into(), &1.into()));
        let of = |loose: bool| {
            let (b, _) = diff(&t, "acme/app", "a.txt", loose).unwrap();
            String::from_utf8(b).unwrap()
        };
        assert!(of(true).contains("+three") && !of(true).contains("+TWO"));
        assert!(of(false).contains("+three") && of(false).contains("+TWO"));
    }

    #[test]
    fn a_file_only_moved_has_no_lines_to_commit() {
        let t = made("loose-moved");
        let app = t.join("acme/app");
        run(&app, &["stash", "-q", "-u"]);
        std::fs::rename(app.join("a.txt"), app.join("b.txt")).unwrap();
        let v = changes(&t);
        let files = v["clones"][0]["files"].as_array().unwrap();
        let b = files.iter().find(|f| f["path"] == "b.txt").unwrap();
        assert_eq!(b["was"], "a.txt");
        assert_eq!(b["loose"], serde_json::json!({ "added": 0, "deleted": 0 }));
    }

    #[test]
    fn what_git_ignores_is_told_apart_from_the_work() {
        let t = made("ignored");
        let app = t.join("acme/app");
        std::fs::write(app.join(".gitignore"), "coverage/\n*.log\n").unwrap();
        std::fs::write(app.join("kept.log"), "x").unwrap();
        run(&app, &["add", "-f", "kept.log"]);
        let root = t.canonicalize().unwrap();
        let paths = [
            "acme/app/coverage/raw/one.json",
            "acme/app/run.log",
            "acme/app/kept.log",
            "acme/app/a.txt",
            "notes.log",
        ]
        .map(String::from);
        let mut got: Vec<_> = ignored_in(&root, &paths).into_iter().collect();
        got.sort();
        assert_eq!(got, &paths[..2]);
    }

    #[test]
    fn a_files_diff_is_its_own_and_a_new_one_is_all_added() {
        let t = made("diff");
        let of =
            |f: &str| diff(&t, "acme/app", f, false).map(|(b, _)| String::from_utf8(b).unwrap());
        assert!(of("a.txt").unwrap().contains("-two\n+TWO"));
        assert!(of("héllo.txt").unwrap().contains("+hi"));
        for f in ["../../../origin/a.txt", "/etc/passwd", ""] {
            assert!(of(f).is_none(), "{f}");
        }
        assert!(diff(&t, "..", "a.txt", false).is_none());
        assert!(diff(&t, "acme/none", "a.txt", false).is_none());
    }

    #[test]
    fn a_look_leaves_the_agents_index_unlocked_and_a_folder_with_no_clone_empty() {
        let t = made("look");
        std::fs::write(t.join("acme/app/.git/index.lock"), "").unwrap();
        assert_eq!(changes(&t)["clones"][0]["branch"], "fix");
        assert_eq!(
            changes(&t.join("acme/app/.git/refs"))["clones"],
            serde_json::json!([])
        );
    }

    #[test]
    fn a_program_the_clones_settings_name_never_runs() {
        let t = made("filter");
        let app = t.join("acme/app");
        let ran = t.with_file_name("ran");
        run(
            &app,
            &[
                "config",
                "filter.x.clean",
                &format!("touch {}; cat", ran.display()),
            ],
        );
        run(
            &app,
            &[
                "config",
                "diff.x.command",
                &format!("touch {}", ran.display()),
            ],
        );
        run(
            &app,
            &[
                "config",
                "core.fsmonitor",
                &format!("touch {}", ran.display()),
            ],
        );
        std::fs::write(app.join(".gitattributes"), "* filter=x diff=x\n").unwrap();
        std::fs::write(app.join("a.txt"), "one\nthree\n").unwrap();
        // git itself ran them just now, so the look starts with no trace of it.
        let _ = std::fs::remove_file(&ran);
        assert_eq!(changes(&t)["clones"].as_array().unwrap().len(), 1);
        assert!(diff(&t, "acme/app", "a.txt", false).is_some());
        assert!(!ran.exists());
    }

    #[test]
    fn whats_ignored_isnt_new_and_whats_deleted_is_gone() {
        let t = made("ignored");
        let app = t.join("acme/app");
        std::fs::write(app.join(".gitignore"), "out/\n").unwrap();
        std::fs::create_dir_all(app.join("out")).unwrap();
        std::fs::write(app.join("out/big.js"), "x").unwrap();
        std::fs::remove_file(app.join("a.txt")).unwrap();
        let v = changes(&t);
        let paths: Vec<_> = v["clones"][0]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["path"].as_str().unwrap(), f["gone"].as_bool().unwrap()))
            .collect();
        assert!(paths.contains(&("a.txt", true)), "{paths:?}");
        assert!(!paths.iter().any(|p| p.0.starts_with("out")), "{paths:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cant_be_read_is_still_there_and_not_pushed() {
        use std::os::unix::fs::PermissionsExt;
        let t = made("closed");
        let app = t.join("acme/app");
        for f in ["a.txt", "key.pem"] {
            std::fs::write(app.join(f), "closed").unwrap();
            std::fs::set_permissions(app.join(f), std::fs::Permissions::from_mode(0o0)).unwrap();
        }
        if std::fs::File::open(app.join("key.pem")).is_ok() {
            // Root reads it whatever its mode.
            return;
        }
        let c = &changes(&t)["clones"][0];
        for (f, new) in [("a.txt", false), ("key.pem", true)] {
            let at = c["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|x| x["path"] == f);
            let at = at.unwrap_or_else(|| panic!("{f}: {c}"));
            assert_eq!(
                (&at["gone"], &at["new"], &at["pushed"]),
                (&false.into(), &new.into(), &false.into()),
                "{c}"
            );
        }
    }

    #[test]
    fn a_file_is_pushed_only_when_a_remote_has_it_as_it_is() {
        let t = made("pushed");
        let app = t.join("acme/app");
        let of = |p: &str| {
            let v = changes(&t);
            let c = v["clones"][0].clone();
            let f = c["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == p)
                .cloned();
            (f.map(|f| f["pushed"].clone()), c["unpushed"].clone())
        };
        // Never pushed: the commit's file, the edit and the new one are only here.
        let (new, all) = of("new.txt");
        assert_eq!(new, Some(false.into()));
        assert_eq!(all, serde_json::json!({ "files": 3, "commits": 1 }));
        run(&app, &["push", "-q", "origin", "fix"]);
        let (new, all) = of("new.txt");
        assert_eq!(new, Some(true.into()));
        assert_eq!(all, serde_json::json!({ "files": 2, "commits": 0 }));
        // Committed after the push, and one taken out: both only here again.
        run(&app, &["rm", "-q", "new.txt"]);
        run(&app, &["commit", "-qam", "Take it out"]);
        let (old, all) = of("old.txt");
        assert_eq!(old, Some(true.into()), "a remote has it gone already");
        assert_eq!(all, serde_json::json!({ "files": 2, "commits": 1 }));
        // With no remote, nothing is pushed.
        run(&app, &["remote", "remove", "origin"]);
        let (a, _) = of("a.txt");
        assert_eq!(a, Some(false.into()));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_replaced_with_a_link_isnt_read_through() {
        let t = made("link");
        let app = t.join("acme/app");
        std::fs::create_dir_all(app.join("in")).unwrap();
        std::fs::write(app.join("in/x.txt"), "x\n").unwrap();
        run(&app, &["add", "in"]);
        run(&app, &["commit", "-qm", "Add in"]);
        // As if it had been on the default branch all along.
        run(&app, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        let out = t.with_file_name("elsewhere");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("x.txt"), "not its own\n").unwrap();
        std::fs::remove_dir_all(app.join("in")).unwrap();
        std::os::unix::fs::symlink(&out, app.join("in")).unwrap();
        let v = changes(&t);
        let files = v["clones"][0]["files"].as_array().unwrap();
        let x = files.iter().find(|f| f["path"] == "in/x.txt").unwrap();
        assert_eq!((&x["gone"], &x["added"]), (&true.into(), &0.into()));
        let (d, _) = diff(&t, "acme/app", "in/x.txt", false).unwrap();
        assert!(!String::from_utf8(d).unwrap().contains("not its own"));
    }

    #[test]
    fn a_look_stops_reading_at_its_limit_and_says_so() {
        let t = made("limit");
        let app = t.join("acme/app");
        let mut r = Reader {
            left: 9,
            cut: false,
        };
        assert!(r.held(&app.join("a.txt")).unwrap().is_some());
        assert!(!r.cut);
        // One byte left, and this one has more.
        assert_eq!(r.held(&app.join("héllo.txt")), Some(None));
        assert!(r.cut);
        assert_eq!(r.held(&app.join("none.txt")), None);
    }
}
