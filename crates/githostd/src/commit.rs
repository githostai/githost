//! A person commits from a page, and pushes (program#489): `PUT /commit` on the machine door.
//!
//! **git runs here as it would in that person's terminal,** hooks, signing and sign-in included: they pressed Commit,
//! which is typing it. That's unlike `changes.rs` and `ended.rs`, which look by themselves and so run none of what an
//! agent may have written in a clone's settings. What's set over their environment is only what a page needs: nothing
//! ever asks a question, and the author is the person, whoever git is signed in as.
//!
//! - **Only the files named are committed,** new and deleted ones included. Anything else staged stays staged and out
//!   of it, since an agent may be halfway through something in the same clone.
//! - **A commit that's made stays made,** whatever comes of the push.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

/// What the page asks.
#[derive(serde::Deserialize)]
pub struct Ask {
    /// Paths in the clone. None commits nothing, and only pushes.
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub message: String,
    /// A branch to make first, from where the clone is.
    pub branch: Option<String>,
    #[serde(default)]
    pub push: bool,
    /// Where the person saw the clone. If it's anywhere else by now, nothing is done.
    pub shown: Option<Shown>,
}

/// A branch and its newest commit, whole. Both, since an agent at work there may commit again, or switch to a branch
/// that has the same commit and goes somewhere else.
#[derive(serde::Deserialize)]
pub struct Shown {
    pub branch: String,
    pub tip: String,
}

/// How it ended. `why` is a word the page tells apart: `nothing` to commit, `merging`, `branch` (that name can't be
/// made), `hook`, `git` (it said why, in what it printed), and of the push `detached`, `no-remote`, `upstream` (the
/// branch follows one of another name, so git won't guess which was meant), `behind` (somebody else pushed first),
/// `refused`, `push`, or `moved` (the clone isn't where they were shown it).
#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub struct Done {
    /// The commit made, whole.
    pub commit: Option<String>,
    pub pushed: bool,
    pub why: Option<&'static str>,
}

/// The longest one git command may take: a hook can run a whole test suite.
const LONGEST: Duration = Duration::from_secs(20 * 60);

pub struct Git<'a> {
    pub clone: &'a Path,
    pub env: Vec<(String, String)>,
    /// Who the commit is by: name and email.
    pub by: (String, String),
}

