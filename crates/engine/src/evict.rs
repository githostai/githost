//! Room on the engine's disk for a fill: the repositories used least recently leave the cache.
//!
//! Every repository an engine serves keeps its packs, indexes and reach sets under `data/<repo>`,
//! and nothing removed them but a deploy. On a reader that serves any repository, or a writer whose
//! repository forked many, the disk filled, and a full disk refuses every fill until the next
//! deploy. So before a fill, while the disk's free space is under its target, the least recently
//! used repository directory goes whole, unless something is using it:
//! - a request holds its packs (`Using`: a fetch streaming, a fill, a receive, a job's run);
//! - a job of it is running (jobs.rs), or a rewrite keeps its state between polls (`rewrites/`);
//! - it is the repository being filled.
//!
//! What goes is only a cache: every pack and index is in R2, and the next request that needs one
//! fills it again. A flight's file (flight.rs) is under `data/flight`, not here.
//!
//! A directory is moved aside under the lock every `Using` takes first (so no request starts on it
//! meanwhile), then deleted with no lock held.
//!
//! A push or an import makes room too (`make_room_for`), for the pack that's coming. Short of it with
//! every other repository gone, the repository's own copies go: a push reads what it needs of them
//! from R2 by range, so a disk full of them is no reason to refuse one. A disk that grows from a
//! repack's output, with no fill, relies on flight.rs's disk check, which refuses a build rather than
//! evicting.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::{Cfg, flight, in_use, jobs, unique_id, valid_repo};

/// Free bytes the disk keeps before a fill: `GITHOST_ENGINE_DISK_FREE` (bytes), else a fifth of it.
fn target(total: u64) -> u64 {
    std::env::var("GITHOST_ENGINE_DISK_FREE").ok().and_then(|v| v.parse().ok()).unwrap_or(total / 5)
}

/// The free and total bytes of the filesystem holding `path`.
fn space(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a NUL-terminated path and `s` a statvfs the call fills.
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return None;
    }
    // The block size is u64 on both; the counts are u32 on macOS and u64 on Linux, where widening
    // them is a conversion to the same type.
    let block = s.f_frsize;
    #[allow(clippy::useless_conversion, reason = "u32 on macOS, u64 on Linux")]
    Some((u64::from(s.f_bavail) * block, u64::from(s.f_blocks) * block))
}

/// The file whose time says when a repository was last used (`Using::new` touches it).
pub(crate) fn used_mark(dir: &Path) -> PathBuf {
    dir.join("used")
}

/// Note that the repository at `dir` is in use now.
pub(crate) fn touch(dir: &Path) {
    let mark = used_mark(dir);
    let file = std::fs::File::options().create(true).append(true).open(&mark).or_else(|_| {
        std::fs::create_dir_all(dir)?;
        std::fs::File::options().create(true).append(true).open(&mark)
    });
    if let Ok(f) = file {
        f.set_modified(SystemTime::now()).ok();
    }
}

/// The repository directories in the cache, each with when it was last used, least recent first.
fn repositories(data: &Path) -> Vec<(SystemTime, String)> {
    let mut out: Vec<(SystemTime, String)> = std::fs::read_dir(data)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let dir = e.path();
            let cached = ["keys", "objects", "indexes", "reach"].iter().any(|d| dir.join(d).is_dir());
            if !valid_repo(&name) || !cached {
                return None;
            }
            let when = std::fs::metadata(used_mark(&dir)).or_else(|_| std::fs::metadata(&dir)).and_then(|m| m.modified()).ok()?;
            Some((when, name))
        })
        .collect();
    out.sort();
    out
}

/// Whether a rewrite keeps state in the repository's directory between its polls.
fn rewriting(dir: &Path) -> bool {
    std::fs::read_dir(dir.join("rewrites")).is_ok_and(|mut d| d.next().is_some())
}

/// Before filling `repo`: while the disk's free space is under its target, the least recently used
/// repository that nothing is using leaves the cache. → the repositories that went.
pub(crate) fn make_room(cfg: &Cfg, repo: &str) -> Vec<String> {
    make_room_to(cfg, repo, None)
}

/// `make_room` to free bytes `want`, else to `target`.
pub(crate) fn make_room_to(cfg: &Cfg, repo: &str, want: Option<u64>) -> Vec<String> {
    let mut gone = Vec::new();
    let Some((free, total)) = space(&cfg.data) else { return gone };
    let want = want.unwrap_or_else(|| target(total));
    if free >= want {
        return gone;
    }
    for (_, name) in repositories(&cfg.data) {
        if space(&cfg.data).is_some_and(|(free, _)| free >= want) {
            break;
        }
        if name != repo && leave(cfg, &name) {
            gone.push(name);
        }
    }
    if !gone.is_empty() {
        let left = space(&cfg.data).map_or(0, |(f, _)| f);
        eprintln!("evict: {} left the cache to make room for {repo} ({} MB free, target {} MB): {}", gone.len(), left >> 20, want >> 20, gone.join(", "));
    }
    gone
}

