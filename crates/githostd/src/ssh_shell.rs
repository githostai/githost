//! The shell a person has over `gh codespace ssh`: one of the machine's own (terminals.rs), which ssh only
//! shows (githost/githost#738). An update of githost cuts every connection, and so does a laptop's lid. The
//! shell and what runs in it go on, and the next `gh codespace ssh` offers them back.
//!
//! `githost-runner ssh-shell` runs in the login shell sshd starts (ssh-env.sh), and carries the bytes
//! between it and githostd over a Unix socket in the runner's home that only this user can open.
//!
//! - **Nothing it carries is changed.** The person's own terminal answers what programs ask of it, and what's
//!   printed waits for it, as over ssh alone. So scrolling, keys and colors are theirs.
//! - **What's asked, and when:** a shell whose connection dropped with something still running is offered.
//!   One that dropped at its prompt is ended, as ssh ends it anywhere. One open elsewhere is left alone.
//! - **A laptop off its network closes nothing,** so its connection stands until its keepalives have gone two
//!   minutes without an answer (tunnel.rs). One nothing has come over for `QUIET` is offered back already.
//! - **Only a person's own login shell comes here.** A command, `cp`, an editor's connection and a shell opened
//!   inside this one don't. Where this can't be done, the login shell goes on by itself.
//!
//! The two talk a line of JSON at a time until a shell is open: `{by}`, answered `{left}`, then `Open`,
//! answered `{ok}`, `{gone}` or `{error}`. After that come the frames of the page's terminals (machine_door.rs).

use crate::machine_door::{frame, login_shell, read_frame};
use crate::terminals::{Left, OverSsh, Setup, Terminals, Which, ask};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Who is connected, in the environment of a session's login shell (machine_door.rs).
pub const BY_ENV: &str = "GITHOST_SSH_BY";
/// Which connection it is (`Connection`), beside that.
const CONNECTION_ENV: &str = "GITHOST_SSH_CONNECTION";
/// The home of the githost-runner that answers it here (`serve`). Said, as which one that is depends on whose
/// machine this is, and a session's environment doesn't have that.
pub const HOME_ENV: &str = "GITHOST_SSH_HOME";
/// The session's PATH, which a login shell's own profile would replace (ssh-env.sh).
const PATH_ENV: &str = "GITHOST_SSH_PATH";
/// The connection's own, or the login shell's: not the new shell's.
const NOT_ITS_OWN: &[&str] = &[
    BY_ENV,
    HOME_ENV,
    CONNECTION_ENV,
    PATH_ENV,
    "GITHOST_SSH_ENV",
    "BASH_ENV",
    "SHLVL",
    "PWD",
    "OLDPWD",
    "_",
];
const AGENT_ENV: &str = "SSH_AUTH_SOCK";
/// Where the program says how the shell ended, to the login shell that started it (ssh-env.sh). Anything else that
/// becomes of it, its own failure included, leaves that shell to go on by itself: a person can always get in.
const ENDED_FD: i32 = 3;
/// A connection nothing has come over for this long was cut: its keepalives go out every five seconds.
const QUIET: Duration = Duration::from_secs(8);
/// How long githostd may take to answer before the login shell goes on by itself.
const ANSWERS: Duration = Duration::from_secs(5);

/// When each open connection was last heard from.
static HEARD: Mutex<BTreeMap<u64, Instant>> = Mutex::new(BTreeMap::new());

fn heard() -> MutexGuard<'static, BTreeMap<u64, Instant>> {
    HEARD.lock().unwrap_or_else(|e| e.into_inner())
}

/// One connection of a person's, from its start to its end.
pub struct Connection(u64);

impl Connection {
    pub fn open() -> Connection {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let c = Connection(NEXT.fetch_add(1, Ordering::Relaxed));
        c.heard();
        c
    }

    pub fn id(&self) -> u64 {
        self.0
    }

    /// Something came over it.
    pub fn heard(&self) {
        heard().insert(self.0, Instant::now());
    }

    /// What tells a session's login shell which one it's on.
    pub fn env(&self) -> (String, String) {
        (CONNECTION_ENV.into(), self.0.to_string())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        heard().remove(&self.0);
    }
}

/// How long nothing has come over connection `id`, once that's long enough to say it was cut. One that has ended
/// was cut just now: what it held is about to go.
pub fn quiet(id: u64) -> Option<Duration> {
    match heard().get(&id) {
        Some(at) => Some(at.elapsed()).filter(|q| *q >= QUIET),
        None => Some(Duration::ZERO),
    }
}