impl Git<'_> {
    fn command(&self, args: &[&str]) -> Command {
        let mut c = crate::sys::command("git");
        c.args(args)
            .current_dir(self.clone)
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            // git's own words are read below, so they're always these.
            .env("LC_ALL", "C")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "true")
            .env("SSH_ASKPASS", "true")
            .env("GIT_EDITOR", "true")
            .env("GIT_AUTHOR_NAME", &self.by.0)
            .env("GIT_AUTHOR_EMAIL", &self.by.1)
            .env("GIT_COMMITTER_NAME", &self.by.0)
            .env("GIT_COMMITTER_EMAIL", &self.by.1)
            .stdin(Stdio::null());
        c
    }

    /// What a question to git answers, or None when it fails.
    fn ask(&self, args: &[&str]) -> Option<String> {
        let o = self
            .command(args)
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        Some(String::from_utf8_lossy(&o.stdout).trim_end().to_string())
    }

    /// Run it with what it prints told as it comes, `input` given first. Whether it succeeded, and all it printed.
    fn run(
        &self,
        args: &[&str],
        input: &[u8],
        told: &mut dyn FnMut(&str),
    ) -> std::io::Result<(bool, String)> {
        let (reader, writer) = std::io::pipe()?;
        let mut c = self.command(args);
        c.stdin(Stdio::piped())
            .stdout(writer.try_clone()?)
            .stderr(writer);
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut c, 0);
        let mut child = c.spawn()?;
        // The writers it holds would keep the pipe open.
        drop(c);
        if let Some(mut i) = child.stdin.take() {
            // git that ends without reading it says why in what it prints.
            let _ = i.write_all(input);
        }
        let id = child.id();
        let (over, ended) = std::sync::mpsc::channel::<()>();
        let watch = std::thread::spawn(move || {
            if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = ended.recv_timeout(LONGEST) {
                #[cfg(unix)]
                // SAFETY: a signal to the group this started, whose leader hasn't been waited for yet.
                unsafe {
                    libc::kill(-(id as i32), libc::SIGTERM);
                }
                #[cfg(not(unix))]
                let _ = id;
            }
        });
        // A hook's own child can hold the pipe open after git ends, so git's end is what's waited for, and what
        // it had printed by then is read.
        let (lines, said) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut r = BufReader::new(reader);
            let mut line = Vec::new();
            while r
                .by_ref()
                .take(64 << 10)
                .read_until(b'\n', &mut line)
                .is_ok_and(|n| n > 0)
            {
                if lines
                    .send(String::from_utf8_lossy(&line).into_owned())
                    .is_err()
                {
                    break;
                }
                line.clear();
            }
        });
        let mut all = String::new();
        let mut hear = |l: String| {
            if all.len() < 1 << 20 {
                all.push_str(&l);
            }
            told(&l);
        };
        let status = loop {
            match said.recv_timeout(Duration::from_millis(50)) {
                Ok(l) => hear(l),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break child.wait()?,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if let Some(s) = child.try_wait()? {
                        while let Ok(l) = said.recv_timeout(Duration::from_millis(200)) {
                            hear(l);
                        }
                        break s;
                    }
                }
            }
        };
        drop(over);
        let _ = watch.join();
        Ok((status.success(), all))
    }

    /// Commit and push as asked, telling what git prints as it prints it.
    pub fn go(&self, ask: &Ask, told: &mut dyn FnMut(&str)) -> std::io::Result<Done> {
        let mut done = Done::default();
        if let Some(shown) = &ask.shown
            && (self.ask(&["rev-parse", "HEAD"]).as_ref() != Some(&shown.tip)
                // Whole, since git says a short one another way where a tag has the same name.
                || self.ask(&["symbolic-ref", "-q", "HEAD"])
                    != Some(format!("refs/heads/{}", shown.branch)))
        {
            done.why = Some("moved");
            return Ok(done);
        }
        if !ask.files.is_empty() {
            match self.commit(ask, told)? {
                Ok(id) => done.commit = Some(id),
                Err(why) => {
                    done.why = Some(why);
                    return Ok(done);
                }
            }
        }
        if ask.push {
            match self.push(told)? {
                None => done.pushed = true,
                why => done.why = why,
            }
        }
        Ok(done)
    }

    fn commit(
        &self,
        ask: &Ask,
        told: &mut dyn FnMut(&str),
    ) -> std::io::Result<Result<String, &'static str>> {
        let files: Vec<&str> = ask.files.iter().map(String::as_str).collect();
        let with = |args: &[&'static str]| -> Vec<String> {
            args.iter()
                .copied()
                .chain(["--"])
                .chain(files.iter().copied())
                .map(str::to_owned)
                .collect()
        };
        let asked = |v: Vec<String>| {
            let v: Vec<&str> = v.iter().map(String::as_str).collect();
            self.ask(&v)
        };
        let changed = with(&["status", "--porcelain=v1", "--untracked-files=all"]);
        if asked(changed).is_none_or(|s| s.is_empty()) {
            return Ok(Err("nothing"));
        }
        // git commits no part of a merge that's under way.
        if self
            .ask(&["rev-parse", "--verify", "-q", "MERGE_HEAD"])
            .is_some()
        {
            return Ok(Err("merging"));
        }
        let before = self.ask(&["symbolic-ref", "-q", "HEAD"]);
        if let Some(branch) = &ask.branch {
            // `check-ref-format --branch` refuses what would read as an option.
            if self
                .ask(&["check-ref-format", "--branch", branch])
                .is_none()
                || !self
                    .run(&["switch", "--no-track", "-c", branch], b"", told)?
                    .0
            {
                return Ok(Err("branch"));
            }
        }
        // A new file is only named to the index, so that `--only` finds it, and taken out again if this fails.
        let new: Vec<String> = asked(with(&["ls-files", "-z", "--others"]))
            .unwrap_or_default()
            .split('\0')
            .filter(|f| !f.is_empty())
            .map(str::to_owned)
            .collect();
        let of_new = |args: &[&'static str]| -> Vec<String> {
            args.iter()
                .map(|a| (*a).to_string())
                .chain(["--".to_string()])
                .chain(new.iter().cloned())
                .collect()
        };
        let run = |v: Vec<String>, input: &[u8], told: &mut dyn FnMut(&str)| {
            let v: Vec<&str> = v.iter().map(String::as_str).collect();
            self.run(&v, input, told)
        };
        let mut made = new.is_empty() || run(of_new(&["add", "--intent-to-add"]), b"", told)?.0;
        if made {
            let commit = with(&["commit", "--only", "--file=-", "--cleanup=whitespace"]);
            made = run(commit, ask.message.as_bytes(), told)?.0;
        }
        if made {
            return Ok(self.ask(&["rev-parse", "HEAD"]).ok_or("git"));
        }
        if !new.is_empty() {
            let _ = asked(of_new(&["rm", "--cached", "--quiet", "--force"]));
        }
        if let Some(branch) = &ask.branch {
            // Back to where it was, with nothing on the branch it made.
            // The commit is the same one, so only what HEAD names changes.
            let back = match &before {
                Some(b) => self.ask(&["symbolic-ref", "HEAD", b]),
                None => self.ask(&["switch", "--quiet", "--detach"]),
            };
            if back.is_some() {
                let _ = self.ask(&["branch", "--quiet", "-D", branch]);
            }
        }
        Ok(Err(if self.hooked() { "hook" } else { "git" }))
    }

    /// Whether the clone has a hook that can refuse a commit.
    fn hooked(&self) -> bool {
        let Some(dir) = self.ask(&["rev-parse", "--git-path", "hooks"]) else {
            return false;
        };
        let dir = self.clone.join(dir);
        ["pre-commit", "prepare-commit-msg", "commit-msg"]
            .iter()
            .any(|h| runs(&dir.join(h)))
    }

    /// Push the branch the clone is on, as `git push` would, making its upstream when it has none. None when it's
    /// there. Where it goes is git's to say: a branch made from `origin/main` follows it, and sending it there by
    /// that alone would put on `main` what nobody meant to.
    fn push(&self, told: &mut dyn FnMut(&str)) -> std::io::Result<Option<&'static str>> {
        if self.ask(&["symbolic-ref", "-q", "HEAD"]).is_none() {
            return Ok(Some("detached"));
        }
        if self.ask(&["remote"]).is_none_or(|r| r.is_empty()) {
            return Ok(Some("no-remote"));
        }
        let push = ["-c", "push.autoSetupRemote=true", "push", "--porcelain"];
        let (ok, said) = self.run(&push, b"", told)?;
        Ok((!ok).then(|| refusal(&said)))
    }
}

