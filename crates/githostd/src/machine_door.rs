//! The machine door: how a person opens an agent's machine from githost's pages (program#394,
//! "Open its machine"): its files, and a shell in it.
//!
//! githost's ContainerDomain reaches it on the container's port `PORT` and nothing else does from
//! outside. In a container it listens on every address: Cloudflare's `getTcpPort` comes in on the
//! container's own interface and can't reach a listener on 127.0.0.1 alone, and a container takes no
//! connection from anywhere but its Durable Object. Anywhere else, such as a person's own computer, it
//! listens on loopback only, off the network around it. Inside the machine, the agent itself and the
//! pages its browser opens can reach the door too, so it asks for two things no page can give it:
//! - `x-githost-door: <key>`, the key githost set for this container's start in `GITHOSTD_DOOR_KEY`
//!   (a page can't set a custom header on a cross-origin request, a WebSocket's included). With
//!   no key set the door doesn't open.
//! - no `Origin` header at all: a browser sends one on every cross-origin request and every
//!   WebSocket; the DO sends none.
//!
//! **The key keeps out pages, not the machine's own programs.** All of them run as one user, and the key
//! stays readable to it in `/proc/<githostd>/environ`. So the agent can reach the files and a shell, which
//! it has anyway, and also a person's terminal, naming them: what's on its screen, and typing in it.
//! Terminals are kept apart by person through githost, never from a process inside.
//!
//! Routes (plain HTTP/1.1, one request a connection):
//! - `GET /health`: 200.
//! - `GET /ls?path=`: the folder's entries as JSON, at most `MAX_ENTRIES`. `names` tells this listing's names from
//!   another's, for `/watch`; absent when it's cut short. `cloning` is true while a person's codespace waits for its
//!   repository, and what's listed is their home; `history` is `coming` once it's there with its
//!   newest commits alone, and `missing` if the rest couldn't be brought.
//! - `GET /file?path=&offset=&length=`: a file's bytes, at most `MAX_READ`; a negative offset
//!   counts from the end. `x-size` and `x-mtime` say the whole file's; `Content-Digest` (RFC 9530,
//!   `sha-256=:<base64>:`) is the bytes answered's, so the reader can check what reached it.
//!   When the answer is the whole file, `ETag` is its sha-256 too, to send back as `If-Match`; a reader of
//!   a longer one hashes the parts it put together.
//! - `PUT /file?path=`: write the body there (`Content-Length` or chunked, at most `MAX_WRITE`), making the
//!   folders above it. With `If-None-Match: *`, 412 if something is there. With `Content-Digest`,
//!   bytes that don't match its sha-256 are never kept: 422 `damaged`, to be sent again.
//!   With `If-Match: "<base64 sha-256>"`, saved only while the file still holds exactly those bytes: else
//!   412, nothing written, with the file as it is now and its `ETag` (past `MAX_READ`, the `ETag` and why),
//!   or 410 when it's gone. `replace` says what that covers. A write that's kept answers its own `ETag`.
//! - `PUT /file?path=&act=`: no body. `folder` makes one, and those above it. `move` renames `from=` to it. Either is
//!   412 when something's there. `remove` deletes it, a folder with all that's in it; with `If-Match`, a file only
//!   while it's as the page last saw it, else 412 `changed`. A link is moved or deleted as itself.
//! - `/draft`: what the person this call is by has typed and not saved (unsaved.rs), each tab's apart. `PUT
//!   ?path=&tab=` with `{etag, base?, text}` keeps it: the version it started from, sent as `base` the first time
//!   (409 `base` when it isn't here), and the words. `GET` lists them, `GET ?path=&tab=` answers one with both texts,
//!   `PUT ?path=&tab=&act=remove` lets it go, and so does a `PUT /file` with that `tab`. `GET ?path=&saved=1`: that
//!   person's last save of the file, with what it was `over`. `x-githost-by` names them. Only of the machine's own
//!   folder: with `as=` it's 404.
//! - `PUT /commit?path=<clone>&author_name=&author_email=` with `{files?, message?, branch?, push?, shown?}`: commits those
//!   files as that person, on a new `branch` when it's given, and pushes as them, only while the clone is where
//!   `shown`, `{branch, tip}`, says it is (commit.rs). Answers a JSON object a line:
//!   `{said}` as git prints, then `{done: {commit, pushed, why}}`. In an agent's machine it commits and never pushes
//!   (`agents-machine`), since git is signed in as the agent there.
//! - `GET /tar?path=`: the folder as a .tar.gz, streamed, with no digest: gzip's CRC-32 is its only
//!   check.
//! - `GET /lately?within=`: files changed in the last `within` seconds that git isn't told to ignore, newest first, as
//!   `{entries: [{path, type, size, mtime}], truncated}` with `path` relative to the folder.
//! - `GET /names?ignored=`: every file's path, with an `ETag` (find.rs).
//! - `GET /search?case=&word=&regex=&include=&ignored=&page=`: the lines that match, a file at a time as
//!   they're found (find.rs). A flag is on when it's `1`.
//!   What either looks for is in the header `x-githost-find`, percent-encoded: a request's address is kept
//!   in logs on its way, and people search for a key they pasted by mistake.
//! - `GET /changes`: what the agent changed in each clone there, and its commits, since it left the default
//!   branch (`changes.rs`). `GET /diff?path=<clone>&file=<path in it>`: one file's, as
//!   `{diff, truncated}`, a unified diff.
//! - `GET /machine`, `POST /machine/rest`, `POST /machine/rise`: in a person's codespace, what githost asks
//!   before it saves the disk and stops the machine (runner.rs `rest`). None of them counts as a visit.
//! - `GET /unpushed`: in a person's codespace, the work in every clone there that no remote has, looked at now
//!   (left_here.rs). Somebody asks before they delete it, so it's no visit either.
//! - `PUT /clear?retired=<login>&looked=`: no body. In a person's codespace, delete the folder that retired agent
//!   left, as it was at `looked` (ms). `{bytes}` freed, or 409 `changed` or `busy`, 404 `no-folder`.
//! - `GET /watch`: a WebSocket that tells a page when a file or folder it has open changes (watch.rs).
//!   Holding it is no use of the machine, and nor is a GET with `auto=1` (a search aside), which a page sends
//!   by itself on news.
//! - `GET /follow?session=`: a WebSocket that tells a page what the agent does as it does it (follow.rs): the
//!   newest session's, or the one named. Holding it is no use of the machine either.
//!
//! `/ls`, `/file`, `/tar`, `/lately`, `/changes` and `/diff` are of the machine's own folder, or with
//! `as=<session>` of that agent's, as `/shell` has it.
//!
//! In a person's codespace, `as=<owner/name>` is the folder an agent with no session there left, retired or not. Nobody
//! works in it but that person, so its shell and its commits are theirs, as in their own files.
//!
//! Every `mtime` (in `/ls`, `/lately` and `x-mtime`) is milliseconds since the epoch.
//!
//! - `GET /ports`: what listens in the machine, githost's own left out (ports.rs), as
//!   `{ports: [{port, program, since}], stopped: [{port, program, crashed, agent}]}`, `since` when the program
//!   started, and `stopped` the apps that ended as their `agent` last went to sleep. On a person's own computer,
//!   only what the agent's session has listening, `since` null, and `computer`, what it's called.
//! - any method, `/port`: a browser's request for an app in the machine, on the port `x-githost-port` names
//!   and for the path `x-githost-target` gives (app_port.rs). The app's answer goes back as it came, a
//!   WebSocket's too, but with nothing of githost's in its head, and its final head saying
//!   `Connection: close`. The page's own `Origin` comes as `x-githost-app-origin`, since a request with an
//!   `Origin` is refused here.
//! - `GET /view?view=&port=&path=&width=&height=&scale=&dark=`: a WebSocket that shows an app here as pictures and takes
//!   what a person does on them (app_view.rs). Opening one is an act when `asked=1` says somebody pressed for it.
//!   After that only what's done in it is: neither a picture nor holding it is any use of the machine.
//! - `GET /shell?terminal=&as=&cols=&rows=`: a WebSocket that joins one of this person's terminals
//!   (terminals.rs), a login shell in the machine's folder.
//!   `as=<session>`, githost's id for it, is a shell that works as that agent: its folder, its name, its
//!   access. With none it's the machine's own: its person's in a codespace, its agent's in an agent's
//!   machine. `as` is read for a new terminal, and to tell which is their first.
//!   `terminal=<id>` joins that one, `terminal=new` starts another, and with none it's their first,
//!   started if there isn't one. `terminal=agent` steps into the agent's own session, beside it, and
//!   `terminal=agent:<session>` into that one; leaving never stops the agent. `cols` and `rows` are a new one's size. `x-githost-by` names the
//!   person, and a call that names nobody is refused. Closing the socket leaves the terminal running.
//!   - Binary frames are what to draw, and what's typed. On joining, the first draws the whole screen.
//!   - Text frames to the page: `{"terminal":id,"now":ms}`, the one joined, and this machine's own clock;
//!     `{"took":bytes,"now":ms}`, all that's been taken of what this socket typed, or with `refused`, that nothing
//!     since was, since the `now` it came with was over 10 s old (terminals.rs, `Typing`); `{"terminals":[{id,title,agent,as}]}`, all of
//!     theirs, again at each change (`agent`: it shows an agent's session; `as`: the session it works
//!     as, null when it's the machine's own); `{"size":[cols,rows]}`, the size to draw it at; `{"ended":true}`,
//!     it's over, or isn't there, with `why` when there's no such session to step into or work as. A close without that is only the connection's.
//!   - Text frames from the page: `{"resize":[cols,rows]}`; `{"ack":n}`, the bytes drawn so far on this
//!     socket, without which it's sent only so many; `{"colors":{foreground,background}}`, `#rrggbb`,
//!     for programs that ask; `{"now":ms}`, the last one it was given, ahead of what's typed next, without which
//!     typing is taken however old; `{"end":true}`, end the terminal.
//! - `GET /used`: `{"acted_secs","stirred_secs"}`: how long since a person last clearly did something here, and
//!   since the last sign of any use. Typing in a terminal or a file, opening a terminal, saving a file and
//!   connecting over SSH are acts, and so is a read whose request says `asked=1`, or an app's page githost says
//!   a person opened (`x-githost-visit: 1` on `/port`), since only the page knows that somebody pressed for
//!   it. A printed line, any other read and an SSH connection's bytes are signs. An open page is neither, nor
//!   what it asks by itself (`auto=1`),
//!   nor a size, nor what a program prints to draw itself again at a new one.
//!
//! Every path is relative to the agent's folder, and stays in it: no absolute path, no `..`, and
//! nothing that resolves (through a link) outside it. A shell can read more; the file views can't.
//! Nothing here prints a path or a file's contents: githostd's stdout counts as published.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::find;

/// The door's port in a container.
pub const PORT: u16 = 7703;
/// The environment variable that holds the door's key.
pub const KEY_ENV: &str = "GITHOSTD_DOOR_KEY";
/// The door's key, read once at startup (`take_key`).
static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Read the door's key from the environment and take it out, so no process githostd starts (a
/// shell, Claude Code, its hooks, git) inherits it, though one that looks can still find it. Called first thing in `main`, before any thread
/// exists, which is what makes removing a variable sound.
pub fn take_key() {
    let key = std::env::var(KEY_ENV).unwrap_or_default();
    // SAFETY: called at the top of `main`, while githostd is still one thread.
    unsafe { std::env::remove_var(KEY_ENV) };
    if !key.is_empty() {
        let _ = KEY.set(key);
    }
}

/// The key `take_key` read: empty when none was set.
pub fn key() -> &'static str {
    KEY.get().map_or("", String::as_str)
}

/// A person's own computer's key: githost-runner's own, made once, random, and never written anywhere. Only
/// its own bridge to githost sends it (door_bridge.rs): nothing starts there for githost to hand one to.
pub fn own_key() -> &'static str {
    KEY.get_or_init(|| crate::util::hex(&crate::util::rand_bytes::<32>()))
}

/// Connections the door answers at once (shells included).
const MAX_OPEN: usize = 256;
/// Connections taken at once, whatever they turn out to ask.
#[cfg(unix)]
const MAX_CONNECTIONS: usize = MAX_OPEN + MAX_APP;
#[cfg(not(unix))]
const MAX_CONNECTIONS: usize = MAX_OPEN;
/// A request's head, at most: an app's cookies and a long address are in it.
const MAX_HEAD: usize = 64 << 10;
/// Requests to apps' ports carried at once, beside those: a page can ask for a hundred files together.
#[cfg(unix)]
const MAX_APP: usize = 256;
/// Entries `/ls` lists.
const MAX_ENTRIES: usize = 2000;
/// Bytes `/file` reads at once.
const MAX_READ: u64 = 1 << 20;
/// Bytes `PUT /file` takes (Workers' request cap).
const MAX_WRITE: u64 = 100 << 20;
/// Files and folders `/lately` looks at.
const MAX_WALK: usize = 20_000;
/// Files `/lately` answers with.
const MAX_LATELY: usize = 50;
/// A WebSocket frame's payload, at most.
const MAX_FRAME: u64 = 1 << 20;
/// Folders `/lately` and `/tar` pass over.
const SKIP: &[&str] = &[".git", "node_modules", "target"];

/// The machine the door opens: what it shows, and what a terminal there runs.
pub trait Machine: Send + Sync {
    /// The folder whose files it shows, and a shell starts in: that of the agent's `session`, as githost
    /// names it, or the machine's own.
    fn folder(&self, session: Option<&str>) -> Result<PathBuf, String>;
    /// A shell's environment: one that works as the agent's `session`, or the machine's own. Err when
    /// that session's can't be had, since any other would be someone else's.
    fn env(&self, session: Option<&str>) -> Result<Vec<(String, String)>, String>;
    /// The time zone the person calling is in, as githost knows it: what starts for them from here on keeps it.
    fn in_zone(&self, zone: &str) {
        let _ = zone;
    }
    /// On a person's own computer: what it's called, and what marks the processes of `session` there
    /// (sweep.rs). None in a machine of githost's.
    fn computer(&self, session: Option<&str>) -> Option<Computer> {
        let _ = session;
        None
    }
    /// A person's codespace whose repository isn't there yet and may still come: until then `folder` is their home.
    fn cloning(&self) -> bool {
        false
    }
    /// That repository is there to work in with its newest commits alone: the rest of its history is `coming`, or
    /// `missing` when it couldn't be brought (own_codespace.rs). None: it's all there.
    fn history(&self) -> Option<&'static str> {
        None
    }
    /// In a machine of githost's, the agents with a session there: each one's login, its session's nonce and its folder.
    fn sessions_here(&self) -> Vec<(String, String, PathBuf)> {
        Vec::new()
    }
    /// The apps that stopped with an agent, each with the agent's login: `session`'s on a person's own computer,
    /// everybody's in a machine of githost's.
    fn stopped(&self, session: Option<&str>) -> Vec<(String, crate::sweep::Stopped)> {
        let _ = session;
        Vec::new()
    }
    /// The commands stopped at their limit as an agent went to sleep, until it's woken: whose, as `stopped`.
    fn commands_stopped(
        &self,
        session: Option<&str>,
    ) -> Vec<(String, crate::runner::CommandStopped)> {
        let _ = session;
        Vec::new()
    }
    /// Where what people typed and haven't saved is kept (unsaved.rs), outside `folder`.
    fn keeps(&self) -> Option<PathBuf> {
        None
    }
    /// What to start in the place of a person's `shell`, that becomes it once it can start where they work
    /// (first_shell.rs). `first`: it's their first terminal.
    fn before(&self, shell: &str, first: bool) -> Option<Vec<String>> {
        let _ = (shell, first);
        None
    }
    /// What a person's first terminal says before its shell does, as lines.
    fn greeting(&self) -> Option<String> {
        None
    }
    /// What to type into it, if anything. It may run a program to find out.
    fn first(&self) -> Option<String> {
        None
    }
    /// Its person ended the terminal `id` on purpose, from a page. Told before anything in it is hung up, and
    /// for nothing else that ends one: its shell, the machine, a right that was lost. A window that only
    /// goes ends no terminal. What runs in one knows it as `GITHOST_TERMINAL`.
    fn ended(&self, id: &str) {
        let _ = id;
    }
    /// What githost asks of a person's codespace itself. None where the machine isn't one.
    fn asked(&self, ask: OfCodespace) -> Option<Result<serde_json::Value, String>> {
        let _ = ask;
        None
    }
    /// Delete the folder a retired `agent` left, as it was at `looked`. None where the machine isn't a
    /// person's codespace: on their computer, githost-runner deletes none (githost#778).
    fn clear(&self, agent: &str, looked: i64) -> Option<Cleared> {
        let _ = (agent, looked);
        None
    }
    /// A page that had this folder open let it go: what it shows may have changed since it was looked at.
    fn closed(&self, session: Option<&str>) {
        let _ = session;
    }
    /// The agent's session a person steps into: `session` as githost names it, or the newest. Err
    /// says why there's none to step into.
    fn agent(&self, session: Option<&str>) -> Result<Agent, String> {
        let _ = session;
        Err("no agent runs here".into())
    }
    /// Where the work of the agent's session is seen: `session` as githost names it, or the newest. Err says why
    /// there's none to follow just now.
    fn following(&self, session: Option<&str>) -> Result<Following, String> {
        let _ = session;
        Err("no agent runs here".into())
    }
}

/// A person's own computer, as `Machine::computer` says it.
pub struct Computer {
    pub name: String,
    /// The session's nonce; empty where it has none now.
    pub nonce: String,
}

/// An agent's session at work here, as a page follows it (follow.rs).
pub struct Following {
    /// The agent's folder.
    pub folder: PathBuf,
    /// Claude Code's file of the conversation, once there's one.
    pub record: Option<PathBuf>,
    /// What's going on now, as the session's plugin says (`follow::NOW`).
    pub now: PathBuf,
    /// The question Claude Code has open in it, as githost hears it (`runner::Asking`).
    pub asking: Option<serde_json::Value>,
    /// The session as githost names it.
    pub session: String,
    /// Why there's nothing of it to follow just now, as while it sleeps.
    pub away: Option<String>,
}

/// An agent's session at work here, as a terminal shows it.
pub struct Agent {
    /// The session as Claude Code names it here, which changes when it's started again.
    pub id: String,
    /// The session as githost names it.
    pub session: String,
    /// The program that shows it, and its arguments.
    pub show: Vec<String>,
}

/// How the machine was used.
#[derive(Clone, Copy, PartialEq)]
pub enum Use {
    /// Something a person clearly did: typed, opened a terminal or a file, saved one, connected over SSH.
    Act,
    /// What may be a person or a program left running: a printed line, a connection's bytes.
    Sign,
}

/// When it was last used, each way. An act is a sign too.
struct Used {
    acted: Instant,
    stirred: Instant,
}

impl Used {
    fn note(&mut self, how: Use) {
        self.stirred = Instant::now();
        if how == Use::Act {
            self.acted = self.stirred;
        }
    }
}

/// What became of clearing a retired agent's folder (`Machine::clear`): a refusal's status, type and words.
pub type Cleared = Result<serde_json::Value, (u16, &'static str, String)>;

/// What githost asks of a person's codespace itself (`Machine::asked`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OfCodespace {
    State,
    Rest,
    Rise,
    /// What a delete would take with it, looked at now.
    Unpushed,
}

