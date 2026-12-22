//! What a person typed in a file and hasn't put in it yet, and what they last saved of it (program#489), kept on the
//! machine so that a closed tab or a lost laptop loses neither. Both are in githostd's home, apart from the folder
//! being worked in, so nothing that looks at the files, git included, meets them, and they're saved with the disk.
//!
//! One file for each, under the person's id: `<by>/<sha-256 of the path>/<tab>.json` for unsaved words, one for each
//! tab, since a laptop's and a phone's are different words and neither may take the other's place; and `saved.json`.
//! Those in an agent's folder in a person's codespace are the same, under `agents/<sha-256 of that folder>/`.
//! Text is kept exactly as it was sent. What isn't UTF-8 can't be: a page doesn't edit it.
//!
//! **It's apart by person, through githost.** Every program on the machine runs as one user, so an agent there can
//! read these files as it can read the ones being worked in.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// One text, at most: what a page edits (machine_door.rs `MAX_READ`).
pub const MAX_TEXT: usize = 1 << 20;
/// One person's unsaved texts, at most. Past it a new one is refused, and none is dropped for it.
const MAX_UNSAVED: usize = 200;
/// Files whose last save is kept for one person. The oldest goes for a new one.
const MAX_SAVED: usize = 200;
const SAVED: &str = "saved.json";

/// Words not in the file yet.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Unsaved {
    pub path: String,
    pub tab: String,
    /// The `ETag` of the version they started from, and that version.
    pub etag: String,
    pub base: String,
    pub text: String,
    /// When they came, in ms.
    pub at: u64,
}

/// What a page sends of them. `base` is left out while the version is the one it sent before.
#[derive(Deserialize)]
pub struct Sent {
    pub etag: String,
    pub base: Option<String>,
    pub text: String,
}

/// A person's last save of a file.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Saved {
    pub path: String,
    pub etag: String,
    /// What it was saved over: empty for a new file.
    pub over: String,
    pub text: String,
    pub at: u64,
}

