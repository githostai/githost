//! Test support: a fake githost. Real git serves the repositories (`git receive-pack
//! --stateless-rpc` and `git upload-pack`, behind Basic auth), so a pack githostd writes is
//! checked by git itself (receive.fsckObjects). The runner API (`/api/runner/*`) is a scripted
//! queue of jobs that records every call. Only tests run git; githostd never does in ended work.
#![allow(dead_code)]
#![allow(clippy::disallowed_methods)] // sys::command is for the programs githostd starts.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// What githost takes in one push (apps/git serve.ts MAX_PUSH_BODY).
pub const MOST_A_PUSH: usize = 100_000_000;

pub fn tmp(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "githostd-test-{tag}-{}-{}",
        std::process::id(),
        rand()
    ));
    std::fs::create_dir_all(&d).unwrap();
    githostd::util::Real::real(&d).unwrap()
}

fn rand() -> u64 {
    u64::from_le_bytes(githostd::util::rand_bytes::<8>())
}

/// Run git in `dir` with no global or system config; panics with stderr on failure.
pub fn git(dir: &Path, args: &[&str]) -> String {
    let o = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@t")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@t")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "git {args:?} in {}: {}",
        dir.display(),
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

#[derive(Default)]
pub struct State {
    /// login → token that git and the API accept for that agent.
    pub tokens: BTreeMap<String, String>,
    /// Jobs to hand out, in order.
    pub jobs: VecDeque<serde_json::Value>,
    /// What each request made with the runner's own token said it came from (`User-Agent`).
    pub user_agents: BTreeSet<String>,
    /// Every API call: (method, path, body).
    pub calls: Vec<(String, String, serde_json::Value)>,
    /// Transcript bytes by session.
    pub transcripts: BTreeMap<String, Vec<u8>>,
    /// How many of the next pieces of a transcript arrive changed: refused, and none of them kept.
    pub change_pieces: usize,
    /// githost can't take what a session said, spent or pushes: a 503 for each, as while it's deployed.
    pub cant_take: bool,
    /// githost can't say what's in a repository's file (`/api/v3/repos/<name>/contents/`): a 503.
    pub files_away: bool,
    /// A take waits as long as it asks to, as githost's does, not at most 5 seconds. A container ends when one comes
    /// back empty with nothing running, so a test with work to do between its jobs needs this.
    pub takes_wait: bool,
    pub finals: Vec<String>,
    pub minted: usize,
    /// Jobs handed out, by id.
    pub handed: BTreeMap<String, serde_json::Value>,
    /// Takes waiting for a job now. One a githostd made before it was killed waits on here, and
    /// would hand the next job queued to a connection nobody reads (`takes_ended`).
    pub taking: usize,
    /// Sessions as githost has them: session → {session, agent, state, native_id}.
    pub sessions: BTreeMap<String, serde_json::Value>,
    /// Repositories (`<name>.git`) whose git requests wait until released: a slow clone.
    pub holds: BTreeSet<String>,
    /// Repositories (`<name>.git`) whose whole clones wait, and no fetch with a depth: a history slow to come.
    pub holds_history: BTreeSet<String>,
    /// Git requests waiting on a hold now.
    pub held: usize,
    /// The one ref a session's token creates, when it's what saves a retired agent's work from a codespace.
    pub saves_to: Option<String>,
    /// Agents that may read but not push: receive-pack answers them 403, saying so.
    pub read_only: BTreeSet<String>,
    /// Logins whose credential reaches these repositories (`<name>.git`) alone: any other answers 404.
    pub only: BTreeMap<String, BTreeSet<String>>,
    /// Repositories (`<name>.git`) whose pushes are answered 413, as a push too big for githost is.
    pub too_large: BTreeSet<String>,
    /// The size of each push taken or refused for its size, by repository (`<name>.git`), in order.
    pub pushed: Vec<(String, usize)>,
    /// Repositories (`<name>.git`) that don't tell a push of saved work, as a public one doesn't (githost#776).
    pub hides_saved: BTreeSet<String>,
    /// Repositories (`<name>.git`) whose rule refuses any push to a branch that's there.
    pub ruled: BTreeSet<String>,
    /// Repositories whose pushes are refused for a key in them.
    pub finds_a_key: BTreeSet<String>,
    /// How many more pushes a repository (`<name>.git`) takes before it answers each 507, as one out of storage.
    pub takes: BTreeMap<String, usize>,
    /// Whether every session's token is refused (`refuse_tokens`).
    pub no_tokens: bool,
    /// Whether every keep's answer is refused, as one that's asked for no more.
    pub keeps_refused: bool,
    /// Whether githost is away to whoever asks for a session's token (a 503).
    pub tokens_away: bool,
    /// Whether a session's token waits until its agent's secrets have been asked for, 10 seconds at most: `LATE` in
    /// the calls where they weren't.
    pub tokens_wait: bool,
    /// Repositories that can't take a push just now, and how many more asks each tells to wait, by
    /// the ask (`<name>.git/info/refs`, a 503 with Retry-After; `<name>.git/git-receive-pack`, a
    /// 200 whose report refuses it).
    pub waits: BTreeMap<String, usize>,
    /// The seconds those refusals say to wait; 1 unless set.
    pub wait_secs: Option<u64>,
    /// Jobs whose answers are lost: the reply is cut off before its status, and the call is
    /// recorded as `LOST`.
    pub lose_acks: BTreeSet<String>,
    /// What each socket to `/api/runner/channel` is handed as it's accepted, a list a connection.
    /// With none left, the socket is refused (404), as by a githost that has none.
    pub sockets: VecDeque<Vec<serde_json::Value>>,
    /// Whether a report made once a socket is open waits for its answer.
    pub hold_reports: bool,
    /// Whether a report waits for its answer, as one does whose sender then takes long over ending a session.
    pub hold_looks: bool,
    /// Sockets accepted, and how many of those to close, oldest first.
    pub accepted: usize,
    pub close: usize,
    /// Where it says it serves MCP, when something does; else its own port by another name
    /// ([`Fake::mcp_url`]).
    pub mcp_url: Option<String>,
    /// What an agent's containers saved (`/disk`), each object with its version.
    pub disk: BTreeMap<String, (Vec<u8>, u64)>,
    /// The pieces of each object being stored in several, by its name.
    pub pieces: BTreeMap<String, BTreeMap<usize, Vec<u8>>>,
    /// While this folder is there, a pack's read waits: a clone half way back (`hold_disk`).
    pub disk_hold: Option<PathBuf>,
    /// Whether a codespace stands by for its person's agents, as githost's record has it (choice.rs
    /// `Stands`): said with each take and report, when set.
    pub standing_by: Option<serde_json::Value>,
    /// Whether an agent waits for a place here, every one being taken: said with each take and report.
    pub wants_room: bool,
    /// What `POST /api/runner/credential` answers: a codespace's person's own credential, or why there's none.
    pub persons_credential: Option<serde_json::Value>,
    /// Sessions githost has ended: it asks each report's sender to end them, and gives them no token.
    pub stops: Vec<String>,
    /// What `GET /api/runner/codespace` answers: what a codespace is opened on; none, a 404.
    pub codespace: Option<serde_json::Value>,
    /// What the engine answers for an agent's secrets in a person's codespace, by session: a status and a
    /// body; none of them, for one that isn't here.
    pub agents_secrets: BTreeMap<String, (u16, serde_json::Value)>,
    /// What it answers for a saved key given to an agent at work, by the key's id; not given, for any other.
    pub agent_keys: BTreeMap<String, serde_json::Value>,
    /// The files kept in Git LFS here, by repository (`<name>.git`) and SHA-256, and whether each was said to have
    /// arrived: until then githost only expects it.
    pub lfs: BTreeMap<(String, String), (Vec<u8>, bool)>,
    /// How many more of those files arrive before each is answered 500; no end to them, unless set.
    pub lfs_takes: Option<usize>,
    /// The owner's storage is full: a batch that names a file githost hasn't got is refused, in the plan's words.
    pub lfs_full: bool,
    /// The most one of those files may be.
    pub lfs_most: Option<u64>,
    /// Files pass through githost, as where it can't sign an address in its storage.
    pub lfs_through: bool,
    /// Files an administrator removed, by SHA-256: a batch says so of each it wants again.
    pub lfs_removed: std::collections::BTreeSet<String>,
    /// A file over this many bytes is never answered: what sends it waits until its time is up.
    pub lfs_slow_over: Option<usize>,
    /// Files over 8 MiB arriving now, and the most there were at once.
    pub lfs_large_now: (usize, usize),
}

