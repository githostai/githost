//! A digest of what a clone holds, taken as its work is saved and again later, to tell whether anything in it changed
//! (githost#778). Files' times can't always say: a codespace's disk put back after a sleep gives every file a new one.
//!
//! It covers each file's path, kind and contents, what's staged, and all of `.git` but its objects, so a branch, a
//! tag, a stash or a commit since makes another. Left out is what git ignores and a build or an install makes
//! again: no save has those, and nobody would miss them. Any other ignored file counts.
//!
//! It's of files a save may not hold, such as `.env`, so it stays in the runner's state and is never sent.

use crate::ended::{RUNNERS_OWN, contained, made_again};
use crate::util::hex;
use gix::index::entry::Mode;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

/// What one digest may read. A larger clone has none, and only its files' times say whether it changed.
#[derive(Clone, Copy)]
struct Most {
    bytes: u64,
    files: usize,
}

const MOST: Most = Most {
    bytes: 512 << 20,
    files: 200_000,
};

/// The digest of the clone `clone` in the agent's folder `workdir`. None where all of it couldn't be read by `until`,
/// so the answer is never of a part. A linked worktree has none: its branch, index and stashes are in another clone.
pub fn digest(workdir: &Path, clone: &Path, until: Instant) -> Option<String> {
    crate::pages::read(|| of(workdir, clone, until, MOST)).flatten()
}

/// A folder still to walk: where it is, and its path in the clone with `/` between names.
struct Dir {
    path: PathBuf,
    rel: String,
    /// In a `.git`: nothing there is ignored.
    git: bool,
    /// It's ignored and made again, so only what's tracked in it counts.
    only_tracked: bool,
}

fn of(workdir: &Path, clone: &Path, until: Instant, most: Most) -> Option<String> {
    contained(workdir, clone).ok()?;
    if !std::fs::symlink_metadata(clone.join(".git")).ok()?.is_dir() {
        return None;
    }
    let repo = gix::open_opts(clone, gix::open::Options::isolated()).ok()?;
    let index = repo.index_or_empty().ok()?;
    let mut all = Sha256::new();
    let mut tracked: HashSet<String> = HashSet::new();
    let mut tracked_dirs: HashSet<String> = HashSet::new();
    // Its entries, and not its bytes: git writes files' times into those as it looks.
    for en in index.entries() {
        let path = en.path(&index);
        put(&mut all, b"index", path);
        all.update(en.mode.bits().to_le_bytes());
        all.update(en.stage_raw().to_le_bytes());
        put(&mut all, b"id", en.id.as_bytes());
        let path = path.to_string();
        for (at, _) in path.match_indices('/') {
            tracked_dirs.insert(path[..at].to_string());
        }
        tracked.insert(path);
    }
    let mut excludes = repo
        .excludes(
            &index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .ok()?;

    let runners = workdir.join(RUNNERS_OWN);
    let index_file = clone.join(".git").join("index");
    let mut left = most;
    let mut next = vec![Dir {
        path: clone.to_path_buf(),
        rel: String::new(),
        git: false,
        only_tracked: false,
    }];
    while let Some(dir) = next.pop() {
        let mut entries = std::fs::read_dir(&dir.path)
            .ok()?
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for en in entries {
            if Instant::now() > until {
                return None;
            }
            let path = en.path();
            // A name that isn't UTF-8 is told apart from others by its bytes, below.
            let name = en.file_name().to_string_lossy().into_owned();
            let rel = if dir.rel.is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", dir.rel)
            };
            let md = std::fs::symlink_metadata(&path).ok()?;
            if path == runners || path == index_file {
                continue;
            }
            let git = dir.git || name == ".git";
            // The runner's own, written as it saves: it says nothing of what the clone holds.
            if git && name == crate::parts::HALFWAY {
                continue;
            }
            let mut only_tracked = dir.only_tracked;
            if !git && !only_tracked && made_again(&name) && !tracked.contains(&rel) {
                let mode = md.is_dir().then_some(Mode::DIR);
                only_tracked = excludes.at_entry(rel.as_str(), mode).ok()?.is_excluded();
            }
            if md.is_dir() {
                let objects =
                    name == "objects" && dir.path.file_name().is_some_and(|n| n == ".git");
                if !objects && (!only_tracked || tracked_dirs.contains(&rel)) {
                    next.push(Dir {
                        path,
                        rel,
                        git,
                        only_tracked,
                    });
                }
                continue;
            }
            if only_tracked && !tracked.contains(&rel) {
                continue;
            }
            // A socket or a pipe holds nothing, and may not come back with the disk.
            if !md.is_symlink() && !md.is_file() {
                continue;
            }
            left.files = left.files.checked_sub(1)?;
            let inside = path.strip_prefix(clone).ok()?;
            put(&mut all, b"path", inside.as_os_str().as_encoded_bytes());
            if md.is_symlink() {
                let to = std::fs::read_link(&path).ok()?;
                put(&mut all, b"link", to.as_os_str().as_encoded_bytes());
            } else {
                let kind: &[u8] = if runs(&md) { b"runs" } else { b"file" };
                put(&mut all, kind, &contents(&path, &mut left.bytes)?);
            }
        }
    }
    Some(hex(&all.finalize()))
}

