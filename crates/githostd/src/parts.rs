//! Ended work on its way to githost (ended.rs): what's unpushed, a commit at a time, in as many pushes as it takes.
//!
//! githost takes 100 MB in one push. What fits goes as one push, as it is. More goes in several pushes to the same
//! `ended/` branch, each building on the last, so what has arrived is there to be read and stays whatever becomes of
//! the rest. The tip of each but the last is a commit made here, a *part*: its tree is the commit being sent, as far as
//! its files have gone, and it reaches every commit sent whole before it.
//!
//! **A part is the same however often it's made**: its files, their order, its date and its words come from the clone
//! alone. So a save that stopped halfway goes on from there. The next one makes the same parts, finds the one the
//! branch stopped at (what's noted in the clone's git folder, [`Halfway`], since githost tells nobody of saved work in a
//! public repository), and pushes only what's after it. A clone that changed since makes other parts, and starts again.
//!
//! One object must fit in one push. A file that doesn't is left out and named, and the commits that have it are
//! written again without it, so everything else in them is saved.

use crate::ended::{Res, e};
use crate::memory::name_of;
use githost_commit::{PackWriter, encode_tree, pack_entry};
use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use gix::objs::{Kind, TreeRefIter};
use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};

const SHA1: gix::hash::Kind = gix::hash::Kind::Sha1;
const TREE: u32 = 0o040000;

pub fn hash(kind: Kind, data: &[u8]) -> Res<ObjectId> {
    gix::objs::compute_hash(SHA1, kind, data).map_err(e)
}

/// How much goes in one push.
#[derive(Clone, Copy)]
pub struct Sizes {
    /// The most a push holds before the next is begun, compressed.
    pub push: usize,
    /// The most one object may be, compressed. The room between it and what githost takes is for the trees around it.
    pub object: usize,
}

/// A new file of a commit: where, its mode and its contents.
type File = (BString, u32, ObjectId);

/// One commit's part of the work, or the worktree's.
pub struct Unit {
    /// The tree its files are added to while they're on their way: its first parent's, which githost has by then.
    pub base: Option<ObjectId>,
    pub files: Vec<File>,
    /// Its trees, sent together once its files have been.
    pub trees: Vec<ObjectId>,
    /// The commit and its parents; none for the worktree, whose commit is made as it's sent.
    pub commit: Option<(ObjectId, Vec<ObjectId>)>,
    /// When it was made, for the parts of it.
    pub at: i64,
}

/// All that githost doesn't have, in the order it's sent: each commit after its parents.
pub struct Plan<'a> {
    pub repo: &'a gix::Repository,
    /// Set where an object of the clone's couldn't be read.
    broken: &'a Cell<bool>,
    /// The objects that aren't in the clone.
    pub made: HashMap<ObjectId, (Kind, Vec<u8>)>,
    /// The worktree's files that the clone's history doesn't have.
    pub files: HashMap<ObjectId, &'a [u8]>,
    pub units: Vec<Unit>,
    /// What each commit written again became.
    pub anew: HashMap<ObjectId, ObjectId>,
    queued: HashSet<ObjectId>,
}

/// Who a part's commit is by.
pub struct By<'a> {
    pub login: &'a str,
    pub name: &'a str,
    pub email: &'a str,
}

/// The commit at the end of it, once how many parts came before it, and the last, are known.
pub type Last<'a> = dyn Fn(Option<ObjectId>, usize) -> Res<(ObjectId, Option<Vec<u8>>)> + 'a;

/// One push: what the branch is to be at after it.
pub struct Part {
    pub tip: ObjectId,
    pub pack: Vec<u8>,
    /// How many parts came before.
    pub before: usize,
    pub last: bool,
}

/// The clone's own object `id`, which is what it was made as: a disk that fails may give anything, and what's saved
/// under that name would look fine.
pub(crate) fn held(repo: &gix::Repository, id: &ObjectId) -> Res<(Kind, Vec<u8>)> {
    let mut o = repo
        .find_object(*id)
        .map_err(|x| format!("object {id}: {x}"))?;
    if hash(o.kind, &o.data)? != *id {
        return Err(format!("object {id} isn't what it was made as"));
    }
    Ok((o.kind, std::mem::take(&mut o.data)))
}