fn socket(home: &Path) -> PathBuf {
    home.join("ssh-shell.sock")
}

/// Where each shell finds its person's forwarded SSH agent: a link, pointed at each connection's own.
fn agents(home: &Path) -> PathBuf {
    home.join("ssh-agents")
}

#[derive(Serialize, Deserialize)]
struct Hello {
    by: String,
}

#[derive(Serialize, Deserialize)]
struct Lefts {
    left: Vec<Left>,
}

/// A shell asked for: the one left from before, or a new one.
#[derive(Serialize, Deserialize)]
struct Open {
    back_to: Option<String>,
    connection: Option<u64>,
    env: Vec<(String, String)>,
    folder: PathBuf,
    cols: u16,
    rows: u16,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Opened {
    Ok,
    /// The one left from before has ended meanwhile.
    Gone,
    Error(String),
}

fn say(mut w: impl Write, v: &impl Serialize) -> std::io::Result<()> {
    writeln!(w, "{}", serde_json::to_string(v)?)
}

fn hear<T: for<'a> Deserialize<'a>>(r: &mut impl BufRead) -> std::io::Result<T> {
    let mut line = String::new();
    r.read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

/// Answer the login shells of ssh sessions here, until the process ends.
pub fn serve(terminals: &Arc<Terminals>, home: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::remove_dir_all(agents(home));
    std::fs::create_dir_all(agents(home))?;
    let at = socket(home);
    let _ = std::fs::remove_file(&at);
    let l = UnixListener::bind(&at)?;
    std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o600))?;
    let (terminals, home) = (terminals.clone(), home.to_path_buf());
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (terminals, home) = (terminals.clone(), home.clone());
            std::thread::spawn(move || {
                let _ = answer(&terminals, &home, s);
            });
        }
    });
    Ok(())
}

/// Point `link` at this connection's forwarded agent.
fn point(link: &Path, env: &[(String, String)]) {
    let Some((_, to)) = env.iter().find(|(k, _)| k == AGENT_ENV) else {
        return;
    };
    let _ = std::fs::remove_file(link);
    let _ = std::os::unix::fs::symlink(to, link);
}

fn answer(terminals: &Arc<Terminals>, home: &Path, s: UnixStream) -> std::io::Result<()> {
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    let Hello { by } = hear(&mut r)?;
    say(
        &w,
        &Lefts {
            left: terminals.left(&by),
        },
    )?;
    let (t, window, frames) = loop {
        let asked: Open = hear(&mut r)?;
        if let Some(id) = &asked.back_to {
            // Named, so nothing is ever set up here.
            let there = terminals.back_to(&by, id, asked.connection);
            let Some((t, window, frames)) = there else {
                say(&w, &Opened::Gone)?;
                continue;
            };
            if let Some(link) = t.ssh_agent() {
                point(link, &asked.env);
            }
            say(&w, &Opened::Ok)?;
            break (t, window, frames);
        }
        let (ssh, window, frames) = OverSsh::new(
            asked
                .env
                .iter()
                .any(|(k, _)| k == AGENT_ENV)
                .then(|| agents(home).join(format!("{:08x}", rand::random::<u32>()))),
            asked.connection,
        );
        let mut env = asked.env;
        if let Some(link) = &ssh.agent {
            point(link, &env);
            for (_, v) in env.iter_mut().filter(|(k, _)| k == AGENT_ENV) {
                *v = link.to_string_lossy().into_owned();
            }
        }
        let shell = login_shell(&env);
        let opened = terminals.open(&by, &Which::New, None, |_| Setup {
            shell: &shell,
            run: None,
            before: None,
            folder: &asked.folder,
            env: &env,
            cols: asked.cols.clamp(2, 1000),
            rows: asked.rows.clamp(1, 1000),
            greeting: None,
            first: None,
            ssh: Some(ssh),
        });
        match opened {
            Ok(Some(t)) => {
                say(&w, &Opened::Ok)?;
                break (t, window, frames);
            }
            Ok(None) => return Ok(()),
            Err(why) => return say(&w, &Opened::Error(why)),
        }
    };
    let sending = std::thread::spawn(move || {
        for f in frames {
            if w.write_all(&f).is_err() {
                break;
            }
        }
        let _ = w.shutdown(std::net::Shutdown::Both);
    });
    while let Ok(f) = read_frame(&mut r) {
        let open = match f.opcode {
            1 => {
                if let Some(a) = ask(&f.payload) {
                    terminals.asked(&t, window, a);
                }
                true
            }
            2 => terminals.typed(&t, f.payload),
            _ => true,
        };
        if !open {
            break;
        }
    }
    terminals.leave(&t, window);
    let _ = sending.join();
    Ok(())
}

