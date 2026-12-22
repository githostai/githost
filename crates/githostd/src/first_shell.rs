//! A shell in a person's codespace, opened before its repository is there (program#474).
//!
//! A clone takes seconds to minutes, and a shell that starts before it's done is left in the home folder.
//! So `githost-runner first-shell` runs in the shell's place: it says what it's waiting for, and becomes the
//! shell once the repository is there. A line typed, or Ctrl-C, gives the shell straight away; the line is
//! left for it. One that starts ahead of the repository goes there by itself, at the first prompt after it's
//! cloned, unless its person has moved (`COMING`, read by arrive.sh).
//!
//! A command over ssh (`gh codespace ssh -- make`) waits too, since what runs it is often a script that has just
//! made the codespace (`before_command`). `gh codespace cp` doesn't: sshd serves it with no shell.
//!
//! How far the clone is comes from what githostd keeps (own_codespace.rs), so nothing here holds it up.

use crate::own_codespace::{Standing, folder_name};
use std::io::Write;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Names the folder its repository will be in, for a shell that starts before it's there.
pub const COMING: &str = "GITHOST_COMING";

/// How long githost may take to say what the codespace is opened on, before the shell starts without it.
const UNHEARD: Duration = Duration::from_secs(20);
/// The same for a shell that something is about to be typed into.
const UNHEARD_AT_ONCE: Duration = Duration::from_secs(2);

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

extern "C" fn on_interrupt(_: libc::c_int) {
    INTERRUPTED.store(true, Ordering::Relaxed);
}

/// What the shell starts with.
#[derive(Debug, Default, PartialEq, Eq)]
struct Start {
    /// Its repository's folder, once it's there.
    folder: Option<PathBuf>,
    /// Where that will be.
    coming: Option<PathBuf>,
    login: Option<String>,
}

/// Wait for the repository, and what the shell then starts with. `then`: what it's told comes next. `asked`: wait this long for its person to
/// ask for the shell now, and say whether they did.
fn wait(
    home: &Path,
    root: &Path,
    at_once: bool,
    then: &str,
    out: &mut dyn Write,
    asked: &mut dyn FnMut(Duration) -> bool,
) -> Start {
    let since = Instant::now();
    let mut said = false;
    let mut now = false;
    loop {
        let Some(s) = Standing::read(home) else {
            let unheard = if at_once { UNHEARD_AT_ONCE } else { UNHEARD };
            if now || since.elapsed() > unheard {
                return Start::default();
            }
            now = asked(Duration::from_millis(100));
            continue;
        };
        let mut start = Start {
            login: s.login,
            ..Start::default()
        };
        if s.workspace.is_some() {
            if let Some(history) = s.history {
                let _ = writeln!(out, "{}\n", history.words());
            }
            start.folder = s.workspace;
            return start;
        }
        if let Some(why) = s.failed {
            let _ = writeln!(out, "{why}\n");
            return start;
        }
        let (Some(repository), false) = (s.repository, s.over) else {
            return start;
        };
        if at_once || now {
            start.coming = folder_name(&repository).map(|dir| root.join(dir));
            return start;
        }
        if !said {
            said = true;
            let _ = writeln!(out, "Cloning {repository}. {then}");
            let _ = out.flush();
        }
        now = asked(Duration::from_millis(250));
    }
}

/// Whether a line is typed, or Ctrl-C pressed, within `time`. The line stays, for the shell to read.
fn typed(time: Duration) -> bool {
    let mut fd = libc::pollfd {
        fd: 0,
        events: libc::POLLIN,
        revents: 0,
    };
    let ms = i32::try_from(time.as_millis()).unwrap_or(i32::MAX);
    // SAFETY: one descriptor, in a struct of our own.
    let n = unsafe { libc::poll(&mut fd, 1, ms) };
    n > 0 || INTERRUPTED.load(Ordering::Relaxed)
}

/// Wait before a command over ssh runs. What it says is on stderr: the output is the command's.
pub fn before_command(home: &Path, root: &Path) {
    let then = "Your command runs once it's there.";
    wait(
        home,
        root,
        false,
        then,
        &mut std::io::stderr(),
        &mut |time| {
            std::thread::sleep(time);
            false
        },
    );
}

