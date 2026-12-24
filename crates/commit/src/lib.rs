//! A commit githost makes on a caller's behalf, as git objects: file edits on a parent commit
//! become the new blobs, the trees on their paths and the commit, in one undeltified pack v2
//! (`commit.rs`).
//!
//! No I/O: the Repo DO gives the entries of the directories on the edited paths (its tree mirror,
//! or the engine's answer) and gets back the objects and the mirror's changes. Nothing is read
//! from history, so the work grows with the edit, never with the repository. It runs as wasm in
//! the Repo DO (C ABI below, no imports, like crates/wire).

pub mod commit;

use std::collections::BTreeMap;

use gix_hash::ObjectId;
use gix_object::{WriteTo, tree};
use serde::Deserialize;

pub(crate) const HASH: gix_hash::Kind = gix_hash::Kind::Sha1;

#[derive(Deserialize, Clone)]
pub struct Sig {
    pub name: String,
    pub email: String,
    /// Seconds since the epoch.
    pub time: i64,
    #[serde(default)]
    pub offset: i32,
}

/// One tree entry: `(name, mode, hex oid)`. Mode as git writes it in octal, e.g. 0o100644.
pub type Row = (String, u32, String);

pub(crate) fn err(m: impl std::fmt::Display) -> String {
    m.to_string()
}

pub(crate) fn hex(s: &str) -> Result<ObjectId, String> {
    ObjectId::from_hex(s.as_bytes()).map_err(err)
}

pub(crate) fn sig(s: &Sig) -> gix_actor::Signature {
    gix_actor::Signature { name: s.name.as_str().into(), email: s.email.as_str().into(), time: gix_date::Time::new(s.time, s.offset) }
}

pub(crate) fn parent_of(dir: &str) -> Option<(&str, &str)> {
    if dir.is_empty() {
        return None;
    }
    Some(match dir.rfind('/') {
        Some(i) => (&dir[..i], &dir[i + 1..]),
        None => ("", dir),
    })
}

/// git's tree order: names compared bytewise, a tree's name as if it ended in '/'.
fn tree_key_cmp(a: &[u8], a_tree: bool, b: &[u8], b_tree: bool) -> std::cmp::Ordering {
    let n = a.len().min(b.len());
    match a[..n].cmp(&b[..n]) {
        std::cmp::Ordering::Equal => {
            let ca = a.get(n).copied().or(if a_tree { Some(b'/') } else { None });
            let cb = b.get(n).copied().or(if b_tree { Some(b'/') } else { None });
            ca.cmp(&cb)
        }
        o => o,
    }
}

/// A tree's bytes with `changes` (name → mode and oid) merged in: replaced where the name exists,
/// inserted in order otherwise, removed where the mode is 0 (an error if the name isn't there).
/// One pass over the old bytes.
pub fn splice_tree(old: &[u8], changes: &BTreeMap<String, (u32, ObjectId)>) -> Result<Vec<u8>, String> {
    let mut ch: Vec<(&[u8], u32, ObjectId)> = changes.iter().map(|(n, (m, o))| (n.as_bytes(), *m, *o)).collect();
    ch.sort_by(|a, b| tree_key_cmp(a.0, a.1 == 0o40000, b.0, b.1 == 0o40000));
    let mut out = Vec::with_capacity(old.len() + ch.len() * 64);
    let emit = |out: &mut Vec<u8>, name: &[u8], mode: u32, oid: &ObjectId| {
        out.extend_from_slice(format!("{mode:o} ").as_bytes());
        out.extend_from_slice(name);
        out.push(0);
        out.extend_from_slice(oid.as_bytes());
    };
    let mut c = 0;
    let mut at = 0;
    while at < old.len() {
        let sp = old[at..].iter().position(|&b| b == b' ').ok_or("bad tree")? + at;
        let nul = old[sp..].iter().position(|&b| b == 0).ok_or("bad tree")? + sp;
        let end = nul + 1 + 20;
        if end > old.len() {
            return Err("bad tree".into());
        }
        let name = &old[sp + 1..nul];
        let is_tree = &old[at..sp] == b"40000";
        while c < ch.len() && tree_key_cmp(ch[c].0, ch[c].1 == 0o40000, name, is_tree) == std::cmp::Ordering::Less && ch[c].0 != name {
            if ch[c].1 == 0 {
                return Err(format!("no entry {:?} to remove", String::from_utf8_lossy(ch[c].0)));
            }
            emit(&mut out, ch[c].0, ch[c].1, &ch[c].2);
            c += 1;
        }
        if c < ch.len() && ch[c].0 == name {
            if ch[c].1 != 0 {
                emit(&mut out, ch[c].0, ch[c].1, &ch[c].2);
            }
            c += 1;
        } else {
            out.extend_from_slice(&old[at..end]);
        }
        at = end;
    }
    for x in &ch[c..] {
        if x.1 == 0 {
            return Err(format!("no entry {:?} to remove", String::from_utf8_lossy(x.0)));
        }
        emit(&mut out, x.0, x.1, &x.2);
    }
    Ok(out)
}