pub struct Fake {
    pub url: String,
    pub repos: PathBuf,
    pub runner_token: String,
    pub state: Arc<(Mutex<State>, Condvar)>,
    server: Arc<tiny_http::Server>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.server.unblock();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        let _ = std::fs::remove_dir_all(&self.repos);
    }
}

impl Fake {
    pub fn start() -> Fake {
        Fake::start_at("127.0.0.1:0", None)
    }

    /// Listening at `bind`, and reached at `url`, or there.
    pub fn start_at(bind: &str, url: Option<String>) -> Fake {
        // A port named may still be held by the one before it, on its way out.
        let until = Instant::now() + Duration::from_secs(20);
        let server = loop {
            match tiny_http::Server::http(bind) {
                Ok(s) => break Arc::new(s),
                Err(e) if Instant::now() > until => panic!("{bind}: {e}"),
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        };
        let url = url.unwrap_or_else(|| {
            format!(
                "http://127.0.0.1:{}",
                server.server_addr().to_ip().unwrap().port()
            )
        });
        let repos = tmp("repos");
        let state: Arc<(Mutex<State>, Condvar)> = Arc::default();
        // Another host than its API, as a deployed githost's is, and one that answers: githostd asks
        // it before it starts Claude Code (runner.rs `mcp_answers`).
        state.0.lock().unwrap().mcp_url = Some(format!(
            "http://localhost:{}/mcp",
            server.server_addr().to_ip().unwrap().port()
        ));
        let runner_token = "runner-token-0123456789".to_string();
        let (s2, st2, r2, rt2) = (
            server.clone(),
            state.clone(),
            repos.clone(),
            runner_token.clone(),
        );
        let thread = std::thread::spawn(move || {
            for rq in s2.incoming_requests() {
                let (st, r, rt) = (st2.clone(), r2.clone(), rt2.clone());
                std::thread::spawn(move || handle(rq, &st, &r, &rt));
            }
        });
        Fake {
            url,
            repos,
            runner_token,
            state,
            server,
            thread: Some(thread),
        }
    }

    /// Where it says it serves MCP.
    pub fn mcp_url(&self) -> String {
        self.state
            .0
            .lock()
            .unwrap()
            .mcp_url
            .clone()
            .unwrap_or_default()
    }

    /// A bare repository `<name>.git` with one commit on main; returns its clone URL.
    pub fn repo(&self, name: &str) -> String {
        let bare = self.repos.join(format!("{name}.git"));
        git(
            &self.repos,
            &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()],
        );
        git(&bare, &["config", "receive.fsckObjects", "true"]);
        let seed = tmp("seed");
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("README.md"), "hello\n").unwrap();
        std::fs::write(seed.join(".gitignore"), "build/\n*.log\n").unwrap();
        std::fs::create_dir_all(seed.join("src")).unwrap();
        std::fs::write(seed.join("src/lib.rs"), "fn main() {}\n").unwrap();
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", bare.to_str().unwrap(), "main"]);
        let _ = std::fs::remove_dir_all(&seed);
        format!("{}/{name}.git", self.url)
    }

    pub fn bare(&self, name: &str) -> PathBuf {
        self.repos.join(format!("{name}.git"))
    }

    pub fn agent(&self, login: &str, token: &str) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .tokens
            .insert(login.into(), token.into());
    }

    /// `login`'s credential reaches these repositories and no other, as a codespace's keep's does.
    pub fn only_repos(&self, login: &str, names: &[&str]) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .only
            .insert(
                login.into(),
                names.iter().map(|n| format!("{n}.git")).collect(),
            );
    }

    /// Give no session a token from now on, as for an agent that was revoked.
    pub fn refuse_tokens(&self) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .no_tokens = true;
    }

    /// Answer every push to `name` 413, after advertising its refs as usual.
    pub fn refuse_pushes(&self, name: &str) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .too_large
            .insert(format!("{name}.git"));
    }

    /// Refuse every push to `name` as push protection does one with a key in it.
    pub fn find_a_key(&self, name: &str) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .finds_a_key
            .insert(format!("{name}.git"));
    }

    /// The file kept in Git LFS that `name` has as `oid`, once it was said to have arrived.
    pub fn large(&self, name: &str, oid: &str) -> Option<Vec<u8>> {
        let g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.lfs
            .get(&(format!("{name}.git"), oid.to_string()))
            .filter(|(_, said)| *said)
            .map(|(held, _)| held.clone())
    }

    /// Take `n` more pushes to `name`, and then none until it's told again.
    pub fn takes(&self, name: &str, n: usize) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.takes.insert(format!("{name}.git"), n);
    }

    /// Refuse any push to a branch of `name` that's there, as a rule there does (apps/repo git-push-checks.ts).
    pub fn rule(&self, name: &str) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.ruled.insert(format!("{name}.git"));
    }

    /// Tell a push to `name` nothing of saved work, as a public repository does.
    pub fn hide_saved(&self, name: &str) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.hides_saved.insert(format!("{name}.git"));
    }

    /// The sizes of the pushes to `name` since this was last asked.
    pub fn pushed(&self, name: &str) -> Vec<usize> {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (its, others) = std::mem::take(&mut g.pushed)
            .into_iter()
            .partition(|(repo, _)| *repo == format!("{name}.git"));
        g.pushed = others;
        its.into_iter()
            .map(|(_, bytes): (String, usize)| bytes)
            .collect()
    }

    /// Refuse the next `asks` for `name`'s refs to push, saying to wait.
    pub fn refs_wait(&self, name: &str, asks: usize) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.waits.insert(format!("{name}.git/info/refs"), asks);
    }

    /// Advertise as usual, then refuse the next `asks` pushes to `name` in their reports.
    pub fn pushes_wait(&self, name: &str, asks: usize) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.waits.insert(format!("{name}.git/git-receive-pack"), asks);
    }

    /// Pushes to `name` still to refuse.
    pub fn waits_left(&self, name: &str) -> usize {
        let g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.waits[&format!("{name}.git/git-receive-pack")]
    }

    /// Hold every git request to `<name>.git` until `release`.
    pub fn hold(&self, name: &str) {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .holds
            .insert(format!("{name}.git"));
    }

    /// Hold every fetch from `<name>.git` that asks for no depth, until `release_history`.
    pub fn hold_history(&self, name: &str) {
        let mut g = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.holds_history.insert(format!("{name}.git"));
    }

    pub fn release_history(&self, name: &str) {
        let (m, cv) = &*self.state;
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        g.holds_history.remove(&format!("{name}.git"));
        cv.notify_all();
    }

    /// Also from a test's guard while it panics: a failed wait may have poisoned the lock.
    pub fn release(&self, name: &str) {
        let (m, cv) = &*self.state;
        m.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .holds
            .remove(&format!("{name}.git"));
        cv.notify_all();
    }

    /// Git requests waiting on a hold now.
    pub fn held(&self) -> usize {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .held
    }

    /// Hold every report's answer, or let them go.
    pub fn hold_looks(&self, hold: bool) {
        let (m, cv) = &*self.state;
        m.lock().unwrap_or_else(PoisonError::into_inner).hold_looks = hold;
        cv.notify_all();
    }

    /// Hold every read of a saved pack made while `folder` is there, until `None`.
    pub fn hold_disk(&self, folder: Option<PathBuf>) {
        let (m, cv) = &*self.state;
        m.lock().unwrap_or_else(PoisonError::into_inner).disk_hold = folder;
        cv.notify_all();
    }

    /// Wait until a git request is waiting on a hold.
    pub fn wait_held(&self, secs: u64) {
        let (m, cv) = &*self.state;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        while g.held == 0 {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!left.is_zero(), "no git request reached the hold");
            g = cv
                .wait_timeout(g, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// As githost queues it: the job says whether its agent has a budget (none, unless the test does).
    pub fn push_job(&self, mut job: serde_json::Value) {
        // A keep is no agent's.
        if job["kind"] != "keep" && job["agent"]["budget"].is_null() {
            job["agent"]["budget"] = serde_json::json!(false);
        }
        let (m, cv) = &*self.state;
        m.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .jobs
            .push_back(job);
        cv.notify_all();
    }

    pub fn calls(&self, path_prefix: &str) -> Vec<(String, String, serde_json::Value)> {
        self.state
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .calls
            .iter()
            .filter(|c| c.1.starts_with(path_prefix))
            .cloned()
            .collect()
    }

    /// Wait until no take is waiting for a job. githost leases what a take hands and offers it again
    /// when nobody answers; this stand-in hands a job once. So after a githostd is killed, the take
    /// it left open has to end before a job is queued for the next one, or that job goes to the dead
    /// one's connection and is never answered (#494).
    pub fn takes_ended(&self, secs: u64) {
        let (m, cv) = &*self.state;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let mut g = m.lock().unwrap();
        while g.taking > 0 {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!left.is_zero(), "a take was still waiting after {secs}s");
            g = cv.wait_timeout(g, left).unwrap().0;
        }
    }

    /// Wait until a call matching `pred` has been recorded.
    pub fn wait_call(
        &self,
        secs: u64,
        pred: impl Fn(&(String, String, serde_json::Value)) -> bool,
    ) -> (String, String, serde_json::Value) {
        let (m, cv) = &*self.state;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if let Some(c) = g.calls.iter().find(|c| pred(c)) {
                return c.clone();
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !left.is_zero(),
                "timed out waiting for a call; calls so far: {:#?}",
                g.calls
            );
            g = cv
                .wait_timeout(g, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }
}

/// Whether githost takes `refname` from `login`, as repo's can.ts has it (`checkEnded`, and `keepRole` for a codespace's
/// save, whose name has the codespace in it): under `ended/`, a time, and a folder after it where there's more than one.
fn takes_ended_name(login: &str, refname: &str) -> bool {
    let Some(rest) = refname.strip_prefix("refs/heads/ended/") else {
        return true;
    };
    let Some((whose, name)) = rest.rsplit_once('/') else {
        return false;
    };
    let (time, folder) = name.split_once('-').unwrap_or((name, ""));
    let shape: String = time
        .chars()
        .map(|c| if c.is_ascii_digit() { '0' } else { c })
        .collect();
    (whose == login || whose.contains('/'))
        && ["00000000T0000Z", "00000000T000000Z"].contains(&shape.as_str())
        && folder
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn basic_login(rq: &tiny_http::Request) -> Option<(String, String)> {
    let h = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))?;
    let v = h.value.as_str().strip_prefix("Basic ")?;
    let raw = unb64(v)?;
    let s = String::from_utf8(raw).ok()?;
    let (u, p) = s.split_once(':')?;
    Some((u.into(), p.into()))
}

