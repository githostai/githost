//! Git LFS pointers among a push's objects: small text blobs that stand for files kept elsewhere
//! (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md). The files themselves never travel in a
//! pack, so whoever pushed is told how many aren't there, and the repository keeps which.

use gix::ObjectId;
use gix::objs::{Find, FindExt as _, FindHeader, Kind};
use std::collections::{BTreeMap, HashSet};

/// A pointer is under this many bytes; git-lfs reads nothing longer as one.
pub const MAX_POINTER: usize = 1024;
/// How a pointer starts: the specification's address, or the one from before git-lfs had its name.
const VERSIONS: [&str; 2] = ["version https://git-lfs.github.com/spec/v1\n", "version https://hawser.github.com/spec/v1\n"];

/// What the pointer `data` stands for, its SHA-256 (lowercase hex) and its size; None when it isn't one.
pub fn pointer(data: &[u8]) -> Option<(&str, u64)> {
    if data.len() >= MAX_POINTER || !data.starts_with(b"version ") {
        return None;
    }
    let text = std::str::from_utf8(data).ok()?;
    let rest = VERSIONS.iter().find_map(|v| text.strip_prefix(v))?;
    let value = |key: &str| rest.lines().find_map(|l| l.strip_prefix(key));
    let oid = value("oid sha256:")?;
    let size = value("size ")?;
    let hex = oid.len() == 64 && oid.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    (hex && size.bytes().all(|b| b.is_ascii_digit())).then(|| size.parse().ok())?.map(|n| (oid, n))
}

/// The distinct files a pack's pointers stand for, by SHA-256.
#[derive(Default)]
pub struct Seen(BTreeMap<String, u64>);

impl Seen {
    pub fn add(&mut self, oid: &str, size: u64) {
        self.0.insert(oid.to_owned(), size);
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// How many there are, their bytes together, and which, up to MAX_NAMED; None for none.
    pub fn told(self) -> Option<Told> {
        (!self.0.is_empty()).then(|| Told {
            files: self.0.len(),
            bytes: self.0.values().fold(0u64, |n, s| n.saturating_add(*s)).min(MAX_TOLD),
            named: self.0.into_iter().map(|(oid, size)| (oid, size.min(MAX_TOLD))).take(MAX_NAMED).collect(),
            today: None,
        })
    }

    /// `told`, with the files that `shown` has named first: past MAX_NAMED, it's others that go without a name.
    pub fn told_first(self, shown: Vec<Shown>) -> Option<Told> {
        let first: HashSet<&str> = shown.iter().map(|s| &*s.oid).collect();
        let others: Vec<(String, u64)> = self.0.iter().filter(|(oid, _)| !first.contains(&***oid)).map(|(oid, size)| (oid.clone(), *size)).take(MAX_NAMED).collect();
        let mut told = self.told()?;
        told.today = Some(Today {
            files: shown.len(),
            bytes: shown.iter().fold(0u64, |n, s| n.saturating_add(s.size)).min(MAX_TOLD),
            paths: shown.iter().take(MAX_PATHS).map(|s| if s.path.len() > MAX_PATH { String::new() } else { s.path.clone() }).collect(),
        });
        told.named = shown.into_iter().map(|s| (s.oid, s.size)).chain(others).map(|(oid, size)| (oid, size.min(MAX_TOLD))).take(MAX_NAMED).collect();
        Some(told)
    }
}

/// A file that a commit's folders show, and the first place they have it.
pub struct Shown {
    oid: String,
    size: u64,
    path: String,
}

/// The distinct files that the pointers in `commit`'s folders stand for, in the order git lists them. Each blob's header
/// is read, and only one small enough to be a pointer whole.
pub fn shown(db: &(impl Find + FindHeader), commit: &gix::oid) -> super::Res<Vec<Shown>> {
    let (mut buf, mut small) = (Vec::new(), Vec::new());
    let root = db.find_commit(commit, &mut buf)?.tree();
    let (mut files, mut seen, mut looked) = (Vec::new(), HashSet::new(), HashSet::<ObjectId>::new());
    // The last is taken next, so each folder's names go on it backward.
    let mut left = vec![(root, String::new(), true)];
    while let Some((id, path, is_folder)) = left.pop() {
        // Once each, folders too: one that lists another ten times, ten deep, has more paths than anybody could walk.
        if !looked.insert(id) {
            continue;
        }
        if is_folder {
            let tree = db.find_tree(&id, &mut buf)?;
            let start = left.len();
            for e in tree.entries.iter().filter(|e| e.mode.is_tree() || e.mode.is_blob()) {
                let name = e.filename.to_string();
                left.push((e.oid.to_owned(), if path.is_empty() { name } else { format!("{path}/{name}") }, e.mode.is_tree()));
            }
            left[start..].reverse();
        } else if db.try_header(&id)?.is_some_and(|h| h.kind == Kind::Blob && h.size < MAX_POINTER as u64)
            && let Some(blob) = db.try_find(&id, &mut small)?
            && let Some((oid, size)) = pointer(blob.data)
            && seen.insert(oid.to_owned())
        {
            files.push(Shown { oid: oid.to_owned(), size, path });
        }
    }
    Ok(files)
}

/// The largest number JavaScript reads exactly: a pointer may claim any size.
const MAX_TOLD: u64 = (1 << 53) - 1;

/// The most files one push's answer names: under a megabyte of it, and a row each in the repository.
const MAX_NAMED: usize = 10_000;
/// The most paths a fetch's answer gives, and the longest: the repository keeps the answer in one row until it lands.
const MAX_PATHS: usize = 1000;
const MAX_PATH: usize = 400;

/// What a push's answer says of the files its pointers stand for.
#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Told {
    files: usize,
    bytes: u64,
    /// Each file's SHA-256 and size, in the SHA-256s' order; with `today`, its files come first.
    named: Vec<(String, u64)>,
    /// For a project's fetch: those its default branch shows.
    #[serde(skip_serializing_if = "Option::is_none")]
    today: Option<Today>,
}

