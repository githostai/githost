//! The terminals of a machine: each is a shell on a pty that belongs to the machine, not to the window
//! showing it (program#474). A window joins one, sees its screen as it is, and leaves it running when
//! it goes, so a reload or a closed page ends nothing, a sign-in halfway through least of all.
//!
//! - **Several windows share one.** Each gets what's printed, and any may type. The terminal has the
//!   size the last `resize` asked for, and every window is told it. Joining changes nothing.
//! - **A terminal is its opener's.** An agent's machine may be opened by several people. Through githost,
//!   nobody else lists or joins yours, since its screen may hold what you typed. A program in the machine
//!   still could: it runs as the same user (machine_door.rs).
//! - **Stepping into an agent's session** is a terminal too, which runs what shows that session
//!   (`claude attach`) in place of a shell. The session is Claude Code's, not the terminal's, so ending
//!   the terminal only steps out.
//! - **It ends** when its shell does, when someone ends it, or with the machine. Its screen is never
//!   written anywhere, so a machine that sleeps comes back with its files and no terminals.
//! - **No window can hold it up.** A window says how much it has drawn. One that falls `WINDOW` behind
//!   is sent nothing more until it has caught up, and then the screen as it is by then. So a flood of
//!   output never piles up on its way to a slow one, here or in the Workers between.
//! - **A shell over ssh** (ssh_shell.rs) is one of these too, whose window is its person's own terminal. That
//!   window is the exception to two things above: it's sent everything exactly as printed and answers what
//!   programs ask, and it's waited for when it falls behind, for as long as its connection is heard from.
//!
//! What's printed or typed is never logged.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use alacritty_terminal::vte::ansi::Rgb;

use crate::machine_door::{Pty, Use, frame};
use crate::screen::{Screen, quietly};

/// Tells what runs in a terminal which one it's in.
pub const ID_ENV: &str = "GITHOST_TERMINAL";
/// Terminals running at once on a machine: far more than anyone uses, so a loop can't fill it.
const MAX_TERMINALS: usize = 64;
/// Bytes a window may have been sent and not yet drawn.
const WINDOW: u64 = 512 << 10;
/// How much of a drawn screen goes in one frame.
const PIECE: usize = 256 << 10;
/// What's printed this soon after a new size is a program drawing itself again, not someone's work.
const REDRAWING: Duration = Duration::from_secs(1);
/// How long a shell's last words are waited for once it has ended.
const LAST_WORDS: Duration = Duration::from_millis(500);
/// How long the first command waits for a prompt while what's in front is `Setup::before`, which a line typed
/// has become the shell.
const WAITING: Duration = Duration::from_secs(1);

fn hold<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// What a new terminal runs in.
pub struct Setup<'a> {
    pub shell: &'a str,
    /// Run in place of a shell, found as a login shell finds it.
    pub run: Option<Vec<String>>,
    /// Started in the shell's place, and becomes it (first_shell.rs).
    pub before: Option<Vec<String>>,
    pub folder: &'a Path,
    pub env: &'a [(String, String)],
    pub cols: u16,
    pub rows: u16,
    /// What its screen says before the shell does.
    pub greeting: Option<String>,
    /// What to type into the shell once it's ready, as its person would, unless they've typed already. Asked off the caller's
    /// thread, since finding out may run a program.
    pub first: Option<Box<dyn FnOnce() -> Option<String> + Send>>,
    /// Shown over ssh from its first byte.
    pub ssh: Option<OverSsh>,
}

/// What a shell opened over ssh has besides.
pub struct OverSsh {
    window: Window,
    /// The link it finds its person's forwarded SSH agent at, when they forward one.
    pub agent: Option<PathBuf>,
}

impl OverSsh {
    /// It, its window's id, and the frames to send that window.
    pub fn new(
        agent: Option<PathBuf>,
        connection: Option<u64>,
    ) -> (OverSsh, u64, Receiver<Vec<u8>>) {
        let (window, frames) = Window::new(Some(Ssh { connection }));
        let id = window.id;
        (OverSsh { window, agent }, id, frames)
    }
}

/// A shell whose ssh connection dropped with something still running in it.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Left {
    pub id: String,
    /// What's running, as a person would name it.
    pub running: String,
    /// How long ago it dropped.
    pub seconds: u64,
}