fn bearer(rq: &tiny_http::Request) -> Option<String> {
    let h = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))?;
    h.value.as_str().strip_prefix("Bearer ").map(str::to_string)
}

fn unb64(s: &str) -> Option<Vec<u8>> {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut n = 0;
    for c in s.bytes().filter(|&c| c != b'=') {
        buf = buf << 6 | T.iter().position(|&t| t == c)? as u32;
        n += 6;
        if n >= 8 {
            n -= 8;
            out.push((buf >> n) as u8);
        }
    }
    Some(out)
}

fn respond(rq: tiny_http::Request, status: u16, ctype: &str, body: Vec<u8>) {
    let h = tiny_http::Header::from_bytes("Content-Type", ctype).unwrap();
    let _ = rq.respond(
        tiny_http::Response::from_data(body)
            .with_status_code(status)
            .with_header(h),
    );
}

fn json(rq: tiny_http::Request, status: u16, v: serde_json::Value) {
    respond(
        rq,
        status,
        "application/json",
        serde_json::to_vec(&v).unwrap(),
    );
}

type Ws = tungstenite::WebSocket<Box<dyn tiny_http::ReadWrite + Send>>;

/// A runner's socket: `jobs` pushed at once, its first ping answered, and closed when `until` returns. One
/// with a `frame` is that frame, as it is, in place of a job's.
fn socket(rq: tiny_http::Request, jobs: Vec<serde_json::Value>, until: impl FnOnce(&mut Ws)) {
    use tungstenite::{Message, WebSocket, protocol::Role};
    let key = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Sec-WebSocket-Key"))
        .map(|h| h.value.to_string())
        .unwrap();
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
    let answer = tiny_http::Response::empty(101).with_header(
        tiny_http::Header::from_bytes("Sec-WebSocket-Accept", accept.as_bytes()).unwrap(),
    );
    let stream = rq.upgrade("websocket", answer);
    let mut ws = WebSocket::from_raw_socket(stream, Role::Server, None);
    for job in jobs {
        let frame = match job.get("frame") {
            Some(frame) => frame.clone(),
            None => serde_json::json!({ "kind": "job", "job": job }),
        };
        ws.send(Message::text(frame.to_string())).unwrap();
    }
    if ws.read().is_ok() {
        let _ = ws.send(Message::text("pong"));
    }
    until(&mut ws);
    let _ = ws.close(None);
    let _ = ws.flush();
}