pub struct Door {
    key: String,
    machine: Arc<dyn Machine>,
    used: Arc<Mutex<Used>>,
    /// Files saved through a page lately, and when: a page that follows an agent says those aren't its.
    saves: Mutex<Vec<(PathBuf, Instant)>>,
    tunnels: AtomicUsize,
    open: AtomicUsize,
    /// Requests to apps' ports being carried.
    apps: AtomicUsize,
    #[cfg(unix)]
    terminals: Arc<crate::terminals::Terminals>,
    /// Where shells opened over ssh are answered (`serve_ssh_shells`).
    #[cfg(unix)]
    ssh_shells: std::sync::OnceLock<std::path::PathBuf>,
    /// Why the machine is about to stop, once it is, for each connection to say as it ends (`leave`).
    #[cfg(unix)]
    leaving: tokio::sync::watch::Sender<Option<&'static str>>,
    /// What was last said of the machine's memory, and when (`memory`).
    #[cfg(unix)]
    memory: Mutex<Option<(Instant, Option<serde_json::Value>)>>,
    searches: find::Searches,
    names: find::Names,
}

impl Door {
    /// A new terminal for each person with a shell here, running `line` as its person would type it, so
    /// a window already open on another sees it in the list and can go to it. How many were opened.
    #[cfg(unix)]
    pub fn open_running(&self, line: &str) -> Result<usize, String> {
        use crate::terminals::{Setup, Which};
        let people = self.terminals.people();
        if people.is_empty() {
            return Ok(0);
        }
        let mut env = self.machine.env(None)?;
        for (name, value) in [("TERM", "xterm-256color"), ("COLORTERM", "truecolor")] {
            if !env.iter().any(|(k, _)| k == name) {
                env.push((name.into(), value.into()));
            }
        }
        let folder = self.machine.folder(None)?;
        let program = login_shell(&env);
        for by in &people {
            let line = line.to_string();
            self.terminals.open(by, &Which::New, None, |_| Setup {
                shell: &program,
                run: None,
                before: self.machine.before(&program, true),
                folder: &folder,
                env: &env,
                // The window that joins it gives its own size.
                cols: 80,
                rows: 24,
                greeting: None,
                first: Some(Box::new(move || Some(line))),
                ssh: None,
            })?;
        }
        Ok(people.len())
    }

    /// `by`'s first terminal, as their page opens it, with no window.
    #[cfg(all(test, unix))]
    pub fn open_first(&self, by: &str) {
        use crate::terminals::{Setup, Which};
        let machine = self.machine.clone();
        let env = [("PATH".to_string(), "/usr/bin:/bin".to_string())];
        let (shell, folder) = ("/bin/sh".to_string(), std::env::temp_dir());
        self.terminals
            .open(by, &Which::First, None, |_| Setup {
                shell: &shell,
                run: None,
                before: None,
                folder: &folder,
                env: &env,
                cols: 80,
                rows: 24,
                greeting: None,
                first: Some(Box::new(move || machine.first())),
                ssh: None,
            })
            .unwrap();
    }

    /// How many terminals have opened here, those that ended too.
    #[cfg(all(test, unix))]
    pub fn terminals_opened(&self) -> u32 {
        self.terminals.opened()
    }

    /// A door with `key`, None when the key is empty (the door then doesn't open).
    pub fn new(key: &str, machine: impl Machine + 'static) -> Option<Arc<Door>> {
        if key.is_empty() {
            return None;
        }
        let now = Instant::now();
        let used = Arc::new(Mutex::new(Used {
            acted: now,
            stirred: now,
        }));
        #[cfg(unix)]
        let noted = used.clone();
        Some(Arc::new(Door {
            key: key.to_string(),
            machine: Arc::new(machine),
            used,
            saves: Mutex::new(Vec::new()),
            tunnels: AtomicUsize::new(0),
            open: AtomicUsize::new(0),
            apps: AtomicUsize::new(0),
            #[cfg(unix)]
            memory: Mutex::new(None),
            #[cfg(unix)]
            terminals: Arc::new(crate::terminals::Terminals::new(move |how| {
                noted.lock().unwrap_or_else(|e| e.into_inner()).note(how);
            })),
            #[cfg(unix)]
            ssh_shells: std::sync::OnceLock::new(),
            #[cfg(unix)]
            leaving: tokio::sync::watch::Sender::new(None),
            searches: find::Searches::default(),
            names: find::Names::default(),
        }))
    }

    /// Whether a codespace's repository is on its way (`Machine::cloning`).
    pub fn cloning(&self) -> bool {
        self.machine.cloning()
    }

    /// githost ends an ssh connection, for `why`: whether a shell was open on it (`Terminals::end_ssh`).
    #[cfg(unix)]
    pub fn end_ssh(&self, connection: &crate::ssh_shell::Connection, why: &str) -> bool {
        self.terminals.end_ssh(connection.id(), why)
    }

    /// Answer shells opened over ssh (ssh_shell.rs), at a socket in `home`.
    #[cfg(unix)]
    pub fn serve_ssh_shells(&self, home: &Path) -> std::io::Result<()> {
        crate::ssh_shell::serve(&self.terminals, home)?;
        let _ = self.ssh_shells.set(home.to_path_buf());
        Ok(())
    }

    /// When the machine last showed any sign of use: an act, something printed in a terminal, a read by a
    /// page, bytes over SSH.
    pub fn last_activity(&self) -> Instant {
        self.used.lock().unwrap_or_else(|e| e.into_inner()).stirred
    }

    /// When a person last clearly did something here.
    pub fn last_act(&self) -> Instant {
        self.used.lock().unwrap_or_else(|e| e.into_inner()).acted
    }

    /// Whether an SSH connection is open: that keeps the machine up, however quiet. A page's doesn't.
    pub fn held(&self) -> bool {
        self.tunnels.load(Ordering::SeqCst) > 0
    }

    /// Tell every open terminal's windows `{name: value}`, whoever's they are, and each one that joins from
    /// now on. The same value again says nothing.
    pub fn say(&self, name: &'static str, value: serde_json::Value) {
        #[cfg(unix)]
        self.terminals.say(name, value);
        #[cfg(not(unix))]
        let _ = (name, value);
    }

    /// Whether a person is at work in a terminal here: one is open, and it was typed in or printed to
    /// within `lately`.
    pub fn at_work(&self, lately: Duration) -> bool {
        #[cfg(unix)]
        return self.terminals.any() && self.last_activity().elapsed() < lately;
        #[cfg(not(unix))]
        {
            let _ = lately;
            false
        }
    }

    fn note_save(&self, path: PathBuf) {
        let mut saves = self.saves.lock().unwrap_or_else(|e| e.into_inner());
        saves.retain(|(_, at)| at.elapsed() < Duration::from_secs(5));
        saves.push((path, Instant::now()));
    }

    /// Whether a page saved the file at `path` within a second of `at`.
    fn saved(&self, path: &Path, at: Instant) -> bool {
        const NEAR: Duration = Duration::from_secs(1);
        let saves = self.saves.lock().unwrap_or_else(|e| e.into_inner());
        saves
            .iter()
            .any(|(p, s)| p == path && *s + NEAR >= at && at + NEAR >= *s)
    }

    /// Whether a person has the agent's session `id` open and typed in it within `lately`.
    pub fn with_agent(&self, id: &str, lately: Duration) -> bool {
        #[cfg(unix)]
        return self
            .terminals
            .last_told(id)
            .is_some_and(|at| at.elapsed() < lately);
        #[cfg(not(unix))]
        {
            let _ = (id, lately);
            false
        }
    }

    pub(crate) fn note(&self, how: Use) {
        self.used
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .note(how);
    }

    /// The environment a shell from the door gets (`Machine::env`).
    #[cfg(unix)]
    /// What listens that a person is shown, and what the computer is called where it's a person's own: there,
    /// only what the agent's session has running.
    #[cfg(unix)]
    pub(crate) fn ports(
        &self,
        session: Option<&str>,
    ) -> (Vec<crate::ports::Listening>, Option<String>) {
        let Some(c) = self.machine.computer(session) else {
            let mut all = crate::ports::list();
            let pids: Vec<u32> = all.iter().filter_map(|l| l.pid).collect();
            let whose = crate::sweep::whose(&pids, &self.machine.sessions_here());
            for l in &mut all {
                l.agent = l.pid.and_then(|p| whose.get(&p).cloned());
            }
            return (all, None);
        };
        let theirs = self
            .machine
            .folder(session)
            .map(|f| crate::ports::of_session(&c.nonce, &f))
            .unwrap_or_default();
        (theirs, Some(c.name))
    }

    /// The machine's memory while little is left (ports.rs). Reading it looks at every process, just when the machine is
    /// short, so pages that ask at about the same time share one reading.
    #[cfg(unix)]
    fn memory(&self) -> Option<serde_json::Value> {
        const SHARED: Duration = Duration::from_secs(2);
        let mut last = self.memory.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, said)) = &*last
            && at.elapsed() < SHARED
        {
            return said.clone();
        }
        let said =
            crate::ports::memory(crate::ports::LITTLE_LEFT_MB, &self.machine.sessions_here());
        *last = Some((Instant::now(), said.clone()));
        said
    }

    #[cfg(unix)]
    pub(crate) fn env(&self, session: Option<&str>) -> Result<Vec<(String, String)>, String> {
        let mut env = self.machine.env(session)?;
        env.retain(|(k, _)| k != KEY_ENV);
        Ok(env)
    }

    /// The machine is about to stop: each connection over ssh says `why` and ends, as one whose access is over does
    /// (tunnel.rs). One that only went with its machine would leave gh open and silent. Returns once they've ended,
    /// or after `within`.
    #[cfg(unix)]
    pub fn leave(&self, why: &'static str, within: Duration) {
        self.leaving.send_replace(Some(why));
        let until = Instant::now() + within;
        while self.held() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Why the machine is about to stop, once it is.
    #[cfg(unix)]
    pub(crate) async fn left(&self) -> &'static str {
        let mut leaving = self.leaving.subscribe();
        loop {
            if let Some(why) = *leaving.borrow_and_update() {
                return why;
            }
            if leaving.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// Keep the machine up until the guard is dropped.
    #[cfg(unix)]
    pub(crate) fn hold(self: &Arc<Self>) -> Held {
        self.tunnels.fetch_add(1, Ordering::SeqCst);
        self.note(Use::Act);
        Held(self.clone())
    }
}

/// A tunnel open on the door, or git at work for a page, which keeps the machine up.
#[cfg(unix)]
pub(crate) struct Held(Arc<Door>);

#[cfg(unix)]
impl Drop for Held {
    fn drop(&mut self) {
        self.0.tunnels.fetch_sub(1, Ordering::SeqCst);
        self.0.note(Use::Sign);
    }
}

/// Where the door listens: in a container every address, since Cloudflare's `getTcpPort` can't reach
/// a listener on loopback alone; anywhere else loopback, so a person's network can't reach it.
pub fn address(container: bool) -> std::net::IpAddr {
    if container {
        std::net::Ipv4Addr::UNSPECIFIED.into()
    } else {
        std::net::Ipv4Addr::LOCALHOST.into()
    }
}

/// Serve the door on `addr`:`port` (`address` says which) until the process ends; the port bound
/// (0 picks one).
pub fn serve(door: Arc<Door>, addr: std::net::IpAddr, port: u16) -> std::io::Result<u16> {
    let l = TcpListener::bind((addr, port))?;
    let bound = l.local_addr()?.port();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            if door.open.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                door.open.fetch_sub(1, Ordering::SeqCst);
                let _ = s.write_all(&plain(503, "too many connections at once; try again"));
                continue;
            }
            let door = door.clone();
            std::thread::spawn(move || {
                let after = s.try_clone();
                let _ = one(&door, s);
                if let Ok(s) = after {
                    linger(s);
                }
                door.open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    Ok(bound)
}

/// Close an answered connection without losing the answer: say we're done writing, then read
/// and drop what the client still sends until it closes. Closed outright with bytes unread (a
/// refused PUT's body, which arrived after its head was read), the socket is reset, not closed,
/// and the client can lose the answer before reading it (ECONNRESET, seen in this module's tests).
/// Bounded in time and bytes: a client that goes on sending is cut off as before.
fn linger(mut s: TcpStream) {
    const LINGER: Duration = Duration::from_secs(2);
    const LINGER_BYTES: usize = 1 << 20;
    if s.shutdown(std::net::Shutdown::Write).is_err() || s.set_read_timeout(Some(LINGER)).is_err() {
        return;
    }
    let (start, mut seen, mut buf) = (Instant::now(), 0, [0u8; 8 << 10]);
    while seen < LINGER_BYTES && start.elapsed() < LINGER {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => seen += n,
        }
    }
}

/// One request's head.
pub(crate) struct Head {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) query: Vec<(String, String)>,
    pub(crate) headers: Vec<(String, String)>,
}

impl Head {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn param(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
    /// What to find: `x-githost-find`, decoded.
    fn sought(&self) -> String {
        self.header("x-githost-find")
            .and_then(crate::web_door::decode)
            .unwrap_or_default()
    }
    /// Whether the flag `name` is on.
    fn on(&self, name: &str) -> bool {
        self.param(name) == Some("1")
    }
}

fn read_head(r: &mut impl BufRead) -> std::io::Result<Option<Head>> {
    let mut lines = Vec::new();
    let mut total = 0;
    loop {
        let mut l = String::new();
        let n = r.read_line(&mut l)?;
        if n == 0 {
            return Ok(None);
        }
        total += n;
        if total > MAX_HEAD {
            return Ok(None);
        }
        let l = l.trim_end_matches(['\r', '\n']).to_string();
        if l.is_empty() {
            break;
        }
        lines.push(l);
    }
    let Some(first) = lines.first() else {
        return Ok(None);
    };
    let mut parts = first.split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("");
    let (path, q) = target.split_once('?').unwrap_or((target, ""));
    let query = q
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (
                crate::web_door::decode(k).unwrap_or_default(),
                crate::web_door::decode(v).unwrap_or_default(),
            )
        })
        .collect();
    let headers = lines[1..]
        .iter()
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    Ok(Some(Head {
        method,
        path: path.to_string(),
        query,
        headers,
    }))
}

/// Equal, in time that doesn't depend on where they differ.
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Whether the door lets this request in: Err is the answer to give instead.
fn guard(door: &Door, h: &Head) -> Result<(), Vec<u8>> {
    if h.header("origin").is_some() {
        return Err(plain(
            403,
            "a page can't open this machine; githost's own door does",
        ));
    }
    match h.header("x-githost-door") {
        Some(k) if same(k, &door.key) => Ok(()),
        _ => Err(plain(403, "this door opens only for githost")),
    }
}

/// The agent's session a call is for, or in a person's codespace the login of an agent that left a folder there: none
/// for the machine's own.
fn whose(h: &Head) -> Option<&str> {
    h.param("as").filter(|s| !s.is_empty())
}