/// Each part with its length, so no two lists of parts read the same.
fn put(all: &mut Sha256, kind: &[u8], what: &[u8]) {
    for part in [kind, what] {
        all.update((part.len() as u64).to_le_bytes());
        all.update(part);
    }
}

fn contents(path: &Path, left: &mut u64) -> Option<[u8; 32]> {
    let mut f = crate::ended::open_itself(path).ok()?;
    let mut sum = Sha256::new();
    let mut buf = [0u8; 64 << 10];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            return Some(sum.finalize().into());
        }
        *left = left.checked_sub(n as u64)?;
        sum.update(&buf[..n]);
    }
}

/// Whether git would record it as executable. Windows keeps no such thing.
#[cfg(unix)]
fn runs(m: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    m.permissions().mode() & 0o111 != 0
}
#[cfg(windows)]
fn runs(_: &std::fs::Metadata) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(20)
    }

    fn git(clone: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@x"])
            .args(args)
            .current_dir(clone)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(ok.status.success(), "git {args:?}");
    }

    fn write(clone: &Path, name: &str, what: &str) {
        let p = clone.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, what).unwrap();
    }

    /// A clone with a commit, an edit, and things git ignores.
    fn a_clone(d: &Path) -> PathBuf {
        let clone = d.join("work");
        std::fs::create_dir_all(&clone).unwrap();
        git(&clone, &["init", "-q"]);
        write(&clone, ".gitignore", ".env\ndist\nnode_modules\n*.log\n");
        write(&clone, "a", "1");
        write(&clone, "src/b", "1");
        write(&clone, "dist/kept", "1");
        git(&clone, &["add", "."]);
        git(&clone, &["add", "-f", "dist/kept"]);
        git(&clone, &["commit", "-qm", "one"]);
        write(&clone, "a", "2");
        clone
    }

    #[test]
    fn times_and_what_a_build_makes_again_change_nothing() {
        let d = crate::util::TestDir::new("clone-state-same");
        let clone = a_clone(&d);
        let was = digest(&d, &clone, soon()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        // As a disk put back: every file written anew.
        for f in ["a", "src/b", ".git/HEAD", ".git/index"] {
            let p = clone.join(f);
            let what = std::fs::read(&p).unwrap();
            std::fs::remove_file(&p).unwrap();
            std::fs::write(&p, what).unwrap();
        }
        // git writes the new times in its index.
        git(&clone, &["status"]);
        write(&clone, "node_modules/x/index.js", "1");
        write(&clone, "src/debug.log", "1");
        write(&clone, "dist/built", "1");
        // The runner's own, in the agent's folder.
        assert_eq!(digest(&d, &clone, soon()).unwrap(), was);
        let own = digest(&clone, &clone, soon()).unwrap();
        write(&clone, ".xdg/state", "1");
        assert_eq!(digest(&clone, &clone, soon()).unwrap(), own);
    }

    type Change<'a> = (&'a str, &'a dyn Fn(&Path));

    #[test]
    fn anything_else_changes_it() {
        let changes: &[Change] = &[
            ("an edit of the same length and time", &|c| {
                let then = std::fs::metadata(c.join("a")).unwrap().modified().unwrap();
                write(c, "a", "3");
                let f = std::fs::File::options().write(true).open(c.join("a"));
                f.unwrap().set_modified(then).unwrap();
            }),
            ("a new file", &|c| write(c, "src/new", "1")),
            ("an ignored file no build makes", &|c| write(c, ".env", "1")),
            ("a tracked file where builds go", &|c| {
                write(c, "dist/kept", "2");
            }),
            ("a deleted file", &|c| {
                std::fs::remove_file(c.join("src/b")).unwrap();
            }),
            ("a name", &|c| {
                std::fs::rename(c.join("src/b"), c.join("src/c")).unwrap();
            }),
            ("something staged", &|c| git(c, &["add", "a"])),
            ("a commit", &|c| git(c, &["commit", "-qam", "two"])),
            ("a commit taken back", &|c| {
                git(c, &["commit", "-qm", "two", "--allow-empty"]);
                git(c, &["reset", "-q", "--soft", "HEAD^"]);
            }),
            ("a commit on no branch", &|c| {
                git(c, &["checkout", "-q", "--detach"]);
                git(c, &["commit", "-qm", "two", "--allow-empty"]);
            }),
            ("a branch", &|c| git(c, &["branch", "other"])),
            ("a tag", &|c| git(c, &["tag", "v1"])),
            ("a stash", &|c| git(c, &["stash", "-q"])),
            ("a clone in it", &|c| {
                std::fs::create_dir_all(c.join("in")).unwrap();
                git(&c.join("in"), &["init", "-q"]);
            }),
            #[cfg(unix)]
            ("an executable bit", &|c| {
                use std::os::unix::fs::PermissionsExt;
                let runs = std::fs::Permissions::from_mode(0o755);
                std::fs::set_permissions(c.join("a"), runs).unwrap();
            }),
            #[cfg(unix)]
            ("a link in a file's place", &|c| {
                std::fs::remove_file(c.join("src/b")).unwrap();
                std::os::unix::fs::symlink("../a", c.join("src/b")).unwrap();
            }),
        ];
        for (n, (what, change)) in changes.iter().enumerate() {
            let d = crate::util::TestDir::new(&format!("clone-state-{n}"));
            let clone = a_clone(&d);
            let was = digest(&d, &clone, soon()).unwrap();
            change(&clone);
            assert_ne!(digest(&d, &clone, soon()).unwrap(), was, "{what}");
        }
    }

    #[test]
    fn what_cant_all_be_read_has_none() {
        let d = crate::util::TestDir::new("clone-state-none");
        let clone = a_clone(&d);
        assert!(digest(&d, &clone, Instant::now()).is_none());
        let most = |bytes, files| of(&d, &clone, soon(), Most { bytes, files });
        assert!(most(MOST.bytes, MOST.files).is_some());
        assert!(most(10, MOST.files).is_none());
        assert!(most(MOST.bytes, 3).is_none());
        git(&clone, &["worktree", "add", "-q", "../linked"]);
        assert!(digest(&d, &d.join("linked"), soon()).is_none());
        // Its objects come from outside the agent's folder.
        write(&clone, ".git/objects/info/alternates", "/elsewhere\n");
        assert!(digest(&d, &clone, soon()).is_none());
    }
}
