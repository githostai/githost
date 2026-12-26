//! A code read by id on a cold cache, answered by range (platform: a cold engine answers within
//! seconds, whatever the repository's size).
//!
//! A file at a commit is a handful of objects: the commit, a tree per directory on its path, and the blob. With the
//! repository's packs not in the cache, `View::of` downloads every one of them before reading those few; here each
//! object is read from R2 by range through its pack's stored index, deltas through ranged reads of their bases
//! (ranged.rs `Store`), and nothing is filled. Only the reads whose objects are few and can be found first come
//! here: `blob`, `blobs` and `contents` of a file, a page of `log`, `prefix` (commits by abbreviated ids: the packs'
//! indexes and a few headers), and a `commit`'s page (its diff against its first parent: on
//! githost, 9.5 s to fill every pack for a diff of six), and a `readme` (the file, and the folders its links point
//! into, which say whether each is a folder's), a commit's workflow files and `.githost/config`, the commits a rendered
//! text names (`markdown`), and a comparison in a large repository (COMPARE_PAST). A directory's listing sizes every entry, and everything else
//! reads a tree for each commit it walks or a file's every version, so those fill (code.rs `handle`).
//!
//! The answers are code.rs's, word for word. Whatever this can't answer the same way (an object
//! it couldn't find or read, a path written unusually) it leaves to the fill, which answers it.
//!
//! A fetch with haves is read the same way (`upload_pack`): what a client a few commits behind lacks
//! is a few thousand objects, near each other in the pack, read ahead a round of gets at a time
//! (ranged.rs `Store::prefetch`). Before, it waited for every listed pack to be filled whole: on
//! llvm, 40 s for a pack answered in 0.6 s once filled (githost.ai, 2026-12-17).

use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::objs::tree::EntryMode;
use serde_json::{Value, json};

use crate::api::{self, Out};
use crate::code::{INLINE, MAX_BLOB, MAX_BLOB_TEXT, MAX_BLOBS, MAX_BLOBS_TEXT, base64};
use crate::ranged::{self, Live, Store};
use crate::readable::{self, Judge, Readable};
use crate::{Cfg, Res, Using, adopt_local, cached, reclaim};

/// The actions read here when the cache doesn't hold every listed pack.
pub(crate) const ACTIONS: [&str; 10] = ["blob", "blobs", "commit", "compare", "config", "contents", "log", "readme", "workflows", crate::code::PREFIX];

/// The most ranged gets one read makes: a path of a few trees and a blob, each down its delta
/// chain, is tens. Past it (a pathological chain), the fill answers: one download, not minutes of
/// gets one after another.
const MOST_GETS: usize = 2_000;

/// `action` on `keys` by range → its answer, or None when the fill should answer it.
pub(crate) fn read(cfg: &Cfg, repo: &str, action: &str, o: &Value, keys: &[String]) -> Res<Option<Out>> {
    // A page of history from commits named, all parents: a file's history (`path`, `cursor`) and a
    // read at a `commit` fill.
    if action == "log" && ["path", "cursor", "commit"].iter().any(|k| o.get(k).is_some()) {
        return Ok(None);
    }
    // What a pull request read before brings now merges trees (code.rs `rebased`).
    if action == "compare" && o.get("wasOnto").is_some_and(|v| !v.is_null()) {
        return Ok(None);
    }
    let started = std::time::Instant::now();
    // Held while it reads: no pack it lists is deleted or evicted under it.
    let _using = Using::new(cfg, repo);
    // Rewritten since the list was read (as View::of skips them): what it alone held is gone.
    let keys: Vec<String> = keys.iter().filter(|k| cached(cfg, repo, k) || !reclaim::tombstone(cfg, repo, k).exists()).cloned().collect();
    let packs = match adopt_local(cfg, repo, &keys).and_then(|()| ranged::open(cfg, repo, &keys)) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("code {action} {repo}: packs not opened by range ({e}): filled instead");
            return Ok(None);
        }
    };
    let judge = match Readable::of(o)? {
        Some(r) => Some((Judge::of_packs(cfg, repo, &packs, &r)?, r)),
        None => None,
    };
    if let Some((j, r)) = &judge
        && let Some(id) = j.refused(&r.ids)?
    {
        let holder = ObjectId::from_hex(id.as_bytes()).ok().and_then(|id| packs.iter().find(|p| p.idx.lookup(id).is_some())).map(|p| p.key());
        eprintln!("code {action} {repo}: {id} refused, {}", r.says(holder));
        return Ok(Some(Out::Json(404, json!({"error": readable::absent(id)}))));
    }
    let opened = started.elapsed();
    let gateway = ranged::Gateway(cfg);
    let most = match action {
        "commit" | "workflows" => COMMIT_GETS,
        "readme" => README_GETS,
        _ => MOST_GETS,
    };
    let store = Store::new(packs, &gateway, &cfg.fill.1).most_gets(most);
    if action == "compare" && store.missing() <= COMPARE_PAST {
        return Ok(None);
    }
    let out = match action {
        "blob" => blob(&store, o),
        "blobs" => blobs(&store, o),
        "commit" => commit(cfg, &store, o),
        "compare" => compare(cfg, &store, o),
        "config" => config(cfg, &store, o),
        "contents" => contents(&store, o),
        "log" => log(&store, o).map(Some),
        "markdown" => shas(&store, o, judge.as_ref().map(|(j, _)| j)).map(Some),
        "readme" => readme(cfg, &store, o),
        "workflows" => workflows(cfg, &store, o),
        crate::code::PREFIX => prefix(&store, o, judge.as_ref().map(|(j, _)| j)).map(Some),
        _ => Ok(None),
    };
    let (gets, bytes) = store.cost();
    if let Some(f) = store.failure() {
        eprintln!("code {action} {repo}: a ranged read failed ({f}): filled instead");
        return Ok(None);
    }
    let out = out?;
    let how = if out.is_some() { "by range" } else { "filled instead" };
    eprintln!("code {action} {repo}: {how}, packs opened in {opened:?}, {gets} gets of {bytes} bytes, {:?} in all", started.elapsed());
    Ok(out)
}

/// The most gets a commit's page makes by range: its trees level by level, then its blobs, each a
/// round of gets at once (`Store::prefetch`). Past it, the fill answers, before the gets one after
/// another (60-120 ms each on githost.ai) would take longer than the fill.
const COMMIT_GETS: usize = 400;
/// The most bytes of objects a commit's page holds by range; past it, the fill answers.
const COMMIT_BYTES: usize = 32 << 20;

/// code.rs `commit`, word for word: its diff against its first parent. The objects it reads are
/// few and known before it runs: the commit, its parent, the trees where the two differ (a tree
/// diff enters no other), and the changed files' blobs. So they're read here by range, level by
/// level, into the object memory of an empty repository, and code.rs's own `commit` runs on that.
/// An object it wanted and this didn't read fails it, and the fill answers instead.
fn commit(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    use gix::objs::Kind;
    let id = api::oid(o, "oid")?;
    let mut held = Held::default();
    // Another kind of object, or none here: the fill's answer (code.rs `at_another_kind`).
    if held.read(store, &id)? != Some(Kind::Commit) {
        return Ok(None);
    }
    let (tree, parent) = {
        let c = gix::objs::CommitRef::from_bytes(held.bytes(&id), gix::hash::Kind::Sha1)?;
        (c.tree(), c.parents().next())
    };
    let base = match parent {
        None => None,
        Some(p) => {
            if held.read(store, &p)? != Some(Kind::Commit) {
                return Ok(None);
            }
            Some(gix::objs::CommitRef::from_bytes(held.bytes(&p), gix::hash::Kind::Sha1)?.tree())
        }
    };
    let Some(files) = held.differing(store, base, Some(tree))? else { return Ok(None) };
    if !held.blobs(store, &shown(files, None))? {
        return Ok(None);
    }
    held.answer(cfg, "commit", |g| crate::code::commit(cfg, g, o))
}

/// The most gets a walk of commits makes one after another (`Held::walked`): each reads on ahead, twice as far as the
/// last, so a walk of commits that lie together is a few. A thousand of githost's were 33.
const WALK_GETS: usize = 100;

/// A comparison is read by range only where a fill would fetch more than this. Under it the fill is as soon or sooner,
/// and what's read next has it too: of githost's seven packs (420 MB, 90 ms a get), a fill and its answer took about 1 s
/// whatever was compared, and by range one of two files took 0.6 s, of 40 files 1.5 s, and of 223, 2.2 s.
const COMPARE_PAST: u64 = if cfg!(test) { 1 } else { 1 << 30 };

