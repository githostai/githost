//! Disk: how much is free, how much each agent's folder holds, and removing a folder whose work is
//! kept (handover §9: 23 idle agents held 62 GB until the lead retired them).

use crate::util::Real;
use std::path::Path;

/// Bytes free to this user on the filesystem holding `path`.
#[cfg(unix)]
// The statvfs fields' types differ between targets.
#[allow(clippy::unnecessary_cast)]
pub fn free(path: &Path) -> u64 {
    statvfs(path).map_or(u64::MAX, |s| {
        (s.f_bavail as u64).saturating_mul(s.f_frsize as u64)
    })
}

/// Bytes the filesystem holding `path` has in all, or 0 when it can't be read.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
pub fn total(path: &Path) -> u64 {
    statvfs(path).map_or(0, |s| (s.f_blocks as u64).saturating_mul(s.f_frsize as u64))
}

#[cfg(unix)]
fn statvfs(path: &Path) -> Option<libc::statvfs> {
    let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: a valid C string and a zeroed statvfs to fill.
    (unsafe { libc::statvfs(c.as_ptr(), &mut s) } == 0).then_some(s)
}

/// Bytes free to this user on the volume holding `path`.
#[cfg(windows)]
pub fn free(path: &Path) -> u64 {
    space(path).map_or(u64::MAX, |(free, _)| free)
}

/// Bytes the volume holding `path` has in all, or 0 when it can't be read.
#[cfg(windows)]
pub fn total(path: &Path) -> u64 {
    space(path).map_or(0, |(_, total)| total)
}

/// (free to this user, in all) on the volume holding `path`.
#[cfg(windows)]
fn space(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let (mut free, mut total) = (0u64, 0u64);
    // SAFETY: a NUL-terminated wide path and two places to fill; the third is optional.
    let ok =
        unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, std::ptr::null_mut()) };
    (ok != 0).then_some((free, total))
}

/// Bytes a folder holds on disk (allocated blocks, symlinks not followed, each inode once).
pub fn size(path: &Path) -> u64 {
    size_until(path, None).0
}

/// [`size`], but only what was counted by `until`, and whether that's all of it.
pub fn size_until(path: &Path, until: Option<std::time::Instant>) -> (u64, bool) {
    let mut seen = std::collections::HashSet::<(u64, u64)>::new();
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(p) = stack.pop() {
        if until.is_some_and(|u| std::time::Instant::now() >= u) {
            return (total, false);
        }
        let Ok(md) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if seen.insert((md.dev(), md.ino())) {
                total += md.blocks() * 512;
            }
        }
        // Windows has no inode to count a hard link once by; a file counts by its length.
        #[cfg(windows)]
        {
            let _ = &mut seen;
            if md.is_file() {
                total += md.len();
            }
        }
        if md.is_dir()
            && let Ok(rd) = std::fs::read_dir(&p)
        {
            stack.extend(rd.flatten().map(|e| e.path()));
        }
    }
    (total, true)
}

/// How many folders down [`largest`] tells apart: `~/.githost-runner/agents/ada/scout/harbor/crates/app/target`.
const DEEP: usize = 9;

/// The `most` largest folders under `root`, largest first, none under `least` bytes: each one somebody could act on. A
/// folder that holds most of what's in another is named in its place, down to one that a build or an install makes
/// again. None when there was no time to count them all: a part of them could name the wrong ones.
pub fn largest(
    root: &Path,
    most: usize,
    least: u64,
    until: std::time::Instant,
) -> Option<Vec<(std::path::PathBuf, u64)>> {
    let mut folders = Vec::new();
    let mut whole = true;
    let all = count(root, 0, until, &mut folders, &mut whole);
    if !whole {
        return None;
    }
    let mut inside = std::collections::HashMap::<&Path, Vec<(&Path, u64)>>::new();
    for (path, bytes) in &folders {
        if let Some(above) = path.parent() {
            inside.entry(above).or_default().push((path, *bytes));
        }
    }
    let mut open = vec![(root, all)];
    let mut out = Vec::new();
    while let Some((path, bytes)) = open.pop() {
        let made_again = path != root
            && path
                .file_name()
                .is_some_and(|n| crate::ended::made_again(&n.to_string_lossy()));
        let within = inside.get(path).filter(|_| !made_again);
        let large: Vec<_> = within
            .into_iter()
            .flatten()
            .copied()
            .filter(|(_, b)| *b >= least)
            .collect();
        // Those in it say more than it does, where they're most of it.
        if path == root || large.iter().map(|(_, b)| b).sum::<u64>() > bytes / 2 {
            open.extend(large);
        } else {
            out.push((path.to_path_buf(), bytes));
        }
    }
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out.truncate(most);
    Some(out)
}

