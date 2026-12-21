//! What a read by id may be given.
//!
//! A repository's packs can hold objects nothing in the repository reaches: a refused push's, a commit a kept tip
//! held until it was let go. Read by its id (a fetch's want, the git database API, a commit or blob
//! page), such an object is answered as one that was never pushed. What may be read, by id:
//! - what the last scan found reachable from every root, kept as a sorted file of 20-byte ids (the
//!   scan's `reach`, stored in R2 beside the packs), looked up by binary search: about 23 reads of a
//!   memory-mapped file for 8M objects, whatever the repository's history;
//! - what a pack listed since that scan holds, when the Repo DO counts the pack (`fresh`): a push
//!   that landed since, never one that left a ref refused (stray) and never a merge of what the
//!   scan judged with what it didn't.
//!
//! The set is read against the SHA-256 its scan computed. One that differs twice, or is gone, says nothing,
//! held or not (`SetChanged`): an id it alone could vouch for is neither given nor said to be absent, and the
//! caller hears to try again (503) while the Repo DO has a new set made.
//!
//! The Repo DO leaves out of `ids` what a ref, a kept tip or a pull request is at: those are read
//! by id whatever this says. Nothing here walks history.

use std::path::{Path, PathBuf};

use gix::ObjectId;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Write};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::checked::hex;
use crate::{Cfg, Res, View, internal_get, upload};

/// What a read by id is checked against: the Repo DO's, in a code call's params or a fetch's head.
#[derive(serde::Deserialize, Default, Clone, Debug)]
pub(crate) struct Readable {
    /// The last scan's reachable set, an R2 key under the repository's prefix; none before the
    /// first, when every pack in `fresh` is all there is to go by.
    #[serde(default)]
    pub(crate) reach: Option<String>,
    /// The SHA-256 (hex) its scan computed; none for a set stored before scans said.
    #[serde(default, rename = "reachSha256")]
    pub(crate) reach_sha256: Option<String>,
    /// Listed packs whose every object may be read: those listed since the scan that aren't stray.
    #[serde(default)]
    pub(crate) fresh: Vec<String>,
    /// The ids the caller named that the Repo DO couldn't vouch for itself.
    #[serde(default)]
    pub(crate) ids: Vec<String>,
}

impl Readable {
    /// The `readable` of a code call's params, if it has one.
    pub(crate) fn of(o: &serde_json::Value) -> Res<Option<Readable>> {
        match o.get("readable") {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(v) => Ok(Some(
                serde_json::from_value(v.clone()).map_err(|e| format!("readable: {e}"))?,
            )),
        }
    }
}

impl Readable {
    /// What an id was refused by, for the log: the listed pack that holds it, if one does, whether
    /// that pack was to vouch for it, and what was asked.
    pub(crate) fn says(&self, holder: Option<&str>) -> String {
        let held = match holder {
            None => "and no listed pack holds it".to_owned(),
            Some(k) if self.fresh.iter().any(|f| f == k) => {
                format!("though {k} holds it, listed since the set")
            }
            Some(k) => format!("though {k} holds it, which can't vouch for it"),
        };
        format!(
            "{held} (reachable set {}, {} packs listed since)",
            self.reach.as_deref().unwrap_or("none"),
            self.fresh.len()
        )
    }
}

/// The reachable set under this key isn't what its scan stored, or isn't there, read twice: nothing is
/// judged by it.
#[derive(Debug, Clone)]
pub(crate) struct SetChanged(String);

/// The answer header that names it, which EngineDomain passes on (engine.ts REACH_CHANGED).
pub(crate) const REACH_CHANGED: &str = "x-githost-reach-changed";

impl SetChanged {
    /// The header, on whatever answer says so.
    pub(crate) fn header(&self) -> tiny_http::Header {
        tiny_http::Header::from_bytes(REACH_CHANGED, self.0.as_bytes())
            .expect("a checked key is a header value")
    }
}

impl std::fmt::Display for SetChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("githost is working out again which commits this repository reaches; try again in a few minutes")
    }
}

impl std::error::Error for SetChanged {}

/// The check, ready: the reachable set mapped, and the fresh packs' indices.
pub(crate) struct Judge {
    reach: Option<Set>,
    fresh: Vec<gix_pack::index::File>,
}

impl Judge {
    /// `r`'s set and packs, under `view`. A pack `fresh` names that the view doesn't hold is passed over.
    pub(crate) fn of(cfg: &Cfg, repo: &str, view: &View, r: &Readable) -> Res<Judge> {
        let mut fresh = Vec::new();
        for k in &r.fresh {
            // Not in the view: listed after the call's packs were, rewritten since the list was read,
            // or a hidden pack it left out. Nothing is read from it here, so it vouches for nothing.
            fresh.extend(view.index(k)?);
        }
        Ok(Judge {
            reach: reach(cfg, repo, r)?,
            fresh,
        })
    }