/// Wait, and become `shell`. It returns only an error: the shell couldn't be run.
pub fn run(home: &Path, root: &Path, at_once: bool, shell: &str) -> std::io::Error {
    // SAFETY: a termios is plain numbers; the handler only stores a flag, and exec puts the default back.
    let was = unsafe {
        libc::signal(
            libc::SIGINT,
            on_interrupt as extern "C" fn(libc::c_int) as libc::sighandler_t,
        );
        let mut t: libc::termios = std::mem::zeroed();
        (libc::tcgetattr(0, &mut t) == 0).then_some(t)
    };
    // What's typed meanwhile is shown once, by the shell that reads it.
    if let Some(mut quiet) = was {
        quiet.c_lflag &= !libc::ECHO;
        // SAFETY: the terminal's own settings, as read above.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &quiet) };
    }
    let then = "This opens in it once it's there.\nPress Enter for a shell now.";
    let start = wait(
        home,
        root,
        at_once,
        then,
        &mut std::io::stdout(),
        &mut typed,
    );
    if let Some(was) = was {
        // SAFETY: as above.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &was) };
    }
    let name = Path::new(shell)
        .file_name()
        .map_or("sh".into(), |n| n.to_string_lossy());
    let mut c = Command::new(shell);
    // As a login shell, as every terminal's is (machine_door.rs `Pty::spawn`).
    c.arg0(format!("-{name}"));
    if let Some(folder) = &start.folder {
        c.current_dir(folder);
    }
    if let Some(coming) = &start.coming {
        c.env(COMING, coming);
    }
    if let Some(login) = &start.login {
        c.env("GITHUB_USER", login);
    }
    c.exec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Here(PathBuf);
    impl Drop for Here {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    impl Here {
        fn new(name: &str) -> Here {
            let d = std::env::temp_dir().join(format!("first-shell-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(d.join("workspaces")).unwrap();
            Here(d)
        }
        fn kept(&self, setup: serde_json::Value, workspace: Option<&Path>) {
            let kept = json!({
                "name": "harbor", "repository": "heron/harbor", "login": "ada", "setup": setup,
                "workspace": workspace, "devcontainer": null, "phase": null, "feature_env": [],
                "started_in": "",
            });
            std::fs::write(self.0.join("own-codespace.json"), kept.to_string()).unwrap();
        }
        fn wait(&self, at_once: bool, asked: &mut dyn FnMut(Duration) -> bool) -> (Start, String) {
            let mut out = Vec::new();
            let start = wait(
                &self.0,
                &self.0.join("workspaces"),
                at_once,
                "It opens there.",
                &mut out,
                asked,
            );
            (start, String::from_utf8(out).unwrap())
        }
        fn harbor(&self) -> PathBuf {
            self.0.join("workspaces/harbor")
        }
    }

    #[test]
    fn it_opens_in_the_repository_once_its_cloned() {
        let h = Here::new("cloned");
        let mut asks = 0;
        // Not heard of at first, then cloning, then there, with its setup still running.
        let (start, said) = h.wait(false, &mut |_| {
            asks += 1;
            match asks {
                1 => h.kept(json!({ "state": "cloning" }), None),
                3 => {
                    std::fs::create_dir_all(h.harbor()).unwrap();
                    h.kept(
                        json!({ "state": "running", "step": "features" }),
                        Some(&h.harbor()),
                    );
                }
                _ => {}
            }
            false
        });
        assert_eq!(start.folder, Some(h.harbor()));
        assert_eq!(start.coming, None);
        assert_eq!(start.login.as_deref(), Some("ada"));
        assert_eq!(said.matches("Cloning heron/harbor").count(), 1, "{said}");
    }

    #[test]
    fn whoever_wont_wait_has_a_shell_that_goes_there_later() {
        let h = Here::new("now");
        h.kept(json!({ "state": "cloning" }), None);
        for at_once in [false, true] {
            let (start, said) = h.wait(at_once, &mut |_| true);
            assert_eq!((start.folder, start.coming), (None, Some(h.harbor())));
            assert_eq!(said.is_empty(), at_once, "{said}");
        }
    }

    #[test]
    fn a_clone_that_failed_says_why_and_opens_at_home() {
        let h = Here::new("failed");
        h.kept(
            json!({ "state": "failed", "why": "heron/harbor couldn't be cloned: no", "log": "/log" }),
            None,
        );
        let (start, said) = h.wait(false, &mut |_| panic!("nothing to wait for"));
        assert_eq!((start.folder, start.coming), (None, None));
        assert!(said.contains("couldn't be cloned: no"), "{said}");
    }
}