/// What the folder `at` holds on disk, with each folder in it down to [`DEEP`] put in `folders`. A file with several
/// names is counted at each.
fn count(
    at: &Path,
    depth: usize,
    until: std::time::Instant,
    folders: &mut Vec<(std::path::PathBuf, u64)>,
    whole: &mut bool,
) -> u64 {
    if depth == DEEP {
        let (bytes, all) = size_until(at, Some(until));
        *whole &= all;
        return bytes;
    }
    if std::time::Instant::now() >= until {
        *whole = false;
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(at) else {
        return 0;
    };
    let mut bytes = 0;
    for entry in entries.flatten() {
        let Ok(md) = entry.metadata() else { continue };
        if md.is_dir() {
            let path = entry.path();
            let held = count(&path, depth + 1, until, folders, whole);
            folders.push((path, held));
            bytes += held;
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            bytes += md.blocks() * 512;
        }
        #[cfg(windows)]
        {
            bytes += md.len();
        }
    }
    bytes
}

/// Whether anything in `folder` was made, changed, moved or taken out since `at` (milliseconds): by when each was
/// last touched in any way, since a copy can keep its file's old date. What can't be read says nothing.
pub fn changed_since(folder: &Path, at: i64) -> bool {
    // Linux dates a file by its last timer tick, up to 10 ms before the time a program reads.
    let at = at - 10;
    let mut stack = vec![folder.to_path_buf()];
    while let Some(p) = stack.pop() {
        let Ok(md) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        #[cfg(unix)]
        let touched = {
            use std::os::unix::fs::MetadataExt;
            md.ctime() * 1000 + md.ctime_nsec() / 1_000_000
        };
        #[cfg(windows)]
        let touched = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64);
        if touched >= at {
            return true;
        }
        if md.is_dir()
            && let Ok(rd) = std::fs::read_dir(&p)
        {
            stack.extend(rd.flatten().map(|e| e.path()));
        }
    }
    false
}

/// Remove a folder, making sure it's inside `root` first. Returns the bytes it held.
pub fn remove(root: &Path, folder: &Path) -> Result<u64, String> {
    let root = root.real().map_err(|e| e.to_string())?;
    let f = folder.real().map_err(|e| e.to_string())?;
    if !f.starts_with(&root) || f == root {
        return Err(format!(
            "{} isn't an agent's folder under {}",
            f.display(),
            root.display()
        ));
    }
    let bytes = size(&f);
    // A sandboxed agent can leave read-only directories behind; make them writable to remove them.
    #[cfg(unix)]
    {
        let mut stack = vec![f.clone()];
        while let Some(p) = stack.pop() {
            if let Ok(md) = std::fs::symlink_metadata(&p)
                && md.is_dir()
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                let _ = std::fs::set_permissions(
                    &p,
                    std::fs::Permissions::from_mode(md.mode() | 0o700),
                );
                if let Ok(rd) = std::fs::read_dir(&p) {
                    stack.extend(rd.flatten().map(|e| e.path()));
                }
            }
        }
    }
    std::fs::remove_dir_all(&f).map_err(|e| format!("removing {}: {e}", f.display()))?;
    // A scoped agent's folder is `<root>/<owner>/<name>`: the owner's folder goes with its last
    // agent. `remove_dir` removes only an empty folder, so the climb stops at the first one in use.
    let mut up = f.parent();
    while let Some(p) = up {
        if p == root || !p.starts_with(&root) || std::fs::remove_dir(p).is_err() {
            break;
        }
        up = p.parent();
    }
    Ok(bytes)
}

/// A directory or file opened for what's done next relative to it, closed when dropped.
#[cfg(unix)]
struct Fd(libc::c_int);

#[cfg(unix)]
impl Drop for Fd {
    fn drop(&mut self) {
        unsafe { libc::close(self.0) };
    }
}

#[cfg(unix)]
fn c_name(name: &std::ffi::OsStr) -> Result<std::ffi::CString, String> {
    std::ffi::CString::new(name.as_encoded_bytes())
        .map_err(|_| format!("{} has a NUL in it", name.display()))
}

#[cfg(unix)]
fn os_err(what: &str) -> String {
    format!("{what}: {}", std::io::Error::last_os_error())
}