/// The files a default branch shows, which are the first of `named`, and where it has the first of them, "" for too long.
#[derive(Debug, PartialEq, serde::Serialize)]
struct Today {
    files: usize,
    bytes: u64,
    paths: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";

    #[test]
    fn a_pointer_is_read_and_nothing_else_is() {
        let good = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{OID}\nsize 12345\n");
        assert_eq!(pointer(good.as_bytes()), Some((OID, 12345)));
        let old = good.replace("git-lfs", "hawser");
        assert_eq!(pointer(old.as_bytes()), Some((OID, 12345)));
        let extended = good.replace("oid", "ext-0-foo sha256:aa\noid");
        assert_eq!(pointer(extended.as_bytes()), Some((OID, 12345)));
        for bad in [
            String::new(),
            format!("See:\n{good}"),
            good.replace("size 12345", "size many"),
            good.replace("size 12345", "size "),
            good.replace("size 12345\n", ""),
            good.replace(OID, "4d7a"),
            good.replace(OID, &OID.to_uppercase()),
            format!("{good}{}", "x".repeat(MAX_POINTER)),
        ] {
            assert_eq!(pointer(bad.as_bytes()), None, "{bad:?}");
        }
    }

    #[test]
    fn one_file_named_twice_counts_once() {
        let mut seen = Seen::default();
        assert_eq!(Seen::default().told(), None);
        seen.add(OID, 7);
        seen.add(OID, 7);
        seen.add(&OID.replace('4', "5"), u64::MAX);
        let named = vec![(OID.to_owned(), 7), (OID.replace('4', "5"), MAX_TOLD)];
        assert_eq!(seen.told(), Some(Told { files: 2, bytes: MAX_TOLD, named, today: None }));
    }

    #[test]
    fn what_the_default_branch_shows_is_named_first_and_the_limit_cuts_the_others() {
        let mut seen = Seen::default();
        for n in 0..MAX_NAMED + 5 {
            seen.add(&format!("{n:064x}"), 1);
        }
        let (last, second) = (format!("{:064x}", MAX_NAMED + 4), format!("{:064x}", 1));
        let shown = |oid: &str, path: &str| Shown { oid: oid.to_owned(), size: 1, path: path.to_owned() };
        let told = seen.told_first(vec![shown(&last, "photos/chia-seeds.jpg"), shown(&second, &"x".repeat(MAX_PATH + 1))]).unwrap();
        assert_eq!((told.files, told.named.len()), (MAX_NAMED + 5, MAX_NAMED));
        assert_eq!(told.today, Some(Today { files: 2, bytes: 2, paths: vec!["photos/chia-seeds.jpg".to_owned(), String::new()] }));
        assert_eq!(told.named[0].0, last);
        assert_eq!(told.named.iter().filter(|(oid, _)| *oid == last || *oid == second).count(), 2);
    }

    #[test]
    fn a_push_of_very_many_files_counts_them_all_and_names_the_first() {
        let mut seen = Seen::default();
        for n in 0..MAX_NAMED + 5 {
            seen.add(&format!("{n:064x}"), 1);
        }
        let told = seen.told().unwrap();
        assert_eq!((told.files, told.bytes, told.named.len()), (MAX_NAMED + 5, (MAX_NAMED + 5) as u64, MAX_NAMED));
    }
}