/// One object of a commit, with its id.
pub struct Obj {
    pub kind: gix_object::Kind,
    pub data: Vec<u8>,
    pub id: ObjectId,
}

/// A tree's canonical bytes from its entries (sorted here, in git's order).
/// A name is any bytes but a NUL and a slash.
pub fn encode_tree<N: Into<gix_object::bstr::BString>>(entries: impl Iterator<Item = (N, u32, ObjectId)>) -> Result<Vec<u8>, String> {
    let mut t = gix_object::Tree::empty();
    for (name, mode, oid) in entries {
        let mode = tree::EntryMode::try_from(mode).map_err(|m| format!("bad mode {m:o}"))?;
        t.entries.push(tree::Entry { mode, filename: name.into(), oid });
    }
    t.entries.sort();
    let mut data = Vec::with_capacity(t.entries.len() * 64);
    t.write_to(&mut data).map_err(err)?;
    Ok(data)
}

/// How hard objects are compressed: zlib's level 2. Level 1 can't store what doesn't compress as it is, so a photo or a
/// ZIP grew by up to 5.5%, and it leaves text and code about a third larger than this does. Level 3 saves 2 or 3 points
/// more of text's size. As WebAssembly, by processor time, each with the same memory:
///
/// | | level 1 | level 2 | level 3 |
/// | --- | --- | --- | --- |
/// | 1 MB of Markdown | 37.5%, 6.4 ms | 27.9%, 8.5 ms | 26.1%, 9.9 ms |
/// | 20 MB of source | 36.3%, 132 ms | 27.8%, 177 ms | 25.3%, 205 ms |
/// | 20 MB of random bytes | 105.5%, 294 ms | 100.03%, 499 ms | 100.03%, 557 ms |
fn level() -> Result<gix_zlib::Compression, String> {
    gix_zlib::Compression::new(2).ok_or_else(|| "no such compression level".into())
}

/// One pack v2 of whole objects, written by gix-pack's entry writer (no deltas: a commit's
/// objects are few and small, and a pack served from R2 must stand alone), and its version 2
/// index: stored beside the pack, so no reader has to index it. → (pack, index).
pub fn pack(objects: &[Obj]) -> Result<(Vec<u8>, Vec<u8>), String> {
    use gix_pack::data::output;
    let mut entries = Vec::with_capacity(objects.len());
    for o in objects {
        let count = output::Count::from_data(o.id, None);
        let obj = gix_object::Data::new(&o.data, o.kind, HASH);
        entries.push(output::Entry::from_data(&count, &obj, level()?).map_err(err)?);
    }
    let n = u32::try_from(entries.len()).map_err(err)?;
    let mut out = Vec::with_capacity(objects.iter().map(|o| o.data.len()).sum::<usize>() / 2 + 64);
    // One entry a step, so each step's bytes are one entry's (the first's after the 12-byte header,
    // the last step's the trailer): where each starts, for the index.
    let mut steps = Vec::with_capacity(objects.len() + 1);
    {
        let mut w = output::bytes::FromEntriesIter::new(entries.into_iter().map(|e| Ok(vec![e])), &mut out, n, gix_pack::data::Version::V2, HASH);
        for r in &mut w {
            steps.push(r.map_err(err)?);
        }
    }
    let mut indexed = Vec::with_capacity(objects.len());
    let mut at = 12u64;
    for (i, o) in objects.iter().enumerate() {
        let step = steps.get(i).copied().ok_or("a pack step short")?;
        let len = if i == 0 { step.checked_sub(12).ok_or("a pack step short")? } else { step };
        let (start, end) = (usize::try_from(at).map_err(err)?, usize::try_from(at + len).map_err(err)?);
        let bytes = out.get(start..end).ok_or("a pack entry past the pack")?;
        indexed.push((o.id, crc32fast::hash(bytes), at));
        at += len;
    }
    let checksum = ObjectId::from_bytes_or_panic(out.get(out.len().checked_sub(20).ok_or("a pack without its checksum")?..).ok_or("a pack without its checksum")?);
    let index = index(&mut indexed, &checksum)?;
    Ok((out, index))
}

