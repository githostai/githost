//! A bundle's pack that leans on objects the repository already has, completed while it's indexed.
//!
//! `git bundle create rest.bundle main ^<commit>` writes a thin pack: some of its objects are deltas
//! against objects of the history up to that commit, which the bundle names and doesn't hold. Every
//! pack githost stores holds the base of each of its deltas (a clone may be given one as it is, and a
//! merge reads only the packs it merges), so those bases are added to it here, whole, as git's own
//! `index-pack --fix-thin` does. A push needs none of this: githost asks git for packs that aren't thin.
//!
//! The pack goes to its file as it arrives, and the bases go after its last entry, once all of them are
//! known. So they're read together, in as few reads of storage as that takes. gix can complete a thin
//! pack as well (`LookupRefDeltaObjectsIter`), but it looks each base up when its delta comes: from
//! storage, a round trip for each.

use std::cell::RefCell;
use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::AtomicBool;

use gix::ObjectId;
use gix::hash::Kind as Hash;
use gix_pack::data::input::{BytesToEntriesIter, Entry, EntryDataMode, Mode};

use super::{RemoveOnDrop, Res, flight, unique_id};

/// Most bytes the bases may add. A small bundle can lean on many large objects, and each is added whole.
const ADDED_MOST: u64 = 4 << 30;

/// Takes one base: its id and what it is.
pub(crate) type Add<'a> = dyn FnMut(ObjectId, &gix::objs::Data<'_>) -> Res<()> + 'a;

/// Reads the objects of a list that the repository has, and gives each to `Add`. One it doesn't have
/// is left out: the pack may hold it itself.
pub(crate) type Bases<'a> = dyn FnMut(&[ObjectId], &mut Add<'_>) -> Res<()> + 'a;

/// Index a pack into `pack_dir` as `index_in` does, with the bases it leans on added → what was
/// written, and the ids of those bases.
pub(crate) fn index(pack_dir: &Path, reader: &mut dyn BufRead, bases: &mut Bases<'_>) -> Res<(gix_pack::bundle::write::Outcome, HashSet<ObjectId>)> {
    index_within(pack_dir, reader, bases, ADDED_MOST)
}

fn index_within(pack_dir: &Path, reader: &mut dyn BufRead, bases: &mut Bases<'_>, most: u64) -> Res<(gix_pack::bundle::write::Outcome, HashSet<ObjectId>)> {
    std::fs::create_dir_all(pack_dir)?;
    let tmp = |ext: &str| RemoveOnDrop(pack_dir.join(format!("tmp-thin-{}.{ext}", unique_id())));
    let (tmp_pack, tmp_idx) = (tmp("pack"), tmp("idx"));
    let file = std::fs::File::options().read(true).write(true).create_new(true).open(&tmp_pack.0)?;
    let out = Rc::new(RefCell::new(BufWriter::with_capacity(1 << 20, file)));
    let inner = BytesToEntriesIter::new_from_header(Tee { reader, out: out.clone(), failed: None }, Mode::Verify, EntryDataMode::Crc32, Hash::Sha1)?;
    let version = inner.version();
    let mut entries = Completed { inner, out: out.clone(), wanted: HashSet::new(), bases, most, rest: VecDeque::new(), added: HashSet::new(), failed: None };
    let mut idx = BufWriter::new(std::fs::File::create_new(&tmp_idx.0)?);
    let written = gix_pack::index::write_data_iter_to_stream(
        gix_pack::index::Version::default(),
        || {
            let mut out = out.borrow_mut();
            out.flush()?;
            // SAFETY: the file is this call's own, under a name of its own, and nothing writes it from here on.
            Ok((slice, unsafe { memmap2::Mmap::map(out.get_ref())? }))
        },
        &mut entries,
        Some(flight::threads()),
        &mut gix::progress::Discard,
        &mut idx,
        &AtomicBool::new(false),
        Hash::Sha1,
        None,
        version,
    );
    // Ours says what went wrong, with its type; what gix makes of it is only words.
    if let Some(e) = entries.failed.take() {
        return Err(e);
    }
    let index = written?;
    idx.flush()?;
    let to = |ext: &str| pack_dir.join(format!("pack-{}.{ext}", index.data_hash));
    let (data_path, index_path) = (to("pack"), to("idx"));
    // The data first, as everywhere: no reader sees an index without it.
    std::fs::rename(&tmp_pack.0, &data_path)?;
    std::fs::rename(&tmp_idx.0, &index_path)?;
    let outcome = gix_pack::bundle::write::Outcome { index, pack_version: version, object_hash: Hash::Sha1, index_path: Some(index_path), data_path: Some(data_path), keep_path: None };
    Ok((outcome, entries.added))
}

