//! Files kept in Git LFS, where an agent works (githost#956). git holds a pointer to each: its size and its
//! SHA-256. The program git-lfs puts the file in its place on disk, and a pointer in its place in a commit.
//!
//! git ignores a filter it has no settings for, and says nothing. So an agent whose git didn't know git-lfs would
//! see each of these files as changed, and commit it whole, into the history of everybody who clones.
//! [`settings`] are for the agent's own git: with git-lfs where it's installed, and where it isn't, a refusal
//! ([`clean`]) that says why.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;

/// A clone, a pull or a switch goes on when a file isn't on githost, leaving its pointer. git-lfs would stop there,
/// and an agent would have no repository for want of one picture.
pub const GO_ON: (&str, &str) = ("GIT_LFS_SKIP_DOWNLOAD_ERRORS", "1");

/// A pointer is under this, as git-lfs has it.
const MAX_POINTER: usize = 1024;

/// What a pointer stands for.
#[derive(Debug, PartialEq, Eq)]
pub struct Pointer {
    /// The file's SHA-256, in hex.
    pub oid: String,
    pub bytes: u64,
}

/// The pointer that's all of `held`, if it's one.
pub fn pointer(held: &[u8]) -> Option<Pointer> {
    if held.len() >= MAX_POINTER {
        return None;
    }
    let text = std::str::from_utf8(held).ok()?;
    let mut lines = text.lines();
    let version = lines.next()?.strip_prefix("version ")?;
    if ![
        "https://git-lfs.github.com/spec/v1",
        "https://hawser.github.com/spec/v1",
    ]
    .contains(&version)
    {
        return None;
    }
    let (mut oid, mut bytes) = (None, None);
    for line in lines {
        match line.split_once(' ') {
            Some(("oid", v)) => oid = v.strip_prefix("sha256:"),
            Some(("size", v)) => bytes = v.parse().ok(),
            _ => {}
        }
    }
    let oid = oid.filter(|o| o.len() == 64 && o.bytes().all(|b| b.is_ascii_hexdigit()))?;
    Some(Pointer {
        oid: oid.to_ascii_lowercase(),
        bytes: bytes?,
    })
}

/// Whether `file` holds what `of` stands for. Read a little at a time: it may be large.
pub fn is_file_of(of: &Pointer, mut file: impl Read) -> bool {
    let mut sha = Sha256::new();
    let mut some = vec![0; 1 << 16];
    loop {
        match file.read(&mut some) {
            Ok(0) => return crate::util::hex(&sha.finalize()) == of.oid,
            Ok(n) => sha.update(&some[..n]),
            Err(_) => return false,
        }
    }
}

/// Whether git-lfs is on `path`, a PATH.
pub fn installed(path: &str) -> bool {
    let name = if cfg!(windows) {
        "git-lfs.exe"
    } else {
        "git-lfs"
    };
    std::env::split_paths(path).any(|d| d.join(name).is_file())
}

/// What an agent's own git is told of git-lfs, each a setting's name and value. `runner` is githost-runner, as a
/// shell reads it.
///
/// With it installed, they're what `git lfs install` writes. Without, `git add` of such a file is refused by
/// [`clean`], until somebody installs git-lfs: each command looks for it again.
pub fn settings(installed: bool, runner: &str) -> Vec<(&'static str, String)> {
    if installed {
        return vec![
            ("clean", "git-lfs clean -- %f".into()),
            ("smudge", "git-lfs smudge -- %f".into()),
            ("process", "git-lfs filter-process".into()),
            ("required", "true".into()),
        ];
    }
    let or = |with: &str, without: &str| {
        format!(
            "if command -v git-lfs >/dev/null 2>&1; then git-lfs {with} -- %f; else {without}; fi"
        )
    };
    vec![
        ("clean", or("clean", &format!("{runner} lfs-clean %f"))),
        ("smudge", or("smudge", "cat")),
        ("required", "true".into()),
    ]
}

/// `githost-runner lfs-clean <path>`: git's filter for a file on its way into a commit, where there's no git-lfs. A
/// pointer goes in as it is. So does a file git already holds whole, since refusing that would stop even
/// `git status` in a repository where somebody once committed one. Any other is refused. Its exit status.
///
/// A running session keeps this command through an upgrade of githost-runner, so a newer one goes on answering it.
pub fn clean(path: &str, mut from: impl Read, mut to: impl Write) -> i32 {
    let mut head = Vec::new();
    if let Err(e) = from
        .by_ref()
        .take(MAX_POINTER as u64)
        .read_to_end(&mut head)
    {
        eprintln!("{path}: {e}");
        return 1;
    }
    // An empty file is its own pointer, as git-lfs has it.
    if !head.is_empty() && pointer(&head).is_none() && !held_whole(path) {
        eprintln!(
            "{path} belongs in Git LFS (.gitattributes says so), and git-lfs isn't installed here. Added without it, \
             the whole file would stay in the repository's history for everybody who clones it, for good.\n\
             What to do: install git-lfs (https://git-lfs.com), or ask the person whose computer this is to, then add \
             the file again. Until then, add your other files by name and commit those. Changing .gitattributes to get \
             past this would do the harm it's there to prevent."
        );
        return 1;
    }
    match to
        .write_all(&head)
        .and_then(|()| std::io::copy(&mut from, &mut to))
        .and_then(|_| to.flush())
    {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{path}: {e}");
            1
        }
    }
}

/// Whether git's index holds the file at `path` itself, and not a pointer to it. git runs a filter at the top of the
/// working tree, with paths from there.
fn held_whole(path: &str) -> bool {
    let name = format!(":{path}");
    let git = |what: &str| {
        std::process::Command::new("git")
            .args(["cat-file", what, &name])
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
    };
    let Some(bytes) = git("-s")
        .and_then(|b| String::from_utf8(b).ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    else {
        return false;
    };
    bytes >= MAX_POINTER || git("blob").is_some_and(|held| pointer(&held).is_none())
}

/// The settings as a section of a git config file, each value quoted by `quoted`.
pub fn section(settings: &[(&'static str, String)], quoted: impl Fn(&str) -> String) -> String {
    let lines: String = settings
        .iter()
        .map(|(k, v)| format!("\t{k} = {}\n", quoted(v)))
        .collect();
    format!("[filter \"lfs\"]\n{lines}")
}

/// Whether the file at `path`, of `len` bytes, is the one `held` (what git holds of it) is a pointer to.
pub fn stands_for(held: &[u8], path: &Path, len: u64) -> bool {
    pointer(held).is_some_and(|p| {
        p.bytes == len && crate::ended::open_itself(path).is_ok_and(|f| is_file_of(&p, f))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    fn written(oid: &str, size: &str) -> String {
        format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
    }

    #[test]
    fn a_pointer_is_read_and_nothing_else_is_taken_for_one() {
        let p = pointer(written(OID, "5").as_bytes()).unwrap();
        assert_eq!((p.oid.as_str(), p.bytes), (OID, 5));
        assert!(is_file_of(&p, &b"hello"[..]));
        assert!(!is_file_of(&p, &b"hellp"[..]));
        assert_eq!(pointer(b""), None);
        assert_eq!(pointer(b"hello"), None);
        assert_eq!(pointer(written("beef", "5").as_bytes()), None);
        assert_eq!(pointer(written(OID, "many").as_bytes()), None);
        assert_eq!(
            pointer((written(OID, "5") + &"x".repeat(2000)).as_bytes()),
            None
        );
    }
}