/// How long ago, as a person says it.
fn ago(seconds: u64) -> String {
    let some = |n: u64, one: &str, many: &str| match n {
        1 => format!("{one} ago"),
        n => format!("{n} {many} ago"),
    };
    match seconds {
        0..60 => "less than a minute ago".into(),
        60..3600 => some(seconds / 60, "a minute", "minutes"),
        _ => some(seconds / 3600, "an hour", "hours"),
    }
}

/// What a person is asked when shells were left from before.
fn question(left: &[Left]) -> String {
    if let [one] = left {
        return format!(
            "Your connection dropped {}. {} is still running.\nEnter to go back to it, or n for a new shell: ",
            ago(one.seconds),
            one.running
        );
    }
    let mut q = String::from("Your connection dropped, and these are still running:\n");
    for (i, l) in left.iter().enumerate() {
        q.push_str(&format!(
            "  {}. {} (dropped {})\n",
            i + 1,
            l.running,
            ago(l.seconds)
        ));
    }
    q.push_str("Enter to go back to 1, another number, or n for a new shell: ");
    q
}

/// What they answered: which one, a new shell (`Some(None)`), or neither.
fn chosen(left: &[Left], line: &str) -> Option<Option<usize>> {
    match line.trim() {
        "" => Some(Some(0)),
        // Ctrl-C (`Asking`) is no to what's asked, and they came for a shell.
        "n" | "N" => Some(None),
        _ if line.contains('\x03') => Some(None),
        n => n
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=left.len()).contains(n))
            .map(|n| Some(n - 1)),
    }
}

fn choose(left: &[Left]) -> std::io::Result<Option<String>> {
    if left.is_empty() {
        return Ok(None);
    }
    let _asking = Terminal::new(|t| {
        t.c_lflag &= !libc::ISIG;
        t.c_cc[libc::VEOL] = 3;
    })?;
    loop {
        print!("{}", question(left));
        std::io::stdout().flush()?;
        // One read is one line of a terminal's, and Ctrl-C ends one with no newline to wait for.
        let mut line = [0; 256];
        let n = std::io::stdin().read(&mut line)?;
        if n == 0 {
            println!();
            return Ok(None);
        }
        if let Some(which) = chosen(left, &String::from_utf8_lossy(&line[..n])) {
            return Ok(which.map(|i| left[i].id.clone()));
        }
    }
}

/// A frame to githostd. Its reader takes a page's, which are masked: with zeros, that's the bytes as they are.
fn to_githostd(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = frame(opcode, payload);
    let head = f.len() - payload.len();
    f[1] |= 0x80;
    f.splice(head..head, [0; 4]);
    f
}

/// A frame from githostd.
fn from_githostd(r: &mut impl Read) -> std::io::Result<(u8, Vec<u8>)> {
    let mut h = [0u8; 2];
    r.read_exact(&mut h)?;
    let len = match h[1] {
        126 => {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            u64::from(u16::from_be_bytes(b))
        }
        127 => {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            u64::from_be_bytes(b)
        }
        n => u64::from(n),
    };
    let mut payload = vec![0u8; len as usize];
    r.read_exact(&mut payload)?;
    Ok((h[0] & 0x0f, payload))
}

/// The person's terminal set another way, until this is dropped.
pub(crate) struct Terminal(libc::termios);

impl Terminal {
    pub(crate) fn new(set: impl FnOnce(&mut libc::termios)) -> std::io::Result<Terminal> {
        // SAFETY: a termios is plain numbers, and tcgetattr fills it in.
        unsafe {
            let mut was: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(0, &mut was) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            let mut now = was;
            set(&mut now);
            if libc::tcsetattr(0, libc::TCSANOW, &now) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Terminal(was))
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        // SAFETY: the settings tcgetattr gave.
        unsafe { libc::tcsetattr(0, libc::TCSADRAIN, &self.0) };
    }
}