fn one(door: &Arc<Door>, s: TcpStream) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    let Some(h) = read_head(&mut r)? else {
        return Ok(());
    };
    if let Err(answer) = guard(door, &h) {
        return w.write_all(&answer);
    }
    // githost's own, about the machine: nobody is in it for that, so it isn't a visit.
    let ask = match (h.method.as_str(), h.path.as_str()) {
        ("GET", "/machine") => Some(OfCodespace::State),
        ("POST", "/machine/rest") => Some(OfCodespace::Rest),
        ("POST", "/machine/rise") => Some(OfCodespace::Rise),
        ("GET", "/unpushed") => Some(OfCodespace::Unpushed),
        _ => None,
    };
    if let Some(ask) = ask {
        let said = match door.machine.asked(ask) {
            None => plain(404, "this machine isn't a codespace of someone's own"),
            Some(Ok(v)) => json_answer(&v),
            Some(Err(why)) => plain(503, &why),
        };
        return w.write_all(&said);
    }
    // A page says when it asks by itself, with `auto=1`: a file it has open changed and it looks again, or unsaved
    // words are sent because somebody else's change came into them.
    let by_itself = h.param("auto") == Some("1") && (h.method == "GET" || h.path == "/draft");
    match (h.method.as_str(), h.path.as_str()) {
        // What a page left open or githost asks by itself is nobody in it: whether it's up, what changed lately
        // (to hear of the month's limit), the agent's changes, a new port, whether anyone is here, a terminal
        // joined again, the files' names, to hear of a new file, and hearing of what's open or what an agent does.
        (
            _,
            "/health" | "/lately" | "/changes" | "/ports" | "/shell" | "/used" | "/names"
            | "/watch" | "/follow",
        ) => {}
        // A view opened again by its page, after a lost connection, is nobody either.
        ("GET", "/view") if h.param("asked") != Some("1") => {}
        // Nothing searches by itself, whatever it says.
        ("GET", "/search") => door.note(Use::Act),
        _ if by_itself => {}
        // Unsaved words are all that says somebody is writing here.
        ("PUT", "/file" | "/draft") => door.note(Use::Act),
        // A read somebody asked for and one the page made by itself look the same here, so the page says.
        _ if h.param("asked") == Some("1") => door.note(Use::Act),
        // What an app's page asks for by itself is a sign; a page githost says a person opened is an act.
        (_, "/port") if h.header("x-githost-visit") == Some("1") => door.note(Use::Act),
        _ => door.note(Use::Sign),
    }
    if h.path == "/health" {
        return w.write_all(&plain(200, "ok"));
    }
    if (h.method.as_str(), h.path.as_str()) == ("PUT", "/clear") {
        let agent = h.param("retired").unwrap_or("");
        let Some(looked) = h.param("looked").and_then(|v| v.parse::<i64>().ok()) else {
            return w.write_all(&plain(
                400,
                "looked is when the folder was looked at, in ms",
            ));
        };
        return w.write_all(&match door.machine.clear(agent, looked) {
            None => plain(404, "this machine isn't a codespace of someone's own"),
            Some(Ok(v)) => json_answer(&v),
            Some(Err((status, why, text))) => typed(status, why, &text),
        });
    }
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/used") {
        return w.write_all(&json_answer(&serde_json::json!({
            "acted_secs": door.last_act().elapsed().as_secs(),
            "stirred_secs": door.last_activity().elapsed().as_secs(),
        })));
    }
    #[cfg(unix)]
    if h.path == "/port" {
        if door.apps.fetch_add(1, Ordering::SeqCst) >= MAX_APP {
            door.apps.fetch_sub(1, Ordering::SeqCst);
            return w.write_all(&plain(503, "too many requests at once; try again"));
        }
        let carried = crate::app_port::carry(&h, r, w);
        door.apps.fetch_sub(1, Ordering::SeqCst);
        return carried;
    }
    // Beside those, so a page's many requests never keep a person out of their files and terminals.
    let apps = door.apps.load(Ordering::SeqCst);
    if door.open.load(Ordering::SeqCst).saturating_sub(apps) > MAX_OPEN {
        return w.write_all(&plain(503, "too many connections at once; try again"));
    }
    if let Some(zone) = h.header("x-githost-zone") {
        door.machine.in_zone(zone);
    }
    // githost's containers are Linux: neither a tunnel nor a shell is served anywhere else.
    #[cfg(unix)]
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/tunnel") {
        return tunnel(door, &h, r, w);
    }
    #[cfg(unix)]
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/view") {
        return view(door, &h, r, w);
    }
    #[cfg(unix)]
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/ports") {
        let (ports, computer) = door.ports(whose(&h));
        let mut said = crate::ports::json(
            ports,
            door.machine.stopped(whose(&h)),
            door.machine.commands_stopped(whose(&h)),
        );
        if let Some(name) = computer {
            said["computer"] = serde_json::json!(name);
        } else if let Some(memory) = door.memory() {
            said["memory"] = memory;
        }
        return w.write_all(&json_answer(&said));
    }
    #[cfg(unix)]
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/shell") {
        let cols = h.param("cols").and_then(|v| v.parse().ok()).unwrap_or(80);
        let rows = h.param("rows").and_then(|v| v.parse().ok()).unwrap_or(24);
        return shell(door, &h, (cols, rows), r, w);
    }
    let folder = match door.machine.folder(whose(&h)) {
        Ok(f) => f,
        Err(e) => return w.write_all(&plain(503, &e)),
    };
    let rel = h.param("path").unwrap_or("");
    match (h.method.as_str(), h.path.as_str()) {
        ("GET", "/ls") => w.write_all(&answer(ls(&folder, rel).map(|mut listing| {
            if whose(&h).is_none() && door.machine.cloning() {
                listing["cloning"] = true.into();
            }
            if let (None, Some(history)) = (whose(&h), door.machine.history()) {
                listing["history"] = history.into();
            }
            listing
        }))),
        ("GET", "/file") => match read_file(&folder, rel, h.param("offset"), h.param("length")) {
            Ok((bytes, size, mtime)) => {
                let digest = content_digest(&bytes);
                let etag = match sha256_of_digest(&digest) {
                    Some(d) if bytes.len() as u64 == size => format!("ETag: \"{d}\"\r\n"),
                    _ => String::new(),
                };
                let mut out = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nContent-Digest: {digest}\r\n{etag}x-size: {size}\r\nx-mtime: {mtime}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                    bytes.len()
                )
                .into_bytes();
                out.extend_from_slice(&bytes);
                w.write_all(&out)
            }
            Err((status, why)) => w.write_all(&plain(status, &why)),
        },
        ("PUT", "/file") if h.param("act").is_some() => {
            // Noted before too: it can be heard of sooner than it's done.
            door.note_save(folder.join(rel));
            if let Some(from) = h.param("from") {
                door.note_save(folder.join(from));
            }
            let done = match h.param("act") {
                Some("folder") => make_folder(&folder, rel),
                Some("move") => move_to(&folder, h.param("from").unwrap_or(""), rel),
                Some("remove") => remove(&folder, rel, &h),
                _ => Err((400, "`act` is folder, move or remove".into())),
            };
            w.write_all(&match done {
                Ok(()) => plain(200, "done"),
                Err((412, why)) if h.param("act") == Some("remove") => typed(412, "changed", &why),
                Err((status, why)) => plain(status, &why),
            })
        }
        ("PUT", "/file") => {
            let kept = kept_of(door, &h, &folder);
            let over = kept.as_ref().and_then(|_| text_of(&folder, rel));
            let r = write_file(&folder, rel, &h, &mut r);
            if matches!(r, Ok(Saved::Kept(_))) {
                door.note_save(folder.join(rel));
            }
            w.write_all(&match r {
                Ok(Saved::Kept(digest)) => {
                    if let Some(kept) = kept {
                        remember_save(&kept, &folder, rel, &h, over, &digest);
                    }
                    let status = if h.header("if-match").is_some() {
                        200
                    } else {
                        201
                    };
                    tagged(plain(status, "written"), Some(&digest))
                }
                Ok(Saved::Changed { now, beside }) => {
                    let mut why = match now {
                        Some(_) => "not saved: the file has changed since you opened it",
                        None => "not saved: the file isn't there anymore",
                    }
                    .to_string();
                    if let Some(name) = beside {
                        why += &format!("; another version, written meanwhile, is kept as {name}");
                    }
                    changed(&folder, rel, now.as_deref(), &why)
                }
                Err((status, why)) => plain(status, &why),
            })
        }
        ("PUT", "/commit") => commit(door, &folder, rel, &h, &mut r, &mut w),
        ("GET" | "PUT", "/draft") => {
            let Some(kept) = kept_of(door, &h, &folder) else {
                return w.write_all(&plain(404, "unsaved words are kept for somebody named"));
            };
            w.write_all(&match draft(&kept, rel, &h, &mut r) {
                Ok(v) => json_answer(&v),
                Err((status, kind, why)) => typed(status, kind, &why),
            })
        }
        ("GET", "/tar") => match inside(&folder, rel) {
            Ok(p) if p.is_dir() => tar(&p, &mut w),
            Ok(_) => w.write_all(&plain(400, "that isn't a folder")),
            Err((status, why)) => w.write_all(&plain(status, &why)),
        },
        ("GET", "/lately") => {
            let within = h
                .param("within")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(3600);
            w.write_all(&json_answer(&lately(&folder, within)))
        }
        ("GET", "/watch") => watch(door, &h, r, w),
        ("GET", "/follow") => follow(door, &h, r, w),
        ("GET", "/changes") => {
            let mut said = crate::changes::changes(&folder);
            // Whether a person's push goes out from here as them (`commit`).
            said["pushes"] = door.machine.asked(OfCodespace::State).is_some().into();
            w.write_all(&json_answer(&said))
        }
        ("GET", "/diff") => {
            let file = h.param("file").unwrap_or("");
            let loose = h.on("loose");
            w.write_all(&match crate::changes::diff(&folder, rel, file, loose) {
                Some((b, cut)) => json_answer(&serde_json::json!({
                    "diff": String::from_utf8_lossy(&b), "truncated": cut, "loose": loose,
                })),
                None => plain(404, "no such file in a clone here"),
            })
        }
        ("GET", "/names") => match find::root(&folder) {
            Ok(root) => door.names.answer(
                &root,
                &h.sought(),
                h.on("ignored"),
                h.header("if-none-match"),
                &mut w,
            ),
            Err((status, why)) => w.write_all(&plain(status, &why)),
        },
        ("GET", "/search") => {
            let asked = find::Asked {
                q: &h.sought(),
                case: h.on("case"),
                word: h.on("word"),
                regex: h.on("regex"),
                include: h.param("include").unwrap_or(""),
                ignored: h.on("ignored"),
                page: h.param("page").unwrap_or(""),
            };
            match find::root(&folder)
                .and_then(|root| find::search(&door.searches, &root, &asked, &mut w))
            {
                Ok(done) => done,
                Err((status, why)) => w.write_all(&plain(status, &why)),
            }
        }
        _ => w.write_all(&plain(404, "no such route on the machine door")),
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        410 => "Gone",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Content Too Large",
        422 => "Unprocessable Content",
        426 => "Upgrade Required",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

/// A refusal's `type`, by its status: what the machines page says why from.
fn refusal_type(status: u16) -> &'static str {
    match status {
        400 => "invalid",
        403 => "forbidden",
        404 => "not-found",
        405 => "method",
        410 => "gone",
        411 => "length-required",
        412 => "exists",
        413 => "too-large",
        422 => "damaged",
        426 => "upgrade",
        503 => "unavailable",
        _ => "internal",
    }
}

/// An answer: a success's word as plain text, a refusal as githost's own `{message, type}`.
fn plain(status: u16, text: &str) -> Vec<u8> {
    typed(status, refusal_type(status), text)
}

/// `plain`, with these headers beside its own.
#[cfg(unix)]
pub(crate) fn plain_with(status: u16, text: &str, more: &[(&str, &str)]) -> Vec<u8> {
    typed_with(status, refusal_type(status), text, more)
}

/// `plain`, a refusal's type said as `why` where its status alone doesn't tell it.
fn typed(status: u16, why: &str, text: &str) -> Vec<u8> {
    typed_with(status, why, text, &[])
}

/// `typed`, with these headers beside its own.
fn typed_with(status: u16, why: &str, text: &str, more: &[(&str, &str)]) -> Vec<u8> {
    let (kind, body) = if status >= 400 {
        (
            "application/json",
            serde_json::json!({ "message": text, "type": why }).to_string(),
        )
    } else {
        ("text/plain; charset=utf-8", format!("{text}\n"))
    };
    let more: String = more.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {kind}\r\n{more}Cache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        reason(status),
        body.len()
    )
    .into_bytes()
}

fn json_answer(v: &serde_json::Value) -> Vec<u8> {
    let body = v.to_string();
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn answer(r: Result<serde_json::Value, (u16, String)>) -> Vec<u8> {
    match r {
        Ok(v) => json_answer(&v),
        Err((status, why)) => plain(status, &why),
    }
}

type Refused = (u16, String);

/// `rel`'s place in `folder` as it would be, without touching the disk: plain names only.
fn joined(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let p = Path::new(rel);
    let mut out = folder.to_path_buf();
    for c in p.components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            _ => {
                return Err((
                    400,
                    "a path here is inside the agent's folder: no `/` at its start, no `..`".into(),
                ));
            }
        }
    }
    Ok(out)
}

/// `rel` in `folder`, existing, with every link resolved and still inside the folder.
pub(crate) fn inside(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let root = folder
        .canonicalize()
        .map_err(|e| (503, format!("the agent's folder: {e}")))?;
    let p = joined(&root, rel)?;
    let real = p
        .canonicalize()
        .map_err(|_| (404, "nothing there".to_string()))?;
    if !real.starts_with(&root) {
        return Err((403, "that leads outside the agent's folder".into()));
    }
    Ok(real)
}

/// Milliseconds since the epoch, as every `mtime` here is.
fn millis(t: std::io::Result<SystemTime>) -> u64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

fn ls(folder: &Path, rel: &str) -> Result<serde_json::Value, Refused> {
    let dir = inside(folder, rel)?;
    if !dir.is_dir() {
        return Err((400, "that isn't a folder".into()));
    }
    let rd = std::fs::read_dir(&dir).map_err(|e| (500, e.to_string()))?;
    let mut entries = Vec::new();
    let mut names = Vec::new();
    let mut truncated = false;
    for e in rd.flatten() {
        if entries.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        if e.file_name()
            .to_string_lossy()
            .starts_with(crate::watch::PASSING)
        {
            continue;
        }
        let Ok(m) = e.path().symlink_metadata() else {
            continue;
        };
        let kind = if m.file_type().is_symlink() {
            "link"
        } else if m.is_dir() {
            "dir"
        } else {
            "file"
        };
        names.push((e.file_name().to_string_lossy().into_owned(), kind == "dir"));
        let mut v = serde_json::json!({
            "name": e.file_name().to_string_lossy(),
            "type": kind,
            "size": m.len(),
            "mtime": millis(m.modified()),
        });
        if kind == "dir"
            && let Some(b) = branch(&e.path())
        {
            v["branch"] = b.into();
        }
        entries.push(v);
    }
    entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let mut listing = serde_json::json!({ "entries": entries, "truncated": truncated });
    if !truncated {
        listing["names"] = crate::watch::names_tag(names).into();
    }
    Ok(listing)
}

/// The branch a work tree has checked out, from its HEAD alone.
fn branch(dir: &Path) -> Option<String> {
    let head = std::fs::read_to_string(dir.join(".git").join("HEAD")).ok()?;
    head.trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_string)
}

fn read_file(
    folder: &Path,
    rel: &str,
    offset: Option<&str>,
    length: Option<&str>,
) -> Result<(Vec<u8>, u64, u64), Refused> {
    let p = inside(folder, rel)?;
    let m = std::fs::metadata(&p).map_err(|e| (500, e.to_string()))?;
    if !m.is_file() {
        return Err((400, "that isn't a file".into()));
    }
    let size = m.len();
    let offset: i64 = match offset {
        None | Some("") => 0,
        Some(v) => v
            .parse()
            .map_err(|_| (400, "`offset` is a whole number".to_string()))?,
    };
    let length: u64 = match length {
        None | Some("") => MAX_READ,
        Some(v) => v
            .parse()
            .map_err(|_| (400, "`length` is a whole number".to_string()))?,
    };
    let start = if offset < 0 {
        size.saturating_sub(offset.unsigned_abs())
    } else {
        (offset as u64).min(size)
    };
    let len = length.min(MAX_READ).min(size - start);
    let mut f = std::fs::File::open(&p).map_err(|e| (500, e.to_string()))?;
    std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(start))
        .map_err(|e| (500, e.to_string()))?;
    let mut bytes = Vec::with_capacity(len as usize);
    f.take(len)
        .read_to_end(&mut bytes)
        .map_err(|e| (500, e.to_string()))?;
    Ok((bytes, size, millis(m.modified())))
}

/// Make the folders down to `rel`'s parent, each checked inside `folder` as it's reached; the
/// path to write, with its parent real and inside.
fn place_for(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let root = folder
        .canonicalize()
        .map_err(|e| (503, format!("the agent's folder: {e}")))?;
    let p = joined(&root, rel)?;
    if p == root {
        return Err((400, "name a file in the agent's folder".into()));
    }
    let name = p.file_name().ok_or((400, "name a file".to_string()))?;
    let parent = p.parent().unwrap_or(&root);
    let mut at = root.clone();
    for c in parent
        .strip_prefix(&root)
        .unwrap_or(Path::new(""))
        .components()
    {
        at.push(c);
        if !at.exists() {
            std::fs::create_dir(&at).map_err(|e| (500, e.to_string()))?;
        }
        let real = at.canonicalize().map_err(|e| (500, e.to_string()))?;
        if !real.starts_with(&root) || !real.is_dir() {
            return Err((403, "that leads outside the agent's folder".into()));
        }
        at = real;
    }
    let target = at.join(name);
    if let Ok(real) = target.canonicalize()
        && !real.starts_with(&root)
    {
        return Err((403, "that leads outside the agent's folder".into()));
    }
    Ok(target)
}

/// What came of a write that wasn't refused for itself. Digests are sha-256, as base64.
#[derive(Debug, PartialEq)]
enum Saved {
    /// It's there, and this is its digest.
    Kept(String),
    /// The file no longer held what the writer had opened, so it's as somebody else left it.
    Changed {
        now: Option<String>,
        /// The name, beside the file, of a third version that would otherwise have been lost.
        beside: Option<String>,
    },
}

/// The answer to a save that wasn't kept: the file as it is now, so the page needn't ask again. One longer than a
/// read answers comes as `why` and its `ETag` alone. 410 when it's gone.
fn changed(folder: &Path, rel: &str, now: Option<&str>, why: &str) -> Vec<u8> {
    if now.is_none() {
        return plain(410, why);
    }
    match read_file(folder, rel, None, None) {
        Ok((bytes, size, mtime)) if bytes.len() as u64 == size => {
            let digest = content_digest(&bytes);
            let mut out = format!(
                "HTTP/1.1 412 {}\r\nContent-Type: application/octet-stream\r\nContent-Length: {size}\r\nContent-Digest: {digest}\r\nx-size: {size}\r\nx-mtime: {mtime}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                reason(412)
            )
            .into_bytes();
            out.extend_from_slice(&bytes);
            // Of these bytes: another write may have come since the refusal.
            tagged(out, sha256_of_digest(&digest).as_deref())
        }
        _ => tagged(typed(412, "changed", why), now),
    }
}

/// What's kept for the person this call is by. An agent's session's folder has its own, apart from the machine's:
/// one path in each is another file. It's by the folder and not by the session, since the folder is the agent's and
/// stays while its sessions come and go, and words left in it are there when its person comes back.
fn kept_of(door: &Door, h: &Head, folder: &Path) -> Option<crate::unsaved::Kept> {
    let mut root = door.machine.keeps()?;
    if whose(h).is_some() {
        root = root.join("agents").join(crate::unsaved::name(folder));
    }
    crate::unsaved::Kept::of(&root, h.header("x-githost-by")?)
}

/// The whole of a file a page could edit.
fn text_of(folder: &Path, rel: &str) -> Option<Vec<u8>> {
    read_file(folder, rel, None, None)
        .ok()
        .filter(|(b, size, _)| b.len() as u64 == *size)
        .map(|(b, _, _)| b)
}

/// A save is in the file: what it was over and what it says are kept for its person, and the words of the tab it came
/// from aren't unsaved any more. Nothing here can undo the save, so a fault in it is only said.
fn remember_save(
    kept: &crate::unsaved::Kept,
    folder: &Path,
    rel: &str,
    h: &Head,
    over: Option<Vec<u8>>,
    digest: &str,
) {
    let is = |b: &Vec<u8>, d: &str| sha256_of_digest(&content_digest(b)).as_deref() == Some(d);
    // Each read apart from the save itself, so each counts only when it's the version the save names.
    let over = match opened_tag(h) {
        Ok(Some(opened)) => over.filter(|b| is(b, opened)),
        _ => Some(over.unwrap_or_default()),
    };
    let text = text_of(folder, rel).filter(|b| is(b, digest));
    // One that can't be kept as text leaves none, never the one before it.
    let (over, text) = over.zip(text).unwrap_or((vec![0xff], Vec::new()));
    let mut done = kept.save(rel, over, text).map_err(|e| e.to_string());
    if let Some(tab) = h.param("tab") {
        done = done.and(kept.drop(rel, tab).map_err(|(_, _, why)| why));
    }
    if let Err(why) = done {
        eprintln!("[door] a save is in its file, and its copy isn't kept: {why}");
    }
}

/// `PUT /commit`: what git prints is told as it's printed, a JSON object a line, and how it ended last.
fn commit(
    door: &Arc<Door>,
    folder: &Path,
    rel: &str,
    h: &Head,
    body: &mut impl Read,
    w: &mut TcpStream,
) -> std::io::Result<()> {
    let clone = match inside(folder, rel) {
        Ok(p) if crate::commit::is_clone(&p) => p,
        Ok(_) => return w.write_all(&plain(400, "no clone is there")),
        Err((status, why)) => return w.write_all(&plain(status, &why)),
    };
    let (Some(name), Some(email)) = (h.param("author_name"), h.param("author_email")) else {
        return w.write_all(&plain(403, "a commit is by someone, and nobody is named"));
    };
    let bytes = match body_of(h, body, MAX_FRAME) {
        Ok(b) => b,
        Err((status, kind, why)) => return w.write_all(&typed(status, kind, &why)),
    };
    let Ok(mut ask) = serde_json::from_slice::<crate::commit::Ask>(&bytes) else {
        return w.write_all(&plain(
            400,
            "the body is `{files?, message?, branch?, push?}`",
        ));
    };
    if !ask.files.is_empty() && ask.message.trim().is_empty() {
        return w.write_all(&plain(400, "a commit says what it does, in `message`"));
    }
    // In an agent's machine git is signed in as the agent, and a person's push there would go on the record as its.
    let theirs = door.machine.asked(OfCodespace::State).is_some();
    let held = ask.push && !theirs;
    ask.push &= theirs;
    if held && ask.files.is_empty() {
        return w.write_all(&typed(
            409,
            "agents-machine",
            "a push from here would be the agent's, not yours",
        ));
    }
    // The same environment as a terminal in that folder: the agent's session's with `as=`, else the machine's own. A
    // push is its person's wherever it's from, and goes out with their sign-in.
    let env = match door.machine.env(whose(h).filter(|_| !ask.push)) {
        Ok(mut env) => {
            env.retain(|(k, _)| k != KEY_ENV);
            env
        }
        Err(e) => return w.write_all(&plain(503, &e)),
    };
    let git = crate::commit::Git {
        clone: &clone,
        env,
        by: (name.to_string(), email.to_string()),
    };
    w.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
    )?;
    // A hook can run a whole test suite, and the machine stays up for it.
    #[cfg(unix)]
    let _held = door.hold();
    // A page that goes doesn't stop a commit halfway: what it isn't there to hear is let go.
    let mut say = |v: serde_json::Value| {
        let _ = w.write_all(format!("{v}\n").as_bytes());
    };
    let done = git.go(&ask, &mut |line| say(serde_json::json!({ "said": line })));
    let end = match done {
        Ok(mut d) => {
            if held && d.why.is_none() {
                d.why = Some("agents-machine");
            }
            serde_json::json!({ "done": d })
        }
        Err(e) => {
            say(serde_json::json!({ "said": format!("git couldn't be run: {e}\n") }));
            serde_json::json!({ "done": crate::commit::Done { why: Some("git"), ..Default::default() } })
        }
    };
    say(end);
    Ok(())
}