/// `name` in `dir`, opened as a directory without following a link (`O_NOFOLLOW`): a link there
/// fails with `ELOOP`, so nothing is reached through one.
#[cfg(unix)]
fn open_dir_at(dir: libc::c_int, name: &std::ffi::CStr) -> std::io::Result<Fd> {
    let fd = unsafe {
        libc::openat(
            dir,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(Fd(fd))
    }
}

/// `name` in `dir` as it is, a link as a link (`AT_SYMLINK_NOFOLLOW`). None: it isn't there.
#[cfg(unix)]
fn stat_at(dir: libc::c_int, name: &std::ffi::CStr) -> Result<Option<libc::stat>, String> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(dir, name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } == 0 {
        return Ok(Some(st));
    }
    let e = std::io::Error::last_os_error();
    if e.raw_os_error() == Some(libc::ENOENT) {
        Ok(None)
    } else {
        Err(format!("{}: {e}", name.to_string_lossy()))
    }
}

#[cfg(unix)]
fn is_dir(st: &libc::stat) -> bool {
    st.st_mode & libc::S_IFMT == libc::S_IFDIR
}

/// Remove `name` from `dir`, and all under it if it's a directory, every step relative to an open
/// directory and none through a link: a link is removed as a link. What it held on disk (each
/// inode once) is added to `bytes`.
#[cfg(unix)]
fn remove_at(
    dir: libc::c_int,
    name: &std::ffi::CStr,
    st: &libc::stat,
    seen: &mut std::collections::HashSet<(u64, u64)>,
    bytes: &mut u64,
) -> Result<(), String> {
    // st_dev is i32 on macOS and u64 on Linux: widened, as an identity only.
    #[allow(clippy::unnecessary_cast)]
    let dev = st.st_dev as u64;
    if seen.insert((dev, st.st_ino)) {
        *bytes += (st.st_blocks as u64).saturating_mul(512);
    }
    let mut flags = 0;
    if is_dir(st) {
        match open_dir_at(dir, name) {
            Ok(d) => {
                // A sandboxed agent can leave read-only directories behind.
                unsafe { libc::fchmod(d.0, (st.st_mode as libc::mode_t & 0o7777) | 0o700) };
                for child in entries(&d)? {
                    if let Some(cst) = stat_at(d.0, &child)? {
                        remove_at(d.0, &child, &cst, seen, bytes)?;
                    }
                }
                flags = libc::AT_REMOVEDIR;
            }
            // Made a link since it was looked at: removed as one.
            Err(e) if e.raw_os_error() == Some(libc::ELOOP) => {}
            Err(e) => return Err(format!("{}: {e}", name.to_string_lossy())),
        }
    }
    if unsafe { libc::unlinkat(dir, name.as_ptr(), flags) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() != Some(libc::ENOENT) {
            return Err(format!("removing {}: {e}", name.to_string_lossy()));
        }
    }
    Ok(())
}

/// The names in an open directory, but `.` and `..`.
#[cfg(unix)]
fn entries(d: &Fd) -> Result<Vec<std::ffi::CString>, String> {
    // fdopendir takes the fd it's given: a copy, so `d` still closes its own.
    let fd = unsafe { libc::fcntl(d.0, libc::F_DUPFD_CLOEXEC, 0) };
    if fd < 0 {
        return Err(os_err("reading a folder"));
    }
    let dp = unsafe { libc::fdopendir(fd) };
    if dp.is_null() {
        unsafe { libc::close(fd) };
        return Err(os_err("reading a folder"));
    }
    unsafe { libc::rewinddir(dp) };
    let mut out = Vec::new();
    loop {
        let e = unsafe { libc::readdir(dp) };
        if e.is_null() {
            break;
        }
        let n = unsafe { std::ffi::CStr::from_ptr((*e).d_name.as_ptr()) };
        if n.to_bytes() != b"." && n.to_bytes() != b".." {
            out.push(n.to_owned());
        }
    }
    unsafe { libc::closedir(dp) };
    Ok(out)
}