/// A file sent to be kept in Git LFS: none if githost takes no more, or it isn't the one it was named as.
fn lfs_put(g: &mut State, repo: &str, oid: &str, body: Vec<u8>) -> u16 {
    use sha2::Digest;
    if githostd::util::hex(&sha2::Sha256::digest(&body)) != oid {
        return 400;
    }
    match &mut g.lfs_takes {
        Some(0) => return 500,
        Some(left) => *left -= 1,
        None => {}
    }
    g.lfs.insert((repo.into(), oid.into()), (body, false));
    200
}

/// git-lfs's API, as apps/git's lfs.ts answers it to somebody who may push, and may be let read nothing.
fn lfs(rq: tiny_http::Request, g: &mut State, repo: &str, what: &str, body: Vec<u8>) {
    use serde_json::{Value, json as j};
    if what.len() == 64 {
        let status = lfs_put(g, repo, what, body);
        return json(rq, status, j!({}));
    }
    let asked: Value = serde_json::from_slice(&body).unwrap();
    let key = |o: &Value| (repo.to_string(), o["oid"].as_str().unwrap().to_string());
    if what == "verify" {
        return match g.lfs.get_mut(&key(&asked)) {
            Some((held, said)) if held.len() as u64 == asked["size"].as_u64().unwrap() => {
                *said = true;
                json(rq, 200, j!({}))
            }
            _ => json(rq, 422, j!({ "message": "This file didn't arrive whole." })),
        };
    }
    if asked["operation"] != "upload" || !asked["ref"]["name"].is_string() {
        return json(rq, 403, j!({ "message": "This agent was stopped" }));
    }
    let port = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Host"))
        .and_then(|h| h.value.as_str().rsplit(':').next().map(str::to_string))
        .unwrap();
    let mut objects = Vec::new();
    // Each once, as githost answers one that's named twice.
    let mut named = std::collections::BTreeSet::new();
    for o in asked["objects"].as_array().unwrap() {
        if !named.insert(key(o)) {
            continue;
        }
        let (oid, size) = (&o["oid"], o["size"].as_u64().unwrap());
        if g.lfs.get(&key(o)).is_some_and(|(_, said)| *said) {
            objects.push(j!({ "oid": oid, "size": size }));
        } else if g.lfs_full {
            let why = "This upload would add 1 MB to mona's 5 GB of storage, past 5 GB. Nothing of it was kept.";
            return json(rq, 403, j!({ "message": why }));
        } else if g.lfs_most.is_some_and(|most| size > most) {
            objects.push(j!({ "oid": oid, "size": size, "error": { "code": 422, "message": "This file is too large" } }));
        } else {
            let at = format!("http://127.0.0.1:{port}/{repo}/info/lfs/objects");
            let oid = oid.as_str().unwrap();
            let to = if g.lfs_through {
                format!("{at}/{oid}")
            } else {
                format!("http://localhost:{port}/storage/{repo}/{oid}")
            };
            let mut told = j!({ "oid": oid, "size": size, "actions": {
                "upload": { "href": to, "header": { "x-signed": "yes" } },
                "verify": { "href": format!("{at}/verify") },
            } });
            if g.lfs_removed.contains(oid) {
                told["removed"] = true.into();
            }
            objects.push(told);
        }
    }
    json(rq, 200, j!({ "transfer": "basic", "objects": objects }));
}