/// A call's whole body, of a length said or chunked, at most `most` bytes.
fn body_of(h: &Head, body: &mut impl Read, most: u64) -> Result<Vec<u8>, crate::unsaved::Refused> {
    let mut bytes = Vec::new();
    let chunked = h
        .header("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let read = if chunked {
        Chunked::new(body).take(most + 1).read_to_end(&mut bytes)
    } else {
        let len: u64 = h
            .header("content-length")
            .and_then(|v| v.parse().ok())
            .ok_or((411, "length-required", "say its Content-Length".to_string()))?;
        body.take(len.min(most + 1)).read_to_end(&mut bytes)
    };
    read.map_err(|e| (400, "invalid", format!("the body: {e}")))?;
    if bytes.len() as u64 > most {
        return Err((413, "too-large", format!("at most {most} bytes")));
    }
    Ok(bytes)
}

/// The most a `PUT /draft` may be: two texts, as JSON writes them.
const MAX_DRAFT: u64 = 16 << 20;

/// `/draft`, for one person: unsaved words listed, read, kept and let go, and their last save of a file.
fn draft(
    kept: &crate::unsaved::Kept,
    rel: &str,
    h: &Head,
    body: &mut impl Read,
) -> Result<serde_json::Value, crate::unsaved::Refused> {
    use serde_json::json;
    let none = || (404, "not-found", "nothing is kept for that".to_string());
    let tab = h.param("tab");
    if h.method == "GET" {
        if h.param("saved") == Some("1") {
            return kept.saved(rel).map(|s| json!(s)).ok_or_else(none);
        }
        let Some(tab) = tab else {
            let all: Vec<_> = kept
                .all()
                .iter()
                .map(|u| json!({ "path": u.path, "tab": u.tab, "etag": u.etag, "at": u.at }))
                .collect();
            return Ok(json!({ "drafts": all }));
        };
        return kept.get(rel, tab)?.map(|u| json!(u)).ok_or_else(none);
    }
    let tab = tab.unwrap_or("");
    if rel.is_empty() {
        return Err((400, "invalid", "`path` names a file".into()));
    }
    if h.param("act") == Some("remove") {
        kept.drop(rel, tab)?;
        return Ok(json!({}));
    }
    let bad = |why: String| (400, "invalid", why);
    let bytes = body_of(h, body, MAX_DRAFT)?;
    let sent = serde_json::from_slice(&bytes)
        .map_err(|_| bad("the body is `{etag, base?, text}`".into()))?;
    let u = kept.keep(rel, tab, sent)?;
    Ok(json!({ "at": u.at }))
}

/// Where `rel` is, itself and not what it links to, with its folder real and inside. 404 when nothing's there.
fn itself(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let p = Path::new(rel);
    let Some(name) = joined(folder, rel)?
        .file_name()
        .filter(|_| p.file_name().is_some())
        .map(std::ffi::OsStr::to_owned)
    else {
        return Err((400, "name something in the agent's folder".into()));
    };
    let parent = p.parent().and_then(Path::to_str).unwrap_or("");
    let at = inside(folder, parent)?.join(name);
    at.symlink_metadata()
        .map_err(|_| (404, "nothing is there".to_string()))?;
    Ok(at)
}

fn make_folder(folder: &Path, rel: &str) -> Result<(), Refused> {
    let at = place_for(folder, rel)?;
    std::fs::create_dir(&at).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => (412, "something is there already".into()),
        _ => (500, e.to_string()),
    })
}

/// Rename or move `from`, a link as itself, never over anything.
fn move_to(folder: &Path, from: &str, rel: &str) -> Result<(), Refused> {
    let from = itself(folder, from)?;
    let to = place_for(folder, rel)?;
    if to.starts_with(&from) && to != from {
        return Err((400, "a folder can't go inside itself".into()));
    }
    rename(&from, &to, There::Refuse).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => (412, "something is there already".into()),
        std::io::ErrorKind::NotFound => (404, "nothing is there".into()),
        _ => (500, e.to_string()),
    })
}

/// Delete `rel`: a folder with all that's in it, a link as itself. A file named with `If-Match` goes only while it
/// holds what the page last saw: it's taken out of its place first and then read, so that a write meanwhile is
/// either seen, and put back, or makes a new file that stays.
fn remove(folder: &Path, rel: &str, h: &Head) -> Result<(), Refused> {
    let failed = |e: std::io::Error| (500, e.to_string());
    let at = itself(folder, rel)?;
    let m = at.symlink_metadata().map_err(failed)?;
    if m.is_dir() {
        return std::fs::remove_dir_all(&at).map_err(failed);
    }
    let opened = opened_tag(h)?;
    let (Some(opened), true) = (opened, m.is_file()) else {
        return std::fs::remove_file(&at).map_err(failed);
    };
    let out = passing(at.parent().unwrap_or(folder));
    std::fs::rename(&at, &out).map_err(failed)?;
    if sha256_of_file(&out).map_err(failed)?.as_deref() == Some(opened) {
        return std::fs::remove_file(&out).map_err(failed);
    }
    let changed = "not deleted: the file has changed since you opened it";
    match rename(&out, &at, There::Refuse) {
        Ok(()) => Err((412, changed.into())),
        // Written anew meanwhile, so both are kept.
        Err(_) => {
            let kept = beside(&at);
            std::fs::rename(&out, at.with_file_name(&kept)).map_err(failed)?;
            Err((
                412,
                format!("{changed}; an older version is kept as {kept}"),
            ))
        }
    }
}

/// A name in `parent` for a file on its way in or out, which no page is told of.
fn passing(parent: &Path) -> PathBuf {
    parent.join(format!(
        "{}{}-{}",
        crate::watch::PASSING,
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ))
}

/// The name for a version of `target` that's kept beside it.
fn beside(target: &Path) -> String {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("{name}.kept-{at}")
}

/// `answer` with `digest` as its `ETag`.
fn tagged(answer: Vec<u8>, digest: Option<&str>) -> Vec<u8> {
    let Some(digest) = digest else { return answer };
    let Some(line) = answer.windows(2).position(|w| w == b"\r\n") else {
        return answer;
    };
    let mut out = answer[..line + 2].to_vec();
    out.extend_from_slice(format!("ETag: \"{digest}\"\r\n").as_bytes());
    out.extend_from_slice(&answer[line + 2..]);
    out
}

/// The sha-256 of the file at `p`, as base64; None when nothing is there.
pub(crate) fn sha256_of_file(p: &Path) -> std::io::Result<Option<String>> {
    let mut f = match std::fs::File::open(p) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut hashed = Hashed::new(std::io::sink());
    std::io::copy(&mut f, &mut hashed)?;
    Ok(Some(hashed.digest()))
}

/// What a rename does about something already at its new name.
enum There {
    /// The two exchange names, so that no moment has either missing.
    Swap,
    /// It's refused, with `AlreadyExists`.
    Refuse,
}

/// Rename `a` to `b` in one step, which no other program's write can come between.
fn rename(a: &Path, b: &Path, there: There) -> std::io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes());
        let (a, b) = (c(a)?, c(b)?);
        #[cfg(target_os = "linux")]
        let how = match there {
            There::Swap => libc::RENAME_EXCHANGE,
            There::Refuse => libc::RENAME_NOREPLACE,
        };
        #[cfg(target_os = "macos")]
        let how = match there {
            There::Swap => libc::RENAME_SWAP,
            There::Refuse => libc::RENAME_EXCL,
        };
        // SAFETY: both are NUL-terminated paths that outlive the call, which keeps neither.
        #[cfg(target_os = "linux")]
        let done = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                a.as_ptr(),
                libc::AT_FDCWD,
                b.as_ptr(),
                how,
            )
        };
        // SAFETY: as above.
        #[cfg(target_os = "macos")]
        let done = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), how) };
        if done == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (a, b, there);
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

/// Put `tmp`, whose digest is `ours`, in `target`'s place if `target` still holds `opened`.
///
/// Other programs write here without asking githostd, so one can write between the look and the change. So
/// the two are exchanged in one step and what came out is looked at again: if it isn't what was opened, it's
/// put back, and if somebody wrote yet again meanwhile, that version is kept beside the file. `between` runs
/// after each look and before the exchange that follows it, for the tests.
///
/// What's left: a program that already had the old file open, and writes to it after that second look, writes
/// to a file that's gone. And nothing here stops one from writing over the save afterwards.
fn replace(
    tmp: &Path,
    target: &Path,
    ours: &str,
    opened: &str,
    between: impl Fn(),
) -> std::io::Result<Saved> {
    let changed = |now| Saved::Changed { now, beside: None };
    let now = sha256_of_file(target)?;
    if now.as_deref() != Some(opened) {
        std::fs::remove_file(tmp)?;
        return Ok(changed(now));
    }
    between();
    if let Err(e) = rename(tmp, target, There::Swap) {
        if e.kind() == std::io::ErrorKind::NotFound {
            std::fs::remove_file(tmp)?;
            return Ok(changed(None));
        }
        return Err(e);
    }
    let was = sha256_of_file(tmp)?;
    if was.as_deref() == Some(opened) {
        std::fs::remove_file(tmp)?;
        return Ok(Saved::Kept(ours.to_string()));
    }
    between();
    // Theirs goes back. If the file was deleted since, it goes back to an empty place.
    if let Err(e) = rename(tmp, target, There::Swap) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(e);
        }
        std::fs::rename(tmp, target)?;
        return Ok(changed(was));
    }
    if sha256_of_file(tmp)?.as_deref() == Some(ours) {
        std::fs::remove_file(tmp)?;
        return Ok(changed(was));
    }
    let beside = beside(target);
    std::fs::rename(tmp, target.with_file_name(&beside))?;
    Ok(Saved::Changed {
        now: was,
        beside: Some(beside),
    })
}

/// The digest `If-Match` names: what the file held when the page opened it.
fn opened_tag(h: &Head) -> Result<Option<&str>, Refused> {
    Ok(match h.header("if-match") {
        None => None,
        Some(v) => Some(
            // A proxy that touches an answer marks its tag weak; the digest in it is still the file's.
            v.trim()
                .trim_start_matches("W/")
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .filter(|v| sha256_of_digest(&format!("sha-256=:{v}:")).is_some())
                .ok_or((
                    400,
                    "If-Match is the ETag the file was opened with: its sha-256 as base64, in quotes"
                        .to_string(),
                ))?,
        ),
    })
}

fn write_file(folder: &Path, rel: &str, h: &Head, body: &mut impl Read) -> Result<Saved, Refused> {
    // A fixed length, or chunked: workerd may send a streamed body either way, so both are taken,
    // each to at most MAX_WRITE.
    let chunked = h
        .header("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let len: Option<u64> = if chunked {
        None
    } else {
        Some(
            h.header("content-length")
                .and_then(|v| v.parse().ok())
                .ok_or((
                    411,
                    "a write says its Content-Length, or is chunked".to_string(),
                ))?,
        )
    };
    if len.is_some_and(|l| l > MAX_WRITE) {
        return Err((
            413,
            format!("a file written here is at most {MAX_WRITE} bytes"),
        ));
    }
    let sent_sha256 = match h.header("content-digest") {
        None => None,
        Some(v) => Some(sha256_of_digest(v).ok_or((
            400,
            "Content-Digest names no sha-256 (RFC 9530: sha-256=:<base64>:)".to_string(),
        ))?),
    };
    let opened = opened_tag(h)?;
    let mut target = place_for(folder, rel)?;
    // Through a link that stays in the folder, so that the link is still one afterwards.
    if let Ok(real) = target.canonicalize() {
        target = real;
    }
    let none_match = h.header("if-none-match") == Some("*");
    if none_match && target.symlink_metadata().is_ok() {
        return Err((412, "something is there already".into()));
    }
    if target.is_dir() {
        return Err((400, "a folder is there".into()));
    }
    let parent = target.parent().unwrap_or(folder);
    let tmp = passing(parent);
    let mut hashed = Hashed::new(std::fs::File::create(&tmp).map_err(|e| (500, e.to_string()))?);
    let written = (|| -> std::io::Result<u64> {
        let n = match len {
            Some(len) => std::io::copy(&mut body.take(len), &mut hashed)?,
            None => std::io::copy(&mut Chunked::new(body).take(MAX_WRITE + 1), &mut hashed)?,
        };
        hashed.inner.sync_all()?;
        Ok(n)
    })();
    match written {
        Ok(n) if len.is_none() && n > MAX_WRITE => {
            let _ = std::fs::remove_file(&tmp);
            return Err((
                413,
                format!("a file written here is at most {MAX_WRITE} bytes"),
            ));
        }
        Ok(n) if len.is_none_or(|l| n == l) => {}
        Ok(_) => {
            let _ = std::fs::remove_file(&tmp);
            return Err((400, "the body ended before its Content-Length".into()));
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            // A malformed or cut-short body is the asker's; anything else is the machine's.
            let status = match e.kind() {
                std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof => 400,
                _ => 500,
            };
            return Err((status, format!("the body: {e}")));
        }
    }
    // The sender's hash of what it sent, when it gave one: bytes damaged on the way are never kept,
    // and the sender is told so it sends them again (as the home folder's save is).
    if let Some(said) = sent_sha256
        && hashed.digest() != said
    {
        let _ = std::fs::remove_file(&tmp);
        return Err((
            422,
            "not kept: the bytes that arrived aren't the ones Content-Digest names; send them again"
                .into(),
        ));
    }
    let ours = hashed.digest();
    let failed = |e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        (500, e.to_string())
    };
    // The file's own permissions stay: a script saved from a page still runs.
    if let Ok(m) = std::fs::metadata(&target) {
        std::fs::set_permissions(&tmp, m.permissions()).map_err(failed)?;
    }
    if let Some(opened) = opened {
        // Not `failed`: past its first exchange, the temporary file may be somebody's words.
        return replace(&tmp, &target, &ours, opened, || ()).map_err(|e| (500, e.to_string()));
    }
    if none_match {
        // A link is refused where anything is, in one step, so a write that raced another loses nothing.
        return match std::fs::hard_link(&tmp, &target) {
            Ok(()) => {
                let _ = std::fs::remove_file(&tmp);
                Ok(Saved::Kept(ours))
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&tmp);
                Err((412, "something is there already".into()))
            }
            Err(e) => Err(failed(e)),
        };
    }
    std::fs::rename(&tmp, &target).map_err(failed)?;
    Ok(Saved::Kept(ours))
}

/// A page's WebSocket for news, opened: what's read from it, and what's sent. None when it wasn't one, and has
/// been told so.
type News = (BufReader<TcpStream>, Arc<Mutex<TcpStream>>);
fn news(h: &Head, r: BufReader<TcpStream>, mut w: TcpStream) -> std::io::Result<Option<News>> {
    let upgrade = h
        .header("upgrade")
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = h.header("sec-websocket-key").filter(|_| upgrade) else {
        w.write_all(&plain(426, "this news comes on a WebSocket"))?;
        return Ok(None);
    };
    w.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            accept_key(key)
        )
        .as_bytes(),
    )?;
    r.get_ref().set_read_timeout(None)?;
    w.set_write_timeout(Some(Duration::from_secs(60)))?;
    Ok(Some((r, Arc::new(Mutex::new(w)))))
}

/// Send a frame to a page. False once it's gone, and then the connection is closed for good.
fn tell(out: &Mutex<TcpStream>, f: &[u8]) -> bool {
    let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
    let sent = o.write_all(f).is_ok();
    if !sent {
        let _ = o.shutdown(std::net::Shutdown::Both);
    }
    sent
}

/// Read what a page sends until it leaves. `text` takes its text frames, and answers false to leave it.
fn heard(
    r: &mut BufReader<TcpStream>,
    out: &Mutex<TcpStream>,
    mut text: impl FnMut(Vec<u8>) -> bool,
) {
    while let Ok(f) = read_frame(r) {
        match f.opcode {
            1 => {
                if !text(f.payload) {
                    break;
                }
            }
            8 => {
                tell(out, &frame(8, &f.payload[..f.payload.len().min(2)]));
                break;
            }
            9 => {
                tell(out, &frame(10, &f.payload));
            }
            _ => {}
        }
    }
}

/// Show a page an app that runs here, for as long as it stays (app_view.rs).
#[cfg(unix)]
fn view(
    door: &Arc<Door>,
    h: &Head,
    r: BufReader<TcpStream>,
    mut w: TcpStream,
) -> std::io::Result<()> {
    let Some(port) = h.param("port").and_then(|v| v.parse().ok()) else {
        return w.write_all(&plain(400, "say which port the app is on"));
    };
    let number = |name: &str| h.param(name).and_then(|v| v.parse().ok());
    let Some(name) = h.param("view").filter(|v| !v.is_empty()) else {
        return w.write_all(&plain(400, "name the view, to join it again"));
    };
    let asked = crate::app_view::Asked {
        view: name.to_string(),
        port,
        path: h.param("path").unwrap_or("/").to_string(),
        size: crate::app_view::Size::new(
            number("width").unwrap_or(1024.0),
            number("height").unwrap_or(768.0),
            number("scale").unwrap_or(1.0),
        ),
        dark: h.param("dark") == Some("1"),
    };
    let Some((r, _)) = news(h, r, w)? else {
        return Ok(());
    };
    let read = r.buffer().to_vec();
    crate::app_view::serve(door, r.into_inner(), read, asked);
    Ok(())
}

/// Tell a page of what it has open, for as long as it stays (watch.rs).
fn watch(door: &Arc<Door>, h: &Head, r: BufReader<TcpStream>, w: TcpStream) -> std::io::Result<()> {
    let Some((mut r, out)) = news(h, r, w)? else {
        return Ok(());
    };
    let session = whose(h).map(str::to_owned);
    // What the page names goes to the thread that looks, which ends when this one stops sending.
    let (named, lists) = std::sync::mpsc::channel::<Vec<u8>>();
    let looking = {
        let (out, door, session) = (out.clone(), door.clone(), session.clone());
        std::thread::spawn(move || {
            use std::sync::mpsc::RecvTimeoutError::{Disconnected, Timeout};
            let mut open = crate::watch::Open::default();
            loop {
                match lists.recv_timeout(crate::watch::EVERY) {
                    Ok(list) => {
                        open.named(&list);
                    }
                    Err(Timeout) => {}
                    Err(Disconnected) => break,
                }
                // Its folder can move while a page is open, and be missing for a moment.
                let Ok(folder) = door.machine.folder(session.as_deref()) else {
                    continue;
                };
                for news in open.look(&folder) {
                    if !tell(&out, &frame(1, news.to_string().as_bytes())) {
                        return;
                    }
                }
            }
        })
    };
    heard(&mut r, &out, |list| named.send(list).is_ok());
    drop(named);
    let _ = looking.join();
    door.machine.closed(session.as_deref());
    Ok(())
}

/// Tell a page what the agent does, for as long as it stays (follow.rs).
fn follow(
    door: &Arc<Door>,
    h: &Head,
    r: BufReader<TcpStream>,
    w: TcpStream,
) -> std::io::Result<()> {
    let Some((mut r, out)) = news(h, r, w)? else {
        return Ok(());
    };
    let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let telling = {
        let (door, out, gone) = (door.clone(), out.clone(), gone.clone());
        let session = h.param("session").map(str::to_string);
        std::thread::spawn(move || {
            crate::follow::run(
                &gone,
                || door.machine.following(session.as_deref()),
                |path, at| door.saved(path, at),
                |news| tell(&out, &frame(1, news.to_string().as_bytes())),
            );
        })
    };
    heard(&mut r, &out, |_| true);
    gone.store(true, Ordering::SeqCst);
    let _ = telling.join();
    Ok(())
}