/// Remove `parts` (plain names, at least one) from inside `folder`, and what it holds, without
/// ever going through a link: each folder on the way is opened relative to the one before with
/// `O_NOFOLLOW`, so a link anywhere on the way is refused, and one swapped in while this runs is
/// refused too (nothing is looked up again by path). The last part, if it's a link, is removed as
/// a link. None: it isn't there. Some: the bytes it held.
#[cfg(unix)]
pub fn remove_beneath(folder: &Path, parts: &[&std::ffi::OsStr]) -> Result<Option<u64>, String> {
    let (last, way) = parts
        .split_last()
        .ok_or("nothing named to remove inside the folder")?;
    for p in parts {
        let b = p.as_encoded_bytes();
        if b.is_empty() || b == b"." || b == b".." || b.contains(&b'/') {
            return Err(format!("{} isn't a plain name", p.display()));
        }
    }
    let top = c_name(folder.as_os_str())?;
    let fd = unsafe {
        libc::open(
            top.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(os_err(&folder.display().to_string()));
    }
    let mut dir = Fd(fd);
    for p in way {
        let n = c_name(p)?;
        dir = match open_dir_at(dir.0, &n) {
            Ok(d) => d,
            Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
            Err(e) if matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) => {
                return Err(format!(
                    "{} is a link or a file, and nothing is removed through one",
                    p.display()
                ));
            }
            Err(e) => return Err(format!("{}: {e}", p.display())),
        };
    }
    let n = c_name(last)?;
    let Some(st) = stat_at(dir.0, &n)? else {
        return Ok(None);
    };
    let mut bytes = 0;
    remove_at(
        dir.0,
        &n,
        &st,
        &mut std::collections::HashSet::new(),
        &mut bytes,
    )?;
    Ok(Some(bytes))
}

/// Remove `parts` (plain names, at least one) from inside `folder`, and what it holds, never through a
/// link: each folder on the way must be a real folder, not a link or a junction, and std's
/// `remove_dir_all` removes the last without following any inside it. None: it isn't there. Some: the
/// bytes it held. (Unlike Unix's, a link swapped in between the look and the removal isn't caught:
/// where this runs, on Windows, nothing keeps an agent from the person's files in the first place.)
#[cfg(windows)]
pub fn remove_beneath(folder: &Path, parts: &[&std::ffi::OsStr]) -> Result<Option<u64>, String> {
    let (last, way) = parts
        .split_last()
        .ok_or("nothing named to remove inside the folder")?;
    for p in parts {
        let b = p.as_encoded_bytes();
        if b.is_empty()
            || b == b"."
            || b == b".."
            || b.contains(&b'/')
            || b.contains(&b'\\')
            || b.contains(&b':')
        {
            return Err(format!("{} isn't a plain name", p.display()));
        }
    }
    let mut at = folder.to_path_buf();
    for p in way.iter().chain([last]) {
        if at != folder {
            match std::fs::symlink_metadata(&at) {
                Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
                Ok(_) => {
                    return Err(format!(
                        "{} is a link or a file, and nothing is removed through one",
                        at.display()
                    ));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(format!("{}: {e}", at.display())),
            }
        }
        at.push(p);
    }
    let m = match std::fs::symlink_metadata(&at) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", at.display())),
    };
    if m.is_dir() && !m.file_type().is_symlink() {
        let bytes = size(&at);
        std::fs::remove_dir_all(&at).map_err(|e| format!("removing {}: {e}", at.display()))?;
        Ok(Some(bytes))
    } else {
        let bytes = m.len();
        std::fs::remove_file(&at)
            .or_else(|_| std::fs::remove_dir(&at))
            .map_err(|e| format!("removing {}: {e}", at.display()))?;
        Ok(Some(bytes))
    }
}

pub fn gib(b: u64) -> String {
    format!("{:.1} GiB", b as f64 / (1u64 << 30) as f64)
}

