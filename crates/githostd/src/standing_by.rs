//! `githost-runner` typed in a person's codespace (program#474).
//!
//! On a person's computer, running githost-runner is what lets their agents start there. In a codespace
//! one is running already, as the container's own: it serves the terminals and says whether Claude is
//! signed in. So the one a person types tells that one to stand by, and stays in front, saying what their
//! agents do, until Ctrl-C. That takes it back, and so does ending that
//! terminal on its page (`Machine::ended`). The terminal going any other way (a tab closed, the
//! codespace asleep, a crash) leaves it as its person last chose. githost's record of the choice is the
//! one that counts, since it can be made on the codespace's page too (choice.rs).
//!
//! The two talk over a Unix socket in the runner's home that only this user can open, a line at a time:
//! `up` (with the terminal it's in) or `down` one way, and what to show the person the other. `up` answers `sign-in` while nobody is
//! signed in to Claude, and nothing has changed then. `signed-in` answers whether somebody is by now.

use crate::runner::Runner;
use crate::say;
use crate::sign_in::{GOES_ON, STANDS_BY, STOPPED_ELSEWHERE};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const FROM_ITS_PAGE: &str = "Stopped from this codespace's page. Your agents can't start here until you \
     run `githost-runner` again; those that were at work here carry on then.";

fn socket(home: &Path) -> PathBuf {
    home.join("standing-by.sock")
}

/// `githost-runner held`, as a shell over ssh opens (ssh-env.sh): the line `held_line` has, or nothing. It never
/// holds the shell up for long.
pub fn say_held(home: &Path) {
    let Ok(mut s) = UnixStream::connect(socket(home)) else {
        return;
    };
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(1)));
    let mut line = String::new();
    if writeln!(s, "held").is_ok()
        && BufReader::new(s).read_line(&mut line).is_ok()
        && !line.trim().is_empty()
    {
        print!("{line}");
    }
}

const NEEDS_SIGN_IN: &str = "sign-in";
const SIGNED_IN: &str = "signed in";
const STOPPED: &str = "stopped";
const STOPPED_UNTOLD: &str = "stopped, untold";

/// The last line of an answer to `setup`, by how it went.
const SET_UP: &str = "set up";
const NOT_SET_UP: &str = "not set up";

/// Whether the githost-runner running here has heard that somebody is signed in to Claude.
fn signed_in(home: &Path) -> bool {
    let Ok(mut s) = UnixStream::connect(socket(home)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(1)));
    let mut line = String::new();
    writeln!(s, "signed-in").is_ok()
        && BufReader::new(s).read_line(&mut line).is_ok()
        && line.trim() == SIGNED_IN
}

/// Whether a codespace's githost-runner is running here.
pub fn here(home: &Path) -> bool {
    UnixStream::connect(socket(home)).is_ok()
}

/// `githost-runner retry-setup` in a codespace: ask its own to run the setup that failed again, and say
/// each step. Whose terminal this is says whose access it runs with. None where this isn't a codespace.
pub fn retry_setup(home: &Path) -> Option<Result<(), String>> {
    let mut s = UnixStream::connect(socket(home)).ok()?;
    let ask = match std::env::var("GITHOST_SESSION")
        .unwrap_or_default()
        .as_str()
    {
        "" => "setup".to_string(),
        session => format!("setup {session}"),
    };
    let gone =
        |e: std::io::Error| format!("this codespace's githost-runner stopped answering: {e}");
    let mut run = || {
        writeln!(s, "{ask}").map_err(gone)?;
        for line in BufReader::new(s.try_clone().map_err(gone)?).lines() {
            match line.map_err(gone)?.as_str() {
                SET_UP => return Ok(true),
                NOT_SET_UP => return Ok(false),
                line => say!("{line}"),
            }
        }
        Err("this codespace's githost-runner stopped before the setup was over".to_string())
    };
    Some(match run() {
        Ok(true) => Ok(()),
        // Said already, above.
        Ok(false) => std::process::exit(1),
        Err(e) => Err(e),
    })
}

/// Answer `githost-runner` typed in this codespace, until the process ends.
pub fn serve(r: &Arc<Runner>, home: &Path) -> std::io::Result<()> {
    let at = socket(home);
    let _ = std::fs::remove_file(&at);
    let l = UnixListener::bind(&at)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o600))?;
    let r = r.clone();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let r = r.clone();
            std::thread::spawn(move || {
                let _ = answer(&r, s);
            });
        }
    });
    Ok(())
}

