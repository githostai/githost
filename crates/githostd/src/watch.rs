//! What a page has open, told when it changes (program#489): `GET /watch` on the machine door, one socket a page.
//!
//! The page sends `{"files": [...], "folders": [...]}`, everything it has open, whole each time that changes. A file
//! is its path, or `{"path", "etag"}` with the `ETag` the page holds, and a folder `{"path", "names"}` with what
//! `/ls` said of the listing it holds, so one read while a file was passing through is put right though no look here
//! ever saw that file. Each is answered at once unless the page
//! already holds what's there, so a page that names its files again after a lost connection hears only what it missed.
//! Then, as things change:
//! - `{"file": path, "etag": "\"<sha-256>\"", "seq", "at"}`: what the file holds now, `etag` null when it's gone,
//!   isn't a file, or can't be read. One longer than `MAX_HASHED` has `size` and `mtime` instead.
//! - `{"folder": path, "seq", "at"}`: something in it was made, removed or renamed; the page lists it again.
//!
//! `seq` counts up on one connection and `at` is when it was seen here, in ms. Who made the change isn't known.
//!
//! **It looks, a few times a second, only at what the page named.** The kernel's own notices would need a watch on
//! each folder above a file too, since most programs save by renaming a new file into place. A look is one `stat`
//! for each name, and a file is read again only when that says it's another. A file still being written is left
//! until two looks agree, or `UNSETTLED` has passed, so a page rarely hears of half a write.

use crate::machine_door::{inside, sha256_of_file};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Between looks.
pub const EVERY: Duration = Duration::from_millis(400);
/// A file that never stops changing is told of this often.
const UNSETTLED: Duration = Duration::from_secs(2);
/// A time this recent can't tell two writes apart, so what it dates is read again at the next look.
const RECENT: Duration = Duration::from_secs(1);
/// Files, and folders, a page may name.
const MAX_NAMED: usize = 200;
/// A file longer than this isn't read: a log somebody left open can be any size.
const MAX_HASHED: u64 = 100 << 20;
/// A save's own file on its way into place (machine_door.rs), which nobody needs to hear of.
pub const PASSING: &str = crate::find::SAVING;

/// What tells one state of a file from the next without reading it.
#[derive(Clone, Debug, PartialEq)]
struct Look {
    size: u64,
    modified: Option<SystemTime>,
    /// The inode, and when it last changed, which no program can set back as it can `modified`.
    #[cfg(unix)]
    inode: (u64, i64, i64),
}

impl Look {
    fn of(m: &std::fs::Metadata) -> Look {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Look {
            size: m.len(),
            modified: m.modified().ok(),
            #[cfg(unix)]
            inode: (m.ino(), m.ctime(), m.ctime_nsec()),
        }
    }

    /// Whether a write just after this look could leave the same one.
    fn recent(&self, now: SystemTime) -> bool {
        #[cfg(unix)]
        let changed = UNIX_EPOCH + Duration::from_secs(self.inode.1.max(0) as u64);
        #[cfg(not(unix))]
        let changed = self.modified.unwrap_or(now);
        now.duration_since(changed)
            .is_ok_and(|d| d < RECENT + RECENT)
    }
}

/// What a file holds, as the page is told it.
#[derive(Clone, Debug, PartialEq)]
enum Held {
    Gone,
    Bytes(String),
    Long(u64, u64),
}

#[derive(Default)]
struct File {
    /// What the page has: what it said, or was last told. None before either.
    told: Option<Held>,
    /// The look `told` was read at; None when it has to be read again.
    read: Option<Option<Look>>,
    /// The last look, and when it was first seen to differ from `read`.
    last: Option<Look>,
    since: Option<Instant>,
}

#[derive(Default)]
struct Folder {
    /// The names the page has, as `names_tag` says them: what it said, or was last told of. None before either.
    told: Option<String>,
    read: Option<Option<Look>>,
}

/// What tells one listing's names from another's: what each is called, and whether it's a folder.
pub fn names_tag(mut names: Vec<(String, bool)>) -> String {
    names.sort();
    let mut all = String::new();
    for (name, folder) in names {
        // No name holds a NUL.
        all.push_str(&name);
        all.push_str(if folder { "/\0" } else { "\0" });
    }
    crate::find::tag_of(all.as_bytes())
}

/// What one page has open, and what it was last told of each.
#[derive(Default)]
pub struct Open {
    files: BTreeMap<String, File>,
    folders: BTreeMap<String, Folder>,
    seq: u64,
}