/// One object as a pack holds it, whole: its header, then its bytes compressed.
pub fn pack_entry(kind: gix_object::Kind, data: &[u8]) -> Result<Vec<u8>, String> {
    use gix_pack::data::{entry::Header, output};
    let count = output::Count::from_data(HASH.null(), None);
    let e = output::Entry::from_data(&count, &gix_object::Data::new(data, kind, HASH), level()?).map_err(err)?;
    let header = match kind {
        gix_object::Kind::Commit => Header::Commit,
        gix_object::Kind::Tree => Header::Tree,
        gix_object::Kind::Blob => Header::Blob,
        gix_object::Kind::Tag => Header::Tag,
    };
    let mut out = Vec::with_capacity(e.compressed_data.len() + 16);
    header.write_to(data.len() as u64, &mut out).map_err(err)?;
    out.extend_from_slice(&e.compressed_data);
    Ok(out)
}

/// A pack written as its entries come ([`pack_entry`]), `n` of them: for one that isn't held in memory whole.
pub struct PackWriter<W> {
    out: W,
    sha: gix_hash::Hasher,
    left: u32,
}

impl<W: std::io::Write> PackWriter<W> {
    pub fn new(mut out: W, n: u32) -> Result<Self, String> {
        let mut head = b"PACK\0\0\0\x02".to_vec();
        head.extend_from_slice(&n.to_be_bytes());
        out.write_all(&head).map_err(err)?;
        let mut sha = gix_hash::hasher(HASH);
        sha.update(&head);
        Ok(PackWriter { out, sha, left: n })
    }

    /// The next entries, `n` of them.
    pub fn add(&mut self, entries: &[u8], n: u32) -> Result<(), String> {
        self.left = self.left.checked_sub(n).ok_or("more pack entries than it says")?;
        self.sha.update(entries);
        self.out.write_all(entries).map_err(err)
    }

    pub fn finish(mut self) -> Result<W, String> {
        if self.left != 0 {
            return Err(format!("a pack {} entries short", self.left));
        }
        let id = self.sha.try_finalize().map_err(err)?;
        self.out.write_all(id.as_slice()).map_err(err)?;
        Ok(self.out)
    }
}

/// A version 2 pack index of `entries` `(id, crc32, offset)` (git's gitformat-pack): the fan-out of
/// first bytes, the sorted ids, their CRC32s, their offsets (past 2^31 through the table of 64-bit
/// ones), then the pack's checksum and the index's own: the bytes `git index-pack` writes (the
/// engine's write_idx, crates/engine/src/main.rs).
fn index(entries: &mut [(ObjectId, u32, u64)], pack: &ObjectId) -> Result<Vec<u8>, String> {
    entries.sort_unstable_by_key(|e| e.0);
    let mut out = Vec::with_capacity(8 + 1024 + entries.len() * 28 + 40);
    out.extend_from_slice(b"\xfftOc");
    out.extend_from_slice(&2u32.to_be_bytes());
    let mut fanout = [0u32; 256];
    for e in entries.iter() {
        fanout[usize::from(e.0.first_byte())] += 1;
    }
    let mut total = 0u32;
    for n in fanout {
        total += n;
        out.extend_from_slice(&total.to_be_bytes());
    }
    for e in entries.iter() {
        out.extend_from_slice(e.0.as_slice());
    }
    for e in entries.iter() {
        out.extend_from_slice(&e.1.to_be_bytes());
    }
    let mut large = Vec::new();
    for e in entries.iter() {
        let small = match u32::try_from(e.2) {
            Ok(o) if o < 1 << 31 => o,
            _ => {
                large.push(e.2);
                u32::try_from(large.len() - 1).map_err(err)? | 1 << 31
            }
        };
        out.extend_from_slice(&small.to_be_bytes());
    }
    for o in large {
        out.extend_from_slice(&o.to_be_bytes());
    }
    out.extend_from_slice(pack.as_slice());
    let mut sha = gix_hash::hasher(HASH);
    sha.update(&out);
    let own = sha.try_finalize().map_err(err)?;
    out.extend_from_slice(own.as_slice());
    Ok(out)
}

/// A tree's bytes from rows: in = JSON `[[name, mode, oid]]`, out = the bytes (or empty on error).
pub fn encode_rows(buf: &[u8]) -> Vec<u8> {
    let rows: Vec<Row> = match serde_json::from_slice(buf) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let mut parsed = Vec::with_capacity(rows.len());
    for (n, m, o) in &rows {
        match hex(o) {
            Ok(id) => parsed.push((n.as_str(), *m, id)),
            Err(_) => return Vec::new(),
        }
    }
    encode_tree(parsed.into_iter()).unwrap_or_default()
}