/// code.rs `compare`, word for word: the commits it walks are read here by range, then the trees where the two ends
/// differ and the changed files' blobs, as `commit`'s are. One whose files start from the older change put on another
/// commit merges trees: the fill's.
fn compare(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    let (base, head) = (api::oid(o, "base")?, api::oid(o, "head")?);
    let onto = if o.get("onto").is_some_and(|v| !v.is_null()) { Some(api::oid(o, "onto")?) } else { None };
    let mut held = Held::default();
    let left = |walk: &Walk, tip: ObjectId, c: ObjectId| -> Res<Option<ObjectId>> { Ok(gix::revision::plumbing::merge_base(tip, &[c], &mut gix::revwalk::Graph::new(walk, None))?.map(|b| *b.first())) };
    let found = held.walked(store, |walk| {
        let from = left(walk, base, head)?;
        if base != head {
            for (tip, hide) in [(head, base), (base, head)] {
                for info in gix::traverse::commit::Simple::new([tip], walk).hide([hide])? {
                    info?;
                }
            }
            if let Some(tip) = onto {
                let (old, new) = (left(walk, tip, base)?, left(walk, tip, head)?.filter(|l| *l != head));
                if from != Some(base) || (old != new && new.is_some()) {
                    return Ok(None);
                }
                // The commits neither `base` nor `onto` has.
                if new.is_some() {
                    for info in gix::traverse::commit::Simple::new([head], walk).hide([base, tip])? {
                        info?;
                    }
                }
            }
        }
        Ok(Some(from))
    })?;
    let Some(from) = found.flatten() else { return Ok(None) };
    let page = o.get("page").and_then(Value::as_u64).unwrap_or(1).max(1);
    if page == 1 && o.get("files").and_then(Value::as_bool).unwrap_or(true) {
        let old = match from {
            Some(c) => Some(held.tree_of(store, c)?),
            None => None,
        };
        let (Some(new), false) = (held.tree_of(store, head)?, old == Some(None)) else { return Ok(None) };
        let Some(files) = held.differing(store, old.flatten(), Some(new))? else { return Ok(None) };
        if !held.blobs(store, &shown(files, o.get("path").and_then(Value::as_str)))? {
            return Ok(None);
        }
    }
    held.answer(cfg, "compare", |g| crate::code::compare(cfg, g, o))
}

/// code.rs `config`, word for word: a tree lookup and a small file.
fn config(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    let mut held = Held::default();
    let Some(root) = held.tree_of(store, api::oid(o, "commit")?)? else { return Ok(None) };
    let Some(ends) = held.walk(store, root, &[".githost/config".to_owned()])? else { return Ok(None) };
    if let Some((id, _)) = ends[0].filter(|(_, m)| m.is_blob()) {
        // Past the most it reads, its size alone is asked for: the fill's.
        if size_of(store, &id)?.is_none_or(|n| n > crate::code::MAX_CONFIG as u64) || held.read(store, &id)?.is_none() {
            return Ok(None);
        }
    }
    held.answer(cfg, "config", |g| Ok(Out::Json(200, crate::code::config(g, o)?)))
}

/// code.rs `workflows`, word for word: one folder's files, and where one asks for what changed, the trees that
/// differ, from the merge base where it's a pull request's.
fn workflows(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    use gix::objs::Kind;
    let id = api::oid(o, "commit")?;
    let mut held = Held::default();
    let Some(root) = held.tree_of(store, id)? else { return Ok(None) };
    let Some(ends) = held.walk(store, root, &[".github/workflows".to_owned()])? else { return Ok(None) };
    let mut asks = o["changes"].as_bool() == Some(true);
    if let Some((dir, _)) = ends[0].filter(|(_, m)| m.is_tree()) {
        let Some(entries) = held.tree(store, Some(dir))? else { return Ok(None) };
        let files: Vec<ObjectId> = entries.iter().filter(|(n, _, m)| m.is_blob() && (n.ends_with(b".yml") || n.ends_with(b".yaml"))).map(|(_, i, _)| *i).collect();
        if files.len() > crate::code::MAX_WORKFLOWS || !store.prefetch(&files) {
            return Ok(None);
        }
        for f in &files {
            // One past the most is left out by its size alone: the fill's.
            if size_of(store, f)?.is_none_or(|n| n > crate::code::MAX_WORKFLOW_BYTES as u64) || !held.blobs(store, &[*f])? {
                return Ok(None);
            }
            asks = asks || memchr::memmem::find(held.bytes(f), b"paths").is_some();
        }
    }
    // As code.rs `event_paths`: an id that isn't a commit here is a change that isn't known, and it says so itself.
    let mut named = |s: &str| -> Res<Option<ObjectId>> {
        let Ok(id) = ObjectId::from_hex(s.as_bytes()) else { return Ok(None) };
        Ok((held.read(store, &id)? == Some(Kind::Commit)).then_some(id))
    };
    let to = if asks { o["changed_of"].as_str().map_or(Ok(Some(id)), &mut named)? } else { None };
    if let Some(to) = to {
        let since = o["since"].as_str().map(&mut named).transpose()?;
        let from = match since {
            // Not stored: nothing more is read.
            Some(None) => return held.answer(cfg, "workflows", |g| Ok(Out::Json(200, crate::code::workflows(g, o)?))),
            Some(Some(s)) if o["fork_point"].as_bool() == Some(true) => {
                let found = held.walked(store, |walk| Ok(gix::revision::plumbing::merge_base(s, &[to], &mut gix::revwalk::Graph::new(walk, None))?.map(|b| *b.first())))?;
                let Some(found) = found else { return Ok(None) };
                found
            }
            Some(s) => s,
            None => gix::objs::CommitRef::from_bytes(held.bytes(&to), gix::hash::Kind::Sha1)?.parents().next(),
        };
        let old = match from {
            Some(c) => Some(held.tree_of(store, c)?),
            None => None,
        };
        let (Some(new), false) = (held.tree_of(store, to)?, old == Some(None)) else { return Ok(None) };
        let Some(files) = held.differing(store, old.flatten(), Some(new))? else { return Ok(None) };
        // Only what was added and deleted is read, to find what was renamed.
        let renames: Vec<_> = files.into_iter().filter(|f| f.1.is_none() || f.2.is_none()).collect();
        if renames.iter().any(|f| f.1.is_none()) && renames.iter().any(|f| f.2.is_none()) && !held.blobs(store, &shown(renames, None))? {
            return Ok(None);
        }
    }
    held.answer(cfg, "workflows", |g| Ok(Out::Json(200, crate::code::workflows(g, o)?)))
}

/// The commits a text's abbreviated ids name (code.rs `sha_commits`), for its links: from the packs' indexes, and
/// what each candidate is, read ahead together.
fn shas(store: &Store, o: &Value, judge: Option<&Judge>) -> Res<Out> {
    let commits = crate::code::sha_commits(
        o,
        |prefixes| {
            let found: Vec<Vec<ObjectId>> = prefixes.iter().map(|p| candidates(store, *p)).collect();
            store.prefetch(&found.concat());
            Ok(found)
        },
        |id| Ok(gix::objs::FindHeader::try_header(store, id)?.map(|h| h.kind)),
        |id| Ok(judge.map_or(Ok(true), |j| j.holds(id))?),
    )?;
    Ok(Out::Json(200, Value::Object(commits)))
}

/// Every stored id that starts with `prefix`, from the packs' indexes.
fn candidates(store: &Store, prefix: gix::hash::Prefix) -> Vec<ObjectId> {
    let mut ids = Vec::new();
    for p in &store.packs {
        let mut found = 0..0;
        p.idx.lookup_prefix(prefix, Some(&mut found));
        ids.extend(found.map(|i| p.idx.oid_at_index(i).to_owned()));
    }
    ids
}

/// The blobs code.rs `changed_files` reads of a commit's changed files: both sides of those it builds, the first
/// MAX_FILES by path. Where some were added and some deleted, all of those are compared to find what was renamed, and
/// a rename takes the deleted file off the list: so all of those, and the first MAX_FILES of the rest. With `path`, that
/// one of the rest alone.
fn shown(mut files: Vec<Differs>, path: Option<&str>) -> Vec<ObjectId> {
    files.sort();
    let blob = |s: &Side| s.filter(|(_, m)| m.is_blob() || m.is_link()).map(|(i, _)| i);
    let one_sided = |f: &Differs| f.1.is_none() || f.2.is_none();
    let renames = files.iter().any(|f| f.1.is_none()) && files.iter().any(|f| f.2.is_none());
    let mut built = 0;
    files.retain(|f| {
        if renames && one_sided(f) {
            return true;
        }
        if let Some(p) = path {
            return f.0 == p.as_bytes();
        }
        built += 1;
        built <= crate::code::MAX_FILES
    });
    files.iter().flat_map(|(_, old, new)| [blob(old), blob(new)]).flatten().collect()
}