fn slice(range: gix_pack::data::EntryRange, map: &memmap2::Mmap) -> Option<&[u8]> {
    map.get(usize::try_from(range.start).ok()?..usize::try_from(range.end).ok()?)
}

/// A reader whose bytes go to `out` as they're consumed: exactly the pack's, whatever follows it.
struct Tee<'a> {
    reader: &'a mut dyn BufRead,
    out: Rc<RefCell<BufWriter<std::fs::File>>>,
    /// A write that failed where nothing can say so: the next read does.
    failed: Option<std::io::Error>,
}

impl Read for Tee<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = {
            let mut from = self.fill_buf()?;
            from.read(buf)?
        };
        self.consume(n);
        Ok(n)
    }
}

impl BufRead for Tee<'_> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        match self.failed.take() {
            Some(e) => Err(e),
            None => self.reader.fill_buf(),
        }
    }

    fn consume(&mut self, n: usize) {
        // What's consumed is in the buffer still, so this reads nothing.
        let wrote = self.reader.fill_buf().and_then(|b| self.out.borrow_mut().write_all(&b[..n]));
        if let Err(e) = wrote {
            self.failed.get_or_insert(e);
        }
        self.reader.consume(n);
    }
}

/// A pack's entries, then the bases they lean on.
struct Completed<'a, 'b, R> {
    inner: BytesToEntriesIter<R>,
    out: Rc<RefCell<BufWriter<std::fs::File>>>,
    /// The bases named by id. git names one so where the pack doesn't hold it, or holds it later.
    wanted: HashSet<ObjectId>,
    bases: &'a mut Bases<'b>,
    most: u64,
    /// The bases' own entries, once they're written.
    rest: VecDeque<Entry>,
    added: HashSet<ObjectId>,
    failed: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl<R: BufRead> Iterator for Completed<'_, '_, R> {
    type Item = gix::Result<Entry>;

    fn next(&mut self) -> Option<Self::Item> {
        if let Some(e) = self.rest.pop_front() {
            return Some(Ok(e));
        }
        let entry = match self.inner.next()? {
            Ok(e) => e,
            Err(e) => return Some(Err(e)),
        };
        if let gix_pack::data::entry::Header::RefDelta { base_id } = entry.header {
            self.wanted.insert(base_id);
        }
        // Only the last has one.
        if entry.trailer.is_none() || self.wanted.is_empty() {
            return Some(Ok(entry));
        }
        Some(self.complete(entry).map_err(|e| {
            let said = gix::error::Message::from(e.to_string());
            self.failed = Some(e);
            said.into()
        }))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let n = self.inner.size_hint().0 + self.rest.len();
        (n, None)
    }
}

impl<R: BufRead> Completed<'_, '_, R> {
    /// The pack is whole in its file and `last` is its last entry: write the bases after it, and the
    /// count and checksum that go with them. → `last`, with the pack's checksum if nothing follows it.
    fn complete(&mut self, mut last: Entry) -> Res<Entry> {
        let mut wanted: Vec<ObjectId> = self.wanted.iter().copied().collect();
        wanted.sort_unstable();
        let end = last.pack_offset + last.bytes_in_pack();
        let mut out = self.out.borrow_mut();
        out.seek(SeekFrom::Start(end))?;
        let level = gix_pack::bundle::write::Options::default().compression;
        let (mut at, most) = (end, self.most);
        let (rest, added) = (&mut self.rest, &mut self.added);
        (self.bases)(&wanted, &mut |id, data| {
            if !added.insert(id) {
                return Ok(());
            }
            let mut entry = Entry::from_data_obj(data, at, level)?;
            // Written, not kept: only where it is and what it is go on to the index.
            let compressed = entry.compressed.take().unwrap_or_default();
            entry.header.write_to(entry.decompressed_size, &mut *out)?;
            out.write_all(&compressed)?;
            at += entry.bytes_in_pack();
            rest.push_back(entry);
            if at - end > most {
                return Err(LeansBadly::OnTooMuch.into());
            }
            Ok(())
        })?;
        let Some(base) = rest.back_mut() else {
            // Every base is in the pack itself, whose checksum is still where it was.
            out.seek(SeekFrom::End(0))?;
            return Ok(last);
        };
        base.trailer = Some(finish(&mut out, at, added.len())?);
        last.trailer = None;
        Ok(last)
    }
}

/// End the pack in `out` at `end`, with `more` objects counted beside those its header says → its checksum.
fn finish(out: &mut BufWriter<std::fs::File>, end: u64, more: usize) -> Res<ObjectId> {
    out.flush()?;
    let file = out.get_mut();
    let mut count = [0; 4];
    file.seek(SeekFrom::Start(8))?;
    file.read_exact(&mut count)?;
    let count = u32::from_be_bytes(count).checked_add(u32::try_from(more)?).ok_or("more objects than a pack can hold")?;
    file.seek(SeekFrom::Start(8))?;
    file.write_all(&count.to_be_bytes())?;
    file.set_len(end)?;
    file.seek(SeekFrom::Start(0))?;
    let (mut hash, mut buf) = (gix::hash::hasher(Hash::Sha1), vec![0; 1 << 20]);
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    let id = hash.try_finalize()?;
    file.write_all(id.as_slice())?;
    Ok(id)
}

/// A bundle that can't be completed, in words for whoever sent it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LeansBadly {
    /// Its bases would add more than `ADDED_MOST`.
    OnTooMuch,
    /// One is something the repository let go of (main.rs `listed_objects`).
    OnGone,
}