/// `b`'s RFC 9530 `Content-Digest`: `sha-256=:<base64>:`. Sent with a read; a write's sender may
/// send one, and what arrived is checked against it.
pub fn content_digest(b: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha-256=:{}:", base64(&Sha256::digest(b)))
}

/// The sha-256 a `Content-Digest` names, as base64 (the dictionary's other algorithms ignored), or
/// None when it names none.
pub fn sha256_of_digest(header: &str) -> Option<String> {
    header.split(',').find_map(|m| {
        let (k, v) = m.trim().split_once('=')?;
        let b64 = v.trim().strip_prefix(':')?.strip_suffix(':')?;
        (k.trim() == "sha-256"
            && b64.len() == 44
            && b64
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')))
        .then(|| b64.to_string())
    })
}

/// A writer that hashes what passes through it.
struct Hashed<W: Write> {
    inner: W,
    hash: sha2::Sha256,
}

impl<W: Write> Hashed<W> {
    fn new(inner: W) -> Self {
        use sha2::Digest;
        Hashed {
            inner,
            hash: sha2::Sha256::new(),
        }
    }

    /// The SHA-256 of what was written, as base64.
    fn digest(&self) -> String {
        use sha2::Digest;
        base64(&self.hash.clone().finalize())
    }
}

impl<W: Write> Write for Hashed<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        use sha2::Digest;
        let n = self.inner.write(b)?;
        self.hash.update(&b[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// A chunked body (RFC 9112 7.1), read as its bytes: chunk sizes and extensions dropped, the
/// trailer read and ignored. A malformed one is an error, never more bytes.
struct Chunked<'a, R: Read> {
    inner: &'a mut R,
    left: u64,
    done: bool,
}

impl<'a, R: Read> Chunked<'a, R> {
    fn new(inner: &'a mut R) -> Self {
        Self {
            inner,
            left: 0,
            done: false,
        }
    }

    /// One line, without its CRLF, at most 4 KiB.
    fn line(&mut self) -> std::io::Result<String> {
        let mut out = Vec::new();
        let mut b = [0u8; 1];
        loop {
            if self.inner.read(&mut b)? == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            if b[0] == b'\n' {
                if out.last() == Some(&b'\r') {
                    out.pop();
                }
                return String::from_utf8(out).map_err(|_| bad("a chunk line isn't text"));
            }
            out.push(b[0]);
            if out.len() > 4096 {
                return Err(bad("a chunk line is too long"));
            }
        }
    }
}

fn bad(why: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, why.to_string())
}

impl<R: Read> Read for Chunked<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let line = self.line()?;
            let size = line.split(';').next().unwrap_or("").trim();
            self.left = u64::from_str_radix(size, 16).map_err(|_| bad("a chunk size isn't hex"))?;
            if self.left == 0 {
                // The trailer, to its empty line.
                while !self.line()?.is_empty() {}
                self.done = true;
                return Ok(0);
            }
        }
        let want = buf
            .len()
            .min(usize::try_from(self.left).unwrap_or(usize::MAX));
        let n = self.inner.read(&mut buf[..want])?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        self.left -= n as u64;
        if self.left == 0 && !self.line()?.is_empty() {
            return Err(bad("a chunk doesn't end in CRLF"));
        }
        Ok(n)
    }
}

fn tar(dir: &Path, w: &mut TcpStream) -> std::io::Result<()> {
    let name = dir
        .file_name()
        .map_or("folder".into(), |n| n.to_string_lossy().to_string())
        .replace(['"', '\r', '\n'], "_");
    w.write_all(format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nContent-Disposition: attachment; filename=\"{name}.tar.gz\"\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    ).as_bytes())?;
    let gz = flate2::write::GzEncoder::new(w, flate2::Compression::fast());
    let mut b = tar::Builder::new(gz);
    b.follow_symlinks(false);
    b.append_dir_all(&name, dir)?;
    b.into_inner()?.finish()?;
    Ok(())
}

fn lately(folder: &Path, within: u64) -> serde_json::Value {
    let Ok(root) = folder.canonicalize() else {
        return serde_json::json!({ "entries": [], "truncated": false });
    };
    let since = millis(Ok(SystemTime::now())).saturating_sub(within.saturating_mul(1000));
    let mut found: Vec<(u64, String, u64)> = Vec::new();
    let mut stack = vec![root.clone()];
    let mut seen = 0;
    let mut truncated = false;
    // At the top of somebody's home, what starts with a dot is written by programs for themselves.
    let home = std::env::var_os("HOME")
        .and_then(|h| Path::new(&h).canonicalize().ok())
        .is_some_and(|h| h == root);
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            seen += 1;
            if seen > MAX_WALK {
                truncated = true;
                break;
            }
            if home && d == root && e.file_name().as_encoded_bytes().starts_with(b".") {
                continue;
            }
            let Ok(m) = e.path().symlink_metadata() else {
                continue;
            };
            if m.is_dir() {
                // The runner's own folder, at the top, is nobody's work.
                let own = d == root && e.file_name() == crate::ended::RUNNERS_OWN;
                if !own && !SKIP.iter().any(|s| e.file_name() == *s) {
                    stack.push(e.path());
                }
            } else if m.is_file() {
                let t = millis(m.modified());
                if t >= since {
                    let rel = e
                        .path()
                        .strip_prefix(&root)
                        .map_or_else(|_| String::new(), |p| p.to_string_lossy().to_string());
                    found.push((t, rel, m.len()));
                }
            }
        }
        if truncated {
            break;
        }
    }
    // What a test run or a build writes would push out the work itself, so what git ignores is left out.
    let paths: Vec<String> = found.iter().map(|(_, p, _)| p.clone()).collect();
    let ignored = crate::changes::ignored_in(&root, &paths);
    found.retain(|(_, p, _)| !ignored.contains(p));
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.truncate(MAX_LATELY);
    let entries: Vec<_> = found
        .into_iter()
        .map(|(t, p, size)| serde_json::json!({ "path": p, "type": "file", "size": size, "mtime": t }))
        .collect();
    serde_json::json!({ "entries": entries, "truncated": truncated })
}

// ---- the shell: WebSocket and pty ----

/// Standard base64, with padding.
pub fn base64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if i <= c.len() {
                out.push(A[(n >> shift & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// RFC 6455's answer to a client's `Sec-WebSocket-Key`.
pub fn accept_key(key: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(key.as_bytes());
    h.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64(&h.finalize())
}

/// A frame from the client: its opcode and unmasked payload.
#[derive(Debug, PartialEq)]
pub struct Frame {
    pub opcode: u8,
    pub payload: Vec<u8>,
}

/// Read one client frame: masked, whole (fragments are refused), at most `MAX_FRAME`.
pub fn read_frame(r: &mut impl Read) -> std::io::Result<Frame> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, m.to_string());
    let mut h = [0u8; 2];
    r.read_exact(&mut h)?;
    if h[0] & 0x80 == 0 || h[0] & 0x0f == 0 {
        return Err(bad("fragmented frames aren't taken"));
    }
    if h[1] & 0x80 == 0 {
        return Err(bad("a client's frame is masked"));
    }
    let len = match h[1] & 0x7f {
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
    if len > MAX_FRAME {
        return Err(bad("frame too large"));
    }
    let mut mask = [0u8; 4];
    r.read_exact(&mut mask)?;
    let mut payload = vec![0u8; len as usize];
    r.read_exact(&mut payload)?;
    for (i, b) in payload.iter_mut().enumerate() {
        *b ^= mask[i % 4];
    }
    Ok(Frame {
        opcode: h[0] & 0x0f,
        payload,
    })
}

/// A server frame: whole and unmasked.
pub fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0x80 | opcode];
    match payload.len() {
        n if n < 126 => out.push(n as u8),
        n if n <= 0xffff => {
            out.push(126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            out.push(127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(payload);
    out
}

/// `GET /tunnel`: the WebSocket gh's Dev Tunnels relay client reaches the machine through, served
/// as its SSH server (tunnel.rs).
#[cfg(unix)]
fn tunnel(
    door: &Arc<Door>,
    h: &Head,
    r: BufReader<TcpStream>,
    mut w: TcpStream,
) -> std::io::Result<()> {
    let upgrade = h
        .header("upgrade")
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = h.header("sec-websocket-key").filter(|_| upgrade) else {
        return w.write_all(&plain(426, "the tunnel is a WebSocket"));
    };
    let mut env = match door.env(None) {
        Ok(env) => env,
        Err(e) => return w.write_all(&plain(503, &e)),
    };
    // Whose shell one opened over it is (ssh_shell.rs).
    if let Some(by) = h.header("x-githost-by") {
        env.push((crate::ssh_shell::BY_ENV.into(), by.into()));
    }
    if let Some(home) = door.ssh_shells.get() {
        let home = home.display().to_string();
        env.push((crate::ssh_shell::HOME_ENV.into(), home));
    }
    let protocol = h
        .header("sec-websocket-protocol")
        .is_some_and(|p| p.split(',').any(|p| p.trim() == crate::tunnel::SUBPROTOCOL));
    w.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n{}\r\n",
            accept_key(key),
            if protocol {
                format!("Sec-WebSocket-Protocol: {}\r\n", crate::tunnel::SUBPROTOCOL)
            } else {
                String::new()
            }
        )
        .as_bytes(),
    )?;
    // No read timeout on an open tunnel: gh may sit quiet between commands.
    r.get_ref().set_read_timeout(None)?;
    let read = r.buffer().to_vec();
    let stream = r.into_inner();
    drop(w);
    crate::tunnel::serve(door.clone(), stream, read, env);
    Ok(())
}

/// A shell on a pty: its process (a group of its own) and the pty's controlling side.
#[cfg(unix)]
pub struct Pty {
    pub pid: libc::pid_t,
    pub master: std::fs::File,
}

#[cfg(unix)]
impl Pty {
    /// `program` as a login shell with `args` on a new pty, in `cwd`, with exactly `env`.
    pub fn spawn(
        program: &str,
        args: &[String],
        cwd: &Path,
        env: &[(String, String)],
        cols: u16,
        rows: u16,
    ) -> std::io::Result<Pty> {
        use std::ffi::CString;
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;
        let c = |s: &[u8]| {
            CString::new(s).map_err(|_| std::io::Error::other("a NUL in the shell's setup"))
        };
        // Everything the child needs is made before the fork: after it, only async-signal-safe calls.
        let prog = c(program.as_bytes())?;
        let argv0 = c(format!(
            "-{}",
            Path::new(program)
                .file_name()
                .map_or("sh".into(), |n| n.to_string_lossy())
        )
        .as_bytes())?;
        let dir = c(cwd.as_os_str().as_bytes())?;
        let envs: Vec<CString> = env
            .iter()
            .map(|(k, v)| c(format!("{k}={v}").as_bytes()))
            .collect::<Result<_, _>>()?;
        let mut envp: Vec<*const libc::c_char> = envs.iter().map(|e| e.as_ptr()).collect();
        envp.push(std::ptr::null());
        let args: Vec<CString> = args
            .iter()
            .map(|a| c(a.as_bytes()))
            .collect::<Result<_, _>>()?;
        let mut argv = vec![argv0.as_ptr()];
        argv.extend(args.iter().map(|a| a.as_ptr()));
        argv.push(std::ptr::null());
        let mut ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let (mut master, mut slave) = (0, 0);
        // SAFETY: openpty writes the two descriptors it opens; the name and termios are left null.
        let r = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                // Mutable pointers: macOS declares them so, and Linux's const ones take them too
                // (`from_mut`, since clippy on Linux calls `&mut ws` needless).
                std::ptr::null_mut(),
                std::ptr::from_mut(&mut ws),
            )
        };
        if r != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // Nothing else githostd starts may hold this terminal open.
        for fd in [master, slave] {
            // SAFETY: both descriptors are ours and open. The child's copies, made by dup2, stay open.
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        // SAFETY: the child calls only async-signal-safe functions before exec or _exit.
        let pid = unsafe { libc::fork() };
        if pid < 0 {
            let e = std::io::Error::last_os_error();
            // SAFETY: both descriptors are ours and open.
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return Err(e);
        }
        if pid == 0 {
            // SAFETY: in the child, between fork and exec: async-signal-safe calls only.
            unsafe {
                libc::setsid();
                libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
                libc::dup2(slave, 0);
                libc::dup2(slave, 1);
                libc::dup2(slave, 2);
                if slave > 2 {
                    libc::close(slave);
                }
                libc::close(master);
                libc::chdir(dir.as_ptr());
                crate::sys::keep_private();
                libc::execve(prog.as_ptr(), argv.as_ptr(), envp.as_ptr());
                libc::_exit(127);
            }
        }
        // SAFETY: the parent's copy of the child's side is no longer needed; master is ours.
        unsafe { libc::close(slave) };
        Ok(Pty {
            pid,
            // SAFETY: openpty gave us this descriptor, and nothing else owns it.
            master: unsafe { std::fs::File::from_raw_fd(master) },
        })
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        use std::os::fd::AsRawFd;
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: the descriptor is the pty's, and ws lives through the call.
        unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) };
    }

    /// Whether what runs here reads each key itself, as a shell's prompt does.
    pub fn editing(&self) -> bool {
        use std::os::fd::AsRawFd;
        // SAFETY: a termios is plain numbers, and tcgetattr fills it in; the descriptor is the pty's.
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            libc::tcgetattr(self.master.as_raw_fd(), &mut t) == 0 && t.c_lflag & libc::ICANON == 0
        }
    }

    /// The process group in front.
    pub fn front(&self) -> Option<u32> {
        use std::os::fd::AsRawFd;
        // SAFETY: the descriptor is the pty's.
        let front = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        u32::try_from(front).ok().filter(|p| *p > 0)
    }

    /// Wait for the shell to end, leaving it to `reap`, so its process id stays its own until then: how it
    /// ended, as a shell says it (`$?`).
    pub fn wait(&self) -> i32 {
        loop {
            // SAFETY: waiting for our own child, into a siginfo of our own.
            let (r, code) = unsafe {
                let mut info: libc::siginfo_t = std::mem::zeroed();
                let r = libc::waitid(
                    libc::P_PID,
                    self.pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                );
                let by_signal = info.si_code != libc::CLD_EXITED;
                // macOS answers for a shell that was only stopped, whatever it was asked for.
                if r == 0 && matches!(info.si_code, libc::CLD_STOPPED | libc::CLD_CONTINUED) {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                (r, info.si_status() + if by_signal { 128 } else { 0 })
            };
            if r == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                return code;
            }
        }
    }

    pub fn reap(&self) {
        let mut status = 0;
        // SAFETY: reaping our own child.
        unsafe { libc::waitpid(self.pid, &mut status, 0) };
    }

    /// Signal the shell and its group, before it's reaped.
    pub fn signal(&self, signal: libc::c_int) {
        // SAFETY: signalling our own child's group.
        unsafe { libc::kill(-self.pid, signal) };
    }
}

/// The login shell to run.
#[cfg(unix)]
pub(crate) fn login_shell(env: &[(String, String)]) -> String {
    env.iter()
        .find(|(k, _)| k == "SHELL")
        .map(|(_, v)| v.clone())
        .filter(|s| !s.is_empty() && Path::new(s).exists())
        .unwrap_or_else(|| "/bin/bash".into())
}

/// How long a window may take to read what it's sent before it's taken as gone.
#[cfg(unix)]
const UNREAD: Duration = Duration::from_secs(60);

/// The answer that makes the connection a WebSocket.
#[cfg(unix)]
fn switching(key: &str) -> String {
    format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        accept_key(key)
    )
}

/// Say there's no such terminal, and why: in the socket, since a browser can't read a refused one.
#[cfg(unix)]
fn refuse(mut w: TcpStream, key: &str, why: Option<String>) -> std::io::Result<()> {
    let mut ended = serde_json::json!({ "ended": true });
    if let Some(why) = why {
        ended["why"] = why.into();
    }
    w.write_all(switching(key).as_bytes())?;
    w.write_all(&frame(1, ended.to_string().as_bytes()))?;
    w.write_all(&frame(8, &1000u16.to_be_bytes()))
}