/// Why something wasn't kept: a status, a type the page can tell apart, and words.
pub type Refused = (u16, &'static str, String);

fn failed(e: impl std::fmt::Display) -> Refused {
    (500, "internal", e.to_string())
}

pub fn etag(text: &str) -> String {
    format!(
        "\"{}\"",
        crate::machine_door::base64(&Sha256::digest(text.as_bytes()))
    )
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// A path as one name in a folder.
pub fn name(path: &Path) -> String {
    Sha256::digest(path.as_os_str().as_encoded_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// One person's, in `root`.
pub struct Kept {
    dir: PathBuf,
}

impl Kept {
    /// None when `by` isn't an account's id.
    pub fn of(root: &Path, by: &str) -> Option<Kept> {
        let id = !by.is_empty() && by.len() < 20 && by.bytes().all(|b| b.is_ascii_digit());
        id.then(|| Kept { dir: root.join(by) })
    }

    fn file(&self, path: &str) -> PathBuf {
        self.dir.join(name(Path::new(path)))
    }

    fn tab(&self, path: &str, tab: &str) -> Result<PathBuf, Refused> {
        let named = !tab.is_empty()
            && tab.len() <= 64
            && tab
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if !named || format!("{tab}.json") == SAVED {
            return Err((400, "invalid", "`tab` is a name of the page's own".into()));
        }
        Ok(self.file(path).join(format!("{tab}.json")))
    }

    /// Keep a tab's words in `path`, in place of what that tab sent before.
    pub fn keep(&self, path: &str, tab: &str, sent: Sent) -> Result<Unsaved, Refused> {
        let at = self.tab(path, tab)?;
        let before = read::<Unsaved>(&at);
        let base = match (sent.base, &before) {
            (Some(base), _) if etag(&base) == sent.etag => base,
            (Some(_), _) => {
                return Err((400, "invalid", "`etag` isn't that of `base`".into()));
            }
            (None, Some(b)) if b.etag == sent.etag => b.base.clone(),
            (None, _) => {
                return Err((
                    409,
                    "base",
                    "send `base` too: the version these words started from isn't here".into(),
                ));
            }
        };
        if base.len() > MAX_TEXT || sent.text.len() > MAX_TEXT {
            return Err((
                413,
                "too-large",
                format!("a text is at most {MAX_TEXT} bytes"),
            ));
        }
        if before.is_none() && self.all().len() >= MAX_UNSAVED {
            return Err((
                413,
                "too-many",
                format!("{MAX_UNSAVED} files with unsaved words are kept already"),
            ));
        }
        let kept = Unsaved {
            path: path.into(),
            tab: tab.into(),
            etag: sent.etag,
            base,
            text: sent.text,
            at: now(),
        };
        write(&at, &kept).map_err(failed)?;
        Ok(kept)
    }

    pub fn get(&self, path: &str, tab: &str) -> Result<Option<Unsaved>, Refused> {
        Ok(read(&self.tab(path, tab)?))
    }

    /// The tab's words are in the file, or its person let them go.
    pub fn drop(&self, path: &str, tab: &str) -> Result<(), Refused> {
        match std::fs::remove_file(self.tab(path, tab)?) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(failed(e)),
            _ => {
                // Only when nothing else is kept of the file.
                let _ = std::fs::remove_dir(self.file(path));
                Ok(())
            }
        }
    }

    /// Everything unsaved, newest first.
    pub fn all(&self) -> Vec<Unsaved> {
        let mut all: Vec<Unsaved> = files(&self.dir)
            .iter()
            .filter(|p| p.file_name().is_some_and(|n| n != SAVED))
            .filter_map(|p| read(p))
            .collect();
        all.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.path.cmp(&b.path)));
        all
    }

    /// Their last save of `path`.
    pub fn saved(&self, path: &str) -> Option<Saved> {
        read(&self.file(path).join(SAVED))
    }

    /// `text` is in the file now, over `over`. Neither is kept when a page couldn't edit it.
    pub fn save(&self, path: &str, over: Vec<u8>, text: Vec<u8>) -> std::io::Result<()> {
        let at = self.file(path).join(SAVED);
        let (Ok(over), Ok(text)) = (String::from_utf8(over), String::from_utf8(text)) else {
            return forget(&at);
        };
        if over.len() > MAX_TEXT || text.len() > MAX_TEXT {
            return forget(&at);
        }
        if !at.exists() {
            let mut kept: Vec<(SystemTime, PathBuf)> = files(&self.dir)
                .into_iter()
                .filter(|p| p.file_name().is_some_and(|n| n == SAVED))
                .filter_map(|p| Some((p.metadata().ok()?.modified().ok()?, p)))
                .collect();
            kept.sort();
            let extra = (kept.len() + 1).saturating_sub(MAX_SAVED);
            for (_, p) in kept.into_iter().take(extra) {
                forget(&p)?;
            }
        }
        let saved = Saved {
            path: path.into(),
            etag: etag(&text),
            over,
            text,
            at: now(),
        };
        write(&at, &saved)
    }
}

fn forget(p: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    if let Some(d) = p.parent() {
        let _ = std::fs::remove_dir(d);
    }
    Ok(())
}

/// Every `.json` two folders down from `dir`.
fn files(dir: &Path) -> Vec<PathBuf> {
    let in_dir = |d: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(d)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .collect()
    };
    in_dir(dir)
        .iter()
        .flat_map(|d| in_dir(d))
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect()
}

fn read<T: serde::de::DeserializeOwned>(p: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(p).ok()?).ok()
}