    /// `r`'s set and packs, among `packs` (ranged.rs `open`, which opened every pack `fresh` names
    /// that's still listed).
    pub(crate) fn of_packs(
        cfg: &Cfg,
        repo: &str,
        packs: &[crate::ranged::Pack],
        r: &Readable,
    ) -> Res<Judge> {
        let mut fresh = Vec::new();
        for k in &r.fresh {
            // Rewritten since the list was read: its output is listed in its place.
            let Some(p) = packs.iter().find(|p| p.key() == k.as_str()) else {
                continue;
            };
            fresh.push(gix_pack::index::File::at(
                p.idx.path(),
                gix::hash::Kind::Sha1,
            )?);
        }
        Ok(Judge {
            reach: reach(cfg, repo, r)?,
            fresh,
        })
    }

    /// May `id` be read by its id? SetChanged when only the set could say, and it changed.
    pub(crate) fn holds(&self, id: &gix::oid) -> Result<bool, SetChanged> {
        if self.fresh.iter().any(|i| i.lookup(id).is_some()) {
            return Ok(true);
        }
        match &self.reach {
            None => Ok(false),
            Some(s) => Ok(in_sorted(s.bytes()?, id.as_bytes())),
        }
    }

    /// The first of `ids` that may not be read, if any; an id that doesn't parse is one.
    pub(crate) fn refused<'a>(&self, ids: &'a [String]) -> Result<Option<&'a str>, SetChanged> {
        for s in ids {
            let Ok(id) = ObjectId::from_hex(s.as_bytes()) else {
                return Ok(Some(s));
            };
            if !self.holds(&id)? {
                return Ok(Some(s));
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
impl Judge {
    /// A check by a reachable set of `ids` alone, stored at `at` (make.rs's tests).
    pub(crate) fn of_reach(ids: &[ObjectId], at: &Path) -> Judge {
        let mut sorted: Vec<&[u8]> = ids.iter().map(|i| i.as_bytes()).collect();
        sorted.sort_unstable();
        std::fs::write(at, sorted.concat()).unwrap();
        let file = std::fs::File::open(at).unwrap();
        // SAFETY: written whole above and never again.
        Judge {
            reach: Some(Set::Mapped(unsafe { memmap2::Mmap::map(&file).unwrap() })),
            fresh: Vec::new(),
        }
    }
}

/// The last scan's reachable set that `r` names, mapped.
fn reach(cfg: &Cfg, repo: &str, r: &Readable) -> Res<Option<Set>> {
    Ok(match &r.reach {
        None => None,
        Some(k) if !valid_key(k, repo) => {
            return Err(format!("readable: {k} isn't this repository's").into());
        }
        Some(k) => {
            let path = match fetched(cfg, repo, k, r.reach_sha256.as_deref()) {
                Ok(p) => p,
                Err(e) => {
                    // Known only to whoever asks of an id the fresh packs don't hold (`holds`).
                    let changed = e.downcast::<SetChanged>()?;
                    return Ok(Some(Set::Changed(*changed)));
                }
            };
            let file = std::fs::File::open(&path)?;
            if file.metadata()?.len() == 0 {
                // Nothing reachable (a repository with no refs): a map of no bytes isn't one.
                Some(Set::Empty)
            } else {
                // SAFETY: the file is written whole under another name and renamed into place,
                // and never written again (`install`), so no mapping sees it change.
                Some(Set::Mapped(unsafe { memmap2::Mmap::map(&file)? }))
            }
        }
    })
}

/// A stored set's ids, sorted.
enum Set {
    Empty,
    Mapped(memmap2::Mmap),
    Changed(SetChanged),
}

impl Set {
    fn bytes(&self) -> Result<&[u8], SetChanged> {
        match self {
            Set::Empty => Ok(&[]),
            Set::Mapped(m) => Ok(m),
            Set::Changed(c) => Err(c.clone()),
        }
    }
}

/// Is the 20-byte `id` in `set`, a sorted run of 20-byte ids?
fn in_sorted(set: &[u8], id: &[u8]) -> bool {
    set.as_chunks::<20>()
        .0
        .binary_search_by(|c| c.as_slice().cmp(id))
        .is_ok()
}

/// A reachable set's key: `<repo>/<id>.reach`, beside the packs (packstore.ts validReachKey).
pub(crate) fn valid_key(key: &str, repo: &str) -> bool {
    key.strip_prefix(repo)
        .and_then(|k| k.strip_prefix('/'))
        .and_then(|k| k.strip_suffix(".reach"))
        .is_some_and(|id| {
            !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// What a call answers for an id it may not read: what it answers for one no pack holds.
pub(crate) fn absent(id: &str) -> String {
    format!("no object {id} in this repository: it was never pushed here, or it's gone")
}

/// Where this engine keeps the set stored under `key`.
fn local(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data
        .join(repo)
        .join("reach")
        .join(key.replace('/', "_"))
}

/// How long a set found changed is taken to be so before R2 is asked again. Until its scan's swap
/// every read names it still, and each would otherwise read it twice, waiting in line for the lock.
const CHANGED_FOR: Duration = Duration::from_secs(60);

/// The sets found changed, by where they'd be kept, and when.
static CHANGED: Mutex<BTreeMap<PathBuf, Instant>> = Mutex::new(BTreeMap::new());

/// Whether the set kept at `path` was found changed in the last CHANGED_FOR.
fn changed_lately(path: &Path) -> bool {
    CHANGED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(path)
        .is_some_and(|at| at.elapsed() < CHANGED_FOR)
}

fn note_changed(path: &Path) {
    let mut sets = CHANGED.lock().unwrap_or_else(|e| e.into_inner());
    sets.retain(|_, at| at.elapsed() < CHANGED_FOR);
    sets.insert(path.to_owned(), Instant::now());
}

/// The set under `key` on this engine's disk, fetched from R2 the first time; one fetch at a time
/// per key. What's fetched is checked before it's put in place, and read once more when it isn't
/// what its scan stored, since a read can go wrong where the object is whole. Still not, or not
/// there at all, it's SetChanged.
fn fetched(cfg: &Cfg, repo: &str, key: &str, sha256: Option<&str>) -> Res<PathBuf> {
    let path = local(cfg, repo, key);
    let known = || -> Option<Res<PathBuf>> {
        if path.exists() {
            return Some(Ok(path.clone()));
        }
        changed_lately(&path).then(|| Err(SetChanged(key.to_owned()).into()))
    };
    if let Some(r) = known() {
        return r;
    }
    let lock = crate::fill_lock(cfg, repo, key);
    let _g = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(r) = known() {
        return r;
    }
    let tmp = path.with_extension("tmp");
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    for _ in 0..2 {
        let read = read_set(cfg, key, &tmp)?;
        let whole = match (&read, sha256) {
            (None, _) => false,
            (Some(read), Some(want)) => read == want,
            // Stored before scans gave a hash: its length is all there is to go by.
            (Some(_), None) => std::fs::metadata(&tmp)?.len() % 20 == 0,
        };
        if whole {
            install(&tmp, &path)?;
            return Ok(path);
        }
        eprintln!(
            "readable {repo}: {key} read as {}, not {}",
            read.as_deref().unwrap_or("nothing stored"),
            sha256.unwrap_or("a set of ids")
        );
    }
    std::fs::remove_file(&tmp).ok();
    note_changed(&path);
    Err(SetChanged(key.to_owned()).into())
}

/// The set under `key`, from R2 to `tmp` → its SHA-256 as it was read; None when R2 has no such object.
fn read_set(cfg: &Cfg, key: &str, tmp: &Path) -> Res<Option<String>> {
    let resp = match internal_get(cfg, &format!("{}/internal/packs/{key}", cfg.gateway), key).call()
    {
        Err(ureq::Error::StatusCode(404)) => return Ok(None),
        r => r?,
    };
    let (mut from, mut to) = (resp.into_body().into_reader(), std::fs::File::create(tmp)?);
    let (mut sha256, mut buf) = (Sha256::new(), vec![0; 256 << 10]);
    loop {
        let n = from.read(&mut buf)?;
        if n == 0 {
            return Ok(Some(hex(&sha256.finalize())));
        }
        sha256.update(&buf[..n]);
        to.write_all(&buf[..n])?;
    }
}

/// Move a set written whole at `tmp` into place, and drop the sets this engine kept before it: one
/// a request still names is fetched again.
fn install(tmp: &Path, path: &Path) -> Res<()> {
    std::fs::rename(tmp, path)?;
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    let stale = std::time::Duration::from_secs(3600);
    for e in std::fs::read_dir(dir)?.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > stale);
        if e.path() != path && old {
            std::fs::remove_file(e.path()).ok();
        }
    }
    Ok(())
}

/// A scan's reachable set, stored in R2 under `key` and kept on this engine's disk → its SHA-256
/// (hex), of the ids themselves, so it vouches for the file and the object alike.
pub(crate) fn store(cfg: &Cfg, repo: &str, key: &str, set: &HashSet<ObjectId>) -> Res<String> {
    let mut ids: Vec<&ObjectId> = set.iter().collect();
    ids.sort_unstable();
    let path = local(cfg, repo, key);
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    let mut sha256 = Sha256::new();
    {
        let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        for id in ids {
            sha256.update(id.as_bytes());
            w.write_all(id.as_bytes())?;
        }
        w.flush()?;
    }
    upload(cfg, key, &tmp)?;
    install(&tmp, &path)?;
    Ok(hex(&sha256.finalize()))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn id(b: u8) -> ObjectId {
        ObjectId::from_bytes_or_panic(&[b; 20])
    }

    /// A gateway that answers each read of a set with the next of `bodies` (None: a 404), and the last from then on
    /// → its address, and how many reads it has answered.
    pub(crate) fn serving(
        bodies: Vec<Option<Vec<u8>>>,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let reads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = reads.clone();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let n = counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let body = bodies[n.min(bodies.len() - 1)].clone();
                let status = if body.is_some() { 200 } else { 404 };
                req.respond(
                    tiny_http::Response::from_data(body.unwrap_or_default())
                        .with_status_code(status),
                )
                .ok();
            }
        });
        (url, reads)
    }

    fn set_of(ids: &[u8]) -> Vec<u8> {
        ids.iter().flat_map(|b| [*b; 20]).collect()
    }

    /// What a set read from R2 as `bodies` says of ids 1, 3 and 9, when its scan stored 1, 3 and 5,
    /// asked by ten requests → what each said, the same, and the reads of R2 they made.
    fn judged(
        name: &str,
        bodies: Vec<Option<Vec<u8>>>,
        sha256: bool,
    ) -> (Vec<Option<bool>>, usize) {
        let data = std::env::temp_dir().join(format!("reach-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let (url, reads) = serving(bodies);
        let cfg = Cfg {
            data: data.clone(),
            ..crate::upload_tests::cfg(&url)
        };
        let sha256 = sha256.then(|| hex(&Sha256::digest(set_of(&[1, 3, 5]))));
        let r = Readable {
            reach: Some("r/1-s.reach".into()),
            reach_sha256: sha256,
            ..Readable::default()
        };
        let ask = || {
            let judge = Judge {
                reach: reach(&cfg, "r", &r).unwrap(),
                fresh: Vec::new(),
            };
            [1, 3, 9].map(|b| judge.holds(&id(b)).ok()).to_vec()
        };
        let said = ask();
        for _ in 1..10 {
            assert_eq!(ask(), said);
        }
        std::fs::remove_dir_all(&data).ok();
        (said, reads.load(std::sync::atomic::Ordering::SeqCst))
    }

    #[test]
    fn a_set_read_as_it_was_stored_says_what_it_holds() {
        assert_eq!(
            judged("whole", vec![Some(set_of(&[1, 3, 5]))], true),
            (vec![Some(true), Some(true), Some(false)], 1)
        );
    }

    /// The read went wrong, not the object: the second read is whole, and judges.
    #[test]
    fn a_set_that_arrives_changed_once_is_read_again() {
        let bodies = vec![Some(set_of(&[1, 4, 5])), Some(set_of(&[1, 3, 5]))];
        assert_eq!(
            judged("once", bodies, true),
            (vec![Some(true), Some(true), Some(false)], 2)
        );
    }

    #[test]
    fn a_set_with_a_part_of_it_changed_says_nothing() {
        assert_eq!(
            judged("part", vec![Some(set_of(&[1, 4, 5]))], true),
            (vec![None; 3], 2)
        );
        assert_eq!(
            judged("short", vec![Some(b"cut".to_vec())], true),
            (vec![None; 3], 2)
        );
    }

    /// Gone from R2, with a hash or without one.
    #[test]
    fn a_set_that_isnt_stored_says_nothing() {
        assert_eq!(judged("gone", vec![None], true), (vec![None; 3], 2));
        assert_eq!(
            judged("gone-unhashed", vec![None], false),
            (vec![None; 3], 2)
        );
    }

    /// Whole and sorted, but another scan's: only the hash tells it from the one asked for.
    #[test]
    fn another_scans_whole_set_under_its_key_says_nothing() {
        assert_eq!(
            judged("older", vec![Some(set_of(&[1, 9]))], true),
            (vec![None; 3], 2)
        );
    }

    #[test]
    fn a_set_stored_before_scans_gave_its_hash_is_read_as_it_is() {
        assert_eq!(
            judged("unhashed", vec![Some(set_of(&[1, 3, 5]))], false),
            (vec![Some(true), Some(true), Some(false)], 1)
        );
    }

    #[test]
    fn a_sorted_set_finds_what_it_holds_and_nothing_else() {
        let mut set: Vec<u8> = Vec::new();
        for b in [1u8, 3, 5, 200] {
            set.extend_from_slice(id(b).as_bytes());
        }
        for b in [1u8, 3, 5, 200] {
            assert!(in_sorted(&set, id(b).as_bytes()), "{b}");
        }
        for b in [0u8, 2, 4, 6, 255] {
            assert!(!in_sorted(&set, id(b).as_bytes()), "{b}");
        }
        assert!(!in_sorted(&[], id(1).as_bytes()));
    }
}