/// The most gets a README makes by range: its folder's trees, the file, then the folders its links point into, each
/// a round of gets at once. Past it, the fill answers.
const README_GETS: usize = 200;
/// The most files named README in one folder, and the largest of them, read by range.
const READMES: usize = 8;
const README_BYTES: u64 = 4 << 20;

/// code.rs `readme`, word for word: what it reads is read here by range into the object memory of an empty
/// repository, as `commit`'s is, and it runs on that. Its links are found by rendering once with nothing resolved:
/// each asks whether it's a folder, which its parents' trees say.
fn readme(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    use gix::objs::Kind;
    let id = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let mut held = Held::default();
    if held.read(store, &id)? != Some(Kind::Commit) {
        return Ok(None);
    }
    let root = gix::objs::CommitRef::from_bytes(held.bytes(&id), gix::hash::Kind::Sha1)?.tree();
    let Some(ends) = held.walk(store, root, std::slice::from_ref(&path))? else { return Ok(None) };
    let (dir, files): (&str, Vec<ObjectId>) = match ends[0] {
        // No such path: readme says so from the trees alone.
        None => ("", vec![]),
        Some((tree, mode)) if mode.is_tree() => {
            let Some(entries) = held.tree(store, Some(tree))? else { return Ok(None) };
            let named = |n: &[u8]| n.len() >= 6 && n[..6].eq_ignore_ascii_case(b"readme");
            (&path, entries.iter().filter(|(n, _, m)| m.is_blob() && named(n)).map(|(_, i, _)| *i).collect())
        }
        Some((file, _)) => (path.rsplit_once('/').map_or("", |(d, _)| d), vec![file]),
    };
    if files.len() > READMES {
        return Ok(None);
    }
    store.prefetch(&files);
    let targets = std::cell::RefCell::new(Vec::new());
    for f in &files {
        if size_of(store, f)?.is_none_or(|n| n > README_BYTES) || held.read(store, f)? != Some(Kind::Blob) {
            return Ok(None);
        }
        let text = held.bytes(f);
        let text = String::from_utf8_lossy(&text[..text.len().min(crate::code::README_MAX)]);
        crate::markdown::render(&text, &|url, kind| {
            if matches!(kind, crate::markdown::Target::Link) {
                targets.borrow_mut().push(crate::markdown::join(dir, url));
            }
            None
        });
    }
    let mut targets = targets.into_inner();
    targets.sort();
    targets.dedup();
    if held.walk(store, root, &targets)?.is_none() {
        return Ok(None);
    }
    held.answer(cfg, "readme", |g| crate::code::readme(g, o))
}

/// A tree's entries: each one's name, id and mode.
type Entries = Vec<(Vec<u8>, ObjectId, EntryMode)>;
/// One side of a name in two trees: its id and mode, or None where that tree has no entry.
type Side = Option<(ObjectId, EntryMode)>;

/// A name that differs between two trees, by its path, and its two sides.
type Differs = (Vec<u8>, Side, Side);

/// The commits a walk reads by range, kept for the answer that walks them again (`Held::walked`).
struct Walk<'a> {
    store: &'a Store<'a>,
    /// The gets made before it began.
    before: usize,
    read: std::cell::RefCell<Held>,
    /// Past WALK_GETS or COMMIT_BYTES, or at a commit that isn't here: the fill's.
    stopped: std::cell::Cell<bool>,
}

impl gix::objs::Find for Walk<'_> {
    fn try_find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        let mut read = self.read.borrow_mut();
        if self.stopped.get() || self.store.cost().0 > self.before + WALK_GETS || read.bytes > COMMIT_BYTES {
            self.stopped.set(true);
            return Err(gix::error::Message::from("a walk by range past what it may read".to_owned()).into());
        }
        let id = id.to_owned();
        if !read.objects.contains_key(&id) {
            match Live::find(self.store, &id, buffer)? {
                Some(d) => {
                    read.bytes += d.data.len();
                    read.objects.insert(id, (d.kind, d.data.to_vec()));
                }
                None => {
                    self.stopped.set(true);
                    return Ok(None);
                }
            }
        }
        let (kind, data) = &read.objects[&id];
        buffer.clear();
        buffer.extend_from_slice(data);
        Ok(Some(gix::objs::Data { kind: *kind, object_hash: gix::hash::Kind::Sha1, data: buffer }))
    }
}

/// The objects a commit's page read by range, for an empty repository's object memory.
#[derive(Default)]
struct Held {
    objects: gix::odb::memory::Storage,
    bytes: usize,
}

impl Held {
    /// `run`'s answer, over a walk whose commits are read by range and held; None: more than it may read, or one not here.
    fn walked<T>(&mut self, store: &Store, run: impl FnOnce(&Walk) -> Res<T>) -> Res<Option<T>> {
        let walk = Walk { store, before: store.cost().0, read: std::mem::take(self).into(), stopped: false.into() };
        let out = run(&walk);
        let stopped = walk.stopped.get();
        *self = walk.read.into_inner();
        if stopped { Ok(None) } else { out.map(Some) }
    }

    /// `run`, code.rs's own function, over an empty repository whose object memory is what's held; None where it
    /// wanted something else.
    fn answer(self, cfg: &Cfg, action: &str, run: impl FnOnce(&gix::Repository) -> Res<Out>) -> Res<Option<Out>> {
        let mut g = api::open(&cfg.data.join(".by-range"))?;
        g.objects.set_object_memory(self.objects);
        match crate::code::unmissed(|| run(&g)) {
            Ok(out) => Ok(out),
            Err(e) => {
                eprintln!("code {action} by range: {e}: filled instead");
                Ok(None)
            }
        }
    }

    /// The tree of commit `id`; None: not here, or another kind of object.
    fn tree_of(&mut self, store: &Store, id: ObjectId) -> Res<Option<ObjectId>> {
        if self.read(store, &id)? != Some(gix::objs::Kind::Commit) {
            return Ok(None);
        }
        Ok(Some(gix::objs::CommitRef::from_bytes(self.bytes(&id), gix::hash::Kind::Sha1)?.tree()))
    }