/// `commits` with each after its parents, the same way every time, and what's committed later comes later: so a save
/// that stopped halfway still goes on from there.
pub(crate) fn oldest_first(repo: &gix::Repository, commits: &[ObjectId]) -> Vec<ObjectId> {
    let all: HashSet<ObjectId> = commits.iter().copied().collect();
    let mut out = Vec::with_capacity(commits.len());
    let mut seen = HashSet::new();
    let mut sorted = commits.to_vec();
    sorted.sort_by_cached_key(|c| (committed(repo, c), *c));
    for start in sorted {
        let mut stack = vec![(start, false)];
        while let Some((c, parents_done)) = stack.pop() {
            if parents_done {
                out.push(c);
                continue;
            }
            if !seen.insert(c) {
                continue;
            }
            stack.push((c, true));
            let parents = crate::ended::parents(repo, &c);
            stack.extend(
                parents
                    .into_iter()
                    .rev()
                    .filter(|p| all.contains(p))
                    .map(|p| (p, false)),
            );
        }
    }
    out
}

/// When commit `c` was made, by whoever committed it.
fn committed(repo: &gix::Repository, c: &ObjectId) -> Option<i64> {
    let o = repo.find_object(*c).ok()?;
    let text = o.data.as_bstr();
    let line = text
        .lines()
        .take_while(|l| !l.is_empty())
        .find_map(|l| l.strip_prefix(b"committer "))?;
    let line = line.to_str_lossy();
    line.rsplit(' ').nth(1)?.parse().ok()
}

/// A commit's bytes with another tree and other parents. A signature of what it was isn't one of what it is, so it goes.
fn written_again(data: &[u8], tree: ObjectId, parents: &[ObjectId]) -> Vec<u8> {
    let head = data.find(b"\n\n").map_or(data.len(), |at| at + 1);
    let mut out = format!("tree {tree}\n").into_bytes();
    for p in parents {
        out.extend_from_slice(format!("parent {p}\n").as_bytes());
    }
    let mut dropping = false;
    for line in data[..head].split_inclusive(|b| *b == b'\n') {
        if line.starts_with(b" ") {
            if !dropping {
                out.extend_from_slice(line);
            }
            continue;
        }
        dropping = [&b"tree "[..], b"parent ", b"gpgsig", b"mergetag "]
            .iter()
            .any(|h| line.starts_with(h));
        if !dropping {
            out.extend_from_slice(line);
        }
    }
    out.extend_from_slice(&data[head..]);
    out
}