impl Open {
    /// Take the page's whole list. What it still names keeps what it was told. False when it isn't a list.
    pub fn named(&mut self, payload: &[u8]) -> bool {
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(payload) else {
            return false;
        };
        let list = |name: &str| match v.get(name) {
            None => Some(&[][..]),
            Some(l) => l.as_array().map(Vec::as_slice),
        };
        let (Some(files), Some(folders)) = (list("files"), list("folders")) else {
            return false;
        };
        let mut before = std::mem::take(&mut self.files);
        for f in files.iter().take(MAX_NAMED) {
            let Some(path) = f.as_str().or_else(|| f["path"].as_str()) else {
                continue;
            };
            let mut file = before.remove(path).unwrap_or_default();
            if let Some(etag) = f["etag"].as_str() {
                let held = Held::Bytes(etag.trim_matches('"').to_string());
                if file.told.as_ref() != Some(&held) {
                    file.told = Some(held);
                    file.read = None;
                }
            }
            self.files.insert(path.to_string(), file);
        }
        let mut before = std::mem::take(&mut self.folders);
        for f in folders.iter().take(MAX_NAMED) {
            let Some(path) = f.as_str().or_else(|| f["path"].as_str()) else {
                continue;
            };
            let mut folder = before.remove(path).unwrap_or_default();
            if let Some(names) = f["names"].as_str()
                && folder.told.as_deref() != Some(names)
            {
                folder.told = Some(names.to_string());
                folder.read = None;
            }
            self.folders.insert(path.to_string(), folder);
        }
        true
    }

    /// Look once at everything named in `root`: what to tell the page, in order.
    pub fn look(&mut self, root: &Path) -> Vec<serde_json::Value> {
        let now = SystemTime::now();
        let mut news = Vec::new();
        for (path, f) in &mut self.files {
            if let Some(held) = f.look(root, path, now) {
                news.push(match held {
                    Held::Gone => serde_json::json!({ "file": path, "etag": null }),
                    Held::Bytes(d) => {
                        serde_json::json!({ "file": path, "etag": format!("\"{d}\"") })
                    }
                    Held::Long(size, mtime) => {
                        serde_json::json!({ "file": path, "size": size, "mtime": mtime })
                    }
                });
            }
        }
        for (path, f) in &mut self.folders {
            if f.look(root, path, now) {
                news.push(serde_json::json!({ "folder": path }));
            }
        }
        for n in &mut news {
            self.seq += 1;
            n["seq"] = self.seq.into();
            n["at"] = millis(now).into();
        }
        news
    }
}

impl File {
    /// What it holds, when that isn't what the page has.
    fn look(&mut self, root: &Path, path: &str, now: SystemTime) -> Option<Held> {
        let at = inside(root, path).ok();
        let look = at
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .filter(|m| m.is_file())
            .map(|m| Look::of(&m));
        if self.read.as_ref() == Some(&look) {
            self.since = None;
            self.last = look;
            return None;
        }
        // Named for the first time, or again with another tag: answered at once.
        let first = self.read.is_none() && self.since.is_none();
        let since = *self.since.get_or_insert_with(Instant::now);
        let settled = self.last == look;
        self.last = look.clone();
        if !first && !settled && since.elapsed() < UNSETTLED {
            return None;
        }
        let held = match (&at, &look) {
            (Some(_), Some(l)) if l.size > MAX_HASHED => {
                Held::Long(l.size, l.modified.map_or(0, millis))
            }
            (Some(p), Some(_)) => match sha256_of_file(p) {
                Ok(Some(d)) => Held::Bytes(d),
                _ => Held::Gone,
            },
            _ => Held::Gone,
        };
        // Read again next time if a write now could leave the same look.
        let sure = !look.as_ref().is_some_and(|l| l.recent(now));
        self.read = sure.then_some(look);
        self.since = (!sure).then(Instant::now);
        if self.told.as_ref() == Some(&held) {
            return None;
        }
        self.told = Some(held.clone());
        Some(held)
    }
}

impl Folder {
    /// Whether its names, or which are folders, aren't what the page has. The first look says so unless it said.
    fn look(&mut self, root: &Path, path: &str, now: SystemTime) -> bool {
        let at = inside(root, path).ok();
        let look = at
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| Look::of(&m));
        if self.read.as_ref() == Some(&look) {
            return false;
        }
        let names: Vec<(String, bool)> = at
            .and_then(|p| std::fs::read_dir(p).ok())
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| {
                let folder = e.file_type().is_ok_and(|t| t.is_dir());
                (e.file_name().to_string_lossy().into_owned(), folder)
            })
            .filter(|(name, _)| !name.starts_with(PASSING))
            .collect();
        let now_is = names_tag(names);
        self.read = (!look.as_ref().is_some_and(|l| l.recent(now))).then_some(look);
        let news = self.told.as_ref() != Some(&now_is);
        self.told = Some(now_is);
        news
    }
}