fn handle(
    mut rq: tiny_http::Request,
    st: &Arc<(Mutex<State>, Condvar)>,
    repos: &Path,
    runner_token: &str,
) {
    let url = rq.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let path = path.to_string();
    let method = rq.method().to_string();
    if bearer(&rq).as_deref() == Some(runner_token) {
        let said = rq
            .headers()
            .iter()
            .find(|h| h.field.equiv("User-Agent"))
            .map_or_else(|| "(none)".to_string(), |h| h.value.to_string());
        st.0.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .user_agents
            .insert(said);
    }
    let mut body = Vec::new();
    // An upgrade's body is the whole connection, which ends only when the socket does.
    if path != "/api/runner/channel" {
        rq.as_reader().read_to_end(&mut body).unwrap();
    }

    // A call without the runner's token is kept too, as githost's gateway would answer it as the machine:
    // the walls test looks for one from an agent.
    if (path == "/api/runner" || path.starts_with("/api/runner/"))
        && bearer(&rq).as_deref() != Some(runner_token)
    {
        let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        g.calls
            .push(("UNAUTHORIZED".into(), path.clone(), serde_json::Value::Null));
        st.1.notify_all();
        drop(g);
        return json(rq, 401, serde_json::json!({"error": "runner token"}));
    }
    if let Some(session) = path.strip_prefix("/agent-secrets/") {
        let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (status, answer) = g
            .agents_secrets
            .get(session)
            .cloned()
            .unwrap_or_else(|| (200, serde_json::json!({ "secrets": {}, "left": [] })));
        g.calls.push((method, path, serde_json::Value::Null));
        st.1.notify_all();
        drop(g);
        return json(rq, status, answer);
    }
    if path.starts_with("/agent-key/") {
        let asked: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        let answer = g
            .agent_keys
            .get(asked["id"].as_str().unwrap_or_default())
            .cloned()
            .unwrap_or_else(|| serde_json::json!({ "notSet": "not-given" }));
        g.calls.push((method, path, asked));
        drop(g);
        return json(rq, 200, answer);
    }
    if path == "/api/runner" {
        let g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        let sessions: Vec<serde_json::Value> = g.sessions.values().cloned().collect();
        let mcp_url = g.mcp_url.clone().unwrap_or_default();
        drop(g);
        return json(
            rq,
            200,
            serde_json::json!({"id": "r1", "name": "test", "kind": "local", "capacity": 2, "mcp_url": mcp_url, "sessions": sessions}),
        );
    }
    if let Some(rest) = path.strip_prefix("/api/runner/") {
        if bearer(&rq).as_deref() != Some(runner_token) {
            return json(rq, 401, serde_json::json!({"error": "runner token"}));
        }
        let v: serde_json::Value = if rest.contains("/transcript") {
            serde_json::json!({"bytes": body.len(), "query": query})
        } else {
            serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null)
        };
        let digest = rq
            .headers()
            .iter()
            .find(|h| h.field.equiv("content-digest"))
            .map(|h| h.value.to_string());
        let (m, cv) = &**st;
        if rest == "channel" {
            let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(jobs) = g.sockets.pop_front() else {
                drop(g);
                return json(rq, 404, serde_json::json!({"error": "no channel"}));
            };
            g.calls.push(("SOCKET".into(), path.clone(), v.clone()));
            g.accepted += 1;
            let n = g.accepted;
            let watched = g.hold_reports;
            cv.notify_all();
            drop(g);
            return socket(rq, jobs, |ws| {
                // Watched for the runner's own close, which is recorded among its calls.
                if watched {
                    while ws.read().is_ok() {}
                    let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
                    g.calls
                        .push(("CLOSED".into(), path.clone(), serde_json::Value::Null));
                    cv.notify_all();
                    return;
                }
                let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
                while g.close < n {
                    g = cv.wait(g).unwrap_or_else(PoisonError::into_inner);
                }
            });
        }
        if rest.starts_with("keep/") {
            let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
            if g.keeps_refused {
                g.calls.push((method.clone(), path.clone(), v.clone()));
                cv.notify_all();
                drop(g);
                return json(rq, 404, serde_json::json!({"error": "no such keep"}));
            }
        }
        if rest == "jobs/take" {
            let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
            let most = if g.takes_wait { u64::MAX } else { 5 };
            let wait = v["wait"].as_u64().unwrap_or(0).min(most);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait);
            g.calls.push((method.clone(), path.clone(), v.clone()));
            g.taking += 1;
            cv.notify_all();
            loop {
                if let Some(j) = g.jobs.pop_front() {
                    g.handed
                        .insert(j["id"].as_str().unwrap_or("").to_string(), j.clone());
                    g.taking -= 1;
                    cv.notify_all();
                    let (stands, wants_room) = (g.standing_by.clone(), g.wants_room);
                    drop(g);
                    return json(
                        rq,
                        200,
                        serde_json::json!({"job": j, "standing_by": stands, "wants_room": wants_room}),
                    );
                }
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                if left.is_zero() {
                    g.taking -= 1;
                    cv.notify_all();
                    let (stands, wants_room) = (g.standing_by.clone(), g.wants_room);
                    drop(g);
                    return json(
                        rq,
                        200,
                        serde_json::json!({"job": null, "standing_by": stands, "wants_room": wants_room}),
                    );
                }
                g = cv
                    .wait_timeout(g, left)
                    .unwrap_or_else(PoisonError::into_inner)
                    .0;
            }
        }
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        let acked = rest
            .strip_prefix("jobs/")
            .and_then(|r| r.strip_suffix("/ack"));
        if acked.is_some_and(|id| g.lose_acks.contains(id)) {
            g.calls.push(("LOST".into(), path.clone(), v.clone()));
            cv.notify_all();
            drop(g);
            // Cut off mid-reply: nothing in it says whether githost heard. (Dropping the request
            // would answer 500, and its writer alone leaves the connection open.)
            let mut w = rq.into_writer();
            let _ = w.write_all(b"cut off\r\n\r\n").and_then(|()| w.flush());
            return;
        }
        g.calls.push((method.clone(), path.clone(), v.clone()));
        cv.notify_all();
        // Keep githost's view of the sessions, as the runner queue does.
        if let Some(id) = rest
            .strip_prefix("jobs/")
            .and_then(|r| r.strip_suffix("/ack"))
            && let Some(j) = g.handed.get(id).cloned()
        {
            let sid = j["session"].as_str().unwrap_or("").to_string();
            let agent = j["agent"]["login"].clone();
            match j["kind"].as_str().unwrap_or("") {
                "start" | "fresh" => {
                    if let Some(old) = j["ends"].as_str() {
                        g.sessions.remove(old);
                    }
                    if v["ok"] == true {
                        g.sessions.insert(sid.clone(), serde_json::json!({"session": sid, "agent": agent, "state": "running", "native_id": v["native_id"]}));
                    }
                }
                "stop" | "retire" => {
                    g.sessions.remove(&sid);
                    g.sessions.retain(|_, s| s["agent"] != agent);
                }
                _ => {}
            }
        }
        if let Some(sid) = rest
            .strip_prefix("sessions/")
            .and_then(|r| r.strip_suffix("/state"))
            && let Some(x) = g.sessions.get_mut(sid)
        {
            x["state"] = v["state"].clone();
        }
        if let Some(s) = rest.strip_prefix("sessions/") {
            if let Some(sid) = s.strip_suffix("/token") {
                if g.no_tokens || g.stops.iter().any(|s| s == sid) {
                    drop(g);
                    return json(
                        rq,
                        409,
                        serde_json::json!({"error": "This session has ended"}),
                    );
                }
                if g.tokens_away {
                    drop(g);
                    return json(rq, 503, serde_json::json!({"error": "Try again shortly"}));
                }
                let secrets = format!("/agent-secrets/{sid}");
                if g.tokens_wait {
                    let (now, waited) = cv
                        .wait_timeout_while(g, std::time::Duration::from_secs(10), |g| {
                            !g.calls.iter().any(|(_, path, _)| *path == secrets)
                        })
                        .unwrap_or_else(PoisonError::into_inner);
                    g = now;
                    if waited.timed_out() {
                        g.calls
                            .push(("LATE".into(), secrets, serde_json::Value::Null));
                    }
                }
                g.minted += 1;
                let token = format!("tok-{sid}-{}", g.minted);
                // The agent is whoever the test registered for this session's agent; accept the new token for it.
                let login = g.tokens.keys().find(|l| sid.contains(l.as_str())).cloned();
                if let Some(l) = login {
                    g.tokens.insert(l, token.clone());
                }
                let mut given = serde_json::json!({"token": token, "expires_at": now() + 3600});
                if let Some(r) = &g.saves_to {
                    given["ref"] = serde_json::json!(r);
                }
                drop(g);
                return json(rq, 200, given);
            }
            if g.cant_take && s.contains("/transcript") {
                drop(g);
                return json(rq, 503, serde_json::json!({"message": "Try again"}));
            }
            if let Some(sid) = s.strip_suffix("/transcript") {
                if g.finals.iter().any(|f| f == sid) {
                    drop(g);
                    return json(
                        rq,
                        409,
                        serde_json::json!({"error": "closed", "final": true}),
                    );
                }
                let off: usize = query
                    .split('&')
                    .find_map(|kv| kv.strip_prefix("offset="))
                    .and_then(|x| x.parse().ok())
                    .unwrap_or(0);
                // Every piece states its own sha256.
                assert_eq!(
                    digest.as_deref(),
                    Some(githostd::machine_door::content_digest(&body).as_str())
                );
                if g.change_pieces > 0 {
                    g.change_pieces -= 1;
                    drop(g);
                    return json(
                        rq,
                        422,
                        serde_json::json!({"type": "runner", "message": "the body arrived changed: 3 bytes hash to aa, sent as bb"}),
                    );
                }
                let t = g.transcripts.entry(sid.to_string()).or_default();
                if off != t.len() {
                    let have = t.len();
                    drop(g);
                    return json(
                        rq,
                        409,
                        serde_json::json!({"error": "offset", "have": have}),
                    );
                }
                t.extend_from_slice(&body);
                if query.contains("final=1") {
                    g.finals.push(sid.to_string());
                }
                return json(rq, 200, serde_json::json!({}));
            }
            return json(rq, 200, serde_json::json!({}));
        }
        // What a codespace is opened on: none here unless a test says, so its setup has nothing to do.
        if rest == "codespace" {
            let opened = g.codespace.clone();
            drop(g);
            return match opened {
                Some(v) => json(rq, 200, serde_json::json!({ "codespace": v })),
                None => json(rq, 404, serde_json::json!({"error": "Not Found"})),
            };
        }
        if rest == "credential" {
            let given = g.persons_credential.clone();
            drop(g);
            return match given {
                Some(v) => json(rq, 200, v),
                None => json(rq, 404, serde_json::json!({"error": "Not Found"})),
            };
        }
        if rest == "report" {
            while g.hold_looks || (g.hold_reports && g.accepted > 0) {
                g = cv.wait(g).unwrap_or_else(PoisonError::into_inner);
            }
            let (stands, wants_room) = (g.standing_by.clone(), g.wants_room);
            let stops = g.stops.clone();
            drop(g);
            return json(
                rq,
                200,
                serde_json::json!({"stop": stops, "unknown": [], "standing_by": stands, "wants_room": wants_room}),
            );
        }
        return json(rq, 200, serde_json::json!({}));
    }

    // An agent's saved memory, as the gateway answers it for its container: R2's conditional writes.
    if let Some(name) = path.strip_prefix("/disk/") {
        if bearer(&rq).as_deref() != Some(runner_token) {
            return json(rq, 401, serde_json::json!({"error": "runner token"}));
        }
        let header = |k: &str| {
            let h = rq
                .headers()
                .iter()
                .find(|h| h.field.to_string().eq_ignore_ascii_case(k));
            h.map(|h| h.value.to_string())
        };
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        // One stored in pieces: `<name>/uploads`, then `/<upload>/<n>` for each, then `/<upload>/complete`.
        if let Some((name, rest)) = name.split_once("/uploads") {
            let (status, said) = match (method.as_str(), rest.rsplit('/').next().unwrap_or("")) {
                ("POST", "") => {
                    g.pieces.insert(name.to_string(), BTreeMap::new());
                    (201, serde_json::json!({ "uploadId": "u1" }))
                }
                ("PUT", n) => {
                    let of = g.pieces.entry(name.to_string()).or_default();
                    of.insert(n.parse().unwrap(), body);
                    (200, serde_json::json!({ "etag": n }))
                }
                ("POST", _) => {
                    let whole = g.pieces.remove(name).unwrap_or_default();
                    let whole: Vec<u8> = whole.into_values().flatten().collect();
                    g.disk.insert(name.to_string(), (whole, 1));
                    (200, serde_json::json!({}))
                }
                _ => {
                    g.pieces.remove(name);
                    (200, serde_json::json!({}))
                }
            };
            drop(g);
            return json(rq, status, said);
        }
        let version = g.disk.get(name).map(|(_, v)| *v);
        match method.as_str() {
            "GET" if name.is_empty() => {
                let names: Vec<String> = g.disk.keys().cloned().collect();
                drop(g);
                return json(rq, 200, serde_json::json!({"names": names, "cursor": null}));
            }
            "GET" => {
                while name.starts_with("pack-") && g.disk_hold.as_ref().is_some_and(|p| p.exists())
                {
                    g = cv.wait(g).unwrap_or_else(PoisonError::into_inner);
                }
                let Some((b, v)) = g.disk.get(name).cloned() else {
                    drop(g);
                    return respond(rq, 404, "text/plain", vec![]);
                };
                drop(g);
                let tag = tiny_http::Header::from_bytes("ETag", v.to_string()).unwrap();
                let _ = rq.respond(tiny_http::Response::from_data(b).with_header(tag));
            }
            "PUT" => {
                let lost = (header("if-none-match").is_some() && version.is_some())
                    || header("if-match")
                        .is_some_and(|t| Some(t) != version.map(|v| v.to_string()));
                if lost {
                    drop(g);
                    return respond(rq, 412, "text/plain", vec![]);
                }
                let v = version.unwrap_or(0) + 1;
                g.disk.insert(name.to_string(), (body, v));
                drop(g);
                let tag = tiny_http::Header::from_bytes("ETag", v.to_string()).unwrap();
                let _ = rq.respond(tiny_http::Response::empty(200).with_header(tag));
            }
            _ => {
                g.disk.remove(name);
                drop(g);
                respond(rq, 204, "text/plain", vec![]);
            }
        }
        return;
    }

    // A session's usage, on that session's own token (`tok-<session>-<n>`), as auth's
    // POST /session/usage admits only it.
    if let Some(sid) = path
        .strip_prefix("/api/v3/user/sessions/")
        .and_then(|r| r.strip_suffix("/usage"))
    {
        let own = bearer(&rq).is_some_and(|t| t.starts_with(&format!("tok-{sid}-")));
        if !own {
            return json(
                rq,
                403,
                serde_json::json!({"error": "not this session's token"}),
            );
        }
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        if g.cant_take {
            drop(g);
            return json(rq, 503, serde_json::json!({"message": "Try again"}));
        }
        g.calls.push((method, path.clone(), v));
        drop(g);
        cv.notify_all();
        return json(rq, 200, serde_json::json!({"recorded": 1}));
    }

    // A file on a repository's default branch, on a session's own token.
    if let Some((repo, file)) = path
        .strip_prefix("/api/v3/repos/")
        .and_then(|at| at.split_once("/contents/"))
    {
        let g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        let own = bearer(&rq)
            .is_some_and(|t| t.starts_with("tok-") || g.tokens.values().any(|x| *x == t));
        let away = g.files_away;
        drop(g);
        if away || !own {
            return respond(rq, if own { 503 } else { 401 }, "text/plain", vec![]);
        }
        let held = std::process::Command::new("git")
            .arg("--git-dir")
            .arg(repos.join(format!("{repo}.git")))
            .args(["cat-file", "blob", &format!("HEAD:{file}")])
            .output()
            .unwrap();
        let status = if held.status.success() { 200 } else { 404 };
        return respond(rq, status, "text/plain", held.stdout);
    }
    // Whether an agent reads a repository.
    if let Some(repo) = path.strip_prefix("/api/v3/repos/") {
        let there = repos.join(format!("{repo}.git")).is_dir();
        return json(rq, if there { 200 } else { 404 }, serde_json::json!({}));
    }

    // githost's storage, at an address of its own that needs no credential, and is given none.
    if let Some((repo, oid)) = path
        .strip_prefix("/storage/")
        .and_then(|at| at.split_once('/'))
    {
        let has = |name: &'static str| rq.headers().iter().any(|h| h.field.equiv(name));
        let status = if has("Authorization") || !has("x-signed") {
            403
        } else {
            let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
            if g.lfs_slow_over.is_some_and(|most| body.len() > most) {
                drop(g);
                std::thread::sleep(Duration::from_secs(25));
                return;
            }
            if body.len() > 8 << 20 {
                g.lfs_large_now.0 += 1;
                g.lfs_large_now.1 = g.lfs_large_now.1.max(g.lfs_large_now.0);
                drop(g);
                std::thread::sleep(Duration::from_millis(500));
                g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
                g.lfs_large_now.0 -= 1;
            }
            lfs_put(&mut g, repo, oid, body)
        };
        return respond(rq, status, "text/plain", vec![]);
    }

    // Git over smart HTTP: /<name>.git/info/refs?service=… and /<name>.git/git-…-pack.
    let Some((login, pass)) = basic_login(&rq) else {
        let h =
            tiny_http::Header::from_bytes("WWW-Authenticate", "Basic realm=\"githost\"").unwrap();
        let _ = rq.respond(tiny_http::Response::empty(401).with_header(h));
        return;
    };
    if st
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .tokens
        .get(&login)
        != Some(&pass)
    {
        return respond(rq, 401, "text/plain", b"bad credentials".to_vec());
    }
    let (repo, op) = match path.find(".git/") {
        Some(i) => (&path[1..i + 4], &path[i + 5..]),
        None => return respond(rq, 404, "text/plain", vec![]),
    };
    let bare = repos.join(repo);
    if !bare.is_dir() {
        return respond(rq, 404, "text/plain", vec![]);
    }
    if st
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .cant_take
    {
        return respond(rq, 503, "text/plain", b"Try again".to_vec());
    }
    {
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        if g.holds.contains(repo) {
            g.held += 1;
            cv.notify_all();
            while g.holds.contains(repo) {
                g = cv.wait(g).unwrap_or_else(PoisonError::into_inner);
            }
            g.held -= 1;
        }
    }
    if let Some(what) = op.strip_prefix("info/lfs/objects/") {
        let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        return lfs(rq, &mut g, repo, what, body);
    }
    let service = if op == "info/refs" {
        query.strip_prefix("service=").unwrap_or("").to_string()
    } else {
        op.to_string()
    };
    let wait = service == "git-receive-pack"
        && match st
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .waits
            .get_mut(&format!("{repo}/{op}"))
        {
            Some(left) if *left > 0 => {
                *left -= 1;
                true
            }
            _ => false,
        };
    if wait {
        let why = "a deploy is changing over";
        let wait =
            st.0.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .wait_secs
                .unwrap_or(1);
        if op == "info/refs" {
            let again = tiny_http::Header::from_bytes("Retry-After", wait.to_string()).unwrap();
            let _ = rq.respond(
                tiny_http::Response::from_string(format!("{why}\n"))
                    .with_status_code(503)
                    .with_header(again),
            );
            return;
        }
        let told = format!("unpack githost: {why}; push again in {wait} s\n");
        let report = format!("{:04x}{told}0000", told.len() + 4);
        return respond(
            rq,
            200,
            "application/x-git-receive-pack-result",
            report.into_bytes(),
        );
    }
    if st
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .only
        .get(&login)
        .is_some_and(|only| !only.contains(repo))
    {
        return respond(rq, 404, "text/plain", b"Repository not found\n".to_vec());
    }
    let asks = String::from_utf8_lossy(&body);
    if op == "git-upload-pack" && asks.contains("want ") && !asks.contains("deepen ") {
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap_or_else(PoisonError::into_inner);
        if g.holds_history.contains(repo) {
            g.held += 1;
            cv.notify_all();
            while g.holds_history.contains(repo) {
                g = cv.wait(g).unwrap_or_else(PoisonError::into_inner);
            }
            g.held -= 1;
        }
    }
    if op == "git-receive-pack" {
        let mut g = st.0.lock().unwrap_or_else(PoisonError::into_inner);
        if g.takes.get(repo) == Some(&0) {
            drop(g);
            return respond(rq, 507, "text/plain", b"no storage left\n".to_vec());
        }
        g.pushed.push((repo.to_string(), body.len()));
        if g.too_large.contains(repo) || body.len() > MOST_A_PUSH {
            drop(g);
            return respond(rq, 413, "text/plain", b"Payload Too Large\n".to_vec());
        }
        if let Some(left) = g.takes.get_mut(repo) {
            *left -= 1;
        }
        // The first command: a length, the old id, the new one and the ref.
        let command = String::from_utf8_lossy(&body[..body.len().min(400)]).into_owned();
        let refname = command.split([' ', '\0']).nth(2).unwrap_or("");
        let no = if g.ruled.contains(repo) && !command[4..].starts_with(&"0".repeat(40)) {
            Some("protected: merge commits are not allowed (required_linear_history)")
        } else if g.finds_a_key.contains(repo) {
            // As git-receive.ts PUSH_DECLINED has it.
            Some("push declined due to repository rule violations")
        } else if !takes_ended_name(&login, refname) {
            Some("refs/heads/ended/* takes only an agent's own ended work")
        } else {
            None
        };
        if let Some(no) = no {
            drop(g);
            let report: String = ["unpack ok\n".to_string(), format!("ng {refname} {no}\n")]
                .iter()
                .map(|l| format!("{:04x}{l}", l.len() + 4))
                .collect();
            return respond(
                rq,
                200,
                "application/x-git-receive-pack-result",
                format!("{report}0000").into_bytes(),
            );
        }
    }
    if service == "git-receive-pack"
        && st
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .read_only
            .contains(&login)
    {
        return respond(
            rq,
            403,
            "text/plain",
            b"Only read access: this agent's grant doesn't let it push here\n".to_vec(),
        );
    }
    let sub = match service.as_str() {
        "git-receive-pack" => "receive-pack",
        "git-upload-pack" => "upload-pack",
        _ => return respond(rq, 403, "text/plain", vec![]),
    };
    let mut cmd = Command::new("git");
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null");
    let hides = |g: &State| g.hides_saved.contains(repo);
    if op == "info/refs" && hides(&st.0.lock().unwrap_or_else(PoisonError::into_inner)) {
        cmd.args(["-c", "receive.hideRefs=refs/heads/ended"]);
    }
    cmd.arg(sub).arg("--stateless-rpc");
    if op == "info/refs" {
        cmd.arg("--advertise-refs");
    }
    let mut child = cmd
        .arg(&bare)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&body).unwrap();
    let out = child.wait_with_output().unwrap();
    let mut b = Vec::new();
    if op == "info/refs" {
        let line = format!("# service={service}\n");
        b.extend(format!("{:04x}{line}0000", line.len() + 4).as_bytes());
        b.extend(out.stdout);
        respond(
            rq,
            200,
            &format!("application/x-{service}-advertisement"),
            b,
        );
    } else {
        respond(
            rq,
            200,
            &format!("application/x-{service}-result"),
            out.stdout,
        );
    }
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// Every process's command line on this computer, from now until `seen`, looked at again and again: what any
/// account here could read.
#[cfg(unix)]
#[allow(dead_code)]
pub struct CommandLines {
    seen: Arc<Mutex<std::collections::BTreeSet<String>>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(unix)]