/// Room for a pack of `bytes` coming into `repo`, a push's or an import's, before anything uses the
/// repository for it: others leave first, then its own copies, where the pack doesn't fit beside them. Refused when no disk this size holds
/// it, or when what's on the disk is in use and can't go.
pub(crate) fn make_room_for(cfg: &Cfg, repo: &str, bytes: u64) -> Result<(), NoRoom> {
    let Some((_, total)) = space(&cfg.data) else { return Ok(()) };
    let want = flight::room_for(bytes);
    let short = || space(&cfg.data).is_some_and(|(free, _)| free < want);
    if !short() {
        return Ok(());
    }
    if bytes.saturating_add(flight::disk_margin()) > total {
        return Err(NoRoom::Never { bytes, holds: total.saturating_sub(flight::disk_margin()) });
    }
    make_room_to(cfg, repo, Some(want));
    // Not for the margin alone: every small push to a repository that nearly fills the disk would empty it, and the
    // next page would fetch it all again.
    if space(&cfg.data).is_some_and(|(free, _)| crowded(free, bytes)) && leave(cfg, repo) {
        eprintln!("evict: {repo}'s own copies left the cache for a pack of {} MB coming into it", bytes >> 20);
    }
    // Without the margin it may still fit: only what surely can't is refused.
    match space(&cfg.data) {
        Some((free, _)) if free < bytes => {
            eprintln!("evict: no room for a pack of {} MB coming into {repo}: {} MB free, and what's there is in use", bytes >> 20, free >> 20);
            Err(NoRoom::Now)
        }
        _ => Ok(()),
    }
}

/// Whether a pack of `bytes` and its index don't fit in `free`: an index is mostly a tenth of its pack, and more where
/// the objects are small.
fn crowded(free: u64, bytes: u64) -> bool {
    free < bytes.saturating_add(bytes / 2)
}

/// Why a pack can't be taken in (`make_room_for`), in words for whoever sent it.
#[derive(Debug)]
pub(crate) enum NoRoom {
    /// It's larger than the disk.
    Never { bytes: u64, holds: u64 },
    /// What fills the disk is in use.
    Now,
}

impl std::fmt::Display for NoRoom {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // In tenths of a gigabyte, the pack's rounded up and the disk's down, so the two never read alike.
            NoRoom::Never { bytes, holds } => {
                let (sent, most) = (bytes.div_ceil(100_000_000), holds / 100_000_000);
                write!(f, "this is {}.{} GB, and githost can take in at most {}.{} GB at once", sent / 10, sent % 10, most / 10, most % 10)
            }
            NoRoom::Now => f.write_str("githost has no room for this right now, because this repository is busy: try again in a few minutes"),
        }
    }
}

impl std::error::Error for NoRoom {}

/// A read or a fetch that needs all of a repository's packs, and no disk this size holds them. Trying again changes
/// nothing, so it isn't said.
#[derive(Debug)]
pub(crate) struct TooLarge;

/// The type its answer has, beside its words: the web's pages go by it (apps/web/src/lib/too-large.ts).
pub(crate) const TOO_LARGE: &str = "repository-too-large";

impl std::fmt::Display for TooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("this repository is too large for githost to do this. Opening a file or a commit, pushing, and cloning it whole still work")
    }
}

impl std::error::Error for TooLarge {}

/// Whether `e`, or what it came from, is a full disk: the indexer says only that writing failed.
pub(crate) fn disk_full(e: &(dyn std::error::Error + 'static)) -> bool {
    std::iter::successors(Some(e), |e| e.source()).any(|e| e.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == std::io::ErrorKind::StorageFull))
}