fn window_size() -> (u16, u16) {
    // SAFETY: a winsize is plain numbers, and the call fills it in.
    let ws = unsafe {
        let mut ws: libc::winsize = std::mem::zeroed();
        libc::ioctl(0, libc::TIOCGWINSZ as _, &mut ws);
        ws
    };
    match (ws.ws_col, ws.ws_row) {
        (0, _) | (_, 0) => (80, 24),
        size => size,
    }
}

/// Written to when the person's window changes size.
static RESIZED: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_resize(_: libc::c_int) {
    let fd = RESIZED.load(Ordering::Relaxed);
    // SAFETY: write is async-signal-safe, and the byte lives through the call.
    unsafe { libc::write(fd, [0u8].as_ptr().cast(), 1) };
}

/// Show one of the machine's shells in the terminal this runs in, and say how it ended to who started this.
pub fn show() -> std::io::Result<()> {
    use std::os::fd::FromRawFd;
    let code = open()?;
    // SAFETY: the descriptor the login shell opened for this and nothing here uses; when there's none, writing fails.
    let mut to = unsafe { std::fs::File::from_raw_fd(ENDED_FD) };
    writeln!(to, "{code}")
}

fn open() -> std::io::Result<i32> {
    let by = std::env::var(BY_ENV).map_err(std::io::Error::other)?;
    let home = std::env::var(HOME_ENV).map_err(std::io::Error::other)?;
    let s = UnixStream::connect(socket(Path::new(&home)))?;
    s.set_read_timeout(Some(ANSWERS))?;
    let mut r = BufReader::new(s.try_clone()?);
    say(&s, &Hello { by })?;
    let Lefts { left } = hear(&mut r)?;
    let mut back_to = choose(&left)?;
    let mut env: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, _)| !NOT_ITS_OWN.contains(&k.as_str()))
        .collect();
    if let Ok(path) = std::env::var("PATH") {
        env.push((PATH_ENV.into(), path));
    }
    let folder = std::env::current_dir()?;
    let (cols, rows) = window_size();
    let connection = std::env::var(CONNECTION_ENV)
        .ok()
        .and_then(|c| c.parse().ok());
    loop {
        let asked = Open {
            back_to: back_to.clone(),
            connection,
            env: env.clone(),
            folder: folder.clone(),
            cols,
            rows,
        };
        say(&s, &asked)?;
        match hear(&mut r)? {
            Opened::Ok => break,
            Opened::Gone => {
                println!("That one has ended since. This is a new shell.");
                back_to = None;
            }
            Opened::Error(why) => return Err(std::io::Error::other(why)),
        }
    }
    s.set_read_timeout(None)?;
    // Each key passed on as it's pressed.
    // SAFETY: cfmakeraw only changes the termios it's given.
    let raw = Terminal::new(|t| unsafe { libc::cfmakeraw(t) })?;
    if back_to.is_some() {
        // Its screen is drawn over this one: what's here goes up into what can be scrolled back to.
        let mut out = std::io::stdout();
        out.write_all("\r\n".repeat(rows.into()).as_bytes())?;
        out.flush()?;
    }
    let (code, ending) = carry(r, s, back_to.is_some());
    drop(raw);
    if let Some(why) = ending {
        let why: String = why.chars().filter(|c| !c.is_control()).collect();
        println!("\n{why}");
    }
    Ok(code)
}

/// How ssh itself ends when its connection does.
const CONNECTION_ENDED: i32 = 255;