fn millis(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gone when the test ends.
    fn root(name: &str) -> crate::util::TestDir {
        crate::util::TestDir::new(&format!("watch-{name}"))
    }

    fn tag(d: &Path, name: &str) -> String {
        format!("\"{}\"", sha256_of_file(&d.join(name)).unwrap().unwrap())
    }

    /// Two looks, enough for a finished write to settle.
    fn looks(o: &mut Open, d: &Path) -> Vec<serde_json::Value> {
        let mut news = o.look(d);
        news.extend(o.look(d));
        news
    }

    #[test]
    fn an_open_file_is_told_however_it_was_changed() {
        let d = root("file");
        std::fs::write(d.join("a.txt"), "one").unwrap();
        let mut o = Open::default();
        assert!(o.named(br#"{"files":["a.txt","none.txt"]}"#));
        let first = looks(&mut o, &d);
        assert_eq!(first.len(), 2, "each is answered once: {first:?}");
        assert_eq!(first[0]["etag"], tag(&d, "a.txt"));
        assert!(first[1]["etag"].is_null());

        // In place, at the same length; then by a rename, as sed -i and most editors do; then deleted.
        std::fs::write(d.join("a.txt"), "two").unwrap();
        let news = looks(&mut o, &d);
        assert_eq!(news.len(), 1, "{news:?}");
        assert_eq!(news[0]["etag"], tag(&d, "a.txt"));
        assert_eq!(news[0]["seq"], 3);

        std::fs::write(d.join("new"), "six").unwrap();
        std::fs::rename(d.join("new"), d.join("a.txt")).unwrap();
        let news = looks(&mut o, &d);
        assert_eq!(news.len(), 1, "{news:?}");
        assert_eq!(news[0]["etag"], tag(&d, "a.txt"));

        // Written again with the same words: nothing to tell.
        std::fs::write(d.join("a.txt"), "six").unwrap();
        assert!(looks(&mut o, &d).is_empty());

        std::fs::remove_file(d.join("a.txt")).unwrap();
        let news = looks(&mut o, &d);
        assert_eq!(news.len(), 1, "{news:?}");
        assert!(news[0]["etag"].is_null());
    }

    #[test]
    fn a_page_that_comes_back_hears_only_what_it_missed() {
        let d = root("back");
        std::fs::write(d.join("same"), "same").unwrap();
        std::fs::write(d.join("other"), "new").unwrap();
        let same = tag(&d, "same");
        let mut o = Open::default();
        let list = serde_json::json!({ "files": [
            { "path": "same", "etag": same },
            { "path": "other", "etag": same },
        ] });
        assert!(o.named(list.to_string().as_bytes()));
        let news = looks(&mut o, &d);
        assert_eq!(news.len(), 1, "{news:?}");
        assert_eq!(news[0]["file"], "other");
        // The same list again says nothing new.
        assert!(o.named(br#"{"files":["same","other"]}"#));
        assert!(looks(&mut o, &d).is_empty());
        assert!(!o.named(b"[") && !o.named(br#"{"files":1}"#));
    }

    #[test]
    fn a_folder_is_told_when_its_names_change_and_not_for_a_save() {
        let d = root("folder");
        std::fs::write(d.join("a"), "one").unwrap();
        let mut o = Open::default();
        assert!(o.named(br#"{"folders":[""]}"#));
        assert_eq!(looks(&mut o, &d).len(), 1);
        std::fs::write(d.join(format!("{PASSING}1")), "x").unwrap();
        assert!(looks(&mut o, &d).is_empty());
        std::fs::rename(d.join(format!("{PASSING}1")), d.join("a")).unwrap();
        assert!(looks(&mut o, &d).is_empty(), "a save changes no name");
        std::fs::rename(d.join("a"), d.join("b")).unwrap();
        assert_eq!(looks(&mut o, &d)[0]["folder"], "");
        std::fs::remove_file(d.join("b")).unwrap();
        assert_eq!(looks(&mut o, &d).len(), 1);
    }

    #[test]
    fn a_listing_read_while_a_file_passed_through_is_put_right() {
        let d = root("passed");
        std::fs::write(d.join("a"), "one").unwrap();
        let tag =
            |names: &[&str]| names_tag(names.iter().map(|n| (n.to_string(), false)).collect());
        let named = |o: &mut Open, names: &str| {
            let list = serde_json::json!({ "folders": [{ "path": "", "names": names }] });
            assert!(o.named(list.to_string().as_bytes()));
        };
        let mut o = Open::default();
        named(&mut o, &tag(&["a"]));
        assert!(looks(&mut o, &d).is_empty(), "the page has it already");
        // Listed while `a.tmp` was there, which came and went between two looks.
        named(&mut o, &tag(&["a", "a.tmp"]));
        assert_eq!(looks(&mut o, &d).len(), 1);
        named(&mut o, &tag(&["a"]));
        assert!(looks(&mut o, &d).is_empty(), "told once");
    }

    #[test]
    fn nothing_outside_the_folder_is_told_of() {
        let d = root("outside");
        std::fs::create_dir(d.join("in")).unwrap();
        std::fs::write(d.join("secret"), "one").unwrap();
        let mut o = Open::default();
        assert!(o.named(br#"{"files":["../secret","/etc/hosts"]}"#));
        for n in looks(&mut o, &d.join("in")) {
            assert!(n["etag"].is_null(), "{n}");
        }
    }
}