impl<'a> Plan<'a> {
    /// `commits`, with what `known` says githost has left out, and the blobs in `without` taken out of every tree.
    pub fn new(
        repo: &'a gix::Repository,
        commits: &[ObjectId],
        known: &HashSet<ObjectId>,
        without: &HashSet<ObjectId>,
        broken: &'a Cell<bool>,
    ) -> Res<Plan<'a>> {
        let mut plan = Plan {
            repo,
            broken,
            made: HashMap::new(),
            files: HashMap::new(),
            units: Vec::new(),
            anew: HashMap::new(),
            queued: HashSet::new(),
        };
        let mut stripped = HashMap::new();
        for c in oldest_first(repo, commits) {
            let was = crate::ended::parents(repo, &c);
            let parents: Vec<ObjectId> =
                was.iter().map(|p| *plan.anew.get(p).unwrap_or(p)).collect();
            let old_tree = crate::ended::tree_of(repo, &c).ok_or_else(|| {
                broken.set(true);
                format!("commit {c} can't be read")
            })?;
            let tree = if without.is_empty() {
                old_tree
            } else {
                plan.strip(old_tree, known, without, &mut stripped)?
            };
            let id = if tree == old_tree && parents == was {
                c
            } else {
                let o = repo.find_object(c).map_err(e)?;
                let data = written_again(&o.data, tree, &parents);
                let id = plan.make(Kind::Commit, data)?;
                plan.anew.insert(c, id);
                id
            };
            let base = parents.first().and_then(|p| plan.tree_of(p));
            let (files, trees) = plan.new_in(tree, known)?;
            plan.units.push(Unit {
                base,
                files,
                trees,
                commit: Some((id, parents)),
                at: committed(repo, &c).unwrap_or(0),
            });
        }
        Ok(plan)
    }

    /// The worktree, as `tree`, over HEAD's.
    pub fn worktree(
        &mut self,
        head: Option<ObjectId>,
        tree: ObjectId,
        known: &HashSet<ObjectId>,
    ) -> Res<()> {
        let (files, trees) = self.new_in(tree, known)?;
        self.units.push(Unit {
            base: head.and_then(|h| self.tree_of(&h)),
            files,
            trees,
            commit: None,
            at: head.and_then(|h| committed(self.repo, &h)).unwrap_or(0),
        });
        Ok(())
    }

    pub fn make(&mut self, kind: Kind, data: Vec<u8>) -> Res<ObjectId> {
        let id = hash(kind, &data)?;
        self.made.insert(id, (kind, data));
        Ok(id)
    }

    pub fn tree_of(&self, c: &ObjectId) -> Option<ObjectId> {
        match self.made.get(c) {
            Some((_, data)) => gix::objs::CommitRefIter::from_bytes(data, SHA1)
                .tree_id()
                .ok(),
            None => crate::ended::tree_of(self.repo, c),
        }
    }

    /// Its kind and bytes: one made here, else the clone's.
    fn read(&self, id: &ObjectId) -> Res<(Kind, std::borrow::Cow<'_, [u8]>)> {
        if let Some((kind, data)) = self.made.get(id) {
            return Ok((*kind, data.as_slice().into()));
        }
        if let Some(data) = self.files.get(id) {
            return Ok((Kind::Blob, (*data).into()));
        }
        held(self.repo, id)
            .map(|(kind, data)| (kind, data.into()))
            .inspect_err(|_| self.broken.set(true))
    }

    /// How large a file is, without reading it.
    fn size(&self, id: &ObjectId) -> Res<u64> {
        if let Some(data) = self.files.get(id) {
            return Ok(data.len() as u64);
        }
        self.repo.find_header(*id).map_or_else(
            |x| {
                self.broken.set(true);
                Err(format!("object {id}: {x}"))
            },
            |h| Ok(h.size()),
        )
    }

    fn entries(&self, tree: &ObjectId) -> Res<Vec<(BString, u32, ObjectId)>> {
        let (_, data) = self.read(tree)?;
        Ok(TreeRefIter::from_bytes(&data, SHA1)
            .flatten()
            .map(|en| {
                (
                    en.filename.to_owned(),
                    u32::from(en.mode.value()),
                    en.oid.to_owned(),
                )
            })
            .collect())
    }

    /// What's in `tree` that neither githost nor a commit before it has: its files, and its trees with `tree` last.
    fn new_in(
        &mut self,
        tree: ObjectId,
        known: &HashSet<ObjectId>,
    ) -> Res<(Vec<File>, Vec<ObjectId>)> {
        let (mut files, mut trees) = (Vec::new(), Vec::new());
        let mut stack = vec![(BString::default(), tree)];
        while let Some((at, t)) = stack.pop() {
            if known.contains(&t) || !self.queued.insert(t) {
                continue;
            }
            trees.push(t);
            for (name, mode, id) in self.entries(&t)? {
                let mut path = at.clone();
                if !path.is_empty() {
                    path.push(b'/');
                }
                path.extend_from_slice(&name);
                if mode == TREE {
                    stack.push((path, id));
                } else if mode != 0o160000 && !known.contains(&id) && self.queued.insert(id) {
                    files.push((path, mode, id));
                }
            }
        }
        files.sort();
        trees.reverse();
        Ok((files, trees))
    }

    /// `tree` with the blobs in `without` taken out, wherever they are in it.
    pub fn strip(
        &mut self,
        tree: ObjectId,
        known: &HashSet<ObjectId>,
        without: &HashSet<ObjectId>,
        done: &mut HashMap<ObjectId, ObjectId>,
    ) -> Res<ObjectId> {
        if known.contains(&tree) {
            return Ok(tree);
        }
        if let Some(id) = done.get(&tree) {
            return Ok(*id);
        }
        let mut entries = Vec::new();
        let mut changed = false;
        for (name, mode, id) in self.entries(&tree)? {
            if without.contains(&id) {
                changed = true;
                continue;
            }
            let to = if mode == TREE {
                self.strip(id, known, without, done)?
            } else {
                id
            };
            changed |= to != id;
            entries.push((name, mode, to));
        }
        let to = if changed {
            let data = encode_tree(entries.into_iter())?;
            self.make(Kind::Tree, data)?
        } else {
            tree
        };
        done.insert(tree, to);
        Ok(to)
    }

    /// The files here that are too large for any push, `(contents, where, size)`.
    pub fn too_large(&self, sizes: Sizes) -> Res<Vec<(ObjectId, String, u64)>> {
        let mut out = Vec::new();
        for (path, _, id) in self.units.iter().flat_map(|u| &u.files) {
            let size = self.size(id)?;
            if size <= sizes.object as u64 {
                continue;
            }
            // Past this it isn't read to find out: a machine may not have the memory.
            let fits = size <= TRY_TO_FIT && {
                let (kind, data) = self.read(id)?;
                pack_entry(kind, &data)?.len() <= sizes.object
            };
            if !fits {
                let path = gix::path::from_bstr(path.as_bstr()).map_err(e)?;
                let name = name_of(&path).unwrap_or_else(|| path.display().to_string());
                out.push((*id, name, size));
            }
        }
        Ok(out)
    }

    /// Each file kept in Git LFS that a commit here, or the worktree, has a pointer to and nothing githost has does:
    /// once, with where it is in the clone. githost may have its contents all the same.
    pub fn large_files(&self) -> Res<Vec<(crate::lfs::Pointer, PathBuf)>> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for (path, mode, id) in self.units.iter().flat_map(|u| &u.files) {
            if mode & 0o170000 != 0o100000 {
                continue;
            }
            let small = self.size(id)? < crate::lfs::MAX_POINTER as u64;
            if small
                && let Some(p) = crate::lfs::pointer(&self.read(id)?.1)
                && seen.insert(p.oid.clone())
            {
                out.push((
                    p,
                    gix::path::from_bstr(path.as_bstr())
                        .map_err(e)?
                        .into_owned(),
                ));
            }
        }
        Ok(out)
    }

    /// The tree a part has: `files` as they go into `base`, its new trees packed on the way.
    fn over(
        &self,
        base: Option<ObjectId>,
        files: &[File],
        depth: usize,
        out: &mut Entries,
    ) -> Res<ObjectId> {
        let mut entries: BTreeMap<BString, (u32, ObjectId)> = match base {
            // One the clone hasn't got (a partial clone): githost has it, and the last commit has the whole of it.
            Some(t) => self
                .entries(&t)
                .unwrap_or_default()
                .into_iter()
                .map(|(name, mode, id)| (name, (mode, id)))
                .collect(),
            None => BTreeMap::new(),
        };
        let mut i = 0;
        while let Some((path, mode, id)) = files.get(i) {
            let rest = &path[depth..];
            let Some(cut) = rest.find_byte(b'/') else {
                entries.insert(rest.into(), (*mode, *id));
                i += 1;
                continue;
            };
            let within = &path[..=depth + cut];
            let n = files[i..]
                .iter()
                .take_while(|(p, _, _)| p.starts_with(within))
                .count();
            let name: BString = rest[..cut].into();
            let was = entries
                .get(&name)
                .filter(|(mode, _)| *mode == TREE)
                .map(|(_, id)| *id);
            let sub = self.over(was, &files[i..i + n], within.len(), out)?;
            entries.insert(name, (TREE, sub));
            i += n;
        }
        let data = encode_tree(entries.into_iter().map(|(n, (mode, id))| (n, mode, id)))?;
        let id = hash(Kind::Tree, &data)?;
        out.add(id, Kind::Tree, &data)?;
        Ok(id)
    }

    /// Everything, a push at a time, to `push`; `last` makes the commit at the end. The first thing that `push` refuses
    /// ends it.
    pub fn send<E: From<String>>(
        &self,
        by: &By,
        sizes: Sizes,
        last: &Last,
        mut push: impl FnMut(Part) -> Result<(), E>,
    ) -> Result<ObjectId, E> {
        let mut held = Entries::default();
        let mut before: Option<ObjectId> = None;
        let mut parts = 0;
        // The commits sent whole that nothing sent since reaches.
        let mut whole: Vec<ObjectId> = Vec::new();
        for unit in &self.units {
            // Of this commit's files, how many are in this push or one before it.
            let mut sent = 0;
            let mut part = |held: &mut Entries, sent: usize, whole: &[ObjectId]| -> Result<(), E> {
                let tree = self.over(unit.base, &unit.files[..sent], 0, held)?;
                let first = unit.commit.as_ref().and_then(|(_, p)| p.first().copied());
                let mut parents: Vec<ObjectId> = first.into_iter().chain(before).collect();
                for w in whole {
                    if !parents.contains(w) {
                        parents.push(*w);
                    }
                }
                let data = commit(
                    by,
                    tree,
                    &parents,
                    unit.at,
                    &format!(
                        "Part {} of what {} hadn't pushed\n\nIt's too large for one push, so githost-runner sends it in \
                         several. While this commit is the branch's latest,\nthe rest hasn't arrived yet.\n",
                        parts + 1,
                        by.login
                    ),
                );
                let tip = hash(Kind::Commit, &data)?;
                held.add(tip, Kind::Commit, &data)?;
                push(Part {
                    tip,
                    pack: held.pack()?,
                    before: parts,
                    last: false,
                })?;
                before = Some(tip);
                parts += 1;
                Ok(())
            };
            for (_, _, id) in &unit.files {
                let (kind, data) = self.read(id)?;
                let entry = pack_entry(kind, &data)?;
                drop(data);
                if !held.ids.is_empty() && held.bytes.len() + entry.len() > sizes.push {
                    part(&mut held, sent, &whole)?;
                }
                held.put(*id, &entry);
                sent += 1;
            }
            // Together, and with their commit: a tree that nothing reaches could be collected before the next push.
            let mut trees = Entries::default();
            for id in unit.trees.iter().chain(unit.commit.iter().map(|(c, _)| c)) {
                let (kind, data) = self.read(id)?;
                trees.add(*id, kind, &data)?;
            }
            if !held.ids.is_empty() && held.bytes.len() + trees.bytes.len() > sizes.push {
                part(&mut held, sent, &whole)?;
            }
            held.append(&trees);
            if let Some((c, parents)) = &unit.commit {
                whole.retain(|w| !parents.contains(w));
                whole.push(*c);
            }
        }
        let (tip, data) = last(before, parts)?;
        if let Some(data) = data {
            held.add(tip, Kind::Commit, &data)?;
        }
        push(Part {
            tip,
            pack: held.pack()?,
            before: parts,
            last: true,
        })?;
        Ok(tip)
    }

    /// Everything in one pack, written to `out` as it's read, whatever its size. `room` is asked as it grows.
    pub fn write<W: Write>(
        &self,
        out: W,
        last: Option<&[u8]>,
        mut room: impl FnMut(u64) -> Res<()>,
    ) -> Res<(W, u64)> {
        let ids: Vec<&ObjectId> = self
            .units
            .iter()
            .flat_map(|u| {
                u.files
                    .iter()
                    .map(|(_, _, id)| id)
                    .chain(&u.trees)
                    .chain(u.commit.iter().map(|(c, _)| c))
            })
            .collect();
        let n = u32::try_from(ids.len() + usize::from(last.is_some())).map_err(e)?;
        let mut w = PackWriter::new(out, n)?;
        let mut bytes = 32;
        let mut add = |entry: Vec<u8>| -> Res<()> {
            bytes += entry.len() as u64;
            room(bytes)?;
            w.add(&entry, 1)
        };
        for id in ids {
            let (kind, data) = self.read(id)?;
            add(pack_entry(kind, &data)?)?;
        }
        if let Some(data) = last {
            add(pack_entry(Kind::Commit, data)?)?;
        }
        Ok((w.finish()?, bytes))
    }
}