#[allow(dead_code)]
impl CommandLines {
    pub fn watch() -> Self {
        let me = Self {
            seen: Arc::default(),
            stop: Arc::default(),
        };
        let (seen, stop) = (me.seen.clone(), me.stop.clone());
        std::thread::spawn(move || {
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                let now = command_lines();
                seen.lock().unwrap().extend(now);
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        });
        me
    }

    pub fn seen(&self) -> Vec<String> {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        self.seen.lock().unwrap().iter().cloned().collect()
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
#[allow(dead_code)]
fn command_lines() -> Vec<String> {
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|d| std::fs::read(d.path().join("cmdline")).ok())
        .filter(|c| !c.is_empty())
        .map(|c| String::from_utf8_lossy(&c).replace('\0', " "))
        .collect()
}

/// This account's processes', asked of the kernel: a helper lives a few milliseconds, and `ps` takes many
/// times that to answer once.
#[cfg(target_os = "macos")]
#[allow(dead_code)]
fn command_lines() -> Vec<String> {
    let mut pids = vec![0i32; 8192];
    let bytes = i32::try_from(std::mem::size_of_val(pids.as_slice())).unwrap();
    // SAFETY: it writes no more than `bytes` into `pids`.
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(usize::try_from(n).unwrap_or(0));
    let mut b = vec![0u8; 1 << 20];
    pids.into_iter()
        .filter_map(|pid| {
            let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
            let mut len = b.len();
            // SAFETY: it writes no more than `len` into `b`, and says how much.
            let got = unsafe {
                libc::sysctl(
                    name.as_mut_ptr(),
                    3,
                    b.as_mut_ptr().cast(),
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            // How many arguments, the program's path and its padding, then the arguments. The environment
            // comes after them, and isn't on the command line.
            let (count, rest) = b[..len].split_first_chunk::<4>().filter(|_| got == 0)?;
            let args = &rest[rest.iter().position(|c| *c == 0)?..];
            let args = &args[args.iter().position(|c| *c != 0)?..];
            let args: Vec<_> = args
                .split(|c| *c == 0)
                .take(usize::try_from(i32::from_ne_bytes(*count)).ok()?)
                .map(String::from_utf8_lossy)
                .collect();
            Some(args.join(" "))
        })
        .collect()
}
