//! Git LFS pointers among a push's objects: small text blobs that stand for files kept elsewhere
//! (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md). The files themselves never travel in a
//! pack, so whoever pushed is told how many aren't there, and the repository keeps which.

use std::collections::BTreeMap;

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

    /// How many there are, their bytes together, and which, up to MAX_NAMED; None for none.
    pub fn told(self) -> Option<Told> {
        (!self.0.is_empty()).then(|| Told {
            files: self.0.len(),
            bytes: self.0.values().fold(0u64, |n, s| n.saturating_add(*s)).min(MAX_TOLD),
            named: self.0.into_iter().map(|(oid, size)| (oid, size.min(MAX_TOLD))).take(MAX_NAMED).collect(),
        })
    }
}

/// The largest number JavaScript reads exactly: a pointer may claim any size.
const MAX_TOLD: u64 = (1 << 53) - 1;

/// The most files one push's answer names: under a megabyte of it, and a row each in the repository.
const MAX_NAMED: usize = 10_000;

/// What a push's answer says of the files its pointers stand for.
#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Told {
    files: usize,
    bytes: u64,
    /// Each file's SHA-256 and size, in the SHA-256s' order.
    named: Vec<(String, u64)>,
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
        assert_eq!(seen.told(), Some(Told { files: 2, bytes: MAX_TOLD, named }));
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