/// The largest file that's compressed to see whether it fits in a push.
const TRY_TO_FIT: u64 = 1 << 30;

/// Objects as a pack will hold them, each once: a tree made for a part can be one of the commit's own, and git refuses
/// a pack that has an object twice.
#[derive(Default)]
struct Entries {
    bytes: Vec<u8>,
    /// Each object, and where its bytes end.
    ids: Vec<(ObjectId, usize)>,
    has: HashSet<ObjectId>,
}

impl Entries {
    fn put(&mut self, id: ObjectId, entry: &[u8]) {
        if self.has.insert(id) {
            self.bytes.extend_from_slice(entry);
            self.ids.push((id, self.bytes.len()));
        }
    }
    fn add(&mut self, id: ObjectId, kind: Kind, data: &[u8]) -> Res<()> {
        if !self.has.contains(&id) {
            self.put(id, &pack_entry(kind, data)?);
        }
        Ok(())
    }
    fn append(&mut self, more: &Entries) {
        let mut from = 0;
        for (id, to) in &more.ids {
            self.put(*id, &more.bytes[from..*to]);
            from = *to;
        }
    }
    /// The pack they make, leaving none.
    fn pack(&mut self) -> Res<Vec<u8>> {
        let Entries { bytes, ids, .. } = std::mem::take(self);
        let n = u32::try_from(ids.len()).map_err(e)?;
        let mut w = PackWriter::new(Vec::with_capacity(bytes.len() + 32), n)?;
        w.add(&bytes, n)?;
        w.finish()
    }
}

