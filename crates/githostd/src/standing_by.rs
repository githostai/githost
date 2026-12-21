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
//! signed in to Claude, and nothing has changed then.

use crate::runner::Runner;
use crate::sign_in::STANDS_BY;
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

/// What a codespace adds to it, where closing the page is what people wonder about.
pub const GOES_ON: &str = "It goes on when you close this page or your laptop.";

const NEEDS_SIGN_IN: &str = "sign-in";
const STOPPED: &str = "stopped";
const STOPPED_UNTOLD: &str = "stopped, untold";
pub const STOPPED_ELSEWHERE: &str = "stopped, from its page";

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
                    "Up to {} at once: change `capacity` in {} for more or fewer.",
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
pub fn front(home: &Path, claude: &str) -> Option<Result<(), String>> {
    let s = UnixStream::connect(socket(home)).ok()?;
    Some(stay(s, claude))
}

fn stay(mut s: UnixStream, claude: &str) -> Result<(), String> {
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
        let _ = crate::sign_in::open(claude);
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
        println!("{FROM_ITS_PAGE}");
        return Ok(());
    }
    println!("{}", first.unwrap_or_default());
    let mut asks = s.try_clone().map_err(gone)?;
    std::thread::spawn(move || {
        while !STOP.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        println!("Stopping, and the agents at work here with it…");
        let _ = writeln!(asks, "down");
    });
    while let Some(line) = next()? {
        if line == STOPPED || line == STOPPED_UNTOLD {
            if line == STOPPED_UNTOLD {
                println!(
                    "githost can't be reached just now, so it doesn't know yet. It's told as soon as it \
                     can be; nothing starts here meanwhile."
                );
            }
            println!(
                "Stopped. Your agents can't start in this codespace until you run `githost-runner` again; \
                 those that were at work here carry on then."
            );
            return Ok(());
        }
        if line == STOPPED_ELSEWHERE {
            println!("{FROM_ITS_PAGE}");
            return Ok(());
        }
        println!("{line}");
    }
    Err(
        "this codespace's githost-runner stopped. It stands by again when the codespace is back"
            .into(),
    )
}