#[cfg(unix)]
fn shell(
    door: &Arc<Door>,
    h: &Head,
    (cols, rows): (u16, u16),
    mut r: BufReader<TcpStream>,
    mut w: TcpStream,
) -> std::io::Result<()> {
    use crate::terminals::{Ask, Setup, Typing, Which, ask, clock};
    let upgrade = h
        .header("upgrade")
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = h.header("sec-websocket-key").filter(|_| upgrade) else {
        return w.write_all(&plain(426, "the shell is a WebSocket"));
    };
    let Some(by) = h.header("x-githost-by").filter(|by| !by.is_empty()) else {
        return w.write_all(&plain(
            403,
            "a terminal is opened by someone, and nobody is named",
        ));
    };
    let asked = h.param("terminal");
    let agent = asked.and_then(|a| match a.split_once(':') {
        None if a == "agent" => Some(None),
        Some(("agent", session)) => Some(Some(session)),
        _ => None,
    });
    let (agent, why) = match agent.map(|session| door.machine.agent(session)) {
        None => (None, None),
        Some(Ok(a)) => (Some(a), None),
        Some(Err(why)) => (None, Some(why)),
    };
    // Whose it is: the agent stepped into, the one asked for, or the machine's own.
    let session = match &agent {
        Some(a) => Some(a.session.as_str()),
        None => whose(h),
    };
    let which = match asked {
        _ if agent.is_some() => Which::Agent(agent.as_ref().map_or("", |a| &a.id)),
        None | Some("") => Which::First,
        Some("new") => Which::New,
        Some(id) => Which::Named(id),
    };
    let place = door
        .machine
        .folder(session)
        .and_then(|folder| Ok((folder, door.env(session)?)));
    let (folder, mut env) = match place {
        Ok(p) => p,
        // Never the machine's own in its place: that would be somebody else's name and access.
        Err(e) if session.is_some() => return refuse(w, key, Some(e)),
        Err(e) => return w.write_all(&plain(503, &e)),
    };
    for (name, value) in [("TERM", "xterm-256color"), ("COLORTERM", "truecolor")] {
        if !env.iter().any(|(k, _)| k == name) {
            env.push((name.into(), value.into()));
        }
    }
    let program = login_shell(&env);
    let terminals = &door.terminals;
    let machine = door.machine.clone();
    let opened = terminals.open(by, &which, session, |first| {
        // The agent's isn't where a person is told what's here.
        let mine = first && session.is_none();
        Setup {
            shell: &program,
            run: agent.as_ref().map(|a| a.show.clone()),
            before: match session {
                None => machine.before(&program, first),
                Some(_) => None,
            },
            folder: &folder,
            env: &env,
            cols: cols.clamp(2, 1000),
            rows: rows.clamp(1, 1000),
            greeting: mine.then(|| machine.greeting()).flatten(),
            first: mine.then(|| Box::new(move || machine.first()) as _),
            ssh: None,
        }
    });
    let terminal = match opened {
        Ok(t) => t,
        Err(why) => return w.write_all(&plain(503, &why)),
    };
    let Some(t) = terminal else {
        return refuse(w, key, why);
    };
    w.write_all(switching(key).as_bytes())?;
    // No read timeout: the page may sit quiet for as long as it likes.
    r.get_ref().set_read_timeout(None)?;
    w.set_write_timeout(Some(UNREAD))?;
    let (window, frames) = terminals.join(&t);
    let out = Arc::new(Mutex::new(w));
    let sending = {
        let out = out.clone();
        std::thread::spawn(move || {
            for f in frames {
                let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
                if o.write_all(&f).is_err() {
                    break;
                }
            }
            let o = out.lock().unwrap_or_else(|e| e.into_inner());
            let _ = o.shutdown(std::net::Shutdown::Both);
        })
    };
    let answer = |f: &[u8]| {
        let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
        let _ = o.write_all(f);
    };
    let mut typing = Typing::default();
    while let Ok(f) = read_frame(&mut r) {
        match f.opcode {
            1 => match ask(&f.payload) {
                Some(Ask::Knowing(now)) => typing.knows(now),
                Some(a) => {
                    if a == Ask::End {
                        door.machine.ended(&t.id);
                    }
                    terminals.asked(&t, window, a);
                }
                None => {}
            },
            2 => {
                let (taken, said) = typing.takes(f.payload.len(), clock());
                if taken && !terminals.typed(&t, f.payload) {
                    break;
                }
                if let Some(said) = said {
                    terminals.tell_window(&t, window, &said);
                }
            }
            8 => {
                // githost found this person may no longer open the machine (auth's relayShell), and a
                // terminal doesn't outlive the right to it.
                if f.payload.starts_with(&4403u16.to_be_bytes()) {
                    terminals.end_all(by);
                }
                answer(&frame(8, &f.payload[..f.payload.len().min(2)]));
                break;
            }
            9 => answer(&frame(10, &f.payload)),
            _ => {}
        }
    }
    terminals.leave(&t, window);
    let _ = sending.join();
    Ok(())
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;

    fn tmp(name: &str) -> crate::util::TestDir {
        crate::util::TestDir::new(&format!("door-{name}"))
    }

    struct Here(PathBuf);

    impl Machine for Here {
        fn folder(&self, session: Option<&str>) -> Result<PathBuf, String> {
            match session {
                None => Ok(self.0.clone()),
                Some("s1") => Ok(self.0.join("s1")),
                Some(_) => Err("no agent has that session here".into()),
            }
        }
        fn env(&self, session: Option<&str>) -> Result<Vec<(String, String)>, String> {
            Ok(vec![
                ("WHO".into(), session.unwrap_or("the-person").into()),
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), "/tmp".into()),
                ("PS1".into(), "$ ".into()),
                (KEY_ENV.into(), "leak".into()),
                ("DB_URL".into(), "postgres://s3cret".into()),
            ])
        }
        fn greeting(&self) -> Option<String> {
            Some("two\nlines\n".into())
        }
        fn first(&self) -> Option<String> {
            Some("echo first-$((1+1))".into())
        }
        fn ended(&self, id: &str) {
            std::fs::write(self.0.join(format!("ended-{id}")), "").unwrap();
        }
        fn agent(&self, session: Option<&str>) -> Result<Agent, String> {
            if session.is_some_and(|s| s != "s1") {
                return Err("it's asleep".into());
            }
            let show = [
                "sh",
                "-c",
                "echo \"it's $0\"; read x; echo \"told $x\"",
                "at work",
            ];
            Ok(Agent {
                id: "a1".into(),
                session: "s1".into(),
                show: show.map(String::from).to_vec(),
            })
        }
    }

    #[test]
    fn the_door_is_on_every_address_only_in_a_container() {
        // Cloudflare's getTcpPort can't reach loopback alone; a person's own computer keeps it off its network.
        assert_eq!(
            address(true),
            std::net::IpAddr::from(std::net::Ipv4Addr::UNSPECIFIED)
        );
        assert_eq!(
            address(false),
            std::net::IpAddr::from(std::net::Ipv4Addr::LOCALHOST)
        );
        let d = tmp("address");
        let (_, port) = door_on(&d);
        assert_eq!(get(port, "/health").0, 200);
    }

    fn door_on(folder: &Path) -> (Arc<Door>, u16) {
        let door = Door::new("k3y", Here(folder.to_path_buf())).unwrap();
        let port = serve(door.clone(), address(false), 0).unwrap();
        (door, port)
    }

    fn ask(port: u16, req: &str, body: &[u8]) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(req.as_bytes()).unwrap();
        s.write_all(body).unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).unwrap();
        let end = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&out[..end]).to_string();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .unwrap()
            .split(' ')
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let headers = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
            .collect();
        (status, headers, out[end + 4..].to_vec())
    }

    fn get(port: u16, target: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
        ask(
            port,
            &format!("GET {target} HTTP/1.1\r\nHost: x\r\nx-githost-door: k3y\r\n\r\n"),
            b"",
        )
    }

    fn header<'a>(h: &'a [(String, String)], k: &str) -> &'a str {
        h.iter()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.as_str())
            .unwrap_or("")
    }

    #[test]
    fn a_codespace_answers_about_itself_and_no_other_machine_does() {
        /// A codespace with a job under way, so it can't rest yet.
        struct Busy(PathBuf);
        impl Machine for Busy {
            fn folder(&self, _: Option<&str>) -> Result<PathBuf, String> {
                Ok(self.0.clone())
            }
            fn env(&self, _: Option<&str>) -> Result<Vec<(String, String)>, String> {
                Ok(Vec::new())
            }
            fn asked(&self, ask: OfCodespace) -> Option<Result<serde_json::Value, String>> {
                Some(match ask {
                    OfCodespace::State => Ok(serde_json::json!({ "resting": false })),
                    OfCodespace::Rest => Err("a job here is still under way".into()),
                    OfCodespace::Rise => Ok(serde_json::json!({})),
                    OfCodespace::Unpushed => Ok(crate::left_here::not_looked(1)),
                })
            }
            fn clear(&self, agent: &str, looked: i64) -> Option<Cleared> {
                Some(if (agent, looked) == ("ann/fay", 5) {
                    Ok(serde_json::json!({ "bytes": 7 }))
                } else {
                    Err((409, "changed", "it changed".into()))
                })
            }
        }
        let d = tmp("machine");
        let (_, agents) = door_on(&d);
        assert_eq!(get(agents, "/machine").0, 404);
        let door = Door::new("k3y", Busy(d.to_path_buf())).unwrap();
        let port = serve(door.clone(), address(false), 0).unwrap();
        let before = door.last_activity();
        let (status, _, body) = get(port, "/machine");
        assert_eq!((status, &body[..]), (200, &br#"{"resting":false}"#[..]));
        let rest = "POST /machine/rest HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nx-githost-door: k3y\r\n\r\n";
        assert_eq!(ask(port, rest, b"").0, 503);
        // Only through githost, which has the key.
        assert_ne!(ask(port, &rest.replace("k3y", "no"), b"").0, 503);
        assert_eq!(door.last_activity(), before, "githost asking isn't a visit");
        let clear = |port, query: &str| {
            let head =
                format!("PUT /clear?{query} HTTP/1.1\r\nHost: x\r\nx-githost-door: k3y\r\n\r\n");
            let (status, _, body) = ask(port, &head, b"");
            (status, String::from_utf8(body).unwrap())
        };
        let (status, said) = clear(port, "retired=ann%2Ffay&looked=5");
        assert_eq!((status, said.as_str()), (200, r#"{"bytes":7}"#));
        let (status, said) = clear(port, "retired=ann%2Ffay&looked=4");
        assert!(
            status == 409 && said.contains(r#""type":"changed""#),
            "{said}"
        );
        assert_eq!(clear(port, "retired=ann%2Ffay").0, 400);
        assert_eq!(clear(agents, "retired=ann%2Ffay&looked=5").0, 404);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn no_key_no_door() {
        assert!(Door::new("", Here(PathBuf::new())).is_none());
    }

    #[test]
    fn only_githost_with_its_key_and_no_origin_gets_in() {
        let d = tmp("guard");
        let (_door, port) = door_on(&d);
        let (s, _, _) = ask(port, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n", b"");
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: nope\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: k3\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: k3y\r\nOrigin: https://evil.example\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        assert_eq!(get(port, "/health").0, 200);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn paths_stay_in_the_agents_folder() {
        let d = tmp("paths");
        let outside = tmp("paths-outside");
        std::fs::write(outside.join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("out")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret"), d.join("s")).unwrap();
        let (_door, port) = door_on(&d);
        assert_eq!(get(port, "/ls?path=..").0, 400);
        assert_eq!(get(port, "/ls?path=a/../..").0, 400);
        assert_eq!(get(port, "/file?path=%2Fetc%2Fpasswd").0, 400);
        assert_eq!(get(port, "/ls?path=out").0, 403);
        assert_eq!(get(port, "/file?path=s").0, 403);
        assert_eq!(get(port, "/file?path=out%2Fsecret").0, 403);
        let (s, _, _) = ask(
            port,
            "PUT /file?path=out%2Fnew HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: 1\r\n\r\n",
            b"y",
        );
        assert_eq!(s, 403);
        assert!(!outside.join("new").exists());
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_chunked_write_is_taken_and_a_refusal_says_why_in_json() {
        let d = tmp("chunked");
        let (_door, port) = door_on(&d);
        let (s, _, _) = ask(
            port,
            "PUT /file?path=c.txt HTTP/1.1\r\nx-githost-door: k3y\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"5;ext=1\r\nhello\r\n7\r\n, world\r\n0\r\nx-trailer: y\r\n\r\n",
        );
        assert_eq!(s, 201);
        assert_eq!(
            std::fs::read_to_string(d.join("c.txt")).unwrap(),
            "hello, world"
        );
        let (s, _, _) = ask(
            port,
            "PUT /file?path=bad.txt HTTP/1.1\r\nx-githost-door: k3y\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"zz\r\nhello\r\n0\r\n\r\n",
        );
        assert_eq!(s, 400);
        assert!(!d.join("bad.txt").exists());
        let (s, _, body) = ask(
            port,
            "PUT /file?path=c.txt HTTP/1.1\r\nx-githost-door: k3y\r\nIf-None-Match: *\r\nContent-Length: 1\r\n\r\n",
            b"x",
        );
        assert_eq!(s, 412);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["type"], "exists");
        assert!(v["message"].as_str().unwrap().contains("already"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// `If-Match`'s value for a file that holds `b`.
    fn tag(b: &[u8]) -> String {
        format!("\"{}\"", sha256_of_digest(&content_digest(b)).unwrap())
    }

    #[test]
    fn a_save_is_kept_only_while_the_file_is_as_it_was_opened() {
        let d = tmp("if-match");
        let f = d.join("a.txt");
        std::fs::write(&f, "one").unwrap();
        let (_door, port) = door_on(&d);
        let put = |path: &str, tag: &str, body: &[u8]| {
            ask(
                port,
                &format!(
                    "PUT /file?path={path} HTTP/1.1\r\nx-githost-door: k3y\r\nIf-Match: {tag}\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                ),
                body,
            )
        };
        let (_, h, _) = get(port, "/file?path=a.txt");
        let opened = header(&h, "etag").to_string();
        assert_eq!(opened, tag(b"one"));
        let (_, h, _) = get(port, "/file?path=a.txt&length=2");
        assert!(
            !h.iter().any(|(k, _)| k.eq_ignore_ascii_case("etag")),
            "a part of a file has no tag to save it by"
        );

        let (s, h, _) = put("a.txt", &opened, b"two");
        assert_eq!((s, header(&h, "etag")), (200, tag(b"two").as_str()));
        assert_eq!(std::fs::read(&f).unwrap(), b"two");

        // Somebody else's words stay, and the answer says what's there by its tag.
        std::fs::write(&f, "theirs").unwrap();
        let (s, h, body) = put("a.txt", &tag(b"two"), b"three");
        assert_eq!((s, header(&h, "etag")), (412, tag(b"theirs").as_str()));
        assert_eq!(body, b"theirs", "with what's there now");
        assert_eq!(std::fs::read(&f).unwrap(), b"theirs");
        let long = vec![b'x'; MAX_READ as usize + 1];
        std::fs::write(&f, &long).unwrap();
        let (s, h, body) = put("a.txt", &tag(b"two"), b"three");
        assert_eq!((s, header(&h, "etag")), (412, tag(&long).as_str()));
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["type"], "changed", "{v}");

        std::fs::remove_file(&f).unwrap();
        let (s, h, _) = put("a.txt", &tag(b"theirs"), b"three");
        assert_eq!(s, 410);
        assert!(!h.iter().any(|(k, _)| k.eq_ignore_ascii_case("etag")));
        assert!(!f.exists(), "a file somebody deleted isn't made again");

        assert_eq!(put("a.txt", "*", b"x").0, 400);
        assert_eq!(put("a.txt", "\"nonsense\"", b"x").0, 400);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 0, "nothing is left");
    }

    #[cfg(unix)]
    #[test]
    fn a_save_leaves_a_script_runnable_and_a_link_a_link() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp("modes");
        std::fs::write(d.join("run.sh"), "one").unwrap();
        std::fs::set_permissions(d.join("run.sh"), PermissionsExt::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("run.sh", d.join("link")).unwrap();
        let (_door, port) = door_on(&d);
        for (extra, body, status) in [
            (format!("If-Match: {}\r\n", tag(b"one")), &b"two"[..], 200),
            (String::new(), b"three", 201),
        ] {
            let (s, _, _) = ask(
                port,
                &format!(
                    "PUT /file?path=link HTTP/1.1\r\nx-githost-door: k3y\r\n{extra}Content-Length: {}\r\n\r\n",
                    body.len()
                ),
                body,
            );
            assert_eq!(s, status);
            assert_eq!(std::fs::read(d.join("run.sh")).unwrap(), body);
            let m = std::fs::metadata(d.join("run.sh")).unwrap();
            assert_eq!(m.permissions().mode() & 0o777, 0o755);
            assert!(d.join("link").symlink_metadata().unwrap().is_symlink());
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_write_between_the_look_and_the_save_is_put_back() {
        let d = tmp("between");
        let (f, t) = (d.join("a.txt"), d.join("tmp"));
        let sha = |b: &[u8]| sha256_of_digest(&content_digest(b)).unwrap();
        let start = || {
            std::fs::write(&f, "one").unwrap();
            std::fs::write(&t, "ours").unwrap();
        };
        // Written in place, and replaced by a rename, as different programs do it.
        let in_place = || std::fs::write(&f, "theirs").unwrap();
        let renamed = || {
            std::fs::write(d.join("new"), "theirs").unwrap();
            std::fs::rename(d.join("new"), &f).unwrap();
        };
        for write in [&in_place as &dyn Fn(), &renamed] {
            start();
            let written = std::cell::Cell::new(false);
            let once = || {
                if !written.replace(true) {
                    write();
                }
            };
            let got = replace(&t, &f, &sha(b"ours"), &sha(b"one"), once).unwrap();
            assert_eq!(
                got,
                Saved::Changed {
                    now: Some(sha(b"theirs")),
                    beside: None
                }
            );
            assert_eq!(std::fs::read(&f).unwrap(), b"theirs");
            assert!(!t.exists());
        }
        start();
        let gone = || std::fs::remove_file(&f).unwrap();
        let got = replace(&t, &f, &sha(b"ours"), &sha(b"one"), gone).unwrap();
        assert_eq!(
            got,
            Saved::Changed {
                now: None,
                beside: None
            }
        );
        assert!(!f.exists() && !t.exists());
    }

    #[test]
    fn an_open_page_hears_of_a_change_and_is_no_use_of_the_machine() {
        let d = tmp("watch");
        std::fs::write(d.join("a.txt"), "one").unwrap();
        let (door, port) = door_on(&d);
        assert_eq!(get(port, "/watch").0, 426);
        let before = door.last_activity();
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        s.write_all(b"GET /watch HTTP/1.1\r\nx-githost-door: k3y\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
            .unwrap();
        let mut r = BufReader::new(s.try_clone().unwrap());
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        assert!(line.starts_with("HTTP/1.1 101"), "{line}");
        while line != "\r\n" {
            line.clear();
            r.read_line(&mut line).unwrap();
        }
        let list = format!(
            r#"{{"files":[{{"path":"a.txt","etag":{}}}],"folders":[""]}}"#,
            serde_json::Value::from(tag(b"one"))
        );
        s.write_all(&client_frame(1, list.as_bytes())).unwrap();
        let mut news = || -> serde_json::Value {
            let (op, b) = server_frame(&mut r).unwrap();
            assert_eq!(op, 1);
            serde_json::from_slice(&b).unwrap()
        };
        // It holds the file already, so only the folder is answered.
        assert_eq!(news()["folder"], "");
        std::fs::write(d.join("a.txt"), "two").unwrap();
        let n = news();
        assert_eq!(n["file"], "a.txt");
        assert_eq!(n["etag"], tag(b"two"));
        assert_eq!(n["seq"], 2);
        assert_eq!(get(port, "/file?path=a.txt&auto=1").2, b"two");
        assert_eq!(get(port, "/ls?auto=1").0, 200);
        assert_eq!(
            door.last_activity(),
            before,
            "none of that is somebody here"
        );
        // Nothing searches by itself, whatever it says.
        get(port, "/search?auto=1");
        assert!(door.last_activity() > before);
        get(port, "/file?path=a.txt");
        assert!(door.last_activity() > before);
        s.write_all(&client_frame(8, &1000u16.to_be_bytes()))
            .unwrap();
        assert_eq!(server_frame(&mut r).unwrap().0, 8);
    }

    /// Someone writes while theirs is being put back: that one's kept too, under a name of its own.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_third_version_is_kept_beside_the_file() {
        let d = tmp("third");
        let (f, t) = (d.join("a.txt"), d.join("tmp"));
        std::fs::write(&f, "one").unwrap();
        std::fs::write(&t, "ours").unwrap();
        let sha = |b: &[u8]| sha256_of_digest(&content_digest(b)).unwrap();
        let writes = std::cell::Cell::new(0);
        let write = || {
            writes.set(writes.get() + 1);
            std::fs::write(&f, format!("theirs {}", writes.get())).unwrap();
        };
        let got = replace(&t, &f, &sha(b"ours"), &sha(b"one"), write).unwrap();
        let Saved::Changed {
            now: Some(now),
            beside: Some(beside),
        } = got
        else {
            panic!("{got:?}");
        };
        assert_eq!(now, sha(b"theirs 1"));
        assert_eq!(std::fs::read(&f).unwrap(), b"theirs 1");
        assert_eq!(std::fs::read(d.join(beside)).unwrap(), b"theirs 2");
    }

    #[test]
    fn a_folder_is_made_and_things_are_moved_and_deleted() {
        let d = tmp("acts");
        let (_door, port) = door_on(&d);
        let act = |query: &str, extra: &str| {
            let (s, _, body) = ask(
                port,
                &format!(
                    "PUT /file?{query} HTTP/1.1\r\nx-githost-door: k3y\r\n{extra}Content-Length: 0\r\n\r\n"
                ),
                b"",
            );
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            (s, v["type"].as_str().unwrap_or("").to_string())
        };
        assert_eq!(act("path=a/b&act=folder", "").0, 200);
        assert!(d.join("a/b").is_dir());
        assert_eq!(act("path=a/b&act=folder", ""), (412, "exists".into()));
        std::fs::write(d.join("a/one"), "one").unwrap();
        std::fs::write(d.join("a/two"), "two").unwrap();
        // Never over anything, and into a folder that isn't there yet.
        assert_eq!(
            act("path=a/two&from=a/one&act=move", ""),
            (412, "exists".into())
        );
        assert_eq!(act("path=c/one&from=a/one&act=move", "").0, 200);
        assert_eq!(std::fs::read(d.join("c/one")).unwrap(), b"one");
        assert_eq!(std::fs::read(d.join("a/two")).unwrap(), b"two");
        assert_eq!(act("path=a/b/a&from=a&act=move", "").0, 400);
        assert_eq!(act("path=x&from=none&act=move", "").0, 404);

        // Deleted only as it was last seen, where the page says how that was.
        let seen = format!("If-Match: {}\r\n", tag(b"one"));
        std::fs::write(d.join("c/one"), "theirs").unwrap();
        assert_eq!(act("path=c/one&act=remove", &seen), (412, "changed".into()));
        assert_eq!(std::fs::read(d.join("c/one")).unwrap(), b"theirs");
        std::fs::write(d.join("c/one"), "one").unwrap();
        assert_eq!(act("path=c/one&act=remove", &seen).0, 200);
        assert!(!d.join("c/one").exists());
        assert_eq!(act("path=a&act=remove", "").0, 200);
        assert!(!d.join("a").exists());

        for q in ["path=&act=remove", "path=c&act=nonsense"] {
            assert_eq!(act(q, "").0, 400, "{q}");
        }
        assert!(act("path=../x&act=remove", "").0 >= 400);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1, "only c is left");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_moved_and_deleted_as_itself() {
        let (d, away) = (tmp("links"), tmp("links-away"));
        std::fs::write(away.join("keep"), "keep").unwrap();
        std::os::unix::fs::symlink(&away, d.join("out")).unwrap();
        let (_door, port) = door_on(&d);
        let act = |query: &str| {
            ask(
                port,
                &format!(
                    "PUT /file?{query} HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: 0\r\n\r\n"
                ),
                b"",
            )
            .0
        };
        assert_eq!(act("path=out/keep&act=remove"), 403);
        assert_eq!(act("path=moved&from=out&act=move"), 200);
        assert_eq!(act("path=moved&act=remove"), 200);
        assert!(away.join("keep").exists(), "what it led to stays");
        assert!(d.join("moved").symlink_metadata().is_err());
    }

    #[test]
    fn a_commit_is_by_whoever_is_named_and_an_agents_machine_pushes_nothing() {
        let d = tmp("commit");
        let c = d.join("c");
        std::fs::create_dir(&c).unwrap();
        let git = |args: &[&str]| {
            let o = crate::sys::command("git")
                .args(args)
                .current_dir(&c)
                .output();
            let o = o.unwrap();
            assert!(o.status.success(), "{args:?}");
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        git(&["init", "-q"]);
        std::fs::write(c.join("a"), "a").unwrap();
        let (_door, port) = door_on(&d);
        let put = |query: &str, body: &str| {
            let (s, _, b) = ask(
                port,
                &format!(
                    "PUT /commit?{query} HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                ),
                body.as_bytes(),
            );
            (s, String::from_utf8(b).unwrap())
        };
        let by = "author_name=rhea&author_email=7%2Brhea%40noreply.localhost";
        let body = r#"{"files":["a"],"message":"First","push":true}"#;
        assert_eq!(put("path=c", body).0, 403);
        assert_eq!(put(&format!("path=&{by}"), body).0, 400, "no clone there");
        assert_eq!(put(&format!("path=c&{by}"), r#"{"files":["a"]}"#).0, 400);
        let (s, said) = put(&format!("path=c&{by}"), body);
        assert_eq!(s, 200);
        let last: serde_json::Value = serde_json::from_str(said.lines().last().unwrap()).unwrap();
        assert_eq!(
            last["done"]["commit"],
            git(&["rev-parse", "HEAD"]),
            "{said}"
        );
        assert_eq!(last["done"]["pushed"], false);
        assert_eq!(last["done"]["why"], "agents-machine");
        assert_eq!(
            git(&["log", "-1", "--format=%an %ae"]),
            "rhea 7+rhea@noreply.localhost"
        );
        assert_eq!(put(&format!("path=c&{by}"), r#"{"push":true}"#).0, 409);
    }

    /// A person's codespace with an agent at work in it, each with a name of their own in their environment.
    struct Shared(PathBuf);
    impl Machine for Shared {
        fn folder(&self, _: Option<&str>) -> Result<PathBuf, String> {
            Ok(self.0.clone())
        }
        fn env(&self, session: Option<&str>) -> Result<Vec<(String, String)>, String> {
            Ok(vec![
                ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
                ("HOME".into(), self.0.display().to_string()),
                ("WHO".into(), session.unwrap_or("the person").into()),
            ])
        }
        fn asked(&self, _: OfCodespace) -> Option<Result<serde_json::Value, String>> {
            Some(Ok(serde_json::json!({})))
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_push_from_an_agents_folder_is_its_persons() {
        let d = tmp("push-as");
        let sh = |script: &str| {
            let o = crate::sys::command("sh")
                .args(["-ec", script])
                .current_dir(&d)
                .output();
            let o = o.unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        sh("git init -q --bare -b main up.git; git clone -q up.git c 2>/dev/null; cd c; git switch -qc main
            for h in pre-commit pre-push; do
              printf '#!/bin/sh\\necho \"$WHO\" > ../%s-by\\n' $h > .git/hooks/$h; chmod +x .git/hooks/$h
            done; echo a > a");
        let door = Door::new("k3y", Shared(d.to_path_buf())).unwrap();
        let port = serve(door, address(false), 0).unwrap();
        let put = |body: &str| {
            let head = format!(
                "PUT /commit?path=c&as=s1&author_name=rhea&author_email=r%40x HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            String::from_utf8(ask(port, &head, body.as_bytes()).2).unwrap()
        };
        let said = put(r#"{"files":["a"],"message":"First"}"#);
        assert_eq!(sh("cat pre-commit-by"), "s1", "{said}");
        let said = put(r#"{"push":true}"#);
        assert!(said.contains(r#""pushed":true"#), "{said}");
        assert_eq!(sh("cat pre-push-by"), "the person");
        let says = |port| {
            let req = "GET /changes?as=s1 HTTP/1.1\r\nx-githost-door: k3y\r\n\r\n";
            let v: serde_json::Value = serde_json::from_slice(&ask(port, req, b"").2).unwrap();
            v["pushes"].clone()
        };
        assert_eq!(says(port), true);
        std::fs::create_dir_all(d.join("s1")).unwrap();
        assert_eq!(says(door_on(&d).1), false, "an agent's own machine");
    }

    struct Keeping(PathBuf);
    impl Machine for Keeping {
        fn folder(&self, session: Option<&str>) -> Result<PathBuf, String> {
            Ok(self
                .0
                .join(if session.is_some() { "agent" } else { "work" }))
        }
        fn env(&self, _: Option<&str>) -> Result<Vec<(String, String)>, String> {
            Ok(Vec::new())
        }
        fn keeps(&self) -> Option<PathBuf> {
            Some(self.0.join("unsaved"))
        }
    }

    /// Its repository comes once `work` holds something.
    struct Coming(PathBuf);
    impl Machine for Coming {
        fn folder(&self, _: Option<&str>) -> Result<PathBuf, String> {
            Ok(self.0.clone())
        }
        fn env(&self, _: Option<&str>) -> Result<Vec<(String, String)>, String> {
            Ok(Vec::new())
        }
        fn cloning(&self) -> bool {
            !self.0.join("a.txt").exists()
        }
    }

    #[test]
    fn a_listing_says_while_the_repository_is_on_its_way() {
        let d = tmp("coming");
        let door = Door::new("k3y", Coming(d.to_path_buf())).unwrap();
        let port = serve(door, address(false), 0).unwrap();
        let ls = |target: &str| -> serde_json::Value {
            serde_json::from_slice(&get(port, target).2).unwrap()
        };
        assert_eq!(ls("/ls")["cloning"], true);
        // An agent's place there is its own folder, which waits for nothing.
        assert!(ls("/ls?as=s1")["cloning"].is_null());
        std::fs::write(d.join("a.txt"), "one").unwrap();
        assert!(ls("/ls")["cloning"].is_null());
    }

    #[test]
    fn unsaved_words_are_kept_for_their_person_until_theyre_saved() {
        let d = tmp("draft");
        std::fs::create_dir(d.join("work")).unwrap();
        std::fs::write(d.join("work/a.txt"), "one").unwrap();
        let door = Door::new("k3y", Keeping(d.to_path_buf())).unwrap();
        let port = serve(door.clone(), address(false), 0).unwrap();
        let call = |method: &str, target: &str, by: &str, extra: &str, body: &str| {
            let (s, _, b) = ask(
                port,
                &format!(
                    "{method} {target} HTTP/1.1\r\nx-githost-door: k3y\r\nx-githost-by: {by}\r\n{extra}Content-Length: {}\r\n\r\n",
                    body.len()
                ),
                body.as_bytes(),
            );
            let v: serde_json::Value = serde_json::from_slice(&b).unwrap_or_default();
            (s, v)
        };
        let words =
            serde_json::json!({ "etag": tag(b"one"), "base": "one", "text": "one\r\nmine" });
        let words = words.to_string();
        let quiet = door.last_activity();
        // Sent because somebody else's change came in: nobody is here for that.
        let auto = call("PUT", "/draft?path=a.txt&tab=t1&auto=1", "7", "", &words);
        assert_eq!(auto.0, 200, "{}", auto.1);
        assert_eq!(door.last_activity(), quiet);
        // Sent after typing: it's all that says somebody is.
        assert_eq!(
            call("PUT", "/draft?path=a.txt&tab=t1", "7", "", &words).0,
            200
        );
        assert!(door.last_activity() > quiet);

        let (_, v) = call("GET", "/draft?path=a.txt&tab=t1", "7", "", "");
        assert_eq!(
            (&v["base"], &v["text"]),
            (&"one".into(), &"one\r\nmine".into())
        );
        assert_eq!(
            call("GET", "/draft", "7", "", "").1["drafts"][0]["path"],
            "a.txt"
        );
        assert_eq!(
            call("GET", "/draft", "8", "", "").1["drafts"],
            serde_json::json!([])
        );
        assert_eq!(call("GET", "/draft?path=a.txt&tab=t1", "8", "", "").0, 404);
        assert_eq!(get(port, "/draft").0, 404, "nobody is named");
        let other = r#"{"etag":"\"x\"","text":"y"}"#;
        let (s, v) = call("PUT", "/draft?path=a.txt&tab=t2", "7", "", other);
        assert_eq!((s, &v["type"]), (409, &"base".into()));

        // Saved: not unsaved any more, and what it was over is there to compare with.
        let seen = format!("If-Match: {}\r\n", tag(b"one"));
        assert_eq!(
            call("PUT", "/file?path=a.txt&tab=t1", "7", &seen, "mine").0,
            200
        );
        assert_eq!(
            call("GET", "/draft", "7", "", "").1["drafts"],
            serde_json::json!([])
        );
        let (_, v) = call("GET", "/draft?path=a.txt&saved=1", "7", "", "");
        assert_eq!((&v["over"], &v["text"]), (&"one".into(), &"mine".into()));
        // A save that's refused changes neither.
        assert_eq!(
            call("PUT", "/file?path=a.txt&tab=t1", "7", &seen, "x").0,
            412
        );
        let (_, v) = call("GET", "/draft?path=a.txt&saved=1", "7", "", "");
        assert_eq!(v["text"], "mine");
        assert_eq!(std::fs::read_dir(d.join("work")).unwrap().count(), 1);

        // Beside an agent, in its folder: the same path there is another file, so its words are apart, and they're
        // there still when the agent has gone on in another session.
        std::fs::create_dir(d.join("agent")).unwrap();
        std::fs::write(d.join("agent/a.txt"), "one").unwrap();
        let theirs = "/draft?path=a.txt&tab=t1&as=s1";
        assert_eq!(call("PUT", theirs, "7", "", &words).0, 200);
        assert_eq!(
            call("GET", "/draft", "7", "", "").1["drafts"],
            serde_json::json!([])
        );
        let (_, v) = call("GET", "/draft?path=a.txt&tab=t1&as=s2", "7", "", "");
        assert_eq!(v["text"], "one\r\nmine");
        assert_eq!(
            call("GET", "/draft?as=s1", "8", "", "").1["drafts"],
            serde_json::json!([])
        );
        assert_eq!(
            call("PUT", "/file?path=a.txt&tab=t1&as=s2", "7", &seen, "b").0,
            200
        );
        assert_eq!(call("GET", theirs, "7", "", "").0, 404, "saved");
        let (_, v) = call("GET", "/draft?path=a.txt&saved=1", "7", "", "");
        assert_eq!(v["text"], "mine");
    }

    #[test]
    fn it_lists_reads_and_writes() {
        let d = tmp("files");
        std::fs::create_dir_all(d.join("repo/.git")).unwrap();
        std::fs::write(d.join("repo/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(d.join("log.txt"), "0123456789").unwrap();
        let (door, port) = door_on(&d);
        let (s, _, body) = get(port, "/ls");
        assert_eq!(s, 200);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["entries"][0]["name"], "log.txt");
        assert_eq!(v["entries"][0]["type"], "file");
        assert_eq!(v["entries"][0]["size"], 10);
        assert_eq!(v["entries"][1]["type"], "dir");
        assert_eq!(v["entries"][1]["branch"], "main");
        assert_eq!(v["truncated"], false);

        let (s, h, body) = get(port, "/file?path=log.txt&offset=2&length=3");
        assert_eq!((s, body.as_slice()), (200, &b"234"[..]));
        assert_eq!(header(&h, "x-size"), "10");
        // The digest is of the bytes answered (here a range), RFC 9530's form.
        assert_eq!(
            header(&h, "content-digest"),
            "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:"
        );
        assert_eq!(header(&h, "content-digest"), content_digest(b"234"));
        let (_, _, body) = get(port, "/file?path=log.txt&offset=-4");
        assert_eq!(body, b"6789");
        let (_, _, body) = get(port, "/file?path=log.txt&offset=-40");
        assert_eq!(body, b"0123456789");
        assert_eq!(get(port, "/file?path=repo").0, 400);
        assert_eq!(get(port, "/file?path=nope").0, 404);

        let put = |path: &str, extra: &str, body: &[u8]| {
            ask(
                port,
                &format!(
                    "PUT /file?path={path} HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: {}\r\n{extra}\r\n",
                    body.len()
                ),
                body,
            )
            .0
        };
        assert_eq!(put("a%2Fb%2Fnew.txt", "", b"hello"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"hello");
        assert_eq!(
            put("a%2Fb%2Fnew.txt", "If-None-Match: *\r\n", b"again"),
            412
        );
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"hello");
        assert_eq!(put("a%2Fb%2Fnew.txt", "", b"again"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"again");

        // A body whose bytes aren't the ones its Content-Digest names (one byte changed on the way)
        // is refused, and what was there stays.
        let said = format!("Content-Digest: {}\r\n", content_digest(b"right"));
        assert_eq!(put("a%2Fb%2Fnew.txt", &said, b"rigxt"), 422);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"again");
        assert_eq!(put("a%2Fb%2Fnew.txt", &said, b"right"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"right");
        // Another algorithm beside it is ignored; naming no sha-256 at all is refused.
        let both = format!(
            "Content-Digest: sha-512=:AAAA:, {}\r\n",
            content_digest(b"both")
        );
        assert_eq!(put("a%2Fb%2Fnew.txt", &both, b"both"), 201);
        assert_eq!(
            put("a%2Fb%2Fnew.txt", "Content-Digest: md5=:AAAA:\r\n", b"x"),
            400
        );
        assert!(
            !std::fs::read_dir(d.join("a/b"))
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with(".githost-door")),
            "a refused write leaves no temporary file"
        );

        std::fs::create_dir_all(d.join(".xdg/state")).unwrap();
        std::fs::write(d.join(".xdg/state/lock"), "1").unwrap();
        let used = door.last_activity();
        let (s, _, body) = get(port, "/lately?within=600");
        assert_eq!(s, 200);
        assert_eq!(door.last_activity(), used, "asking isn't a visit");
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let paths: Vec<&str> = v["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|f| f["path"].as_str())
            .collect();
        assert!(
            paths.contains(&"a/b/new.txt") && paths.contains(&"log.txt"),
            "{paths:?}"
        );
        assert!(
            !paths
                .iter()
                .any(|p| p.contains(".git") || p.contains(".xdg")),
            "{paths:?}"
        );

        let (s, h, body) = get(port, "/tar?path=a");
        assert_eq!(s, 200);
        assert_eq!(header(&h, "content-type"), "application/gzip");
        let mut names = Vec::new();
        let mut t = ::tar::Archive::new(flate2::read::GzDecoder::new(body.as_slice()));
        for e in t.entries().unwrap() {
            names.push(e.unwrap().path().unwrap().display().to_string());
        }
        assert!(names.iter().any(|n| n == "a/b/new.txt"), "{names:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn it_names_the_files_and_searches_them_for_what_the_header_says() {
        let d = tmp("find");
        std::fs::write(d.join("a b.txt"), "one\nsay a+b & c\n").unwrap();
        std::fs::write(d.join("other"), "two\n").unwrap();
        let (door, port) = door_on(&d);
        let since = door.last_activity();
        let asked = |target: &str, sought: &str| {
            let head = format!(
                "GET {target} HTTP/1.1\r\nHost: x\r\nx-githost-door: k3y\r\nx-githost-find: {sought}\r\n\r\n"
            );
            let (status, _, body) = ask(port, &head, b"");
            (status, String::from_utf8(body).unwrap())
        };
        assert_eq!(
            asked("/names", ""),
            (
                200,
                r#"{"files":["a b.txt","other"],"truncated":false}"#.into()
            )
        );
        assert_eq!(
            asked("/names", "AB").1,
            r#"{"files":["a b.txt"],"truncated":false}"#
        );
        // A page asks for the names by itself; a search is somebody's.
        assert_eq!(door.last_activity(), since);
        let (status, body) = asked("/search?case=1", "a%2Bb%20%26");
        assert_eq!(status, 200);
        assert_eq!(
            body.lines().next().unwrap(),
            r#"{"path":"a b.txt","lines":[{"line":2,"text":"say a+b & c","at":0,"hits":[[4,9]]}],"more":false}"#
        );
        assert!(door.last_activity() > since);
        assert_eq!(asked("/search", "").0, 400);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_websocket_accept_is_rfc_6455s() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(base64(b"fo"), "Zm8=");
    }

    /// A client's frame, masked.
    fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mask = [0x37, 0xfa, 0x21, 0x3d];
        let mut out = vec![0x80 | opcode];
        if payload.len() < 126 {
            out.push(0x80 | payload.len() as u8);
        } else {
            out.push(0x80 | 126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        out
    }

    #[test]
    fn frames_are_read_unmasked_and_written_whole() {
        // RFC 6455 5.7: a masked "Hello".
        let hello = [
            0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58,
        ];
        assert_eq!(
            read_frame(&mut &hello[..]).unwrap(),
            Frame {
                opcode: 1,
                payload: b"Hello".to_vec()
            }
        );
        let big = vec![7u8; 300];
        let f = read_frame(&mut client_frame(2, &big).as_slice()).unwrap();
        assert_eq!(f.payload, big);
        // Unmasked, or a fragment: refused.
        assert!(read_frame(&mut &[0x81u8, 0x01, b'x'][..]).is_err());
        assert!(read_frame(&mut client_frame(0, b"x").as_slice()).is_err());
        assert_eq!(
            frame(1, b"Hello"),
            [0x81, 0x05, b'H', b'e', b'l', b'l', b'o']
        );
        let f = frame(2, &big);
        assert_eq!(&f[..4], &[0x82, 126, 1, 44]);
    }

    /// The server's next frame (unmasked).
    fn server_frame(r: &mut impl Read) -> Option<(u8, Vec<u8>)> {
        let mut h = [0u8; 2];
        r.read_exact(&mut h).ok()?;
        let len = match h[1] & 0x7f {
            126 => {
                let mut b = [0u8; 2];
                r.read_exact(&mut b).ok()?;
                usize::from(u16::from_be_bytes(b))
            }
            127 => {
                let mut b = [0u8; 8];
                r.read_exact(&mut b).ok()?;
                u64::from_be_bytes(b) as usize
            }
            n => usize::from(n),
        };
        let mut p = vec![0u8; len];
        r.read_exact(&mut p).ok()?;
        Some((h[0] & 0x0f, p))
    }

    /// Why this process can't have a pseudo-terminal, if the OS refuses one outright.
    pub(crate) fn no_pty_here() -> Option<std::io::Error> {
        let (mut master, mut slave) = (0, 0);
        // SAFETY: openpty writes the two descriptors it opens, which are closed at once.
        let r = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if r == 0 {
            // SAFETY: both are ours and open.
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
        let e = std::io::Error::last_os_error();
        (e.kind() == std::io::ErrorKind::PermissionDenied).then_some(e)
    }

    /// A window on a terminal, as the page has one: what it was sent, and what's typed into it.
    struct Win {
        s: TcpStream,
        r: BufReader<TcpStream>,
        told: Vec<serde_json::Value>,
        seen: Vec<u8>,
        acks: bool,
        closed: bool,
    }

    impl Win {
        fn open(port: u16, by: &str, query: &str) -> Win {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(format!("GET /shell?{query} HTTP/1.1\r\nx-githost-door: k3y\r\nx-githost-by: {by}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").as_bytes()).unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut head = String::new();
            while !head.ends_with("\r\n\r\n") {
                assert!(r.read_line(&mut head).unwrap() > 0, "{head}");
            }
            assert!(head.starts_with("HTTP/1.1 101"), "{head}");
            assert!(head.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "{head}");
            Win {
                s,
                r,
                told: Vec::new(),
                seen: Vec::new(),
                acks: true,
                closed: false,
            }
        }

        /// Read until `done`, or fail after ten seconds.
        /// What it was sent, for a test that fails to say.
        fn shown(&self) -> String {
            String::from_utf8_lossy(&self.seen).into_owned()
        }
        fn until(&mut self, what: &str, done: impl Fn(&Win) -> bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !done(self) {
                let left = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !left.is_zero(),
                    "{what}: {:?} {:?}",
                    self.told,
                    self.shown()
                );
                // A Mac refuses this once the other end has closed. What was sent before that is still read.
                let _ = self.s.set_read_timeout(Some(left));
                let Some((op, p)) = server_frame(&mut self.r) else {
                    panic!(
                        "{what}: the socket ended: {:?} {:?}",
                        self.told,
                        self.shown()
                    );
                };
                match op {
                    1 => self.told.push(serde_json::from_slice(&p).unwrap()),
                    2 => {
                        self.seen.extend_from_slice(&p);
                        if self.acks {
                            self.ask(&format!(r#"{{"ack":{}}}"#, self.seen.len()));
                        }
                    }
                    8 => self.closed = true,
                    _ => {}
                }
            }
        }

        fn shows(&mut self, text: &str) {
            self.until(text, |w| String::from_utf8_lossy(&w.seen).contains(text));
        }

        fn last(&self, name: &str) -> serde_json::Value {
            let found = self.told.iter().rev().find(|v| !v[name].is_null());
            found.map_or(serde_json::Value::Null, |v| v[name].clone())
        }

        fn listed(&mut self, n: usize) {
            self.until("the list", |w| {
                w.last("terminals").as_array().map(Vec::len) == Some(n)
            });
        }

        fn id(&mut self) -> String {
            self.until("its id", |w| !w.last("terminal").is_null());
            self.last("terminal").as_str().unwrap().to_string()
        }

        fn types(&mut self, text: &str) {
            self.s.write_all(&client_frame(2, text.as_bytes())).unwrap();
        }

        fn ask(&mut self, text: &str) {
            // The terminal may have ended meanwhile, which the test reads next.
            let _ = self.s.write_all(&client_frame(1, text.as_bytes()));
        }
    }

    /// Say why and return true where no pty can be had. The program's agents may run their gates in a
    /// macOS sandbox that refuses every one, which isn't githostd's to fix. Linux runs these whole.
    fn skipped() -> bool {
        no_pty_here().is_some_and(|e| {
            eprintln!("skipped: this process may not open a pseudo-terminal ({e})");
            true
        })
    }

    #[test]
    fn a_shell_gets_nothing_else_thats_open() {
        if skipped() {
            return;
        }
        let open = crate::sys::tests::Unmarked::open();
        let args = ["-c".to_string(), open.asks()];
        let mut shell = Pty::spawn("/bin/sh", &args, Path::new("/"), &[], 80, 24).unwrap();
        let mut said = Vec::new();
        // Linux ends a terminal's reading with an error.
        let _ = std::io::Read::read_to_end(&mut shell.master, &mut said);
        shell.wait();
        assert_eq!(String::from_utf8_lossy(&said).trim(), "has-not");
    }

    #[test]
    fn a_shell_that_was_only_stopped_hasnt_ended() {
        let mut shell = crate::sys::command("sleep").arg("60").spawn().unwrap();
        let pid = shell.id() as libc::pid_t;
        let master = std::fs::File::open("/dev/null").unwrap();
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(Pty { pid, master }.wait()));
        // SAFETY: signals to our own child, not yet reaped.
        let signal = |s| assert_eq!(unsafe { libc::kill(pid, s) }, 0);
        std::thread::sleep(Duration::from_millis(200));
        let early = [libc::SIGSTOP, libc::SIGCONT].map(|s| {
            signal(s);
            ended.recv_timeout(Duration::from_millis(500))
        });
        // Killed before anything is asserted, so a failure leaves no stopped child behind.
        signal(libc::SIGKILL);
        let code = ended.recv_timeout(Duration::from_secs(10));
        assert!(
            early.iter().all(Result::is_err),
            "taken as ended: {early:?}"
        );
        assert_eq!(code, Ok(128 + libc::SIGKILL));
        let _ = shell.wait();
    }

    #[test]
    fn a_terminal_outlives_its_window_and_comes_back_as_it_was() {
        if skipped() {
            return;
        }
        let d = tmp("outlives");
        let (_door, port) = door_on(&d);
        let mut w = Win::open(port, "7", "cols=100&rows=30");
        let id = w.id();
        w.until("the size", |w| {
            w.last("size") == serde_json::json!([100, 30])
        });
        w.types("echo h\"\"i k=${GITHOSTD_DOOR_KEY:-none}; printenv DB_URL; pwd; stty size\r");
        w.shows("30 100");
        let text = String::from_utf8_lossy(&w.seen).to_string();
        assert!(text.contains("hi k=none"), "the key reached it: {text}");
        assert!(!text.contains("leak"), "{text}");
        assert!(text.contains("postgres://s3cret"), "{text}");
        assert!(text.contains(d.to_str().unwrap()), "{text}");
        // Halfway through answering a question, as someone signing in is, the page goes.
        // The quotes keep the command's own echo from reading as the question: what's typed before it's
        // asked shows ahead of it.
        w.types("read -p 'Paste the c''ode: ' c; echo \"got $c\"\r");
        w.shows("Paste the code: ");
        w.types("made-");
        w.shows("Paste the code: made-");
        drop(w);
        std::thread::sleep(Duration::from_millis(300));
        // Any other size: joining changes nothing.
        let mut w = Win::open(port, "7", "cols=40&rows=10");
        assert_eq!(w.id(), id);
        w.shows("Paste the code: made-");
        assert_eq!(w.last("size"), serde_json::json!([100, 30]));
        assert!(String::from_utf8_lossy(&w.seen).contains("hi k=none"));
        w.types("up\r");
        w.shows("got made-up");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn what_was_typed_long_ago_is_refused_and_then_taken_with_a_new_time() {
        if skipped() {
            return;
        }
        let d = tmp("late");
        let (_door, port) = door_on(&d);
        let mut w = Win::open(port, "7", "");
        w.id();
        let now = w.last("now").as_u64().unwrap();
        // As a computer reads it that slept between the two.
        w.ask(&format!(r#"{{"now":{}}}"#, now - 11_000));
        w.types("echo la\"\"te\r");
        w.types("echo la\"\"ter\r");
        w.until("the refusal", |w| w.last("refused") == true);
        assert_eq!(w.last("took"), 0);
        let now = w.last("now").as_u64().unwrap();
        w.ask(&format!(r#"{{"now":{now}}}"#));
        let typed = "echo in-\"\"time\r";
        w.types(typed);
        w.shows("in-time");
        w.until("what it took", |w| w.last("took") == typed.len());
        assert!(!w.shown().contains("echo la"), "{}", w.shown());
        assert_eq!(w.told.iter().filter(|v| v["refused"] == true).count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn two_windows_share_one_terminal_and_its_size() {
        if skipped() {
            return;
        }
        let d = tmp("share");
        let (_door, port) = door_on(&d);
        let mut a = Win::open(port, "7", "cols=100&rows=30");
        let id = a.id();
        let mut b = Win::open(port, "7", &format!("terminal={id}&cols=40&rows=10"));
        assert_eq!(b.id(), id);
        a.types("echo from-\"\"a\r");
        b.shows("from-a");
        b.types("echo from-\"\"b\r");
        a.shows("from-b");
        b.ask(r#"{"resize":[40,12]}"#);
        a.until("the size", |w| {
            w.last("size") == serde_json::json!([40, 12])
        });
        b.until("the size", |w| {
            w.last("size") == serde_json::json!([40, 12])
        });
        b.types("stty size\r");
        a.shows("12 40");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn what_is_said_of_the_machine_reaches_every_window_and_those_that_join() {
        if skipped() {
            return;
        }
        let d = tmp("say");
        let (door, port) = door_on(&d);
        let mut a = Win::open(port, "7", "");
        a.listed(1);
        let said = |n: u64| move |w: &Win| w.last("ports") == serde_json::json!([n]);
        for n in [1, 1, 2] {
            door.say("ports", serde_json::json!([n]));
            a.until("the ports", said(n));
        }
        assert_eq!(a.told.iter().filter(|v| !v["ports"].is_null()).count(), 2);
        let mut b = Win::open(port, "8", "");
        b.until("the ports", said(2));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_program_githost_starts_opens_beside_each_persons_shell() {
        if skipped() {
            return;
        }
        let d = tmp("beside");
        let (door, port) = door_on(&d);
        // Nobody has a shell here: nobody to open one for.
        assert_eq!(door.open_running("true"), Ok(0));
        let mut a = Win::open(port, "7", "");
        a.listed(1);
        assert_eq!(door.open_running("true"), Ok(1));
        // A terminal of its own, in that person's list, and their own shell is left as it was.
        a.listed(2);
        assert_eq!(a.last("terminals")[1]["agent"], false);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn terminals_are_listed_ended_and_kept_to_their_person() {
        if skipped() {
            return;
        }
        let d = tmp("list");
        let (_door, port) = door_on(&d);
        let mut a = Win::open(port, "7", "");
        let mut b = Win::open(port, "7", "terminal=new");
        assert_ne!(a.id(), b.id());
        a.listed(2);
        // Only the first starts with something, typed as its person would.
        a.shows("first-2");
        let seen = String::from_utf8_lossy(&a.seen).to_string();
        assert!(seen.contains("two\r\nlines\r\n"), "{seen:?}");
        b.types("echo ready-$((1+1))\r");
        b.shows("ready-2");
        let seen = String::from_utf8_lossy(&b.seen).to_string();
        assert!(
            !seen.contains("first-") && !seen.contains("lines"),
            "{seen:?}"
        );
        b.types("printf '\\033]0;a title\\007'\r");
        a.until("the title", |w| {
            w.last("terminals")[1]["title"] == "a title"
        });
        // Someone else sees neither, by asking or by name.
        let mut other = Win::open(port, "8", "");
        other.listed(1);
        let theirs = other.id();
        assert!(theirs != a.id() && theirs != b.id());
        let mut no = Win::open(port, "8", &format!("terminal={}", a.id()));
        no.until("refused", |w| w.closed);
        assert_eq!(no.told, [serde_json::json!({ "ended": true })]);
        assert!(no.seen.is_empty());
        let ended = |id: &str| d.join(format!("ended-{id}")).exists();
        let (one, two) = (a.id(), b.id());
        a.types("echo \"in $GITHOST_TERMINAL\"\r");
        a.shows(&format!("in {one}"));
        // One ends by its shell, with something left in the background holding its pty.
        b.types("sleep 30 & exit 3\r");
        b.until("ended", |w| w.closed);
        assert_eq!(b.last("ended"), true);
        a.listed(1);
        // The other because someone asked.
        a.ask(r#"{"end":true}"#);
        a.until("ended", |w| w.closed);
        assert_eq!(a.last("ended"), true);
        // Only that one was ended on purpose.
        assert!(ended(&one) && !ended(&two));
        // Nobody may keep one past the right to open the machine.
        other
            .s
            .write_all(&client_frame(8, &4403u16.to_be_bytes()))
            .unwrap();
        std::thread::sleep(Duration::from_millis(500));
        let mut gone = Win::open(port, "8", &format!("terminal={theirs}"));
        gone.until("gone", |w| w.closed);
        assert!(!ended(&theirs));
        // A call that names nobody opens nothing.
        let (status, _, _) = ask(
            port,
            "GET /shell HTTP/1.1\r\nx-githost-door: k3y\r\nUpgrade: websocket\r\nSec-WebSocket-Key: a\r\n\r\n",
            b"",
        );
        assert_eq!(status, 403);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn stepping_into_an_agent_is_a_terminal_of_its_own() {
        if skipped() {
            return;
        }
        let d = tmp("agent");
        let (door, port) = door_on(&d);
        let mut a = Win::open(port, "7", "terminal=agent&cols=80&rows=24");
        a.shows("it's at work");
        a.until("the list", |w| w.last("terminals")[0]["agent"] == true);
        // The same one from another window, and by its session's name; someone else gets their own.
        let mut b = Win::open(port, "7", "terminal=agent:s1");
        assert_eq!(b.id(), a.id());
        let mut other = Win::open(port, "8", "terminal=agent");
        assert_ne!(other.id(), a.id());
        // It isn't the first of a person's shells, which starts as ever.
        let mut shell = Win::open(port, "7", "");
        assert_ne!(shell.id(), a.id());
        shell.shows("first-2");
        let lately = Duration::from_secs(60);
        assert!(door.with_agent("a1", lately) && !door.with_agent("a2", lately));
        assert!(!door.with_agent("a1", Duration::ZERO) && door.at_work(lately));
        a.types("hello\r");
        b.shows("told hello");
        a.until("ended", |w| w.closed);
        shell.listed(1);
        let mut no = Win::open(port, "7", "terminal=agent:s2");
        no.until("refused", |w| w.closed);
        assert_eq!(no.last("why"), "it's asleep");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_shell_works_as_the_agent_its_asked_for_and_as_nobody_else() {
        if skipped() {
            return;
        }
        let d = tmp("whose");
        std::fs::create_dir_all(d.join("s1")).unwrap();
        let (_door, port) = door_on(&d);
        // The agent's is opened first, and isn't the person's first.
        let mut agents = Win::open(port, "7", "as=s1");
        agents.types("echo \"[$WHO $(basename \"$PWD\")]\"\r");
        agents.shows("[s1 s1]");
        let mut mine = Win::open(port, "7", "");
        assert_ne!(mine.id(), agents.id());
        mine.shows("first-2");
        mine.types("echo \"[$WHO]\"\r");
        mine.shows("[the-person]");
        assert!(!String::from_utf8_lossy(&agents.seen).contains("first-"));
        // Each is joined again by what it works as, and the list says which is which.
        let mut again = Win::open(port, "7", "as=s1");
        assert_eq!(again.id(), agents.id());
        let mut again = Win::open(port, "7", "");
        assert_eq!(again.id(), mine.id());
        let mut stepped = Win::open(port, "7", "terminal=agent");
        stepped.listed(3);
        let list = stepped.last("terminals");
        let each: Vec<_> = (0..3)
            .map(|i| (&list[i]["as"], &list[i]["agent"]))
            .collect();
        let (s1, none) = (serde_json::json!("s1"), serde_json::Value::Null);
        let (yes, no) = (serde_json::json!(true), serde_json::json!(false));
        assert_eq!(each, [(&s1, &no), (&none, &no), (&s1, &yes)]);
        // One that isn't here is refused, a new one too, and opens nothing in the person's name.
        for asked in ["as=s2", "terminal=new&as=s2"] {
            let mut gone = Win::open(port, "7", asked);
            gone.until("refused", |w| w.closed);
            assert_eq!(gone.last("why"), "no agent has that session here");
        }
        assert_eq!(stepped.last("terminals").as_array().unwrap().len(), 3);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_window_that_falls_behind_is_sent_the_screen_when_it_catches_up() {
        if skipped() {
            return;
        }
        let d = tmp("behind");
        let (_door, port) = door_on(&d);
        let mut slow = Win::open(port, "7", "cols=80&rows=24");
        slow.id();
        slow.acks = false;
        let mut quick = Win::open(port, "7", "");
        slow.types("seq -f %070g 1 13000; echo all-\"\"done\r");
        quick.shows("all-done");
        // It was sent its share, of about 0.9 MB, and no more waits for it anywhere.
        slow.s
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        while let Some((op, p)) = server_frame(&mut slow.r) {
            if op == 2 {
                slow.seen.extend_from_slice(&p);
            }
        }
        assert!(slow.seen.len() < 700 << 10, "{}", slow.seen.len());
        assert!(!String::from_utf8_lossy(&slow.seen).contains("all-done"));
        slow.acks = true;
        let n = slow.seen.len();
        slow.ask(&format!(r#"{{"ack":{n}}}"#));
        slow.shows("all-done");
        assert!(slow.seen[n..].starts_with(b"\x1bc"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn typing_and_printing_are_use_and_an_open_page_isnt() {
        if skipped() {
            return;
        }
        let d = tmp("used");
        let (door, port) = door_on(&d);
        let mut w = Win::open(port, "7", "cols=80&rows=24");
        w.id();
        // Its prompt is drawn.
        std::thread::sleep(Duration::from_millis(700));
        let quiet = door.last_activity();
        w.ask(r#"{"ack":1}"#);
        w.ask(r#"{"resize":[60,20]}"#);
        w.until("the size", |w| {
            w.last("size") == serde_json::json!([60, 20])
        });
        let mut again = Win::open(port, "7", "");
        again.id();
        let (status, _, body) = ask(
            port,
            "GET /used HTTP/1.1\r\nx-githost-door: k3y\r\n\r\n",
            b"",
        );
        assert_eq!(status, 200);
        let used: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(used["acted_secs"].is_u64() && used["stirred_secs"].is_u64());
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(door.last_activity(), quiet);
        // A command that prints with no window open is use.
        w.types("sleep 2; echo later\r");
        std::thread::sleep(Duration::from_millis(300));
        drop(w);
        drop(again);
        let left = Instant::now();
        std::thread::sleep(Duration::from_millis(2500));
        assert!(door.last_activity() > left);
        assert!(
            door.last_act() < left,
            "printing alone isn't something a person did"
        );
        let get = |target: &str| {
            ask(
                port,
                &format!("GET {target} HTTP/1.1\r\nx-githost-door: k3y\r\n\r\n"),
                b"",
            )
        };
        get("/ls?path=");
        assert!(door.last_act() < left, "a page may look by itself");
        get("/ls?path=&asked=1");
        assert!(door.last_act() > left, "a person asked for this one");
        let acted = door.last_act();
        Win::open(port, "7", "terminal=new").id();
        assert!(door.last_act() > acted, "and opened this one");
        assert!(!door.held());
        let _ = std::fs::remove_dir_all(&d);
    }
}