pub struct Terminals {
    /// Tells this start's ids from an earlier start's, which a page may still hold.
    start: String,
    next: AtomicU32,
    all: Mutex<Vec<Arc<Terminal>>>,
    /// What every window is told about the machine, by name (`say`).
    said: Mutex<BTreeMap<&'static str, serde_json::Value>>,
    /// Called when a terminal is used: opened or typed in, or printed to.
    used: Box<dyn Fn(Use) + Send + Sync>,
}

pub struct Terminal {
    pub id: String,
    /// The person who opened it.
    by: String,
    /// The agent's session it shows, when it isn't a shell.
    agent: Option<String>,
    /// The agent's session it works as, as githost names it: none when it's the machine's own.
    works_as: Option<String>,
    /// It was opened over ssh.
    over_ssh: bool,
    ssh_agent: Option<PathBuf>,
    pty: Pty,
    input: SyncSender<Vec<u8>>,
    state: Mutex<State>,
    /// A window has drawn more, or gone.
    drawn: Condvar,
}

impl Terminal {
    /// Wait while a window over ssh is behind, so a program prints no faster than its person's terminal draws.
    /// One whose connection has gone quiet isn't waited for: it's behind, as a page's would be.
    fn wait_for_ssh(&self) {
        let mut state = hold(&self.state);
        while !state.ended {
            let mut waits = false;
            for w in state.windows.iter_mut().filter(|w| !w.behind) {
                let Some(ssh) = &w.ssh else { continue };
                if w.sent - w.drawn > WINDOW {
                    w.behind = ssh.quiet().is_some();
                    waits |= !w.behind;
                }
            }
            if !waits {
                return;
            }
            state = self
                .drawn
                .wait_timeout(state, Duration::from_secs(1))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    /// The link a shell over ssh finds its person's forwarded agent at.
    pub fn ssh_agent(&self) -> Option<&Path> {
        self.ssh_agent.as_deref()
    }

    /// What runs in it besides a shell at its prompt.
    fn running(&self) -> Option<String> {
        let (shell, front) = (self.pty.pid as u32, self.pty.front());
        // The shell itself may be what's busy, in a loop or a question of its own.
        let busy = || front != Some(shell) || !self.pty.editing();
        crate::ports::running_in(shell, front).or_else(|| busy().then(|| "Something".to_string()))
    }
}

struct State {
    screen: Screen,
    windows: Vec<Window>,
    resized: Option<Instant>,
    /// When someone last typed here, or it was opened.
    typed: Instant,
    /// Whether anyone has typed here at all.
    typed_in: bool,
    /// Its shell has ended, so its process id may be another's by now.
    ended: bool,
    /// How its shell ended, as a shell says it (`$?`).
    code: i32,
    /// When its last window went.
    left: Option<Instant>,
}

/// One window on a terminal, and how far behind it is.
struct Window {
    id: u64,
    out: Sender<Vec<u8>>,
    sent: u64,
    drawn: u64,
    behind: bool,
    /// A person's own terminal, over ssh.
    ssh: Option<Ssh>,
}

/// The connection a window over ssh is on (ssh_shell.rs), when it's known.
struct Ssh {
    connection: Option<u64>,
}

impl Ssh {
    /// How long nothing has come over it, once that's long enough to say it was cut.
    fn quiet(&self) -> Option<Duration> {
        self.connection.and_then(crate::ssh_shell::quiet)
    }
}

impl Window {
    fn new(ssh: Option<Ssh>) -> (Window, Receiver<Vec<u8>>) {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let (out, frames) = std::sync::mpsc::channel();
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        (
            Window {
                id,
                out,
                sent: 0,
                drawn: 0,
                behind: false,
                ssh,
            },
            frames,
        )
    }

    fn say(&self, v: &serde_json::Value) {
        let _ = self.out.send(frame(1, v.to_string().as_bytes()));
    }

    fn draw(&mut self, bytes: &[u8]) {
        for piece in bytes.chunks(PIECE) {
            self.sent += piece.len() as u64;
            let _ = self.out.send(frame(2, piece));
        }
    }
}

/// What a window may ask, in a text frame.
#[derive(Debug, PartialEq)]
pub enum Ask {
    Resize(u16, u16),
    Drawn(u64),
    Colors(Option<Rgb>, Option<Rgb>),
    /// What's typed next was typed knowing this: the last `now` this machine gave (`Typing`).
    Knowing(u64),
    End,
}

/// How old what a window last heard from here may be, for what it types with it to be taken.
const TYPED_LATE: u64 = 10_000;

/// A clock in ms that only ever goes forward, through this machine's own sleep too. `Instant` stands still
/// while a Mac sleeps, so a lid closed for hours would look like no time at all.
pub fn clock() -> u64 {
    #[cfg(target_os = "linux")]
    const COUNTS_SLEEP: libc::clockid_t = libc::CLOCK_BOOTTIME;
    #[cfg(not(target_os = "linux"))]
    const COUNTS_SLEEP: libc::clockid_t = libc::CLOCK_MONOTONIC;
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: it writes the timespec it's given, which is ours.
    unsafe { libc::clock_gettime(COUNTS_SLEEP, &mut t) };
    t.tv_sec as u64 * 1000 + t.tv_nsec as u64 / 1_000_000
}

/// What one window types, and whether it's still wanted. A frozen or sleeping computer keeps its connections, and
/// reads what was typed meanwhile when it wakes: a command would run minutes or hours late, with nobody watching.
/// So a window gives back the last time it had from here, and what comes with an old one is refused. Only this
/// machine's clock is read, so nobody else's has to agree with it. After a quiet spell that time is always old:
/// the refusal carries a new one, and the window sends again what it knows was only just typed.
#[derive(Default)]
pub struct Typing {
    /// None for a window that never says, whose typing is taken as it comes.
    knowing: Option<u64>,
    /// Refused, and nothing more is taken until the window knows of it. It's told once.
    refused: bool,
    took: u64,
}

impl Typing {
    pub fn knows(&mut self, now: u64) {
        // One it had before the refusal says nothing new.
        if self.knowing != Some(now) {
            self.refused = false;
        }
        self.knowing = Some(now);
    }

    /// Whether to take `bytes` at `now`, and what to tell the window: `took`, all it has taken on this
    /// connection, and the time to give back.
    pub fn takes(&mut self, bytes: usize, now: u64) -> (bool, Option<serde_json::Value>) {
        let Some(knowing) = self.knowing else {
            return (true, None);
        };
        if self.refused {
            return (false, None);
        }
        if now.saturating_sub(knowing) > TYPED_LATE {
            self.refused = true;
            let said = serde_json::json!({ "took": self.took, "now": now, "refused": true });
            return (false, Some(said));
        }
        self.took += bytes as u64;
        (
            true,
            Some(serde_json::json!({ "took": self.took, "now": now })),
        )
    }
}

/// Read a text frame: None for anything else.
pub fn ask(payload: &[u8]) -> Option<Ask> {
    let v: serde_json::Value = serde_json::from_slice(payload).ok()?;
    if let Some([c, r]) = v["resize"].as_array().map(Vec::as_slice) {
        let side =
            |n: &serde_json::Value| n.as_u64().filter(|n| *n > 0).map(|n| n.min(1000) as u16);
        return Some(Ask::Resize(side(c)?, side(r)?));
    }
    if let Some(n) = v["ack"].as_u64() {
        return Some(Ask::Drawn(n));
    }
    if let Some(n) = v["now"].as_u64() {
        return Some(Ask::Knowing(n));
    }
    if v["colors"].is_object() {
        let color = |name: &str| {
            let hex = v["colors"][name].as_str()?.strip_prefix('#')?;
            let n = u32::from_str_radix(hex, 16)
                .ok()
                .filter(|_| hex.len() == 6)?;
            Some(Rgb {
                r: (n >> 16) as u8,
                g: (n >> 8) as u8,
                b: n as u8,
            })
        };
        return Some(Ask::Colors(color("foreground"), color("background")));
    }
    (v["end"] == true).then_some(Ask::End)
}

/// Which terminal a window asks for.
pub enum Which<'a> {
    /// The first of its person's shells that work as the same one, or a new one when there are none. Never one
    /// opened over ssh, which has a terminal of its own.
    First,
    New,
    Named(&'a str),
    /// The one showing this session of an agent's, or a new one that does.
    Agent(&'a str),
}

impl Terminals {
    pub fn new(used: impl Fn(Use) + Send + Sync + 'static) -> Terminals {
        Terminals {
            start: format!("{:08x}", rand::random::<u32>()),
            next: AtomicU32::new(1),
            all: Mutex::default(),
            said: Mutex::default(),
            used: Box::new(used),
        }
    }

    /// The terminal `by` asks for, and whether it's new. None when it names one that isn't there any
    /// more, or isn't theirs. `works_as` is the agent's session a new one works as. `setup` is asked only
    /// for a new one, and told whether it's their first that works as that.
    pub fn open<'a>(
        self: &Arc<Self>,
        by: &str,
        which: &Which,
        works_as: Option<&str>,
        setup: impl FnOnce(bool) -> Setup<'a>,
    ) -> Result<Option<Arc<Terminal>>, String> {
        // Held until the new one is listed, so two windows opening at once share one first terminal.
        let mut all = hold(&self.all);
        let first = all.iter().find(|t| {
            t.by == by && t.agent.is_none() && !t.over_ssh && t.works_as.as_deref() == works_as
        });
        let is_first = first.is_none();
        match which {
            Which::Named(id) => {
                return Ok(all.iter().find(|t| t.by == by && t.id == *id).cloned());
            }
            Which::First if first.is_some() => return Ok(first.cloned()),
            Which::Agent(id) => {
                let shown = all
                    .iter()
                    .find(|t| t.by == by && t.agent.as_deref() == Some(id));
                if shown.is_some() {
                    return Ok(shown.cloned());
                }
            }
            Which::First | Which::New => {}
        }
        if all.len() >= MAX_TERMINALS {
            return Err(format!(
                "{MAX_TERMINALS} terminals are open here: end one first"
            ));
        }
        let t = self
            .start(by, which, works_as, setup(is_first))
            .map_err(|e| format!("the shell couldn't start: {e}"))?;
        all.push(t.clone());
        drop(all);
        (self.used)(Use::Act);
        self.tell(by);
        Ok(Some(t))
    }

    fn start(
        self: &Arc<Self>,
        by: &str,
        which: &Which,
        works_as: Option<&str>,
        setup: Setup,
    ) -> std::io::Result<Arc<Terminal>> {
        // `"$@"`, so nothing in what's run is read as shell.
        let (program, args) = match (&setup.run, setup.before.as_deref()) {
            (Some(run), _) => {
                let how = ["-c", "exec \"$@\"", "terminal"].map(String::from);
                (setup.shell, [&how[..], run].concat())
            }
            (None, Some([program, args @ ..])) => (program.as_str(), args.to_vec()),
            (None, _) => (setup.shell, Vec::new()),
        };
        let id = format!(
            "{}-{}",
            self.start,
            self.next.fetch_add(1, Ordering::SeqCst)
        );
        let env = [setup.env, &[(ID_ENV.into(), id.clone())]].concat();
        let pty = Pty::spawn(program, &args, setup.folder, &env, setup.cols, setup.rows)?;
        let (reads, mut writes) = (pty.master.try_clone()?, pty.master.try_clone()?);
        let (input, typed) = std::sync::mpsc::sync_channel::<Vec<u8>>(64);
        let mut screen = Screen::new(setup.cols, setup.rows);
        if let Some(lines) = setup.greeting.filter(|_| setup.run.is_none()) {
            screen.feed(lines.replace('\n', "\r\n").as_bytes());
        }
        let (window, ssh_agent) = match setup.ssh {
            Some(OverSsh { window, agent }) => (Some(window), agent),
            None => (None, None),
        };
        let t = Arc::new(Terminal {
            id,
            over_ssh: window.is_some(),
            ssh_agent,
            drawn: Condvar::new(),
            by: by.to_string(),
            agent: match which {
                Which::Agent(id) => Some(id.to_string()),
                _ => None,
            },
            works_as: works_as.map(String::from),
            pty,
            input,
            state: Mutex::new(State {
                screen,
                windows: window.into_iter().collect(),
                resized: None,
                typed: Instant::now(),
                typed_in: false,
                ended: false,
                code: 0,
                left: None,
            }),
        });
        // Typing has its own thread: a program that isn't reading must not stop its output being read.
        std::thread::spawn(move || {
            while let Ok(bytes) = typed.recv() {
                if writes.write_all(&bytes).is_err() {
                    break;
                }
            }
        });
        let (done, finished) = std::sync::mpsc::channel();
        {
            let (all, t) = (self.clone(), t.clone());
            std::thread::spawn(move || {
                all.read(&t, reads);
                let _ = done.send(());
            });
        }
        {
            let (all, t) = (self.clone(), t.clone());
            std::thread::spawn(move || {
                let code = t.pty.wait();
                {
                    let mut state = hold(&t.state);
                    state.ended = true;
                    state.code = code;
                }
                t.drawn.notify_all();
                t.pty.reap();
                // Something it left in the background may hold the pty open for good.
                let _ = finished.recv_timeout(LAST_WORDS);
                all.finish(&t);
            });
        }
        if let Some(first) = setup.first.filter(|_| setup.run.is_none()) {
            let t = t.clone();
            let waits = setup.before.is_some();
            std::thread::spawn(move || {
                let Some(line) = first() else { return };
                let since = Instant::now();
                // With no prompt, what's reading is some program's question, such as one their shell's own
                // setup asks, so it waits for one however long that takes.
                while !t.pty.editing() && !(waits && since.elapsed() > WAITING) {
                    if hold(&t.state).ended {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                // Whoever typed first has the terminal: this would land in the middle of theirs, or answer
                // what a program of theirs is asking. Held, so nothing is typed between looking and typing.
                let state = hold(&t.state);
                if !state.typed_in {
                    let _ = t.input.try_send(format!("{line}\r").into_bytes());
                }
            });
        }
        Ok(t)
    }

    /// Read what a terminal prints until there's no more.
    fn read(&self, t: &Terminal, mut from: std::fs::File) {
        let mut buf = vec![0u8; 64 << 10];
        loop {
            t.wait_for_ssh();
            let mut fd = libc::pollfd {
                fd: from.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: one descriptor, which `from` keeps open through the call.
            let ready = unsafe { libc::poll(&mut fd, 1, 200) };
            if ready == 0 {
                // Quiet, and its shell gone: what still holds the pty has nothing to say here.
                if hold(&t.state).ended {
                    return;
                }
                continue;
            }
            let n = match from.read(&mut buf) {
                Ok(0) => return,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            };
            let mut state = hold(&t.state);
            let (cols, rows) = state.screen.size();
            let fed = quietly(|| state.screen.feed(&buf[..n]));
            let drawing = state.resized.is_some_and(|at| at.elapsed() < REDRAWING);
            // Their own terminal is asked, so it answers.
            let answers = !state.windows.iter().any(|w| w.ssh.is_some() && !w.behind);
            for w in state
                .windows
                .iter_mut()
                .filter(|w| w.ssh.is_some() && !w.behind)
            {
                w.draw(&buf[..n]);
            }
            let titled = match fed {
                Some(fed) => {
                    for w in state.windows.iter_mut().filter(|w| w.ssh.is_none()) {
                        if w.behind {
                            continue;
                        }
                        if w.sent - w.drawn > WINDOW {
                            w.behind = true;
                            continue;
                        }
                        w.draw(&fed.show);
                    }
                    if answers && !fed.answers.is_empty() {
                        // Dropped if a program asks without ever reading what it's told.
                        let _ = t.input.try_send(fed.answers);
                    }
                    fed.titled
                }
                // The emulator failed on it: the terminal goes on, with an empty screen.
                None => {
                    state.screen = Screen::new(cols, rows);
                    for w in state.windows.iter_mut().filter(|w| w.ssh.is_none()) {
                        w.draw(b"\x1bc");
                    }
                    true
                }
            };
            drop(state);
            if !drawing {
                (self.used)(Use::Sign);
            }
            if titled {
                self.tell(&t.by);
            }
        }
    }

    /// A terminal's shell has ended: its windows are told, and it's gone from the list.
    fn finish(&self, t: &Terminal) {
        hold(&self.all).retain(|o| o.id != t.id);
        if let Some(link) = &t.ssh_agent {
            let _ = std::fs::remove_file(link);
        }
        let (windows, code) = {
            let mut state = hold(&t.state);
            (std::mem::take(&mut state.windows), state.code)
        };
        for w in windows {
            w.say(&serde_json::json!({ "ended": true, "code": code }));
            let _ = w.out.send(frame(8, &1000u16.to_be_bytes()));
        }
        self.tell(&t.by);
    }

    /// Everyone with a shell of their own on a page here, the machine's and not an agent's, oldest first.
    pub fn people(&self) -> Vec<String> {
        let mut people: Vec<String> = Vec::new();
        for t in hold(&self.all).iter() {
            if t.agent.is_none() && t.works_as.is_none() && !t.over_ssh && !people.contains(&t.by) {
                people.push(t.by.clone());
            }
        }
        people
    }

    /// How many have opened, those that ended too.
    #[cfg(test)]
    pub fn opened(&self) -> u32 {
        self.next.load(Ordering::SeqCst) - 1
    }

    /// `by`'s terminals, as their windows are told them, oldest first.
    fn list(&self, by: &str) -> serde_json::Value {
        let all: Vec<_> = hold(&self.all)
            .iter()
            .filter(|t| t.by == by)
            .cloned()
            .collect();
        let each: Vec<_> = all
            .iter()
            .map(|t| {
                serde_json::json!({
                    "id": t.id,
                    "title": hold(&t.state).screen.title(),
                    "agent": t.agent.is_some(),
                    "as": t.works_as,
                })
            })
            .collect();
        serde_json::json!({ "terminals": each })
    }

    /// Tell every window of `by`'s which terminals there are.
    fn tell(&self, by: &str) {
        let list = self.list(by);
        let all: Vec<_> = hold(&self.all).clone();
        for t in all.iter().filter(|t| t.by == by) {
            for w in &hold(&t.state).windows {
                w.say(&list);
            }
        }
    }

    /// Tell every window `{name: value}`, whoever's it is, and each one that joins from now on. The same
    /// value again says nothing.
    pub fn say(&self, name: &'static str, value: serde_json::Value) {
        // Held until all are told, so two changes can't reach a window in the wrong order.
        let mut said = hold(&self.said);
        if said.get(name) == Some(&value) {
            return;
        }
        let v = serde_json::json!({ name: &value });
        said.insert(name, value);
        let all: Vec<_> = hold(&self.all).clone();
        for t in &all {
            for w in &hold(&t.state).windows {
                w.say(&v);
            }
        }
    }

    /// Open a window on `t`: its id, and the frames to send it, which begin with the screen as it is.
    pub fn join(&self, t: &Terminal) -> (u64, Receiver<Vec<u8>>) {
        self.join_as(t, None)
    }

    fn join_as(&self, t: &Terminal, ssh: Option<Ssh>) -> (u64, Receiver<Vec<u8>>) {
        let over_ssh = ssh.is_some();
        let (mut w, frames) = Window::new(ssh);
        let id = w.id;
        let mut state = hold(&t.state);
        w.say(&serde_json::json!({ "terminal": t.id, "now": clock() }));
        let (cols, rows) = state.screen.size();
        w.say(&serde_json::json!({ "size": [cols, rows] }));
        if over_ssh {
            w.draw(&quietly(|| state.screen.redraw_over_ssh()).unwrap_or_default());
        } else {
            w.draw(&quietly(|| state.screen.redraw()).unwrap_or_default());
        }
        if state.ended {
            w.say(&serde_json::json!({ "ended": true, "code": state.code }));
            let _ = w.out.send(frame(8, &1000u16.to_be_bytes()));
            return (id, frames);
        }
        state.windows.push(w);
        drop(state);
        let said = hold(&self.said);
        if let Some(w) = hold(&t.state).windows.iter().find(|w| w.id == id) {
            for (name, value) in said.iter() {
                w.say(&serde_json::json!({ *name: value }));
            }
        }
        drop(said);
        // After it's among the windows, so a change since can't be missed.
        let list = self.list(&t.by);
        if let Some(w) = hold(&t.state).windows.iter().find(|w| w.id == id) {
            w.say(&list);
        }
        (id, frames)
    }

    /// The window goes, and the terminal stays.
    pub fn leave(&self, t: &Terminal, window: u64) {
        let mut state = hold(&t.state);
        state.windows.retain(|w| w.id != window);
        if state.windows.is_empty() {
            state.left = Some(Instant::now());
        }
        drop(state);
        t.drawn.notify_all();
    }

    /// `by`'s shells whose ssh connection dropped with something running, the latest first. One that dropped
    /// at its prompt is ended, as ssh ends it anywhere, or they would pile up. A laptop off its network ends no
    /// connection, so one gone quiet counts too, but only as something to go back to.
    pub fn left(&self, by: &str) -> Vec<Left> {
        let all: Vec<_> = hold(&self.all).clone();
        let mut left = Vec::new();
        for t in all.iter().filter(|t| t.by == by && t.over_ssh) {
            let state = hold(&t.state);
            if state.ended {
                continue;
            }
            let gone = state.windows.is_empty();
            // Each window's own quiet; one not quiet, or a page's, is somebody there.
            let quiet = state
                .windows
                .iter()
                .map(|w| w.ssh.as_ref().and_then(Ssh::quiet))
                .collect::<Option<Vec<_>>>();
            let since = if gone {
                state.left.map(|at| at.elapsed())
            } else {
                quiet.and_then(|q| q.into_iter().min())
            };
            let Some(since) = since else { continue };
            let running = t.running();
            drop(state);
            match running {
                Some(running) => left.push(Left {
                    id: t.id.clone(),
                    running,
                    seconds: since.as_secs(),
                }),
                None if gone => end(t),
                None => {}
            }
        }
        left.sort_by_key(|l| l.seconds);
        left
    }

    /// `by`'s shell `id` shown over ssh again, unless it has ended: it, its window, and the frames to send. The
    /// window it had over ssh, on a connection gone quiet, is let go.
    pub fn back_to(
        &self,
        by: &str,
        id: &str,
        connection: Option<u64>,
    ) -> Option<(Arc<Terminal>, u64, Receiver<Vec<u8>>)> {
        let t = hold(&self.all)
            .iter()
            .find(|t| t.by == by && t.over_ssh && t.id == id)
            .cloned()?;
        hold(&t.state).windows.retain(|w| w.ssh.is_none());
        t.drawn.notify_all();
        let (window, frames) = self.join_as(&t, Some(Ssh { connection }));
        Some((t, window, frames))
    }

    /// githost ends the ssh connection `connection`, for `why` (githost/githost#845). Each window on it goes at once,
    /// so it shows nothing more of its shell, and is told why. The shell goes on. Whether there was one.
    pub fn end_ssh(&self, connection: u64, why: &str) -> bool {
        let mut any = false;
        for t in &hold(&self.all).clone() {
            let mut state = hold(&t.state);
            let State {
                screen, windows, ..
            } = &mut *state;
            let had = windows.len();
            windows.retain_mut(|w| {
                if w.ssh.as_ref().and_then(|s| s.connection) != Some(connection) {
                    return true;
                }
                w.draw(&quietly(|| screen.let_go()).unwrap_or_default());
                w.say(&serde_json::json!({ "ending": why }));
                false
            });
            if windows.len() == had {
                continue;
            }
            any = true;
            if windows.is_empty() {
                state.left = Some(Instant::now());
            }
            drop(state);
            t.drawn.notify_all();
        }
        any
    }

    /// Send what someone typed: false once the terminal has ended.
    pub fn typed(&self, t: &Terminal, bytes: Vec<u8>) -> bool {
        (self.used)(Use::Act);
        {
            let mut state = hold(&t.state);
            state.typed = Instant::now();
            state.typed_in = true;
        }
        t.input.send(bytes).is_ok()
    }

    pub fn asked(&self, t: &Arc<Terminal>, window: u64, ask: Ask) {
        match ask {
            Ask::Resize(cols, rows) => {
                let mut state = hold(&t.state);
                let now = (cols.max(2), rows);
                if state.ended || state.screen.size() == now {
                    return;
                }
                if quietly(|| state.screen.resize(now.0, now.1)).is_none() {
                    state.screen = Screen::new(now.0, now.1);
                }
                state.resized = Some(Instant::now());
                t.pty.resize(now.0, now.1);
                for w in &state.windows {
                    w.say(&serde_json::json!({ "size": [now.0, now.1] }));
                }
            }
            Ask::Drawn(n) => {
                let mut state = hold(&t.state);
                let State {
                    screen, windows, ..
                } = &mut *state;
                let Some(w) = windows.iter_mut().find(|w| w.id == window) else {
                    return;
                };
                w.drawn = n.clamp(w.drawn, w.sent);
                t.drawn.notify_all();
                if w.behind && w.sent - w.drawn < WINDOW / 4 {
                    w.behind = false;
                    let over_ssh = w.ssh.is_some();
                    let drawn = quietly(|| {
                        if over_ssh {
                            screen.redraw_over_ssh()
                        } else {
                            screen.redraw()
                        }
                    });
                    w.draw(&drawn.unwrap_or_default());
                }
            }
            Ask::Colors(foreground, background) => {
                hold(&t.state).screen.colors(foreground, background);
            }
            // Kept by the connection it came on (machine_door.rs).
            Ask::Knowing(_) => {}
            Ask::End => end(t),
        }
    }

    /// Tell one window something, in its turn among what it's drawn.
    pub fn tell_window(&self, t: &Terminal, window: u64, v: &serde_json::Value) {
        if let Some(w) = hold(&t.state).windows.iter().find(|w| w.id == window) {
            w.say(v);
        }
    }

    /// Whether any terminal is open, whoever's.
    pub fn any(&self) -> bool {
        !hold(&self.all).is_empty()
    }

    /// When someone who has the agent's session `id` open now last typed in it.
    pub fn last_told(&self, id: &str) -> Option<Instant> {
        let all: Vec<_> = hold(&self.all).clone();
        all.iter()
            .filter(|t| t.agent.as_deref() == Some(id))
            .filter_map(|t| {
                let state = hold(&t.state);
                (!state.windows.is_empty()).then_some(state.typed)
            })
            .max()
    }

    /// End every terminal of `by`'s: they may no longer open this machine.
    pub fn end_all(&self, by: &str) {
        let all: Vec<_> = hold(&self.all).clone();
        for t in all.iter().filter(|t| t.by == by) {
            end(t);
        }
    }
}

/// Hang a terminal's shell up, as closing a terminal's window does, and kill it if it stays.
fn end(t: &Arc<Terminal>) {
    let signal = |t: &Terminal, s: libc::c_int| {
        // Under the lock: while it hasn't ended, its process id is still its own.
        let state = hold(&t.state);
        if !state.ended {
            t.pty.signal(s);
        }
        state.ended
    };
    if !signal(t, libc::SIGHUP) {
        let t = t.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(1));
            signal(&t, libc::SIGKILL);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a terminal shows of `cat`, which reads and never edits as a shell's prompt does: as what's in
    /// front, or (`waits`) as what waits to become the shell.
    fn shown(waits: bool, typed: Option<&str>) -> String {
        let terminals = Arc::new(Terminals::new(|_| {}));
        let t = terminals
            .open("7", &Which::First, None, |_| Setup {
                shell: "/bin/cat",
                run: None,
                before: waits.then(|| vec!["/bin/cat".into()]),
                folder: Path::new("/"),
                env: &[],
                cols: 80,
                rows: 24,
                greeting: None,
                first: Some(Box::new(|| Some("githosts".into()))),
                ssh: None,
            })
            .unwrap()
            .unwrap();
        let (_, frames) = terminals.join(&t);
        if let Some(line) = typed {
            terminals.typed(&t, format!("{line}\r").into_bytes());
        }
        let mut seen = Vec::new();
        let since = Instant::now();
        while since.elapsed() < WAITING + Duration::from_secs(2) {
            if let Ok(f) = frames.recv_timeout(Duration::from_millis(100)) {
                seen.extend(f);
            }
        }
        terminals.asked(&t, 0, Ask::End);
        String::from_utf8_lossy(&seen).into_owned()
    }

    #[test]
    fn typing_is_taken_by_how_old_what_the_window_knew_is() {
        let mut t = Typing::default();
        // One that never says, as a page loaded before this doesn't.
        assert_eq!(t.takes(3, 99_000), (true, None));
        t.knows(1_000);
        let took = |n: u64, now: u64| Some(serde_json::json!({ "took": n, "now": now }));
        assert_eq!(t.takes(2, 11_000), (true, took(2, 11_000)));
        // The computer slept. Every key on its way is refused, and it's said once.
        let (taken, said) = t.takes(1, 11_001);
        assert!(!taken);
        assert_eq!(
            said,
            Some(serde_json::json!({ "took": 2, "now": 11_001, "refused": true }))
        );
        assert_eq!(t.takes(1, 11_002), (false, None));
        // Saying the old one again lets nothing in; the new one does.
        t.knows(1_000);
        assert_eq!(t.takes(1, 11_003), (false, None));
        t.knows(11_001);
        assert_eq!(t.takes(4, 11_100), (true, took(6, 11_100)));
        let then = clock();
        assert!(then > 0 && clock() >= then);
    }

    #[test]
    fn the_first_line_never_answers_a_program_or_joins_its_persons_own() {
        assert!(shown(true, None).contains("githosts"));
        assert!(!shown(false, None).contains("githosts"));
        let theirs = shown(true, Some("mine"));
        assert!(theirs.contains("mine"), "{theirs}");
        assert!(!theirs.contains("githosts"), "{theirs}");
    }
}