    /// Read `ids`, together → whether all of them are held, within COMMIT_BYTES in all.
    fn blobs(&mut self, store: &Store, ids: &[ObjectId]) -> Res<bool> {
        if !store.prefetch(ids) {
            return Ok(false);
        }
        for b in ids {
            if self.read(store, b)?.is_none() || self.bytes > COMMIT_BYTES {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// The files that differ between two trees, reading the trees where they do, a level at a time; None: one isn't
    /// here, or more files differ than a diff lists.
    fn differing(&mut self, store: &Store, old: Option<ObjectId>, new: Option<ObjectId>) -> Res<Option<Vec<Differs>>> {
        let mut level: Vec<(Vec<u8>, Option<ObjectId>, Option<ObjectId>)> = vec![(Vec::new(), old, new)];
        let mut files: Vec<Differs> = Vec::new();
        while !level.is_empty() {
            let ids: Vec<ObjectId> = level.iter().flat_map(|(_, a, b)| [*a, *b]).flatten().collect();
            if !store.prefetch(&ids) {
                return Ok(None);
            }
            let mut next = Vec::new();
            for (dir, a, b) in level {
                let (Some(old), Some(new)) = (self.tree(store, a)?, self.tree(store, b)?) else { return Ok(None) };
                for (name, old, new) in paired(&old, &new) {
                    if old == new {
                        continue;
                    }
                    let path = [&dir[..], name].concat();
                    let tree_of = |s: Side| s.filter(|(_, m)| m.is_tree()).map(|(i, _)| i);
                    let (ta, tb) = (tree_of(old), tree_of(new));
                    if ta.is_some() || tb.is_some() {
                        next.push(([&path[..], b"/"].concat(), ta, tb));
                    }
                    let file_of = |s: Side| s.filter(|(_, m)| !m.is_tree());
                    if file_of(old).is_some() || file_of(new).is_some() {
                        files.push((path, file_of(old), file_of(new)));
                    }
                    // Cut at the most a diff lists, which files it lists is the walk's to say.
                    if files.len() > api::MAX_CHANGES {
                        return Ok(None);
                    }
                }
            }
            level = next;
        }
        Ok(Some(files))
    }

    /// Read `id` into what's held → its kind; None: not here.
    fn read(&mut self, store: &Store, id: &ObjectId) -> Res<Option<gix::objs::Kind>> {
        if let Some((kind, _)) = self.objects.get(id) {
            return Ok(Some(*kind));
        }
        let mut buf = Vec::new();
        let Some(d) = store.find(id, &mut buf)? else { return Ok(None) };
        let kind = d.kind;
        self.bytes += d.data.len();
        self.objects.insert(*id, (kind, d.data.to_vec()));
        Ok(Some(kind))
    }

    /// Read every tree on the way to each of `paths` under `root`, a level at a time, each a round of gets at once →
    /// what each path names (`root` itself for an empty one); None: a tree on the way isn't here.
    fn walk(&mut self, store: &Store, root: ObjectId, paths: &[String]) -> Res<Option<Vec<Side>>> {
        let folder: EntryMode = gix::objs::tree::EntryKind::Tree.into();
        let mut ends: Vec<Side> = vec![Some((root, folder)); paths.len()];
        let mut left: Vec<Vec<&str>> = paths.iter().map(|p| p.split('/').filter(|c| !c.is_empty()).rev().collect()).collect();
        while left.iter().any(|l| !l.is_empty()) {
            let mut level: Vec<ObjectId> = ends.iter().zip(&left).filter(|(_, l)| !l.is_empty()).filter_map(|(e, _)| e.map(|(i, _)| i)).collect();
            level.sort();
            level.dedup();
            store.prefetch(&level);
            let mut trees = std::collections::HashMap::new();
            for id in level {
                let Some(entries) = self.tree(store, Some(id))? else { return Ok(None) };
                trees.insert(id, entries);
            }
            for (end, l) in ends.iter_mut().zip(left.iter_mut()) {
                let Some(name) = l.pop() else { continue };
                *end = end.and_then(|(at, _)| trees.get(&at)).and_then(|t| t.iter().find(|(n, _, _)| n == name.as_bytes())).map(|(_, i, m)| (*i, *m));
                // Nothing is under a file, or a name that isn't there.
                if !l.is_empty() && !end.is_some_and(|(_, m)| m.is_tree()) {
                    *end = None;
                    l.clear();
                }
            }
        }
        Ok(Some(ends))
    }

    /// The bytes of `id`, read already.
    fn bytes(&self, id: &ObjectId) -> &[u8] {
        self.objects.get(id).map_or(&[], |(_, b)| b.as_slice())
    }

    /// The entries of tree `id` (none for None) → None: not here, or not a tree.
    fn tree(&mut self, store: &Store, id: Option<ObjectId>) -> Res<Option<Entries>> {
        let Some(id) = id else { return Ok(Some(Vec::new())) };
        if self.read(store, &id)? != Some(gix::objs::Kind::Tree) {
            return Ok(None);
        }
        let t = gix::objs::TreeRef::from_bytes(self.bytes(&id), gix::hash::Kind::Sha1)?;
        Ok(Some(t.entries.iter().map(|e| (e.filename.to_vec(), e.oid.to_owned(), e.mode)).collect()))
    }
}

/// Two trees' entries paired by name: each name and its (old, new) sides.
fn paired<'a>(old: &'a Entries, new: &'a Entries) -> Vec<(&'a [u8], Side, Side)> {
    let mut by: std::collections::BTreeMap<&[u8], (Side, Side)> = std::collections::BTreeMap::new();
    for (n, i, m) in old {
        by.entry(n).or_default().0 = Some((*i, *m));
    }
    for (n, i, m) in new {
        by.entry(n).or_default().1 = Some((*i, *m));
    }
    by.into_iter().map(|(n, (old, new))| (n, old, new)).collect()
}

/// Commits by abbreviated ids (code.rs `prefix_answer`): the candidates from each pack's index, all of them, and the
/// kinds of at most PREFIX_HEADERS read by range, a few gets. Filling every pack first would be a download of
/// gigabytes on llvm.
fn prefix(store: &Store, o: &Value, judge: Option<&Judge>) -> Res<Out> {
    crate::code::prefix_answer(
        o,
        |prefix| Ok(candidates(store, prefix)),
        // A failed read fails the answer (the fill answers then): a candidate left out could
        // make an ambiguous prefix look unique.
        |id| Ok(gix::objs::FindHeader::try_header(store, id)?.map(|h| h.kind)),
        |id| Ok(judge.map_or(Ok(true), |j| j.holds(id))?),
    )
}

/// The most ranged gets one fetch makes. A fetch 145 commits behind on githost (2,258 objects)
/// made 126, in rounds; past this, it's a client back after months, and the fill answers it.
const FETCH_GETS: usize = 1_000;

/// upload-pack of a fetch with haves on `keys`, by range → the request, unanswered, when the fill
/// should answer it (main.rs `upload_pack_from`: anything but a fetch with haves), before any byte
/// of it is sent. A pack past its bounds, or a read that failed, fills the cache as it's built
/// (main.rs `write_cold`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn upload_pack(cfg: &Cfg, repo: &str, keys: &[String], body: &[u8], v2: bool, tags: &str, not: Option<&str>, readable: Option<&Readable>, follow: bool, req: tiny_http::Request) -> Option<tiny_http::Request> {
    let started = std::time::Instant::now();
    // Held while it reads and answers: no pack it lists is deleted or evicted under it.
    let _using = Using::new(cfg, repo);
    // Rewritten since the list was read (as View::of skips them): what it alone held is gone.
    let keys: Vec<String> = keys.iter().filter(|k| cached(cfg, repo, k) || !reclaim::tombstone(cfg, repo, k).exists()).cloned().collect();
    let packs = match adopt_local(cfg, repo, &keys).and_then(|()| ranged::open(cfg, repo, &keys)) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("upload-pack {repo}: packs not opened by range ({e}): filled instead");
            return Some(req);
        }
    };
    let judge = match readable.map(|r| Judge::of_packs(cfg, repo, &packs, r).map(|j| (j, r.ids.clone()))).transpose() {
        Ok(j) => j,
        Err(e) => {
            eprintln!("upload-pack {repo}: readable not judged by range ({e}): filled instead");
            return Some(req);
        }
    };
    let opened = started.elapsed();
    let gateway = ranged::Gateway(cfg);
    let store = Store::new(packs, &gateway, &cfg.fill.1).most_gets(FETCH_GETS);
    let fill = || crate::View::of(cfg, repo, &keys);
    crate::upload_pack_from(cfg, &store, &crate::Objects::Range(&store, opened, &fill), repo, body, v2, tags, not, judge.as_ref(), follow, req)
}

/// Whether an upload-pack body asks for everything: a clone with nothing to start from, neither shallow nor partial.
pub(crate) fn is_whole_clone(body: &[u8]) -> bool {
    // Each as a line of its own, after its length's digits. An older client names the first among its capabilities
    // too, after a space, for a clone that uses none.
    let line = |w: &str| memchr::memmem::find_iter(body, w.as_bytes()).any(|i| i > 0 && body[i - 1].is_ascii_hexdigit());
    !has_haves(body) && !["deepen", "shallow ", "filter "].iter().any(|w| line(w))
}

/// Whether an upload-pack body says what the client has: only a fetch with haves is read by range.
pub(crate) fn has_haves(body: &[u8]) -> bool {
    body.windows(5).any(|w| w == b"have ")
}

/// A page of history (api.rs `log`), its commits read by range under the same caps: search's walk
/// of a repository's history a page at a time filled the whole of it first, 40 s on llvm, and was
/// then refused at the caps anyway. Commits lie together in a pack, newest first, so a page is a
/// few gets read ahead.
fn log(store: &Store, o: &Value) -> Res<Out> {
    log_within(store, o, api::LOG_TIME)
}

fn log_within(store: &Store, o: &Value, time: std::time::Duration) -> Res<Out> {
    let caps = Counted { store, time, started: std::time::Instant::now(), read: 0.into(), hit: None.into() };
    let page = api::log_page(&caps, store, o);
    if let Some(cap) = caps.hit.get() {
        let what = "listing this page of history";
        eprintln!("{what}: over the {cap:?} cap after {} commits, {:?}, by range", caps.read.get(), caps.started.elapsed());
        return Ok(Out::Json(422, crate::code::timeout_json(what, (cap, time, api::LOG_COMMITS, caps.read.get(), caps.started.elapsed()), api::LOG_ADVICE)));
    }
    Ok(Out::Json(200, Value::Array(page?)))
}

