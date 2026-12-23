//! Files kept in Git LFS, as an agent's own git meets them (githost#956): with git-lfs they're the files, and never
//! changed by nobody; without it, one is never added whole. Tried with git, git-lfs and githost-runner themselves.
#![cfg(unix)]

use githostd::session_env::{Paths, vars};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

struct Tried {
    root: PathBuf,
    env: Vec<(String, String)>,
}

impl Drop for Tried {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// An agent's session in a folder of its own, whose PATH has git, and git-lfs if `lfs`.
fn session(name: &str, lfs: bool) -> Tried {
    let root = std::env::temp_dir().join(format!("githostd-lfs-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let made = |d: &str| {
        let at = root.join(d);
        std::fs::create_dir_all(&at).unwrap();
        at
    };
    let bin = made("bin");
    let here = std::env::var("PATH").unwrap();
    for program in ["git", "sh", "cat", "git-lfs"] {
        if program == "git-lfs" && !lfs {
            continue;
        }
        let at = std::env::split_paths(&here)
            .map(|d| d.join(program))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("these tests need {program}"));
        std::os::unix::fs::symlink(at, bin.join(program)).unwrap();
    }
    let person = |k: &str| match k {
        "PATH" => Some(bin.display().to_string()),
        "HOME" => Some(root.display().to_string()),
        _ => None,
    };
    let (tmp, files, workdir) = (made("tmp"), made("files"), made("work"));
    let mut env = vars(
        &Paths {
            tmp: &tmp,
            files: &files,
            workdir: &workdir,
            runner: &format!("'{}'", env!("CARGO_BIN_EXE_githost-runner")),
        },
        &person,
        &[],
    )
    .unwrap();
    for who in ["AUTHOR", "COMMITTER"] {
        env.push((format!("GIT_{who}_NAME"), "Agent".into()));
        env.push((format!("GIT_{who}_EMAIL"), "agent@example.invalid".into()));
    }
    Tried { root, env }
}

impl Tried {
    fn run(&self, at: &Path, args: &[&str], more: &[(&str, &str)]) -> Output {
        Command::new(self.root.join("bin/git"))
            .args(args)
            .current_dir(at)
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .envs(more.iter().copied())
            .output()
            .unwrap()
    }

    fn git(&self, at: &Path, args: &[&str]) -> String {
        let o = self.run(at, args, &[]);
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(o.status.success(), "git {args:?}: {said}");
        assert!(!said.contains("error:"), "git {args:?}: {said}");
        String::from_utf8_lossy(&o.stdout).trim_end().to_string()
    }

    /// A repository whose `.gitattributes` keeps pictures in Git LFS, with a pointer to `picture` in it, and one
    /// picture somebody committed whole.
    fn origin(&self, picture: &[u8]) -> PathBuf {
        use sha2::{Digest, Sha256};
        let at = self.root.join("origin");
        std::fs::create_dir_all(&at).unwrap();
        self.git(&at, &["init", "-q", "-b", "main"]);
        std::fs::write(at.join("whole.png"), vec![7; 3000]).unwrap();
        std::fs::write(
            at.join("kept.png"),
            format!(
                "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {}\n",
                githostd::util::hex(&Sha256::digest(picture)),
                picture.len()
            ),
        )
        .unwrap();
        self.git(&at, &["add", "-A"]);
        std::fs::write(
            at.join(".gitattributes"),
            "*.png filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        self.git(&at, &["add", ".gitattributes"]);
        self.git(&at, &["commit", "-qm", "first"]);
        at
    }
}

#[test]
fn without_git_lfs_a_large_file_is_refused_and_everything_else_goes_on() {
    let t = session("without", false);
    let origin = t.origin(b"a picture");
    let clone = t.root.join("clone");
    t.git(&t.root, &["clone", "-q", origin.to_str().unwrap(), "clone"]);
    // Looked at again, as after a move or a touch: neither the pointer nor what was once committed whole has changed.
    for name in ["kept.png", "whole.png"] {
        let held = std::fs::read(clone.join(name)).unwrap();
        std::fs::remove_file(clone.join(name)).unwrap();
        std::fs::write(clone.join(name), held).unwrap();
    }
    assert_eq!(t.git(&clone, &["status", "--porcelain"]), "");
    // A new one is refused, and says why. Nothing of it is in git.
    std::fs::write(clone.join("new.png"), vec![1; 2000]).unwrap();
    std::fs::write(clone.join("code.rs"), "fn main() {}\n").unwrap();
    let refused = t.run(&clone, &["add", "-A"], &[]);
    let said = String::from_utf8_lossy(&refused.stderr).to_string();
    assert!(!refused.status.success(), "{said}");
    assert!(said.contains("new.png belongs in Git LFS"), "{said}");
    assert!(said.contains("https://git-lfs.com"), "{said}");
    // So is one put where a pointer was.
    std::fs::write(clone.join("kept.png"), vec![2; 2000]).unwrap();
    assert!(!t.run(&clone, &["add", "kept.png"], &[]).status.success());
    // The agent's other work is committed as ever.
    t.git(&clone, &["add", "code.rs"]);
    t.git(&clone, &["commit", "-qm", "code"]);
    assert_eq!(
        t.git(&clone, &["show", "--name-only", "--format="]),
        "code.rs"
    );
}

#[test]
fn with_git_lfs_a_new_large_file_goes_in_as_a_pointer() {
    let t = session("with", true);
    let picture = b"a picture";
    let origin = t.origin(picture);
    // The file isn't anywhere the clone can fetch it from: it goes on, with the pointer.
    t.git(&t.root, &["clone", "-q", origin.to_str().unwrap(), "clone"]);
    let clone = t.root.join("clone");
    assert!(
        std::fs::read_to_string(clone.join("kept.png"))
            .unwrap()
            .starts_with("version https://git-lfs")
    );
    // The file itself in its pointer's place, as git-lfs puts it, is no change.
    std::fs::write(clone.join("kept.png"), picture).unwrap();
    t.git(&clone, &["add", "kept.png"]);
    assert_eq!(t.git(&clone, &["diff", "--cached", "--name-only"]), "");
    std::fs::write(clone.join("new.png"), vec![1; 2000]).unwrap();
    t.git(&clone, &["add", "new.png"]);
    let held = t.git(&clone, &["cat-file", "-p", ":new.png"]);
    assert!(held.starts_with("version https://git-lfs"), "{held}");
    assert!(held.ends_with("size 2000"), "{held}");
}