impl std::fmt::Display for LeansBadly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let why = match self {
            LeansBadly::OnTooMuch => "this bundle leans on too much of the history that's already here",
            LeansBadly::OnGone => "this bundle leans on history that's no longer part of this repository",
        };
        // With a bitmap, git reuses the deltas it has stored whatever its window (2.50).
        write!(f, "{why}. Make it again so that it doesn't: git -c pack.window=0 -c pack.useBitmaps=false bundle create <file> <branch> ^<commit>")
    }
}

impl std::error::Error for LeansBadly {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ref_delta_tests::git;

    /// A file that grows a little with each commit, and the ids of the commits.
    fn history(src: &Path, commits: usize) -> Vec<String> {
        std::fs::create_dir_all(src).unwrap();
        git(src, &["init", "-q", "--bare"], "");
        let mut text: String = (0..400).map(|n| format!("line {n}: {}\n", crate::unique_id())).collect();
        let mut tips: Vec<String> = Vec::new();
        for i in 0..commits {
            text.push_str(&format!("version {i}\n"));
            let blob = git(src, &["hash-object", "-w", "--stdin"], &text);
            let tree = git(src, &["mktree"], &format!("100644 blob {blob}\tgrowing.txt\n"));
            let parent: Vec<&str> = tips.last().map(|t| vec!["-p", t.as_str()]).unwrap_or_default();
            tips.push(git(src, &[&["commit-tree", &tree, "-m", "v"][..], &parent[..]].concat(), ""));
        }
        tips
    }