/// A store whose commit reads count against the log's caps (code.rs `Caps`, over the cache).
struct Counted<'a> {
    store: &'a Store<'a>,
    time: std::time::Duration,
    started: std::time::Instant,
    read: std::cell::Cell<usize>,
    hit: std::cell::Cell<Option<crate::code::Cap>>,
}

impl gix::objs::Find for Counted<'_> {
    fn try_find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        // Not the time a get stood still: a history of five commits was answered "took too long",
        // and to start nearer, when storage had kept one small read waiting.
        let over = if self.started.elapsed().saturating_sub(self.store.stalled()) > self.time {
            Some(crate::code::Cap::Time)
        } else if self.read.get() >= api::LOG_COMMITS {
            Some(crate::code::Cap::Commits)
        } else {
            None
        };
        if let Some(cap) = self.hit.get().or(over) {
            self.hit.set(Some(cap));
            return Err(gix::error::Message::from(format!("over the log's {cap:?} cap")).into());
        }
        let found = Live::find(self.store, id, buffer)?;
        if found.as_ref().is_some_and(|d| d.kind == gix::objs::Kind::Commit) {
            self.read.set(self.read.get() + 1);
        }
        Ok(found)
    }
}

/// What a path at a commit names here.
enum At {
    /// An answer already: the commit's id is another kind of object (code.rs `at_another_kind`).
    Answered(Out),
    /// No entry at the path.
    Nothing,
    /// The entry: its id and mode.
    Entry(ObjectId, EntryMode),
}

/// The root tree of the commit `o` names, or the answer for a `commit` that's another object
/// here; None: not here, or not readable as one.
fn root(store: &Store, o: &Value) -> Res<Option<Result<ObjectId, Out>>> {
    let commit = api::oid(o, "commit")?;
    let Some(h) = store.header_of(&commit)? else { return Ok(None) };
    if h.kind != gix::object::Kind::Commit {
        // In the words of an id not here, as code.rs `at_another_kind` answers.
        return Ok(Some(Err(Out::Json(404, json!({"error": format!("no object {commit} in this repository: it was never pushed here, or it's gone")})))));
    }
    let mut buf = Vec::new();
    let Some(data) = store.find(&commit, &mut buf)? else { return Ok(None) };
    Ok(gix::objs::CommitRefIter::from_bytes(data.data, gix::hash::Kind::Sha1).tree_id().ok().map(Ok))
}

/// The entry at `path` under `tree`; None: a tree on the way isn't here, or `path` isn't one
/// gix's lookup (`lookup_entry_by_path`) reads component by component as written.
fn lookup(store: &Store, tree: ObjectId, path: &str) -> Res<Option<At>> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.iter().any(|p| p.is_empty() || *p == "." || *p == "..") {
        return Ok(None);
    }
    let mut at = tree;
    let mut buf = Vec::new();
    for (i, part) in parts.iter().enumerate() {
        let Some(data) = store.find(&at, &mut buf)? else { return Ok(None) };
        if data.kind != gix::object::Kind::Tree {
            return Ok(None);
        }
        let mut found = None;
        for e in gix::objs::TreeRefIter::from_bytes(data.data, gix::hash::Kind::Sha1) {
            let Ok(e) = e else { return Ok(None) };
            if e.filename == part.as_bytes().as_bstr() {
                found = Some((e.oid.to_owned(), e.mode));
                break;
            }
        }
        let Some((id, mode)) = found else { return Ok(Some(At::Nothing)) };
        if i + 1 == parts.len() {
            return Ok(Some(At::Entry(id, mode)));
        }
        if !mode.is_tree() {
            return Ok(Some(At::Nothing));
        }
        at = id;
    }
    Ok(None)
}

/// The path `o` names at its commit.
fn at(store: &Store, o: &Value, path: &str) -> Res<Option<At>> {
    match root(store, o)? {
        None => Ok(None),
        Some(Err(out)) => Ok(Some(At::Answered(out))),
        Some(Ok(tree)) => lookup(store, tree, path),
    }
}

/// `id`'s size and bytes; None: not here.
fn size_of(store: &Store, id: &ObjectId) -> Res<Option<u64>> {
    Ok(store.header_of(id)?.map(|h| h.size))
}

fn bytes_of(store: &Store, id: &ObjectId) -> Res<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    Ok(store.find(id, &mut buf)?.map(|d| d.data.to_vec()))
}

/// api.rs `blob`.
fn blob(store: &Store, o: &Value) -> Res<Option<Out>> {
    let path = api::clean_path(o);
    let (id, mode) = match at(store, o, &path)? {
        None => return Ok(None),
        Some(At::Answered(out)) => return Ok(Some(out)),
        Some(At::Nothing) => return Ok(Some(api::not_found("file"))),
        Some(At::Entry(id, mode)) => (id, mode),
    };
    if !(mode.is_blob() || mode.is_link()) {
        return Ok(Some(api::not_found("file")));
    }
    let Some(size) = size_of(store, &id)? else { return Ok(None) };
    if size > MAX_BLOB {
        return Ok(Some(Out::Json(413, json!({"error": "blob too large", "size": size, "oid": id.to_string()}))));
    }
    // A large read counts against the builds' memory until it's answered (flight.rs), as api.rs's.
    let permit = match crate::flight::blob_permit(size, false) {
        Ok(p) => p,
        Err(busy) => return Ok(Some(api::busy_answer(&busy))),
    };
    let Some(mut data) = bytes_of(store, &id)? else { return Ok(None) };
    let size = data.len();
    let n = o.get("head").and_then(Value::as_u64).map_or(size, |h| (h as usize).min(size));
    data.truncate(n);
    Ok(Some(Out::Blob { data, oid: id.to_string(), size, permit }))
}

/// code.rs `contents`, of a file, a symlink or a submodule; a directory's is the fill's.
fn contents(store: &Store, o: &Value) -> Res<Option<Out>> {
    let path = api::clean_path(o);
    if path.is_empty() {
        return Ok(None);
    }
    let tree = match root(store, o)? {
        None => return Ok(None),
        Some(Err(out)) => return Ok(Some(out)),
        Some(Ok(tree)) => tree,
    };
    let (id, mode) = match lookup(store, tree, &path)? {
        None => return Ok(None),
        Some(At::Answered(out)) => return Ok(Some(out)),
        Some(At::Nothing) => return Ok(Some(api::not_found("path"))),
        Some(At::Entry(id, mode)) => (id, mode),
    };
    let name = path.rsplit('/').next().unwrap_or("").to_owned();
    if mode.is_tree() {
        return Ok(None);
    }
    if mode.is_commit() {
        let v = json!({"type": "submodule", "name": name, "path": path, "oid": id.to_string()});
        return Ok(Some(Out::Json(200, crate::code::said_twice(store, tree, &path, v)?)));
    }
    let Some(size) = size_of(store, &id)? else { return Ok(None) };
    let mut v = json!({"type": if mode.is_link() { "symlink" } else { "file" }, "name": name, "path": path,
        "oid": id.to_string(), "mode": api::mode_str(mode), "size": size});
    if size <= INLINE || mode.is_link() {
        let Some(data) = bytes_of(store, &id)? else { return Ok(None) };
        if mode.is_link() {
            v["target"] = json!(data.to_str_lossy());
        }
        v["content"] = json!(base64(&data));
    }
    // The trees on the way are held by now: no more gets.
    Ok(Some(Out::Json(200, crate::code::said_twice(store, tree, &path, v)?)))
}