/// Carry what's typed and printed until the shell ends: how it did. Or until githost ends the connection: why.
fn carry(mut r: BufReader<UnixStream>, s: UnixStream, resize: bool) -> (i32, Option<String>) {
    let to = Arc::new(Mutex::new(s));
    let send = |to: &Mutex<UnixStream>, f: Vec<u8>| {
        to.lock()
            .unwrap_or_else(|e| e.into_inner())
            .write_all(&f)
            .is_ok()
    };
    let sized = |(cols, rows): (u16, u16)| {
        to_githostd(
            1,
            serde_json::json!({ "resize": [cols, rows] })
                .to_string()
                .as_bytes(),
        )
    };
    // The shell's size, which its person's page may have changed.
    let its = Arc::new(Mutex::new(window_size()));
    let mut pipe = [0; 2];
    // SAFETY: pipe fills in two descriptors, kept open until the process ends; the handler only writes.
    unsafe {
        if libc::pipe(pipe.as_mut_ptr()) == 0 {
            RESIZED.store(pipe[1], Ordering::Relaxed);
            libc::signal(
                libc::SIGWINCH,
                on_resize as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
    }
    if resize {
        send(&to, sized(window_size()));
    }
    {
        let (to, its) = (to.clone(), its.clone());
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 << 10];
            loop {
                let mut fds = [0, pipe[0]].map(|fd| libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                });
                // SAFETY: two descriptors, open for as long as the process is.
                if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
                    continue;
                }
                if fds[1].revents != 0 {
                    // SAFETY: the buffer is ours and as long as said.
                    unsafe { libc::read(pipe[0], buf.as_mut_ptr().cast(), buf.len()) };
                    send(&to, sized(window_size()));
                }
                if fds[0].revents == 0 {
                    continue;
                }
                // SAFETY: as above.
                let n = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
                if n <= 0 {
                    // The connection has gone, and this with it. The shell stays.
                    let s = to.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = s.shutdown(std::net::Shutdown::Both);
                    return;
                }
                // Whoever types has the shell at their size.
                let mine = window_size();
                if *its.lock().unwrap_or_else(|e| e.into_inner()) != mine {
                    send(&to, sized(mine));
                }
                send(&to, to_githostd(2, &buf[..n as usize]));
            }
        });
    }
    let mut out = std::fs::File::from(
        std::os::fd::AsFd::as_fd(&std::io::stdout())
            .try_clone_to_owned()
            .expect("stdout is open"),
    );
    let (mut code, mut drawn) = (1, 0u64);
    while let Ok((opcode, payload)) = from_githostd(&mut r) {
        match opcode {
            1 => {
                let v: serde_json::Value = serde_json::from_slice(&payload).unwrap_or_default();
                if let (Some(c), Some(l)) = (v["size"][0].as_u64(), v["size"][1].as_u64()) {
                    *its.lock().unwrap_or_else(|e| e.into_inner()) = (c as u16, l as u16);
                }
                if let Some(c) = v["code"].as_i64() {
                    code = c as i32;
                }
                if let Some(why) = v["ending"].as_str() {
                    return (CONNECTION_ENDED, Some(why.to_string()));
                }
            }
            2 => {
                if out.write_all(&payload).is_err() {
                    break;
                }
                drawn += payload.len() as u64;
                let ack = serde_json::json!({ "ack": drawn }).to_string();
                send(&to, to_githostd(1, ack.as_bytes()));
            }
            8 => break,
            _ => {}
        }
    }
    (code, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn left(running: &str, seconds: u64) -> Left {
        Left {
            id: running.into(),
            running: running.into(),
            seconds,
        }
    }

    #[test]
    fn it_asks_as_a_person_would_say_it() {
        assert_eq!(
            question(&[left("npm test", 190)]),
            "Your connection dropped 3 minutes ago. npm test is still running.\nEnter to go back to it, or n for a new shell: "
        );
        assert_eq!(
            question(&[left("npm test", 5), left("vim", 3700)]),
            "Your connection dropped, and these are still running:\n  1. npm test (dropped less than a minute ago)\n  2. vim (dropped an hour ago)\nEnter to go back to 1, another number, or n for a new shell: "
        );
    }

    #[test]
    fn enter_goes_back_and_what_isnt_an_answer_is_asked_again() {
        let two = [left("a", 1), left("b", 2)];
        assert_eq!(chosen(&two, "\n"), Some(Some(0)));
        assert_eq!(chosen(&two, "2\n"), Some(Some(1)));
        assert_eq!(chosen(&two, "n\n"), Some(None));
        assert_eq!(chosen(&two, "3\n"), None);
        assert_eq!(chosen(&two, "0\n"), None);
        assert_eq!(chosen(&two, "what\n"), None);
        assert_eq!(chosen(&two, "\x03"), Some(None));
    }

    #[test]
    fn its_frames_are_read_by_the_reader_a_page_has() {
        for n in [0, 5, 125, 126, 70_000] {
            let sent = vec![7u8; n];
            let f = read_frame(&mut to_githostd(2, &sent).as_slice()).unwrap();
            assert_eq!((f.opcode, f.payload), (2, sent.clone()));
            let back = from_githostd(&mut frame(2, &sent).as_slice()).unwrap();
            assert_eq!(back, (2, sent));
        }
    }
}