    /// The thin pack of `tip` past `from`, as a bundle has it.
    fn thin(src: &Path, tip: &str, from: &str, flags: &[&str]) -> Vec<u8> {
        use std::process::{Command, Stdio};
        let mut c = Command::new("git").arg("-C").arg(src).args(["pack-objects", "--thin", "--revs", "-q", "--stdout"]).args(flags).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        c.stdin.take().unwrap().write_all(format!("{tip}\n^{from}\n").as_bytes()).unwrap();
        let out = c.wait_with_output().unwrap();
        assert!(out.status.success());
        out.stdout
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("thin-{name}-{}", unique_id()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// Every base the pack leans on is added once, and what's written is a pack git itself accepts.
    #[test]
    fn a_thin_pack_is_completed_from_what_the_repository_has() {
        let root = scratch("complete");
        let src = root.join("src");
        let tips = history(&src, 12);
        let db = gix::odb::at(src.join("objects"), Hash::Sha1).unwrap();
        // As a bundle has it, and with every base named by id, those in the pack too.
        for (name, flags) in [("ofs", &["--delta-base-offset"][..]), ("ref", &[][..])] {
            let pack = thin(&src, &tips[11], &tips[5], flags);
            let sent = u32::from_be_bytes(pack[8..12].try_into().unwrap());
            let dir = root.join(name).join("pack");
            let held: HashSet<String> = git(&src, &["rev-list", "--objects", "--no-object-names", &tips[5]], "").lines().map(str::to_owned).collect();
            let mut asked = 0;
            let mut bases = |ids: &[ObjectId], add: &mut Add<'_>| -> Res<()> {
                asked += 1;
                let mut buf = Vec::new();
                for id in ids.iter().filter(|id| held.contains(&id.to_string())) {
                    add(*id, &gix::objs::Find::try_find(&db, id, &mut buf)?.expect("held"))?;
                }
                Ok(())
            };
            // What follows the pack in its reader isn't part of it.
            let (o, added) = index(&dir, &mut &[&pack[..], b"after"].concat()[..], &mut bases).unwrap();
            assert_eq!(asked, 1, "{name}: read together");
            assert!(!added.is_empty(), "{name}: the pack is thin");
            assert_eq!(o.index.num_objects as usize, sent as usize + added.len());
            let (data, idx) = (o.data_path.unwrap(), o.index_path.unwrap());
            let theirs = root.join(format!("{name}.idx"));
            // In a repository with nothing in it: git finds every base in the pack.
            let empty = root.join(format!("{name}-empty"));
            std::fs::create_dir_all(&empty).unwrap();
            git(&empty, &["init", "-q", "--bare"], "");
            git(&empty, &["index-pack", "-o", theirs.to_str().unwrap(), data.to_str().unwrap()], "");
            assert!(std::fs::read(&idx).unwrap() == std::fs::read(&theirs).unwrap(), "{name}: the index differs from git's");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "{name}: no temporary files left");
        }
        std::fs::remove_dir_all(root).ok();
    }

    /// A pack that leans on nothing is stored as it came. One whose base isn't here fails, and so does one whose
    /// bases are too much, in words that say what to do.
    #[test]
    fn what_isnt_completed_is_as_it_was_or_refused() {
        let root = scratch("refused");
        let src = root.join("src");
        let tips = history(&src, 12);
        let whole = thin(&src, &tips[11], &tips[5], &["--window=0"]);
        let (o, added) = index(&root.join("whole"), &mut &whole[..], &mut |_, _| panic!("nothing to ask for")).unwrap();
        assert!(added.is_empty() && std::fs::read(o.data_path.unwrap()).unwrap() == whole);

        let pack = thin(&src, &tips[11], &tips[5], &["--delta-base-offset"]);
        assert!(index(&root.join("missing"), &mut &pack[..], &mut |_, _| Ok(())).is_err());
        let db = gix::odb::at(src.join("objects"), Hash::Sha1).unwrap();
        let mut all = |ids: &[ObjectId], add: &mut Add<'_>| -> Res<()> {
            let mut buf = Vec::new();
            for id in ids {
                add(*id, &gix::objs::Find::try_find(&db, id, &mut buf)?.expect("held"))?;
            }
            Ok(())
        };
        let e = index_within(&root.join("much"), &mut &pack[..], &mut all, 100).err().expect("refused");
        assert_eq!(e.downcast_ref::<LeansBadly>(), Some(&LeansBadly::OnTooMuch), "{e}");
        for dir in ["missing", "much"] {
            assert_eq!(std::fs::read_dir(root.join(dir)).unwrap().count(), 0, "{dir}: nothing left");
        }
        std::fs::remove_dir_all(root).ok();
    }
}