/// Which refusal git's words are.
fn refusal(said: &str) -> &'static str {
    let has = |words: &[&str]| words.iter().any(|w| said.contains(w));
    if has(&["(fetch first)", "(non-fast-forward)"]) {
        "behind"
    } else if has(&["does not match\nthe name of your current branch"]) {
        "upstream"
    } else if has(&[
        "[remote rejected]",
        "error: 403",
        "error: 401",
        "Authentication failed",
        "could not read Username",
        "Permission denied",
        "ermission to ",
    ]) {
        "refused"
    } else {
        "push"
    }
}

fn runs(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// Whether `dir` is a clone's own folder: a path inside one would commit from a place the page didn't name.
pub fn is_clone(dir: &Path) -> bool {
    dir.join(".git").exists()
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Tried {
        root: PathBuf,
        clone: PathBuf,
    }

    /// A test's folder goes when it ends, so runs leave nothing behind.
    impl Drop for Tried {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn sh(at: &Path, script: &str) -> String {
        let o = crate::sys::command("sh")
            .args(["-ec", script])
            .current_dir(at)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(
            o.status.success(),
            "{script}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        String::from_utf8_lossy(&o.stdout).trim_end().to_string()
    }

    /// A clone on `main` of a bare repository beside it, with `a` and `b` in it.
    fn tried(name: &str) -> Tried {
        let root =
            std::env::temp_dir().join(format!("githostd-commit-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        sh(
            &root,
            "git init -q --bare -b main up.git; git clone -q up.git c 2>/dev/null; cd c; git switch -qc main
             git config user.name Agent; git config user.email agent@example.invalid
             echo a > a; echo b > b; git add .; git commit -qm first; git push -qu origin main",
        );
        let clone = root.join("c");
        Tried { root, clone }
    }

    impl Tried {
        fn git(&self) -> Git<'_> {
            Git {
                clone: &self.clone,
                env: vec![
                    ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
                    ("HOME".into(), self.root.display().to_string()),
                    ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
                    // As an agent's session has it: the person's name goes over it.
                    ("GIT_AUTHOR_NAME".into(), "Agent".into()),
                ],
                by: ("rhea".into(), "7+rhea@noreply.localhost".into()),
            }
        }
        fn go(&self, ask: serde_json::Value) -> (Done, String) {
            let mut said = String::new();
            let ask = serde_json::from_value(ask).unwrap();
            let done = self.git().go(&ask, &mut |l| said.push_str(l)).unwrap();
            (done, said)
        }
        fn sh(&self, script: &str) -> String {
            sh(&self.clone, script)
        }
    }

    #[test]
    fn only_the_files_named_by_the_person_who_pressed() {
        let t = tried("only");
        // An agent has staged one thing and is halfway through another.
        t.sh(
            "echo staged >> b; git add b; echo half > half; echo mine >> a; echo new > 'new file'",
        );
        let (done, said) = t.go(serde_json::json!({
            "files": ["a", "new file"], "message": "Fix a typo\n\nIt was wrong.", "push": true,
        }));
        assert_eq!((done.pushed, done.why), (true, None), "{said}");
        assert_eq!(done.commit, Some(t.sh("git rev-parse HEAD")));
        assert_eq!(t.sh("git show --name-only --format= HEAD"), "a\nnew file");
        assert_eq!(
            t.sh("git log -1 --format='%an %ae %cn %s'"),
            "rhea 7+rhea@noreply.localhost rhea Fix a typo"
        );
        assert_eq!(t.sh("git diff --cached --name-only"), "b", "still staged");
        assert_eq!(t.sh("git ls-files --others"), "half");
        assert_eq!(
            t.sh("git rev-parse origin/main"),
            t.sh("git rev-parse HEAD")
        );
        // A deleted one, on a branch of its own.
        t.sh("rm a");
        let (done, said) = t.go(serde_json::json!({
            "files": ["a"], "message": "Drop a", "branch": "drop-a", "push": true,
        }));
        assert_eq!((done.pushed, done.why), (true, None), "{said}");
        assert_eq!(
            t.sh("git show --name-status --format= origin/drop-a"),
            "D\ta"
        );
        assert_eq!(
            t.go(serde_json::json!({ "files": ["a"], "message": "x" }))
                .0
                .why,
            Some("nothing")
        );
    }

    #[test]
    fn a_hook_that_refuses_leaves_everything_as_it_was() {
        let t = tried("hook");
        t.sh("printf '#!/bin/sh\\necho no typos here; exit 1\\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit
              echo mine >> a; echo new > new; echo staged >> b; git add b");
        let before = t.sh("git status --porcelain; git rev-parse HEAD; git branch");
        let (done, said) = t.go(serde_json::json!({
            "files": ["a", "new"], "message": "x", "branch": "other", "push": true,
        }));
        assert_eq!(
            done,
            Done {
                why: Some("hook"),
                ..Done::default()
            }
        );
        assert!(said.contains("no typos here"), "{said}");
        assert_eq!(
            t.sh("git status --porcelain; git rev-parse HEAD; git branch"),
            before
        );
    }

    #[test]
    fn a_push_that_fails_says_why_and_the_commit_stays() {
        let t = tried("push");
        sh(
            &t.root,
            "git clone -q up.git two; cd two; git config user.name t; git config user.email t@t; echo z > z; git add z; git commit -qm z; git push -q",
        );
        t.sh("echo mine >> a");
        let (done, said) =
            t.go(serde_json::json!({ "files": ["a"], "message": "x", "push": true }));
        assert_eq!((done.pushed, done.why), (false, Some("behind")), "{said}");
        assert_eq!(done.commit, Some(t.sh("git rev-parse HEAD")));
        // Pushed later, with nothing to commit.
        t.sh("git -c user.name=t -c user.email=t@t pull -q --rebase");
        let (done, said) = t.go(serde_json::json!({ "push": true }));
        assert_eq!(
            done,
            Done {
                pushed: true,
                ..Done::default()
            },
            "{said}"
        );

        sh(
            &t.root,
            "printf '#!/bin/sh\\nexit 1\\n' > up.git/hooks/pre-receive; chmod +x up.git/hooks/pre-receive",
        );
        t.sh("echo more >> a");
        let (done, said) =
            t.go(serde_json::json!({ "files": ["a"], "message": "y", "push": true }));
        assert_eq!(
            (done.commit.is_some(), done.why),
            (true, Some("refused")),
            "{said}"
        );
        t.sh("git switch -q --detach");
        assert_eq!(
            t.go(serde_json::json!({ "push": true })).0.why,
            Some("detached")
        );
        t.sh("git switch -q main; git branch --unset-upstream; git remote remove origin");
        assert_eq!(
            t.go(serde_json::json!({ "push": true })).0.why,
            Some("no-remote")
        );
    }

    #[test]
    fn only_what_was_shown_is_pushed_and_where_it_was_shown() {
        let t = tried("moved");
        let push = |branch: &str, tip: &str| {
            let shown = serde_json::json!({ "branch": branch, "tip": tip });
            let (done, said) = t.go(serde_json::json!({ "push": true, "shown": shown }));
            assert_eq!(done.pushed, done.why.is_none(), "{said}");
            done.why
        };
        t.sh("git switch -qc fix; echo x >> a; git commit -qam shown");
        let tip = t.sh("git rev-parse HEAD");
        t.sh("echo y >> a; git commit -qam 'made since'");
        assert_eq!(push("fix", &tip), Some("moved"));
        // The same commit, on a branch that goes somewhere else.
        let tip = t.sh("git rev-parse HEAD");
        t.sh("git switch -q main; git merge -q --ff-only fix");
        assert_eq!(push("fix", &tip), Some("moved"));
        assert_eq!(t.sh("git log -1 --format=%s origin/main"), "first");
        t.sh("git switch -q fix; git tag fix");
        assert_eq!(push("fix", &tip), None);
        assert_eq!(t.sh("git rev-parse refs/remotes/origin/fix"), tip);
        assert_eq!(t.sh("git log -1 --format=%s origin/main"), "first");
    }

    #[test]
    fn a_branch_that_follows_another_is_never_pushed_onto_it() {
        let t = tried("upstream");
        t.sh("git switch -qc fix origin/main; echo mine >> a");
        let main = t.sh("git --git-dir=../up.git rev-parse main");
        let (done, said) =
            t.go(serde_json::json!({ "files": ["a"], "message": "x", "push": true }));
        assert_eq!((done.pushed, done.why), (false, Some("upstream")), "{said}");
        assert!(done.commit.is_some());
        assert_eq!(t.sh("git --git-dir=../up.git rev-parse main"), main);
        // One the page makes follows nothing, whatever the clone's settings say of new branches.
        t.sh("git config branch.autoSetupMerge always; echo more >> a");
        let (done, said) = t.go(serde_json::json!({
            "files": ["a"], "message": "y", "branch": "own", "push": true,
        }));
        assert_eq!((done.pushed, done.why), (true, None), "{said}");
        assert_eq!(done.commit, Some(t.sh("git rev-parse origin/own")));
        assert_eq!(t.sh("git --git-dir=../up.git rev-parse main"), main);
    }

    #[test]
    fn a_failed_commit_goes_back_to_no_branch_too() {
        let t = tried("detached");
        t.sh(
            "printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit
              git switch -q --detach; echo mine >> a",
        );
        let state = "git status --porcelain; git rev-parse HEAD; git branch";
        let before = t.sh(state);
        let (done, said) = t.go(serde_json::json!({
            "files": ["a"], "message": "x", "branch": "other",
        }));
        assert_eq!(done.why, Some("hook"), "{said}");
        assert_eq!(t.sh(state), before);
    }

    #[test]
    fn a_name_is_never_an_option_and_a_merge_is_left_alone() {
        let t = tried("names");
        t.sh("echo x > ./--amend; echo mine >> a");
        assert_eq!(
            t.go(serde_json::json!({ "files": ["a"], "message": "x", "branch": "--orphan" }))
                .0
                .why,
            Some("branch")
        );
        let (done, said) =
            t.go(serde_json::json!({ "files": ["--amend"], "message": "--no-verify" }));
        assert!(done.commit.is_some(), "{said}");
        assert_eq!(
            t.sh("git show --name-only --format=%s HEAD"),
            "--no-verify\n\n--amend"
        );
        t.sh("git stash -q; git switch -qc side HEAD~1; echo side > a; git commit -qam side; git switch -q main; echo main > a; git commit -qam main; git merge side >/dev/null || true");
        assert_eq!(
            t.go(serde_json::json!({ "files": ["a"], "message": "x" }))
                .0
                .why,
            Some("merging")
        );
    }

    #[test]
    fn gits_words_for_a_refusal() {
        assert_eq!(
            refusal("!\tHEAD:refs/heads/main\t[rejected] (fetch first)"),
            "behind"
        );
        assert_eq!(
            refusal("fatal: unable to access 'x': The requested URL returned error: 403"),
            "refused"
        );
        assert_eq!(
            refusal("fatal: unable to access 'x': Could not resolve host: x"),
            "push"
        );
    }
}