/// A size in the unit that reads best: `512 B`, `3.4 KiB`, `120.0 MiB`, `1.3 GiB`.
pub fn human(b: u64) -> String {
    match b {
        0..1024 => format!("{b} B"),
        1024..0x10_0000 => format!("{:.1} KiB", b as f64 / 1024.0),
        0x10_0000..0x4000_0000 => format!("{:.1} MiB", b as f64 / f64::from(0x10_0000)),
        _ => gib(b),
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn the_largest_folders_are_those_somebody_could_act_on() {
        let d = crate::util::TestDir::new("largest");
        let put = |at: &str, kib: usize| {
            let path = d.join(at);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, vec![1u8; kib << 10]).unwrap();
        };
        // A build, named by itself and not by what's in it.
        put("agents/ada/scout/harbor/target/debug/deps/a", 900);
        put("agents/ada/scout/harbor/src/main.rs", 4);
        // Two of a size in one folder: each is named, and not the folder.
        put("data/one/a", 300);
        put("data/two/a", 200);
        // Many small ones: the folder they're in.
        for i in 0..10 {
            put(&format!("photos/{i}/a"), 40);
        }
        put("notes/a", 8);
        let soon = || std::time::Instant::now() + std::time::Duration::from_secs(60);
        let named = |most| -> Vec<String> {
            super::largest(&d, most, 100 << 10, soon())
                .unwrap()
                .into_iter()
                .map(|(p, _)| p.strip_prefix(&*d).unwrap().display().to_string())
                .collect()
        };
        assert_eq!(
            named(9),
            [
                "agents/ada/scout/harbor/target",
                "photos",
                "data/one",
                "data/two"
            ]
        );
        assert_eq!(named(1), ["agents/ada/scout/harbor/target"]);
        // No time: nothing, rather than a guess.
        assert_eq!(super::largest(&d, 3, 0, std::time::Instant::now()), None);
    }

    #[cfg(unix)]
    #[test]
    fn removing_beneath_a_folder_goes_through_no_link() {
        use std::ffi::OsStr;
        use std::os::unix::fs::PermissionsExt;
        let t = std::env::temp_dir().join(format!("githostd-beneath-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        let (f, out) = (t.join("agent"), t.join("outside"));
        std::fs::create_dir_all(f.join("a/b/c")).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("precious"), "x").unwrap();
        std::fs::write(f.join("a/b/c/data"), vec![1u8; 20_000]).unwrap();
        // Inside what's removed: links (to outside, to a folder inside), and read-only folders.
        std::os::unix::fs::symlink(&out, f.join("a/b/out")).unwrap();
        std::os::unix::fs::symlink("c", f.join("a/b/again")).unwrap();
        std::fs::set_permissions(f.join("a/b/c"), std::fs::Permissions::from_mode(0o500)).unwrap();
        std::fs::set_permissions(f.join("a/b"), std::fs::Permissions::from_mode(0o500)).unwrap();
        let n = |s: &'static str| OsStr::new(s);

        // A link on the way is refused, whatever it points at.
        std::os::unix::fs::symlink(&out, f.join("via")).unwrap();
        assert!(super::remove_beneath(&f, &[n("via"), n("precious")]).is_err());
        std::os::unix::fs::symlink("a", f.join("alias")).unwrap();
        assert!(super::remove_beneath(&f, &[n("alias"), n("b")]).is_err());
        // A file on the way, and names that aren't plain.
        std::fs::write(f.join("file"), "x").unwrap();
        assert!(super::remove_beneath(&f, &[n("file"), n("x")]).is_err());
        for bad in ["..", ".", "", "a/b"] {
            assert!(super::remove_beneath(&f, &[n(bad)]).is_err(), "{bad}");
        }
        assert!(super::remove_beneath(&f, &[]).is_err());
        // Not there.
        assert_eq!(super::remove_beneath(&f, &[n("gone")]), Ok(None));
        assert_eq!(super::remove_beneath(&f, &[n("gone"), n("x")]), Ok(None));

        let bytes = super::remove_beneath(&f, &[n("a"), n("b")])
            .unwrap()
            .unwrap();
        assert!(bytes >= 20_000, "{bytes}");
        assert!(!f.join("a/b").exists() && f.join("a").is_dir());
        assert!(
            out.join("precious").exists(),
            "a link's target is untouched"
        );
        // A link as the last name is removed as a link.
        assert!(super::remove_beneath(&f, &[n("via")]).unwrap().is_some());
        assert!(std::fs::symlink_metadata(f.join("via")).is_err() && out.join("precious").exists());
        let _ = std::fs::remove_dir_all(&t);
    }

    #[test]
    fn removing_an_owners_last_agent_removes_the_owners_folder_and_no_more() {
        let root = std::env::temp_dir().join(format!("githostd-disk-{}", std::process::id()));
        let a = root.join("owner1/scribe");
        let b = root.join("owner2/one");
        let c = root.join("owner2/two");
        for d in [&a, &b, &c] {
            std::fs::create_dir_all(d.join("work")).unwrap();
        }
        super::remove(&root, &a).unwrap();
        assert!(
            !root.join("owner1").exists(),
            "the owner's empty folder goes too"
        );
        super::remove(&root, &b).unwrap();
        assert!(c.exists(), "an owner with another agent keeps its folder");
        assert!(root.exists(), "never the root");
        assert!(super::remove(&root, &root).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