/// Whole or not at all, readable by this user only.
fn write<T: Serialize>(at: &Path, v: &T) -> std::io::Result<()> {
    use std::io::Write;
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = at.parent().unwrap_or(at);
    std::fs::create_dir_all(dir)?;
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!("{}-{n}.tmp", std::process::id()));
    let written = (|| {
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        let mut f = open.open(&tmp)?;
        f.write_all(&serde_json::to_vec(v)?)?;
        f.sync_all()?;
        std::fs::rename(&tmp, at)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gone when the test ends.
    fn root(name: &str) -> crate::util::TestDir {
        crate::util::TestDir::new(&format!("unsaved-{name}"))
    }

    fn sent(base: Option<&str>, etag_of: &str, text: &str) -> Sent {
        Sent {
            etag: etag(etag_of),
            base: base.map(str::to_owned),
            text: text.into(),
        }
    }

    #[test]
    fn each_tabs_words_come_back_as_they_were_typed() {
        let r = root("tabs");
        let k = Kept::of(&r, "7").unwrap();
        let base = "\u{feff}one\r\ntwo\r\n";
        let e = k
            .keep("a.txt", "laptop", sent(None, base, "x"))
            .unwrap_err();
        assert_eq!((e.0, e.1), (409, "base"));
        k.keep("a.txt", "laptop", sent(Some(base), base, "one\r\nmine"))
            .unwrap();
        k.keep("a.txt", "phone", sent(Some(base), base, "other"))
            .unwrap();
        // The base is sent once.
        k.keep("a.txt", "laptop", sent(None, base, "one\r\nmine too"))
            .unwrap();
        let got = k.get("a.txt", "laptop").unwrap().unwrap();
        assert_eq!(
            (got.base.as_str(), got.text.as_str()),
            (base, "one\r\nmine too")
        );
        assert_eq!(k.get("a.txt", "phone").unwrap().unwrap().text, "other");
        assert_eq!(k.all().len(), 2);
        // Another version needs its own base.
        assert!(k.keep("a.txt", "laptop", sent(None, "newer", "x")).is_err());
        assert!(
            k.keep("a.txt", "laptop", sent(Some("not it"), "newer", "x"))
                .is_err()
        );
        assert_eq!(
            k.get("a.txt", "laptop").unwrap().unwrap().text,
            "one\r\nmine too"
        );

        k.drop("a.txt", "laptop").unwrap();
        k.drop("a.txt", "laptop").unwrap();
        assert_eq!(k.all().len(), 1);
        for bad in ["", "../x", "a/b", "saved"] {
            assert!(k.get("a.txt", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn people_are_apart_and_a_name_that_isnt_an_id_is_nobody() {
        let r = root("people");
        let (a, b) = (Kept::of(&r, "7").unwrap(), Kept::of(&r, "8").unwrap());
        a.keep("f", "t", sent(Some(""), "", "mine")).unwrap();
        a.save("f", b"over".to_vec(), b"mine".to_vec()).unwrap();
        assert!(b.all().is_empty() && b.saved("f").is_none());
        for by in ["", "..", "7/8", "x"] {
            assert!(Kept::of(&r, by).is_none(), "{by}");
        }
    }

    #[test]
    fn the_last_save_is_kept_with_what_it_was_over() {
        let r = root("saved");
        let k = Kept::of(&r, "7").unwrap();
        k.save("f", b"one".to_vec(), b"two".to_vec()).unwrap();
        let s = k.saved("f").unwrap();
        assert_eq!(
            (s.over.as_str(), s.text.as_str(), s.etag),
            ("one", "two", etag("two"))
        );
        assert!(k.all().is_empty(), "a save isn't unsaved words");
        // One that can't be kept isn't answered by the one before.
        k.save("f", b"two".to_vec(), vec![0xff]).unwrap();
        assert!(k.saved("f").is_none());
        for i in 0..MAX_SAVED + 5 {
            k.save(&format!("f{i}"), Vec::new(), b"x".to_vec()).unwrap();
        }
        assert_eq!(files(&k.dir).len(), MAX_SAVED);
        assert!(k.saved(&format!("f{}", MAX_SAVED + 4)).is_some());
    }

    #[test]
    fn no_more_than_so_many_and_none_dropped_for_one_more() {
        let r = root("many");
        let k = Kept::of(&r, "7").unwrap();
        for i in 0..MAX_UNSAVED {
            k.keep(&format!("f{i}"), "t", sent(Some(""), "", "x"))
                .unwrap();
        }
        let e = k.keep("more", "t", sent(Some(""), "", "x")).unwrap_err();
        assert_eq!(e.1, "too-many");
        assert_eq!(k.all().len(), MAX_UNSAVED);
        k.keep("f0", "t", sent(None, "", "y")).unwrap();
        let long = "x".repeat(MAX_TEXT + 1);
        assert_eq!(
            k.keep("f0", "t", sent(None, "", &long)).unwrap_err().1,
            "too-large"
        );
    }
}