fn answer(r: &Arc<Runner>, s: UnixStream) -> std::io::Result<()> {
    let mut w = s.try_clone()?;
    // Gone however it goes, it's in front in no terminal.
    let mut front: Option<Front> = None;
    for line in BufReader::new(s).lines() {
        let line = line?;
        let (ask, terminal) = line.split_once(' ').unwrap_or((&line, ""));
        match ask {
            "up" if r.signed_in_now() != Some(true) => writeln!(w, "{NEEDS_SIGN_IN}")?,
            "up" => {
                // Before it stands by, so an agent that comes at once is heard of.
                let news = r.tell_me();
                // The next report says it, where this one didn't reach githost.
                let told = r.stand_by(true);
                if !r.stands_by() && r.choice_heard() {
                    writeln!(w, "{STOPPED_ELSEWHERE}")?;
                    continue;
                }
                if front.is_none() && !terminal.is_empty() {
                    front = Some(Front::new(r, terminal));
                }
                writeln!(w, "{STANDS_BY}")?;
                // As on a person's computer (main.rs), so there's one place to change it.
                writeln!(
                    w,
                    "Up to {} at once (`capacity` in {}).",
                    r.capacity(),
                    crate::trust::shown(&r.home().join("config.json"))
                )?;
                writeln!(w, "{GOES_ON}")?;
                if told.is_err() {
                    writeln!(
                        w,
                        "githost can't be reached just now, so no agent can start here until it can."
                    )?;
                }
                for at_work in r.at_work_here() {
                    writeln!(w, "{at_work} is at work here")?;
                }
                let mut w = w.try_clone()?;
                std::thread::spawn(move || {
                    for line in news {
                        if writeln!(w, "{line}").is_err() {
                            break;
                        }
                    }
                });
            }
            "down" => {
                front = None;
                let told = r.stand_by(false).is_ok();
                writeln!(w, "{}", if told { STOPPED } else { STOPPED_UNTOLD })?;
            }
            "signed-in" => writeln!(
                w,
                "{}",
                if r.signed_in() {
                    SIGNED_IN
                } else {
                    NEEDS_SIGN_IN
                }
            )?,
            "held" => writeln!(w, "{}", r.held_line().unwrap_or_default())?,
            // `setup` from the person's own terminal; `setup <session>` from an agent's, by its key.
            "setup" => {
                let session = Some(terminal).filter(|t| !t.is_empty());
                // Whoever asked may have gone: it goes on without them.
                let done = r.retry_setup(session, &|line| {
                    let _ = writeln!(&w, "{line}");
                });
                writeln!(w, "{}", if done { SET_UP } else { NOT_SET_UP })?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// The terminal a githost-runner is in front in, for as long as it is.
struct Front(Arc<Runner>, String);

impl Front {
    fn new(r: &Arc<Runner>, terminal: &str) -> Self {
        r.front_in(terminal);
        Self(r.clone(), terminal.to_string())
    }
}

impl Drop for Front {
    fn drop(&mut self) {
        self.0.front_gone(&self.1);
    }
}

/// The terminal's title says `githost-runner` until this goes, however it goes.
struct Titled;

impl Titled {
    fn new() -> Self {
        print!("\x1b]0;githost-runner\x07");
        let _ = std::io::stdout().flush();
        Self
    }
}

impl Drop for Titled {
    fn drop(&mut self) {
        print!("\x1b]0;\x07");
        let _ = std::io::stdout().flush();
    }
}

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn stop(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

/// In a codespace, stand by in front of its own githost-runner until Ctrl-C. None where there isn't one:
/// this is a computer, and githost-runner runs as itself. `home` is the codespace's runner's.
/// Whether a codespace's githost-runner is at `home`.
pub fn answers(home: &Path) -> bool {
    UnixStream::connect(socket(home)).is_ok()
}

pub fn front(home: &Path, claude: &str) -> Option<Result<(), String>> {
    let s = UnixStream::connect(socket(home)).ok()?;
    Some(stay(s, home, claude))
}

fn stay(mut s: UnixStream, home: &Path, claude: &str) -> Result<(), String> {
    let gone =
        |e: std::io::Error| format!("this codespace's githost-runner stopped answering: {e}");
    // Only Ctrl-C. A hangup or a SIGTERM ends this at once, saying nothing, which changes nothing.
    // SAFETY: the handler only stores to an atomic.
    unsafe { libc::signal(libc::SIGINT, stop as *const () as libc::sighandler_t) };
    let mut lines = BufReader::new(s.try_clone().map_err(gone)?).lines();
    let up = format!(
        "up {}",
        std::env::var("GITHOST_TERMINAL").unwrap_or_default()
    );
    let mut next = || lines.next().transpose().map_err(gone);
    writeln!(s, "{up}").map_err(gone)?;
    // Its terminal's title while it runs, so its tab and the page's list say which terminal it's in front in.
    let _titled = Titled::new();
    let mut first = next()?;
    if first.as_deref() == Some(NEEDS_SIGN_IN) {
        // Whether anybody is signed in after it is the codespace's runner's to say, below.
        let _ = crate::sign_in::open(claude, crate::sign_in::elsewhere(|| signed_in(home)));
        STOP.store(false, Ordering::SeqCst);
        writeln!(s, "{up}").map_err(gone)?;
        first = next()?;
        if first.as_deref() == Some(NEEDS_SIGN_IN) {
            return Err(
                "nobody is signed in to Claude here yet, so this codespace isn't standing by. \
                        Run `githost-runner` again to sign in"
                    .into(),
            );
        }
    }
    if first.as_deref() == Some(STOPPED_ELSEWHERE) {
        say!("{FROM_ITS_PAGE}");
        return Ok(());
    }
    say!("{}", first.unwrap_or_default());
    let mut asks = s.try_clone().map_err(gone)?;
    std::thread::spawn(move || {
        while !STOP.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        say!("Stopping, and the agents at work here with it…");
        let _ = writeln!(asks, "down");
    });
    while let Some(line) = next()? {
        if line == STOPPED || line == STOPPED_UNTOLD {
            if line == STOPPED_UNTOLD {
                say!(
                    "githost can't be reached just now, so it doesn't know yet. It's told as soon as it \
                     can be; nothing starts here meanwhile."
                );
            }
            say!(
                "Stopped. Your agents can't start in this codespace until you run `githost-runner` again; \
                 those that were at work here carry on then."
            );
            return Ok(());
        }
        if line == STOPPED_ELSEWHERE {
            say!("{FROM_ITS_PAGE}");
            return Ok(());
        }
        say!("{line}");
    }
    Err(
        "this codespace's githost-runner stopped. It stands by again when the codespace is back"
            .into(),
    )
}