/// `name`'s folder leaves the cache, unless something is using it. → whether it went.
pub(crate) fn leave(cfg: &Cfg, name: &str) -> bool {
    if jobs::running(name) {
        return false;
    }
    let dir = cfg.data.join(name);
    let aside = cfg.data.join("tmp").join(format!("evicted-{}", unique_id()));
    {
        let mut m = in_use().lock().unwrap_or_else(|e| e.into_inner());
        if m.get(&dir).is_some_and(|u| !u.live.is_empty()) || rewriting(&dir) {
            return false;
        }
        if std::fs::create_dir_all(cfg.data.join("tmp")).and_then(|()| std::fs::rename(&dir, &aside)).is_err() {
            return false;
        }
        // Its retired packs went with it.
        m.remove(&dir);
    }
    std::fs::remove_dir_all(&aside).ok();
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Using;

    fn cached(cfg: &Cfg, repo: &str, age_s: u64) {
        let dir = cfg.data.join(repo);
        std::fs::create_dir_all(dir.join("keys")).unwrap();
        std::fs::write(dir.join("keys").join("k"), "x").unwrap();
        touch(&dir);
        let when = SystemTime::now() - std::time::Duration::from_secs(age_s);
        std::fs::File::options().append(true).open(used_mark(&dir)).unwrap().set_modified(when).unwrap();
    }

    /// With the disk under its target, the least recently used repositories go first, and never
    /// one a request is using, one with a rewrite between polls, or the one being filled.
    #[test]
    fn the_least_recently_used_repositories_go_first_and_never_one_in_use() {
        let data = std::env::temp_dir().join(format!("evict-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        for (r, age) in [("oldest", 400), ("held", 300), ("rewriting", 250), ("old", 200), ("filling", 150), ("new", 10)] {
            cached(&cfg, r, age);
        }
        std::fs::create_dir_all(data.join("rewriting/rewrites/k")).unwrap();
        let held = Using::new(&cfg, "held");
        // Using touched it: as old again.
        cached(&cfg, "held", 300);
        let order: Vec<String> = repositories(&data).into_iter().map(|(_, n)| n).collect();
        assert_eq!(order, ["oldest", "held", "rewriting", "old", "filling", "new"]);
        // A target no disk meets: everything that may go goes.
        let gone = make_room_to(&cfg, "filling", Some(u64::MAX));
        assert_eq!(gone, ["oldest", "old", "new"]);
        for r in ["held", "rewriting", "filling"] {
            assert!(data.join(r).join("keys").exists(), "{r} stays");
        }
        drop(held);
        assert!(!data.join("oldest").exists());
        std::fs::remove_dir_all(&data).ok();
    }

    /// A disk over its target loses nothing.
    #[test]
    fn a_disk_with_room_keeps_everything() {
        let data = std::env::temp_dir().join(format!("evict-room-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        cached(&cfg, "a", 100);
        assert!(make_room_to(&cfg, "b", Some(0)).is_empty());
        assert!(data.join("a").exists());
        std::fs::remove_dir_all(&data).ok();
    }

    /// What's coming in needs more than is free: the others go, then the repository's own copies,
    /// but never while a request uses them. More than the whole disk moves nothing, and says so.
    #[test]
    fn a_pack_coming_in_takes_the_place_of_its_own_repositorys_copies() {
        let data = std::env::temp_dir().join(format!("evict-coming-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        cached(&cfg, "other", 100);
        cached(&cfg, "pushed", 100);
        let (free, total) = space(&data).unwrap();
        assert!(make_room_for(&cfg, "pushed", 1).is_ok());
        assert!(data.join("other").exists() && data.join("pushed").exists(), "there was room");
        let e = make_room_for(&cfg, "pushed", total).unwrap_err();
        assert!(matches!(e, NoRoom::Never { .. }), "{e}");
        assert!(data.join("other").exists() && data.join("pushed").exists(), "nothing goes for what never fits");
        // More than is free, less than the disk holds.
        let much = u64::midpoint(free, total - flight::disk_margin());
        let held = Using::new(&cfg, "pushed");
        assert!(matches!(make_room_for(&cfg, "pushed", much), Err(NoRoom::Now)));
        assert!(!data.join("other").exists() && data.join("pushed").exists(), "in use, it stays");
        drop(held);
        make_room_for(&cfg, "pushed", much).unwrap_err();
        assert!(!data.join("pushed").exists());
        std::fs::remove_dir_all(&data).ok();
    }

    /// A small push to a repository that leaves only the disk's margin free keeps its copies.
    #[test]
    fn a_small_pack_fits_beside_its_own_repositorys_copies() {
        assert!(!crowded(1 << 30, 1 << 20));
        assert!(crowded(1 << 30, 800 << 20), "its index wouldn't fit");
    }

    #[test]
    fn what_cant_be_taken_in_is_said_with_its_size() {
        let said = NoRoom::Never { bytes: 100_000_000_001, holds: 18_926_258_176 }.to_string();
        assert_eq!(said, "this is 100.1 GB, and githost can take in at most 18.9 GB at once");
    }

    /// The indexer wraps a failed write several times over.
    #[test]
    fn a_full_disk_is_known_however_deep_it_is_said() {
        #[derive(Debug)]
        struct Outer(std::io::Error);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("An IO operation failed while streaming an entry")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert!(disk_full(&Outer(std::io::ErrorKind::StorageFull.into())));
        assert!(!disk_full(&Outer(std::io::ErrorKind::UnexpectedEof.into())));
    }
}