#[cfg(target_arch = "wasm32")]
mod abi {
    //! `cg_alloc` a buffer, write the input, call, read the result at `ptr = ret >> 32`,
    //! `len = ret & 0xffffffff`, then `cg_free` it.

    #[unsafe(no_mangle)]
    pub extern "C" fn cg_alloc(len: usize) -> *mut u8 {
        let mut v = Vec::<u8>::with_capacity(len.max(1));
        let p = v.as_mut_ptr();
        std::mem::forget(v);
        p
    }

    /// # Safety
    /// `ptr`/`cap` must come from `cg_alloc` or a returned result.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn cg_free(ptr: *mut u8, cap: usize) {
        unsafe { drop(Vec::from_raw_parts(ptr, 0, cap.max(1))) }
    }

    /// # Safety
    /// `ptr`/`len` must be a buffer from `cg_alloc` holding commit::run's input.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn cg_commit(ptr: *const u8, len: usize) -> u64 {
        ret(super::commit::run(unsafe { std::slice::from_raw_parts(ptr, len) }))
    }

    /// # Safety
    /// `ptr`/`len` must be a buffer from `cg_alloc` holding JSON rows.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn cg_encode(ptr: *const u8, len: usize) -> u64 {
        ret(super::encode_rows(unsafe { std::slice::from_raw_parts(ptr, len) }))
    }

    fn ret(mut v: Vec<u8>) -> u64 {
        v.shrink_to_fit();
        let (p, l) = (v.as_mut_ptr() as u64, v.len() as u64);
        std::mem::forget(v);
        (p << 32) | l
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same pack, whether it's made whole or written as its entries come.
    #[test]
    fn a_pack_written_in_steps_is_the_same_pack() {
        let objects: Vec<Obj> = [(gix_object::Kind::Blob, vec![7u8; 70_000]), (gix_object::Kind::Tree, Vec::new()), (gix_object::Kind::Blob, b"x".to_vec())]
            .into_iter()
            .map(|(kind, data)| Obj { id: gix_object::compute_hash(HASH, kind, &data).unwrap(), kind, data })
            .collect();
        let mut w = PackWriter::new(Vec::new(), 3).unwrap();
        for o in &objects {
            w.add(&pack_entry(o.kind, &o.data).unwrap(), 1).unwrap();
        }
        assert_eq!(w.finish().unwrap(), pack(&objects).unwrap().0);
        assert!(PackWriter::new(Vec::new(), 1).unwrap().finish().is_err());
    }

    /// Bytes that don't compress, as a photo's, take no more room than they are, but for a few bytes a block.
    #[test]
    fn what_does_not_compress_is_stored_as_it_is() {
        let mut x = 0x2545_f491_4f6c_dd1d_u64;
        let noise: Vec<u8> = std::iter::repeat_with(|| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x.to_le_bytes()
        })
        .take(300 * 1024 / 8)
        .flatten()
        .collect();
        let entry = pack_entry(gix_object::Kind::Blob, &noise).unwrap();
        assert!(entry.len() < noise.len() + noise.len() / 1000, "{} bytes for {}", entry.len(), noise.len());
    }

    /// Splicing a tree's bytes gives exactly what encoding its full entry list gives, for inserts at
    /// the front, middle and end, a replacement, and a tree/blob name pair that sorts by git's rule.
    #[test]
    fn splice_equals_encode() {
        let id = |s: &str| gix_object::compute_hash(HASH, gix_object::Kind::Blob, s.as_bytes()).unwrap();
        let mut full: BTreeMap<String, (u32, ObjectId)> = BTreeMap::new();
        for i in (10..200).step_by(3) {
            full.insert(format!("item-{i}"), (if i % 2 == 0 { 0o40000 } else { 0o100644 }, id(&i.to_string())));
        }
        full.insert("a.b".into(), (0o100644, id("ab")));
        full.insert("a".into(), (0o40000, id("a")));
        let old = encode_tree(full.iter().map(|(n, (m, o))| (n.as_str(), *m, *o))).unwrap();
        let mut changes = BTreeMap::new();
        changes.insert("0first".to_string(), (0o100644, id("x")));
        changes.insert("item-100".to_string(), (0o100644, id("y")));
        changes.insert("item-13".to_string(), (0o100644, id("replaced")));
        changes.insert("a-".to_string(), (0o40000, id("z")));
        changes.insert("zzz".to_string(), (0o100644, id("w")));
        let spliced = splice_tree(&old, &changes).unwrap();
        for (k, v) in &changes {
            full.insert(k.clone(), *v);
        }
        let want = encode_tree(full.iter().map(|(n, (m, o))| (n.as_str(), *m, *o))).unwrap();
        assert_eq!(spliced, want);
    }
}