/// code.rs `blobs`. Its `commit` isn't checked for another kind there (a failed read): the fill's.
fn blobs(store: &Store, o: &Value) -> Res<Option<Out>> {
    let paths: Vec<String> = o
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|p| p.trim_matches('/').to_owned()).collect())
        .unwrap_or_default();
    if paths.len() > MAX_BLOBS {
        return Ok(Some(Out::Json(422, json!({"error": format!("at most {MAX_BLOBS} paths")}))));
    }
    let tree = match root(store, o)? {
        Some(Ok(tree)) => tree,
        _ => return Ok(None),
    };
    let mut total = 0usize;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let e = if path.is_empty() {
            At::Nothing
        } else {
            match lookup(store, tree, &path)? {
                Some(at) => at,
                None => return Ok(None),
            }
        };
        let id = match e {
            At::Entry(id, mode) if mode.is_blob() => id,
            _ => {
                files.push(json!({"path": path, "oid": null}));
                continue;
            }
        };
        let Some(size) = size_of(store, &id)? else { return Ok(None) };
        let size = size as usize;
        if size > MAX_BLOB_TEXT || total + size > MAX_BLOBS_TEXT {
            files.push(json!({"path": path, "oid": id.to_string(), "text": null}));
            continue;
        }
        total += size;
        let Some(data) = bytes_of(store, &id)? else { return Ok(None) };
        files.push(json!({"path": path, "oid": id.to_string(), "text": data.to_str_lossy()}));
    }
    Ok(Some(Out::Json(200, json!({ "files": files }))))
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use crate::upload_bench::{Net, gateway};
    use crate::{Cfg, View, cached, code};

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t.invalid"]).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// A pack read as from storage, its first get standing still for `stall`.
    struct Stalls {
        path: std::path::PathBuf,
        stall: std::time::Duration,
        gets: AtomicUsize,
    }

    impl crate::ranged::Ranges for Stalls {
        fn read(&self, _: &str, start: u64, end: u64) -> crate::Res<(Vec<u8>, u64)> {
            if self.gets.fetch_add(1, Ordering::Relaxed) == 0 {
                std::thread::sleep(self.stall);
            }
            let all = std::fs::read(&self.path)?;
            Ok((all[start as usize..all.len().min(end as usize)].to_vec(), all.len() as u64))
        }
    }

    #[test]
    fn a_whole_clone_is_told_from_a_shallow_or_partial_one() {
        let ask = |lines: &[&str]| {
            let want = format!("want {} multi_ack_detailed side-band-64k ofs-delta deepen-since deepen-not agent=git/2.50\n", "a".repeat(40));
            std::iter::once(want.as_str()).chain(lines.iter().copied()).flat_map(|l| githost_wire::pkt(l.as_bytes())).collect::<Vec<u8>>()
        };
        assert!(super::is_whole_clone(&ask(&["done\n"])));
        for one in ["deepen 1", "deepen-since 1798000000", "filter blob:none", "shallow bbbb", "have cccc"] {
            assert!(!super::is_whole_clone(&ask(&[one, "done\n"])), "{one}");
        }
    }

    /// One get that stands still isn't a long history: the page is answered, late. A walk that
    /// takes too long by itself is still told so.
    #[test]
    fn a_short_history_is_answered_though_storage_stood_still() {
        let root = std::env::temp_dir().join(format!("stalled-log-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        std::fs::create_dir_all(&root).unwrap();
        git(&root, &["init", "-q"]);
        for i in 0..5 {
            git(&root, &["commit", "-q", "--allow-empty", "-m", &format!("commit {i}")]);
        }
        let head = git(&root, &["rev-parse", "HEAD"]);
        git(&root, &["repack", "-adq"]);
        let idx = std::fs::read_dir(root.join(".git/objects/pack")).unwrap().map(|e| e.unwrap().path()).find(|p| p.extension().is_some_and(|x| x == "idx")).unwrap();
        let page = |stall: u64, time: u64| {
            let ranges = Stalls { path: idx.with_extension("pack"), stall: std::time::Duration::from_millis(stall), gets: AtomicUsize::new(0) };
            let cache = Default::default();
            let file = gix_pack::index::File::at(&idx, gix::hash::Kind::Sha1).unwrap();
            let store = crate::ranged::Store::new(vec![crate::ranged::Pack::new("r/a.pack", file, None)], &ranges, &cache);
            match super::log_within(&store, &json!({"start": [head]}), std::time::Duration::from_millis(time)).unwrap() {
                crate::api::Out::Json(status, v) => (status, v),
                _ => panic!("not json"),
            }
        };
        let (status, v) = page(4_000, 2_500);
        assert_eq!((status, v.as_array().map(Vec::len)), (200, Some(5)), "{v}");
        let (status, v) = page(0, 0);
        assert_eq!((status, v["cap"].as_str()), (422, Some("time")), "{v}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// Bytes that don't compress.
    fn noise(n: usize, seed: u64) -> Vec<u8> {
        let mut x = seed;
        (0..n).map(|_| { x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (x >> 33) as u8 }).collect()
    }

    /// A commit of more files than its page lists is read by range on a cold cache, nothing filled, and answered as the
    /// filled cache answers it: files changed, renamed with an edit, added, deleted, and a file that became a folder.
    #[test]
    fn a_large_commit_read_cold_by_range_is_answered_as_the_fill_answers_it() {
        let root = std::env::temp_dir().join(format!("large-commit-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        for d in ["a/b", "z"] {
            std::fs::create_dir_all(src.join(d)).unwrap();
        }
        git(&src, &["init", "-q"]);
        let write = |path: String, text: String| std::fs::write(src.join(path), text).unwrap();
        let long = |i: usize| (0..40).map(|l| format!("file {i} line {l}\n")).collect::<String>();
        for i in 0..350 {
            write(format!("a/b/{i:03}.txt"), long(i));
        }
        for i in 0..20 {
            write(format!("z/{i:03}.md"), long(1000 + i));
        }
        write("a/kind".into(), "a file\n".into());
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "first"]);
        let first = git(&src, &["rev-parse", "HEAD"]);
        for i in 0..350 {
            write(format!("a/b/{i:03}.txt"), format!("{}changed\n", long(i)));
        }
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "changed alone"]);
        let changed = git(&src, &["rev-parse", "HEAD"]);
        for i in 0..350 {
            write(format!("a/b/{i:03}.txt"), format!("{}changed again\n", long(i)));
        }
        for i in 0..10 {
            std::fs::remove_file(src.join(format!("z/{i:03}.md"))).unwrap();
            write(format!("a/a-moved-{i:03}.md"), format!("{}and edited\n", long(1000 + i)));
        }
        std::fs::remove_file(src.join("z/019.md")).unwrap();
        write("z/new.md".into(), "nothing like the rest\n".into());
        std::fs::remove_file(src.join("a/kind")).unwrap();
        std::fs::create_dir(src.join("a/kind")).unwrap();
        write("a/kind/in".into(), "a folder now\n".into());
        git(&src, &["add", "-A", "."]);
        git(&src, &["commit", "-qm", "all of it"]);
        let all = git(&src, &["rev-parse", "HEAD"]);
        git(&src, &["repack", "-adfq"]);
        let pack = std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::copy(&pack, remote.join("r_p0.pack")).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        let answer = |oid: &str| match code::handle(&cfg, "commit", &serde_json::to_vec(&json!({"repo": "r", "packs": keys, "oid": oid})).unwrap(), None) {
            crate::api::Out::Json(200, v) => v,
            other => panic!("{other:?}"),
        };
        let commits = [&all, &changed, &first];
        let cold = commits.map(|c| answer(c));
        assert!(!cached(&cfg, "r", "r/p0.pack"), "nothing filled");
        drop(View::of(&cfg, "r", &keys).unwrap());
        for (c, cold) in commits.iter().zip(&cold) {
            assert_eq!(cold, &answer(c), "{c}");
        }
        let files = cold[0]["files"].as_array().unwrap();
        assert_eq!((files.len(), cold[0]["filesTruncated"].as_bool()), (300, Some(true)));
        assert_eq!(files.iter().filter(|f| f["status"] == "renamed").count(), 10, "{files:?}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// Workflow lists, settings, the commits a text names and comparisons, on a cold cache of two packs: read by range,
    /// nothing filled, and answered as the filled cache answers them. What can't be is still answered, by the fill.
    #[test]
    fn small_reads_and_comparisons_cold_by_range_are_answered_as_the_fill_answers_them() {
        let root = std::env::temp_dir().join(format!("small-reads-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        for d in [".github/workflows/sub", ".githost", "lib"] {
            std::fs::create_dir_all(src.join(d)).unwrap();
        }
        git(&src, &["init", "-q", "-b", "main"]);
        git(&src, &["config", "gc.auto", "0"]);
        let write = |path: &str, text: &str| std::fs::write(src.join(path), text).unwrap();
        let save = |m: &str| {
            git(&src, &["add", "-A", "."]);
            git(&src, &["commit", "-qm", m]);
            git(&src, &["rev-parse", "HEAD"])
        };
        let long = |n: usize| (0..60).map(|l| format!("file {n} line {l}\n")).collect::<String>();
        for i in 0..6 {
            write(&format!("lib/{i}.txt"), &long(i));
        }
        write("plain.md", "no workflow yet\n");
        let bare = save("bare");
        write(".github/workflows/ci.yml", "on:\n  push:\n    paths: [lib/**]\n");
        write(".github/workflows/b.yaml", "on: push\n");
        write(".github/workflows/notes.txt", "not one\n");
        write(".github/workflows/sub/in.yml", "not one\n");
        write(".githost/config", "push: simple\n");
        let start = save("start");
        git(&src, &["checkout", "-q", "-b", "side"]);
        write("lib/0.txt", &format!("{}side\n", long(0)));
        save("side one");
        std::fs::rename(src.join("lib/1.txt"), src.join("lib/moved.txt")).unwrap();
        write("lib/moved.txt", &format!("{}moved\n", long(1)));
        write("lib/new.txt", "new\n");
        let side = save("side two");
        git(&src, &["repack", "-adfq"]);
        git(&src, &["checkout", "-q", "main"]);
        let mut main = String::new();
        for i in 0..5 {
            write("lib/5.txt", &format!("{}main {i}\n", long(5)));
            main = save(&format!("main {i}"));
        }
        // `side` put on `main`, as a rebase leaves it.
        git(&src, &["checkout", "-q", "-b", "rebased"]);
        write("lib/0.txt", &format!("{}side\n", long(0)));
        let rebased = save("rebased");
        git(&src, &["checkout", "-q", "--orphan", "alone"]);
        let alone = save("alone");
        git(&src, &["repack", "-dq"]);
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let mut keys = Vec::new();
        for pack in std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "pack")) {
            let n = keys.len();
            std::fs::copy(&pack, remote.join(format!("r_p{n}.pack"))).unwrap();
            std::fs::copy(pack.with_extension("idx"), remote.join(format!("r_p{n}.idx"))).unwrap();
            keys.push(format!("r/p{n}.pack"));
        }
        assert_eq!(keys.len(), 2);
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let of = |more: serde_json::Value| {
            let mut o = json!({"repo": "r", "packs": keys});
            o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            o
        };
        let gone = "1".repeat(40);
        let tree = git(&src, &["rev-parse", "HEAD^{tree}"]);
        // Each call, and whether the fill answers it.
        let calls = [
            ("config", of(json!({"commit": start})), false),
            ("config", of(json!({"commit": bare})), false),
            ("config", of(json!({"commit": tree})), true),
            ("workflows", of(json!({"commit": bare})), false),
            ("workflows", of(json!({"commit": start})), false),
            ("workflows", of(json!({"commit": side})), false),
            ("workflows", of(json!({"commit": side, "since": start})), false),
            ("workflows", of(json!({"commit": side, "since": main, "fork_point": true})), false),
            ("workflows", of(json!({"commit": side, "since": alone, "fork_point": true})), false),
            ("workflows", of(json!({"commit": side, "since": gone})), false),
            ("workflows", of(json!({"commit": main, "changed_of": side, "since": main, "fork_point": true})), false),
            ("workflows", of(json!({"commit": bare, "changes": true})), false),
            ("markdown", of(json!({"docs": ["see it"], "shas": [&main[..7], &side, &side[..12].to_uppercase(), "0000000", &tree[..10], "nothex", &gone]})), false),
            ("markdown", of(json!({"docs": ["see it"], "shas": [&main[..9]], "readable": {"fresh": [], "ids": []}})), false),
            ("compare", of(json!({"base": main, "head": side})), false),
            ("compare", of(json!({"base": side, "head": main, "hl": true})), false),
            ("compare", of(json!({"base": start, "head": side, "perPage": 1})), false),
            ("compare", of(json!({"base": start, "head": side, "perPage": 1, "page": 2})), false),
            ("compare", of(json!({"base": main, "head": side, "files": false})), false),
            ("compare", of(json!({"base": main, "head": side, "path": "lib/0.txt"})), false),
            ("compare", of(json!({"base": main, "head": side, "path": "lib/moved.txt"})), false),
            ("compare", of(json!({"base": main, "head": main})), false),
            ("compare", of(json!({"base": alone, "head": side})), false),
            ("compare", of(json!({"base": start, "head": side, "onto": start})), false),
            ("compare", of(json!({"base": side, "head": side, "onto": main})), false),
            ("compare", of(json!({"base": side, "head": rebased, "onto": main})), true),
            ("compare", of(json!({"base": gone, "head": side})), true),
        ];
        let answer = |cfg: &Cfg, action: &str, o: &serde_json::Value| format!("{:?}", code::handle(cfg, action, &serde_json::to_vec(o).unwrap(), None));
        let full = Cfg { data: root.join("full"), ..crate::upload_tests::cfg(&url) };
        drop(View::of(&full, "r", &keys).unwrap());
        let mut answers = Vec::new();
        for (n, (action, o, fills)) in calls.iter().enumerate() {
            let cfg = Cfg { data: root.join(format!("cold{n}")), ..crate::upload_tests::cfg(&url) };
            let cold = answer(&cfg, action, o);
            assert_eq!(keys.iter().any(|k| cached(&cfg, "r", k)), *fills, "{action} {o}: filled");
            assert_eq!(cold, answer(&full, action, o), "{action} {o}");
            answers.push(cold);
        }
        // The calls ask what they're meant to.
        for (n, want) in [(0, "simple"), (4, "lib/**"), (5, "lib/new.txt"), (7, "lib/0.txt"), (9, "\"changed\": Null"), (12, side.as_str()), (14, "renamed"), (14, "diverged"), (26, "500")] {
            assert!(answers[n].contains(want), "{want} in {n}: {}", answers[n]);
        }
        assert!(!answers[7].contains("lib/5.txt") && !answers[13].contains(&main), "{} {}", answers[7], answers[13]);
        std::fs::remove_dir_all(&root).ok();
    }

    /// What a read costs on a cold cache: `GITHOST_BENCH_PACKS` a folder of a repository's packs and their indexes,
    /// `GITHOST_BENCH_READS` a line for each read, its action and its params (`compare {"base": …, "head": …}`), with the
    /// storage's delay and speed as upload_bench.rs reads them. Beside each, what a fill takes and the answer after it.
    #[test]
    #[ignore = "a measurement, over packs of your own"]
    fn a_read_on_a_cold_cache() {
        let packs = std::path::PathBuf::from(std::env::var("GITHOST_BENCH_PACKS").unwrap());
        let root = std::env::temp_dir().join(format!("commit-bench-{}", std::process::id()));
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let mut keys = Vec::new();
        for pack in std::fs::read_dir(&packs).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "pack")) {
            let n = keys.len();
            std::os::unix::fs::symlink(&pack, remote.join(format!("r_p{n}.pack"))).unwrap();
            std::os::unix::fs::symlink(pack.with_extension("idx"), remote.join(format!("r_p{n}.idx"))).unwrap();
            keys.push(format!("r/p{n}.pack"));
        }
        let gets = Arc::new(AtomicUsize::new(0));
        let url = gateway(remote, Net::from_env(), gets.clone());
        for (n, read) in std::env::var("GITHOST_BENCH_READS").unwrap().lines().enumerate() {
            let cfg = Cfg { data: root.join(format!("data{n}")), ..crate::upload_tests::cfg(&url) };
            let (action, params) = read.split_once(' ').unwrap();
            let mut o: serde_json::Value = serde_json::from_str(params).unwrap();
            o.as_object_mut().unwrap().extend(json!({"repo": "r", "packs": keys}).as_object().unwrap().clone());
            let before = gets.load(Ordering::Relaxed);
            let t = std::time::Instant::now();
            let crate::api::Out::Json(status, v) = code::handle(&cfg, action, &serde_json::to_vec(&o).unwrap(), None) else { panic!("not JSON") };
            let (took, filled) = (t.elapsed(), keys.iter().any(|k| cached(&cfg, "r", k)));
            let cost = gets.load(Ordering::Relaxed) - before;
            std::fs::remove_dir_all(&cfg.data).ok();
            let t = std::time::Instant::now();
            drop(View::of(&cfg, "r", &keys).unwrap());
            let fill = t.elapsed();
            code::handle(&cfg, action, &serde_json::to_vec(&o).unwrap(), None);
            println!("{action} {params}: {status}, {} files, {cost} gets, {took:?}, filled: {filled}; a fill {fill:?}, and the answer after it {:?}", v["totalFiles"], t.elapsed() - fill);
            std::fs::remove_dir_all(&cfg.data).ok();
        }
        std::fs::remove_dir_all(&root).ok();
    }

    /// A file at a commit on a cold cache is read by range, nothing filled, and answered as the
    /// filled cache answers it: files deltified against older ones, a file past INLINE, a symlink,
    /// a submodule, paths that aren't there, a commit id that's a tree's, an id not readable.
    #[test]
    fn a_file_read_cold_by_range_is_answered_as_the_fill_answers_it() {
        let root = std::env::temp_dir().join(format!("by-range-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(src.join("a/b")).unwrap();
        git(&src, &["init", "-q"]);
        let text: String = (0..2000).map(|i| format!("line {i}\n")).collect();
        for i in 0..4 {
            std::fs::write(src.join("a/b/text.txt"), format!("{text}change {i}\n")).unwrap();
            std::fs::write(src.join("top.md"), format!("# top {i}\n")).unwrap();
            git(&src, &["add", "."]);
            git(&src, &["commit", "-qm", &format!("c{i}")]);
        }
        std::fs::write(src.join("a/big.bin"), noise((1 << 20) + 5000, 7)).unwrap();
        std::os::unix::fs::symlink("b/text.txt", src.join("a/link")).unwrap();
        // A README whose links are a folder two down, a file, one through a file, one that isn't there, one out of the
        // root, a submodule and an image; and a folder's own, in plain text beside a Markdown file of another name.
        std::fs::create_dir_all(src.join("docs")).unwrap();
        let links = "[f](a/b) [t](a/b/text.txt#x) [n](top.md/no) [g](gone/x) [u](../../a) [s](sub) ![i](a/i.png) [w](https://e.invalid/)";
        std::fs::write(src.join("README.md"), format!("# r\n\n{links}\n\n```rust\nfn main() {{}}\n```\n")).unwrap();
        std::fs::write(src.join("docs/readme.txt"), "plain\n").unwrap();
        std::fs::write(src.join("docs/guide.md"), "[up](../a/b) [here](readme.txt) [d](.)\n").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", "1".repeat(40))]);
        git(&src, &["commit", "-qm", "last"]);
        // A folder that lists a name twice, as only `git mktree` makes one.
        let listed = |lines: String| {
            std::fs::write(src.join(".git/lines"), lines).unwrap();
            let out = std::process::Command::new("git").arg("-C").arg(&src).arg("mktree").stdin(std::fs::File::open(src.join(".git/lines")).unwrap()).output().unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        let (one, two) = (git(&src, &["rev-parse", "HEAD:top.md"]), git(&src, &["rev-parse", "HEAD~1:top.md"]));
        let mods = listed(format!("100644 blob {one}\ta.ts\n100644 blob {two}\ta.ts\n100644 blob {two}\tb.ts\n"));
        let twice = git(&src, &["commit-tree", &listed(format!("040000 tree {mods}\tmods\n")), "-m", "twice"]);
        git(&src, &["branch", "twice", &twice]);
        git(&src, &["repack", "-adfq"]);
        let tip = git(&src, &["rev-parse", "HEAD"]);
        let first = git(&src, &["rev-list", "--max-parents=0", "HEAD"]);
        let tree = git(&src, &["rev-parse", "HEAD^{tree}"]);
        let pack = std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::copy(&pack, remote.join("r_p0.pack")).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let gets = Arc::new(AtomicUsize::new(0));
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, gets.clone());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        let at = |commit: &str, more: serde_json::Value| {
            let mut o = json!({"repo": "r", "packs": keys, "commit": commit});
            o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            o
        };
        let links = json!({"blob": "/b/{path}", "tree": "/t/{path}", "raw": "/r/{path}"});
        let calls = [
            ("blob", at(&tip, json!({"path": "a/b/text.txt"}))),
            ("blob", at(&first, json!({"path": "/a/b/text.txt/"}))),
            ("blob", at(&tip, json!({"path": "a/b/text.txt", "head": 100}))),
            ("blob", at(&tip, json!({"path": "a/big.bin"}))),
            ("blob", at(&tip, json!({"path": "a/link"}))),
            ("blob", at(&tip, json!({"path": "a/b"}))),
            ("blob", at(&tip, json!({"path": "a/nothing"}))),
            ("blob", at(&tip, json!({"path": "top.md/x"}))),
            ("blob", at(&tree, json!({"path": "top.md"}))),
            ("contents", at(&tip, json!({"path": "a/b/text.txt"}))),
            ("contents", at(&tip, json!({"path": "a/big.bin"}))),
            ("contents", at(&tip, json!({"path": "a/link"}))),
            ("contents", at(&tip, json!({"path": "sub"}))),
            ("contents", at(&tip, json!({"path": "a/none"}))),
            ("contents", at(&tree, json!({"path": "top.md"}))),
            ("blobs", at(&tip, json!({"paths": ["top.md", "a/b/text.txt", "a/big.bin", "a/link", "sub", "", "a", "gone"]}))),
            ("blob", at(&tip, json!({"path": "top.md", "readable": {"fresh": [], "ids": [tip]}}))),
            // Abbreviated ids: a commit's, a tree's (no commit), none, and one not readable.
            ("prefix", json!({"repo": "r", "packs": keys, "prefixes": [&tip[..7], &tree[..9], "0000000"]})),
            ("prefix", json!({"repo": "r", "packs": keys, "prefixes": [&first[..12]], "readable": {"fresh": [], "ids": []}})),
            ("readme", at(&tip, json!({"path": "", "file": true, "links": links}))),
            ("readme", at(&tip, json!({"path": "docs", "links": links}))),
            ("readme", at(&tip, json!({"path": "docs/guide.md", "file": true, "links": links}))),
            // None there, a file that isn't Markdown, a folder that isn't there, and links left as written.
            ("readme", at(&first, json!({"path": "", "file": true, "links": links}))),
            ("readme", at(&tip, json!({"path": "a/big.bin", "file": true}))),
            ("readme", at(&tip, json!({"path": "a/nothing/x"}))),
            ("readme", at(&tip, json!({"path": ""}))),
            ("contents", at(&twice, json!({"path": "mods/a.ts"}))),
            ("contents", at(&twice, json!({"path": "mods/b.ts"}))),
        ];
        let answer = |action: &str, o: &serde_json::Value| format!("{:?}", code::handle(&cfg, action, &serde_json::to_vec(o).unwrap(), None));
        // The first read of all by an id the Repo DO couldn't vouch for, in a pack listed since the
        // last scan: judged by that pack's index, which this read is the first to fetch.
        let by_id = serde_json::to_vec(&at(&tip, json!({"path": "top.md", "readable": {"fresh": keys, "ids": [tip]}}))).unwrap();
        let empty = Cfg { data: root.join("empty"), ..crate::upload_tests::cfg(&url) };
        let first_of_all = format!("{:?}", code::handle(&empty, "blob", &by_id, None));
        assert!(first_of_all.contains("Blob"), "{first_of_all}");
        assert!(!cached(&empty, "r", "r/p0.pack"), "nothing filled");
        let cold: Vec<String> = calls.iter().map(|(a, o)| answer(a, o)).collect();
        assert!(!cached(&cfg, "r", "r/p0.pack"), "nothing filled");
        let got = gets.load(Ordering::Relaxed);
        assert!(got > 1, "read by range: {got} gets");
        drop(View::of(&cfg, "r", &keys).unwrap());
        assert!(cached(&cfg, "r", "r/p0.pack"));
        for ((action, o), cold) in calls.iter().zip(&cold) {
            assert_eq!(cold, &answer(action, o), "{action} {o}");
        }
        assert!(cold[0].contains("Blob") && cold[9].contains("\"content\"") && cold[16].contains("Json(404"), "{cold:?}");
        assert!(cold[17].contains(&format!("Array [String(\"{tip}\")]")) && cold[18].contains("Array []"), "{:?}", &cold[17..]);
        // The folder is a folder's link, and what isn't one is a file's.
        for want in ["/t/a/b", "/b/a/b/text.txt#user-content-x", "/b/gone/x", "/r/a/i.png"] {
            assert!(cold[19].contains(want), "{want} in {}", cold[19]);
        }
        assert!(cold[22].contains("README not found") && cold[23].contains("Json(422"), "{:?}", &cold[22..]);
        assert!(cold[26].contains("\"twice\"") && !cold[27].contains("\"twice\""), "{:?}", &cold[26..]);
        std::fs::remove_dir_all(&root).ok();
    }
}