/// A commit the runner makes, by whoever's work it is.
pub fn commit(by: &By, tree: ObjectId, parents: &[ObjectId], at: i64, message: &str) -> Vec<u8> {
    let mut data = format!("tree {tree}\n");
    for p in parents {
        data += &format!("parent {p}\n");
    }
    data += &format!(
        "author {} <{}> {at} +0000\ncommitter githost-runner <githost-runner@localhost> {at} +0000\n\n{message}",
        by.name, by.email
    );
    data.into_bytes()
}

/// Where a save in several pushes has got to, kept in the clone's git folder: the next one goes on from there, in
/// this runner or another.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Halfway {
    pub url: String,
    /// Without `refs/heads/`.
    pub branch: String,
    /// The part the branch is at, once githost has said it took one.
    #[serde(default)]
    pub at: Option<String>,
    /// The part last sent, whose answer may not have come; or once it's all there, where it ends.
    pub sent: String,
    /// Once it's all there: what that was, for a save asked for again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whole: Option<String>,
}

/// Its file, in the clone's git folder, where git looks at nothing it doesn't know.
pub const HALFWAY: &str = "githost-saving.json";

impl Halfway {
    fn file(git_dir: &Path) -> PathBuf {
        git_dir.join(HALFWAY)
    }

    /// What's noted there of `url`. The clone is the agent's to write, so this only says what to try: githost still
    /// takes a push to the agent's own saved work alone.
    pub fn read(git_dir: &Path, url: &str) -> Option<Halfway> {
        let mut text = String::new();
        let file = crate::ended::open_itself(&Halfway::file(git_dir)).ok()?;
        std::io::Read::read_to_string(&mut std::io::Read::take(file, 4096), &mut text).ok()?;
        serde_json::from_str::<Halfway>(&text)
            .ok()
            .filter(|h| h.url == url)
    }

    /// One that can't be noted costs the next save the parts again, and nothing else.
    pub fn note(&self, git_dir: &Path) {
        let file = Halfway::file(git_dir);
        let part = git_dir.join(format!("{HALFWAY}.part"));
        let _ = std::fs::remove_file(&part);
        let wrote = serde_json::to_vec(self)
            .map_err(std::io::Error::other)
            .and_then(|v| std::fs::write(&part, v))
            .and_then(|()| std::fs::rename(&part, &file));
        if wrote.is_err() {
            let _ = std::fs::remove_file(&part);
        }
    }

    pub fn done(git_dir: &Path) {
        let _ = std::fs::remove_file(Halfway::file(git_dir));
    }

    /// The parts it may have got to, likeliest first.
    pub fn tips(&self) -> Vec<ObjectId> {
        let mut out: Vec<ObjectId> = Vec::new();
        if self.whole.is_some() {
            return out;
        }
        for hex in self.at.iter().chain([&self.sent]) {
            if let Ok(id) = ObjectId::from_hex(hex.as_bytes())
                && !out.contains(&id)
            {
                out.push(id);
            }
        }
        out
    }
}
