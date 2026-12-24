//! Claude Code as the harness: `claude --bg`, `claude --resume <id> --bg`, `claude stop`,
//! `claude agents --json --all`, as Claude Code's docs describe them (2026-12; the notebook says
//! which points the first real run must confirm). Claude Code's own supervisor keeps the processes;
//! the runner starts, wakes, stops and lists, and doesn't supervise.

use crate::cause::Cause;
use serde::Deserialize;
use serde_json::json;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, String>;

/// What a session is started or woken with. The files are the runner's, per session.
pub struct Launch {
    pub workdir: PathBuf,
    pub prompt: String,
    /// The conversation's id, chosen by the runner (`--session-id`), where Claude Code uses it (`launched`).
    pub session_uuid: String,
    pub name: String,
    pub settings: PathBuf,
    pub mcp: PathBuf,
    /// The folder all agents work in, where githost-runner trusts it itself and no person has to.
    pub trusts: Option<PathBuf>,
    /// It begins in a clone whose Claude Code settings are used, so its MCP servers are too (githost#942).
    pub repositorys: bool,
    /// The environment `claude` runs in, built from nothing.
    pub env: Vec<(String, String)>,
    /// Under Remote Control, named for the agent: `--remote-control <name>` on a start and on
    /// every resume, which doesn't keep it.
    pub remote_control: bool,
    /// The model and effort of this session, over the runner's own (`Claude::model`).
    pub model: Option<String>,
    pub effort: Option<String>,
    /// They were chosen anew for a conversation that began on others, so a resume names them.
    pub rechosen: bool,
    /// The permission mode a resume given its flags again goes on in. That's a copy, which otherwise keeps the
    /// mode its conversation had, whatever the settings say by now ([`crate::claude_code::mode_now`]).
    pub mode_now: Option<String>,
}

/// The harness's ids for a session: the short id `claude stop` takes and the full conversation id
/// `--resume` takes.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Native {
    pub id: String,
    pub session_id: String,
}

/// What a resume came to.
enum Woke {
    /// The conversation goes on.
    Itself(Native),
    /// Claude Code made a copy nobody asked for, which has been stopped.
    Copy {
        id: String,
        said: String,
        /// It made one because it takes the session for running.
        running: bool,
    },
}

/// One row of `claude agents --json --all`.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    /// What it waits on somebody for, while `status` is `waiting`: `permission prompt`, `input needed`.
    #[serde(default)]
    pub waiting_for: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub started_at: i64,
}

impl Row {
    /// The process is alive: the session is running, not asleep.
    pub fn alive(&self) -> bool {
        self.pid.is_some_and(crate::sys::alive)
    }

    /// A conversation somebody has open in a terminal of their own, which has the session's id too. It's
    /// theirs: never the agent's process, to be waited for or ended.
    fn is_a_persons(&self) -> bool {
        self.kind.as_deref() == Some("interactive")
    }

    /// What Claude Code is asking somebody in this session, in its own words for the kind, while the question is
    /// open. Its terminal shows it, and stopping the session loses it.
    pub fn asks(&self) -> Option<&str> {
        (self.status.as_deref() == Some("waiting"))
            .then(|| self.waiting_for.as_deref().unwrap_or("input needed"))
    }

    /// Whether the session, its transcript quiet for `quiet` seconds, may be put to sleep after
    /// `after` of them. Never in a turn (`in_turn`): even on a long tool call the harness says `busy`
    /// or `working`. It also says `busy` after a turn, for as long as a command runs in the background.
    ///
    /// `status` is the harness's own fact. `state` is a model's reading of the last thing the
    /// session said, and `working` there can mean it's waiting on something it started (a build, a
    /// timer), which sleep would end, or that the reading failed. So that holds sleep off for
    /// `WAITING_SECS` and no longer: a session nobody can wake from outside would keep its
    /// container, and its cost, for good. Where Claude Code's own count says it left nothing going (`done`,
    /// [`left_nothing`]), the reading was wrong and holds nothing off: two agents that had only said hello
    /// kept a small codespace full for half an hour (githost#859). An open question holds it off for `asked`.
    pub fn may_sleep(&self, quiet: i64, after: i64, asked: i64, in_turn: bool, done: bool) -> bool {
        match (self.status.as_deref(), self.state.as_deref()) {
            _ if in_turn => false,
            (Some("busy"), _) => quiet >= after.max(WAITING_SECS),
            (Some("waiting"), _) => quiet >= after.max(asked),
            (Some("idle"), Some("working")) if done => quiet >= after,
            (Some("idle"), Some("working")) => quiet >= after.max(WAITING_SECS),
            (_, Some("working")) => false,
            _ => quiet >= after,
        }
    }
}

/// How far the last thing said in a session may be past Claude Code's note of what it has going, for the note to be of
/// its last turn.
const NOTED_WITHIN_SECS: i64 = 5;

/// Whether Claude Code's note of a session (`state.json` in its job's folder) says it has nothing going: no command,
/// subagent, monitor or timer, which it counts together (`inFlight.tasks`, 2.1.348), and nothing queued. False where
/// that isn't known: no file, no count, or a note from before the last thing said in the session, at `said`.
pub fn left_nothing(note: &Path, said: i64) -> bool {
    let read = || -> Option<bool> {
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(note).ok()?).ok()?;
        let at = crate::util::parse_time(v["updatedAt"].as_str()?)?;
        let going = &v["inFlight"];
        Some(
            at + NOTED_WITHIN_SECS >= said
                && going["tasks"].as_u64()? == 0
                && going["queued"].as_u64()? == 0,
        )
    };
    read().unwrap_or(false)
}

/// How long a session that isn't in a turn, but is read as still waiting on something, is left up.
pub const WAITING_SECS: i64 = 30 * 60;

/// How long a command left running in the background holds sleep off where nothing it runs is listening: a build or
/// a test run, whose end wakes the agent that waits for it. Sleep would end the command, and nobody would wake the
/// agent. Not for good: one that never ends would keep its machine up, and its cost.
pub const COMMAND_SECS: i64 = 2 * 60 * 60;

/// How long an open question is left for its person on their own computer. Nobody pays for the time there, and
/// an answer from a phone that evening still counts.
pub const ASKING_SECS: i64 = 12 * 60 * 60;

pub struct Claude {
    pub program: String,
    pub plugin_dir: Option<PathBuf>,
    pub permission_mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub resume_repeats_flags: bool,
    pub setting_sources: Option<String>,
    pub strict_mcp: bool,
}

/// The last Remote Control link in a session's terminal output, as githost takes one:
/// `https://claude.ai/code/` and an id of letters, digits, `_` and `-`, at most 200 of them.
pub fn remote_link(out: &str) -> Option<String> {
    const AT: &str = "https://claude.ai/code/";
    out.rmatch_indices(AT).find_map(|(i, _)| {
        let id: String = out[i + AT.len()..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        (!id.is_empty() && id.len() <= 200).then(|| format!("{AT}{id}"))
    })
}

/// What a session's terminal says of its Remote Control link.
#[derive(Debug, PartialEq, Clone)]
pub enum RemoteSeen {
    /// Live, at this address.
    Live(String),
    /// Down, or never up: why, one of [`LINK_CAUSES`].
    Down(&'static str),
}

/// Why a link isn't live, in githostd's own words: githost's list of them is
/// packages/lib/src/remote-control.ts.
pub const LINK_CAUSES: &[&str] = &[
    "disconnected",
    "signed-out",
    "other-account",
    "refused",
    "asked-consent",
    "refused-settings",
    "no-login",
    "not-a-subscription",
    "org-policy",
    "base-url",
    "nonessential-traffic",
    "unreachable",
    "did-not-start",
    "other",
];

/// The link as the terminal last had it: the later of the last link shown and the last line that
/// says it ended. What Claude Code prints as a link ends was read in its package (2.1.348), not
/// seen live. A drop it prints nothing of isn't seen here.
pub fn remote_seen(out: &str) -> Option<RemoteSeen> {
    let mut seen = None;
    for line in out.split(['\n', '\r']) {
        if let Some(u) = remote_link(line) {
            seen = Some(RemoteSeen::Live(u));
        } else if let Some(why) = link_ended(line) {
            seen = Some(RemoteSeen::Down(why));
        }
    }
    seen.or_else(|| remote_problem(out).map(RemoteSeen::Down))
}

/// Why a link ended, where `line` is Claude Code saying so. Only at a line's start, whatever marks
/// come before: an agent's own words about Remote Control are in the same terminal.
fn link_ended(line: &str) -> Option<&'static str> {
    let plain = without_escapes(line);
    let said = plain.trim_start_matches(|c: char| !c.is_ascii_alphanumeric() && c != '/');
    if said.starts_with("Remote Control disconnected")
        || said.starts_with("/remote-control is no longer active")
    {
        Some("disconnected")
    } else if said.starts_with("Remote Control stopped") {
        Some(if said.contains("signed out") {
            "signed-out"
        } else if said.contains("different Claude account") {
            "other-account"
        } else if said.contains("refused") {
            "refused"
        } else {
            "disconnected"
        })
    } else {
        None
    }
}

/// `line` without its terminal escapes (`ESC [ … letter`).
fn without_escapes(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
        } else if chars.next() == Some('[') {
            chars.by_ref().find(|c| ('@'..='~').contains(c));
        }
    }
    out
}

/// What Claude Code's log has in it when Remote Control doesn't start, and the cause each is.
const SAID: &[(&str, &str)] = &[
    ("Enable Remote Control?", "asked-consent"),
    ("--settings file", "refused-settings"),
    ("not logged in", "no-login"),
    ("/login", "no-login"),
    ("API key", "not-a-subscription"),
    ("subscription", "not-a-subscription"),
    ("organization", "org-policy"),
    ("policy", "org-policy"),
    ("base URL", "base-url"),
    ("NONESSENTIAL", "nonessential-traffic"),
    ("nonessential", "nonessential-traffic"),
    ("Couldn't reach", "unreachable"),
    ("network", "unreachable"),
    ("did not start", "did-not-start"),
];

/// Why a session started with `--remote-control` shows no link, from what Claude Code wrote in its
/// log, as one of githostd's own words, so it can be echoed where Claude Code's text can't
/// (util.rs `echo`): the log is the session's, and stays in it. None: nothing about Remote Control
/// in it yet. The latest line that names it decides.
pub fn remote_problem(out: &str) -> Option<&'static str> {
    let line = out.lines().rev().find(|l| {
        let l = l.to_ascii_lowercase();
        l.contains("remote control") || l.contains("remote-control") || l.contains("[bridge")
    })?;
    let lower = line.to_ascii_lowercase();
    Some(
        SAID.iter()
            .find(|(k, _)| lower.contains(&k.to_ascii_lowercase()))
            .map_or("other", |(_, w)| w),
    )
}

/// A command, its exit code and what it printed, stopped after `timeout`.
pub(crate) fn run_as(
    program: &str,
    args: &[String],
    cwd: Option<&std::path::Path>,
    env: &[(String, String)],
    timeout: Duration,
) -> Res<(i32, String, String)> {
    let mut c = Command::new(program);
    c.args(args)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    let mut child = c.spawn().map_err(|e| format!("{program}: {e}"))?;
    // Read both pipes on threads so a chatty child can't block on a full pipe. What they read is
    // shared as it comes: a process the child leaves behind (Claude Code's daemon, or one it
    // starts) can hold the pipes open for ever, and its end must never wait on that.
    let out = Arc::new(Mutex::new(Vec::new()));
    let err = Arc::new(Mutex::new(Vec::new()));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    for (pipe, into) in [
        (
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            out.clone(),
        ),
        (
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            err.clone(),
        ),
    ] {
        let done = done_tx.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    into.lock().unwrap().extend_from_slice(&buf[..n]);
                }
            }
            let _ = done.send(());
        });
    }
    drop(done_tx);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "{program} {}: no answer in {}s",
                args.first().map(String::as_str).unwrap_or(""),
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    // It has exited: what it wrote is in the pipes. Both readers finish at once unless something
    // it left running still holds them; then what was read by now is the answer.
    let pipes_by = Instant::now() + PIPES_AFTER_EXIT;
    for _ in 0..2 {
        if done_rx
            .recv_timeout(pipes_by.saturating_duration_since(Instant::now()))
            .is_err()
        {
            break;
        }
    }
    let text = |b: &Arc<Mutex<Vec<u8>>>| String::from_utf8_lossy(&b.lock().unwrap()).into_owned();
    Ok((status.code().unwrap_or(-1), text(&out), text(&err)))
}

/// How long a finished child's pipes are read for: a process it left running may hold them open.
const PIPES_AFTER_EXIT: Duration = Duration::from_secs(3);

/// `--remote-control <name>` for a session under Remote Control, with its name given so the flag's
/// optional value never takes the next argument.
fn remote_control(l: &Launch) -> Vec<String> {
    if l.remote_control {
        vec!["--remote-control".into(), l.name.clone()]
    } else {
        Vec::new()
    }
}

/// The row of the session just launched in `cwd`: the one with the conversation id githostd chose (`ours`), else the one with
/// the short id Claude Code printed (`short`), else the newest in its folder since `before` (ms).
fn launched<'a>(
    rows: &'a [Row],
    ours: &str,
    short: Option<&str>,
    cwd: &str,
    before: i64,
) -> Option<&'a Row> {
    rows.iter()
        .find(|r| r.session_id.as_deref() == Some(ours))
        .or_else(|| {
            rows.iter()
                .find(|r| short.is_some() && r.id.as_deref() == short)
        })
        .or_else(|| {
            rows.iter()
                .filter(|r| r.cwd == cwd && r.started_at >= before)
                .max_by_key(|r| r.started_at)
        })
}

/// Where this process's number means something, as Claude Code writes it: in a container, that container's own
/// processes, until it restarts. None: not said here.
fn pid_domain() -> Option<String> {
    let of = std::fs::read_link("/proc/self/ns/pid").ok()?;
    Some(format!("linux::{}", of.to_str()?))
}

/// Takes away what Claude Code left of `session` when the container it ran in ended under it.
///
/// Claude Code keeps a file for each session at work, `sessions/<pid>.json`, and one cut off leaves its own there. On
/// a computer Claude Code sees that the process is gone. After a container has restarted it can't tell, since the file
/// names another set of processes, so it takes the session for running, for good, and goes on with it only in a copy
/// (2.1.357 on Linux: every time, and never once the file was gone). githost-runner knows better: the conversation is
/// its agent's own, and nothing of that container runs any more.
///
/// Only a background session's file, and only one of another set of processes than `here`: a conversation somebody
/// opened in a terminal is theirs, and Claude Code judges by itself of processes it can see.
fn forget_left_behind(claude_dir: &Path, session: &str, here: &str) {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct At {
        session_id: String,
        kind: String,
        pid_domain: String,
    }
    let Ok(files) = std::fs::read_dir(claude_dir.join("sessions")) else {
        return;
    };
    for f in files.flatten().map(|f| f.path()) {
        if f.extension().is_none_or(|x| x != "json") {
            continue;
        }
        let at = std::fs::read(&f)
            .ok()
            .and_then(|b| serde_json::from_slice::<At>(&b).ok());
        if at.is_some_and(|a| a.session_id == session && a.kind == "bg" && a.pid_domain != here) {
            let _ = std::fs::remove_file(&f);
        }
    }
}

impl Claude {
    /// Flags that Claude Code doesn't restore on a plain resume.
    fn config_flags(&self, l: &Launch) -> Vec<String> {
        let mut a = vec![
            "--settings".into(),
            l.settings.display().to_string(),
            "--mcp-config".into(),
            l.mcp.display().to_string(),
        ];
        if self.strict_mcp && !l.repositorys {
            a.push("--strict-mcp-config".into());
        }
        if let Some(src) = &self.setting_sources {
            a.extend(["--setting-sources".into(), src.clone()]);
        }
        if let Some(p) = &self.plugin_dir {
            a.extend(["--plugin-dir".into(), p.display().to_string()]);
        }
        a
    }

    /// The model and effort a session is launched with: githost's, else this runner's own, each
    /// left to Claude Code when neither says.
    fn runs_on(&self, l: &Launch) -> Vec<String> {
        let mut a = Vec::new();
        if let Some(m) = l.model.as_ref().or(self.model.as_ref()) {
            a.extend(["--model".into(), m.clone()]);
        }
        if let Some(e) = l.effort.as_ref().or(self.effort.as_ref()) {
            a.extend(["--effort".into(), e.clone()]);
        }
        a
    }

    /// Runs a launch's command. Every Claude Code here writes the person's `.claude.json` whole, from what it
    /// read earlier, so one that's just starting can take out the trust githost-runner gave this launch's
    /// folder, or the one all agents work in, a moment before (githost#1053). Claude Code then refuses, having
    /// started nothing. So the folder is trusted again and the command run again, a few times. On a person's own
    /// computer the folder all agents work in is theirs to trust, and it's only looked at again.
    fn launches(&self, args: &[String], l: &Launch) -> Res<(i32, String, String)> {
        let mut tries = 5;
        loop {
            tries -= 1;
            let ran = run_as(
                &self.program,
                args,
                Some(&l.workdir),
                &l.env,
                Duration::from_secs(120),
            )?;
            let refused = ran.0 != 0 && [&ran.1, &ran.2].iter().any(|s| s.contains(NOT_TRUSTED));
            if !refused || tries == 0 {
                return Ok(ran);
            }
            eprintln!(
                "githost-runner: Claude Code didn't find an agent's folder trusted; trusting it again"
            );
            std::thread::sleep(Duration::from_millis(300));
            // Not done, Claude Code refuses again, and says so.
            let _ = crate::trust::trust_if_repository(&l.workdir);
            if let Some(root) = &l.trusts {
                let _ = crate::trust::trust_again(root);
            }
        }
    }

    pub fn start(&self, l: &Launch) -> Res<Native> {
        let before = crate::util::now() * 1000 - 5000;
        let mut args = vec![
            "--bg".to_string(),
            l.prompt.clone(),
            "--session-id".into(),
            l.session_uuid.clone(),
            "--name".into(),
            l.name.clone(),
            "--no-chrome".into(),
        ];
        if let Some(m) = &self.permission_mode {
            args.extend(["--permission-mode".into(), m.clone()]);
        }
        // Like the rest, kept by Claude Code and used again at each resume.
        args.extend(self.runs_on(l));
        args.extend(self.config_flags(l));
        args.extend(remote_control(l));
        let (code, out, err) = self.launches(&args, l)?;
        if code != 0 {
            return Err(not_launched("claude --bg", code, &last_lines(&err, &out)));
        }
        let short = out
            .lines()
            .find(|x| x.contains("backgrounded"))
            .and_then(|x| x.split('·').nth(1))
            .map(|s| s.trim().to_string());
        // Claude Code may choose the conversation's id itself (2.1.356 says it ignores ours), so the list says which
        // it is. Asked again where it can't be read: ours would then name a conversation that isn't there.
        let mut rows = self.list(&l.env);
        for _ in 0..2 {
            if rows.is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_secs(1));
            rows = self.list(&l.env);
        }
        let rows = rows.unwrap_or_default();
        let cwd = l.workdir.display().to_string();
        if let Some(r) = launched(&rows, &l.session_uuid, short.as_deref(), &cwd, before)
            && let Some(sid) = &r.session_id
        {
            return Ok(Native {
                id: r.id.clone().or(short).unwrap_or_default(),
                session_id: sid.clone(),
            });
        }
        match short {
            Some(s) => Ok(Native {
                id: s,
                session_id: l.session_uuid.clone(),
            }),
            None => Err(format!(
                "claude --bg printed no session: {}",
                last_lines(&out, &err)
            )),
        }
    }

    /// Resume an asleep session in the background. Returns its ids, which change when Claude Code
    /// continues it as a copy (it prints a `note:` line naming the new one).
    ///
    /// Under Remote Control with nothing to tell it, `claude respawn` instead: it reattaches the
    /// same Remote Control session, so the owner's link in the Claude app stays the same, where a
    /// resume makes a copy with a new one (agent-programs' E36). It takes no prompt, and it needs
    /// the session's record in `~/.claude/jobs`; failing (a new container whose saved memory lacks
    /// it), it's a resume, and a new link.
    ///
    /// Just after a stop, Claude Code can still take the session for running and go on in a copy (3 of
    /// 160 on Linux with 2.1.348, each within 0.3 s of the stop). That copy is ended and the resume
    /// asked again, a few times: the conversation is there as soon as Claude Code has caught up.
    ///
    /// One somebody has open in a terminal here isn't resumed at all: it could only be a copy, and
    /// their window is theirs to close.
    pub fn wake(&self, n: &Native, l: &Launch) -> Res<Native> {
        if self.every(&l.env).is_ok_and(|rows| {
            rows.iter().any(|r| {
                r.is_a_persons()
                    && r.alive()
                    && r.session_id.as_deref() == Some(n.session_id.as_str())
            })
        }) {
            return Err(
                "its conversation is open in a terminal on this computer: close it there first"
                    .into(),
            );
        }
        let mut tries = 5;
        loop {
            tries -= 1;
            match self.wake_once(n, l)? {
                Woke::Itself(next) => return Ok(next),
                Woke::Copy { id, said, running } => {
                    if !running || tries == 0 {
                        // The reason stays out of a machine's log, so the log says it in words of its own.
                        eprintln!(
                            "githost-runner: Claude Code went on with a conversation only in a copy, so the agent wasn't started"
                        );
                        return Err(format!(
                            "Claude Code opened a copy of the conversation ({id}) instead of going on with it: {said}"
                        ));
                    }
                }
            }
            eprintln!(
                "githost-runner: Claude Code took a stopped session for running; asking again"
            );
            std::thread::sleep(Duration::from_millis(500));
        }
    }

    fn wake_once(&self, n: &Native, l: &Launch) -> Res<Woke> {
        if l.remote_control
            && l.prompt.is_empty()
            && !l.rechosen
            && !n.id.is_empty()
            && let Ok((0, _, _)) = run_as(
                &self.program,
                &["respawn".into(), n.id.clone()],
                Some(&l.workdir),
                &l.env,
                Duration::from_secs(120),
            )
        {
            return Ok(Woke::Itself(n.clone()));
        }
        if let Some(here) = pid_domain() {
            forget_left_behind(&crate::claude_code::folder_in(&l.env), &n.session_id, &here);
        }
        self.stop_the_dead(n, &l.env);
        let mut args = vec!["--resume".to_string(), n.session_id.clone(), "--bg".into()];
        // A resume given any flag goes on in a copy (below), so a new model or effort comes with the
        // rest rather than alone.
        let flags = self.resume_repeats_flags || l.rechosen;
        if flags {
            args.push("--no-chrome".into());
            if let Some(m) = &l.mode_now {
                args.extend(["--permission-mode".into(), m.clone()]);
            }
            args.extend(self.runs_on(l));
            args.extend(self.config_flags(l));
        }
        args.extend(remote_control(l));
        // A resume after a stop says why it's back (a wake has nothing to add).
        if !l.prompt.is_empty() {
            args.push(l.prompt.clone());
        }
        let (code, out, err) = self.launches(&args, l)?;
        if code != 0 {
            return Err(not_launched(
                "claude --resume",
                code,
                &last_lines(&err, &out),
            ));
        }
        let mut next = n.clone();
        let all = format!("{out}\n{err}");
        if let Some(note) = all.lines().find(|x| x.trim_start().starts_with("note:"))
            && let Some(u) = note
                .split(|c: char| !(c.is_ascii_hexdigit() || c == '-'))
                .find(|w| w.len() == 36 && w.matches('-').count() == 4)
        {
            next.session_id = u.to_string();
        }
        if let Some(s) = out
            .lines()
            .find(|x| x.contains("backgrounded"))
            .and_then(|x| x.split('·').nth(1))
            // "b87ea46e (idle — send a prompt to start)" when it has nothing to do yet.
            .and_then(|x| x.split_whitespace().next())
        {
            next.id = s.to_string();
        }
        // A session's short id begins its long one. Another is a copy of the conversation, which
        // Claude Code 2.1.348 makes whenever a resume is given its flags again, saying nothing. With
        // githost's flags it's the session from here on. Without them, it's one nobody would watch.
        if !next.id.is_empty() && !next.session_id.starts_with(&next.id) && flags {
            let rows = self.list(&l.env).unwrap_or_default();
            if let Some(sid) = rows
                .iter()
                .find(|r| r.id.as_deref() == Some(next.id.as_str()))
                .and_then(|r| r.session_id.clone())
            {
                next.session_id = sid;
            }
        }
        if !next.id.is_empty() && !next.session_id.starts_with(&next.id) {
            let _ = self.stop(&next, &l.env);
            return Ok(Woke::Copy {
                running: all.contains("already running"),
                // Why, where it says so: its note goes to stderr.
                said: last_lines(&err, &out),
                id: next.id,
            });
        }
        Ok(Woke::Itself(next))
    }

    /// The session's Remote Control link as its terminal last had it ([`remote_seen`]). None: the
    /// terminal says nothing of it, or couldn't be read, which says nothing either.
    pub fn remote_link(&self, n: &Native, env: &[(String, String)]) -> Option<RemoteSeen> {
        let Ok((0, out, _)) = run_as(
            &self.program,
            &["logs".into(), n.id.clone()],
            None,
            env,
            Duration::from_secs(30),
        ) else {
            return None;
        };
        remote_seen(&out)
    }

    /// Tells Claude Code that a session about to be resumed is over. One whose process died with
    /// nobody stopping it (a crash, a computer that restarted) stays "working" in its list, and it
    /// goes on with that one only as a copy under another id, without githost's plugin. Stopped
    /// first, it goes on with the conversation itself (2.1.348 on Linux: 10 of 10, where taking its
    /// process files away, waiting, or trying again never did).
    ///
    /// Only one Claude Code lists with no process alive: with a list that can't be read, it's left as
    /// it is.
    fn stop_the_dead(&self, n: &Native, env: &[(String, String)]) {
        let Ok(rows) = self.list(env) else { return };
        let its: Vec<&Row> = rows
            .iter()
            .filter(|r| r.session_id.as_deref() == Some(n.session_id.as_str()))
            .collect();
        if its.iter().any(|r| r.alive()) {
            return;
        }
        for id in its.iter().filter_map(|r| r.id.clone()) {
            // Refused, there's only the resume to try, which says what came of it.
            let _ = self.stop(
                &Native {
                    id,
                    session_id: n.session_id.clone(),
                },
                env,
            );
        }
    }

    pub fn stop(&self, n: &Native, env: &[(String, String)]) -> Res<()> {
        let (code, out, err) = run_as(
            &self.program,
            &["stop".into(), n.id.clone()],
            None,
            env,
            Duration::from_secs(60),
        )?;
        if code != 0 {
            return Err(format!(
                "claude stop exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        Ok(())
    }

    /// The sessions here, but for the ones people have open in terminals of their own.
    pub fn list(&self, env: &[(String, String)]) -> Res<Vec<Row>> {
        let mut rows = self.every(env)?;
        rows.retain(|r| !r.is_a_persons());
        Ok(rows)
    }

    fn every(&self, env: &[(String, String)]) -> Res<Vec<Row>> {
        let (code, out, err) = run_as(
            &self.program,
            &["agents".into(), "--json".into(), "--all".into()],
            None,
            env,
            Duration::from_secs(60),
        )?;
        if code != 0 {
            return Err(format!(
                "claude agents exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        serde_json::from_str(out.trim()).map_err(|e| format!("claude agents --json: {e}"))
    }
}

/// Why nothing starts while Claude Code's background service hangs, and what to do. The person's own sessions run in
/// it too, so ending it is theirs to do.
pub(crate) const HUNG: &str = "Claude Code has stopped answering on the agent's computer, so no agent can start there. Restart that computer, then start the agent again.";

/// What Claude Code says as it refuses to start in a folder nobody has trusted.
const NOT_TRUSTED: &str = "Workspace not trusted";

/// Why a session couldn't be launched, for its person.
fn not_launched(ran: &str, code: i32, said: &str) -> String {
    if said.contains("reach the background service") {
        // Its own words are for whoever looks into it there: on the agent's page they would bury what to do.
        eprintln!("githost-runner: {ran} exited {code}: {said}");
        return HUNG.into();
    }
    format!("{ran} exited {code}: {said}")
}

fn last_lines(a: &str, b: &str) -> String {
    let s = if a.trim().is_empty() { b } else { a };
    let lines: Vec<&str> = s.trim().lines().collect();
    lines[lines.len().saturating_sub(3)..].join(" / ")
}

// How a turn ended, read from Claude Code's conversation file and said in githost's causes
// (crate::cause): what's Claude Code's stays here, at githostd's edge.

/// The end of a conversation file, its last record first.
pub(crate) fn last_records(conversation: &Path) -> Vec<serde_json::Value> {
    records_within(conversation, 256 << 10)
}

/// The latest time any record near the end of a conversation says it was written, in seconds since the epoch.
pub(crate) fn last_time(conversation: &Path) -> Option<i64> {
    last_records(conversation)
        .iter()
        .filter_map(|v| crate::util::parse_time(v["timestamp"].as_str()?))
        .max()
}

/// The latest time near the end of a conversation that either side said something, in seconds since the epoch.
pub(crate) fn last_spoken(conversation: &Path) -> Option<i64> {
    last_records(conversation)
        .iter()
        .filter(|v| is_said(v))
        .filter_map(|v| crate::util::parse_time(v["timestamp"].as_str()?))
        .max()
}

/// The records in the last `bytes` of a conversation, newest first.
fn records_within(conversation: &Path, bytes: u64) -> Vec<serde_json::Value> {
    use std::io::{Seek, SeekFrom};
    let mut b = Vec::new();
    let read = || -> std::io::Result<Vec<u8>> {
        let mut f = std::fs::File::open(conversation)?;
        let len = f.metadata()?.len();
        f.seek(SeekFrom::Start(len.saturating_sub(bytes)))?;
        f.read_to_end(&mut b)?;
        Ok(b)
    };
    String::from_utf8_lossy(&read().unwrap_or_default())
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// A record of something said, by either side, rather than one of Claude Code's own.
pub(crate) fn is_said(v: &serde_json::Value) -> bool {
    matches!(v["type"].as_str(), Some("assistant" | "user"))
}

/// How far a session got on what it was launched with, as its conversation shows it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Begun {
    /// Nothing of it is there.
    No,
    /// It's there, and nothing has been asked of the model.
    Told,
    /// The model has been asked, or has answered.
    Asked,
}

/// How far the conversation got since `at`. A request left last by a turn that was cut off is that
/// turn's: its own time says so, or, where it has none, what comes before it in the file. githost's plugin
/// answering in the model's place counts as asked, though runner.rs `answered_since` passes over it: a session
/// that can't reach githost isn't stuck, and starting it again and again wouldn't help.
pub(crate) fn begun_since(conversation: &Path, at: i64) -> Begun {
    // Enough to reach past one request's own records, which can hold all it sent.
    let most = 4 << 20;
    let mut begun = Begun::No;
    let mut asked = false;
    for v in records_within(conversation, most) {
        let time = v["timestamp"].as_str().and_then(crate::util::parse_time);
        if time.is_some_and(|t| t < at) {
            return begun;
        }
        if asked && time.is_some() {
            return Begun::Asked;
        }
        match v["type"].as_str() {
            Some("assistant") => return Begun::Asked,
            Some("api-request") if time.is_some() => return Begun::Asked,
            Some("api-request") => asked = true,
            // A tool's result is the turn going on, though what asked for it is further back.
            Some("user") if v["message"]["content"][0]["type"] == "tool_result" => {
                return Begun::Asked;
            }
            Some("user") => begun = Begun::Told,
            _ => {}
        }
    }
    // Nothing older was found. With more of the file unread, it can't be told, and a session that may
    // be at work isn't cut off.
    let unread = std::fs::metadata(conversation).is_ok_and(|m| m.len() > most);
    if asked || (unread && begun == Begun::No) {
        return Begun::Asked;
    }
    begun
}

/// How long a session asleep on a usage limit that didn't say when it resets waits before githost
/// wakes it to try again.
pub(crate) const LIMIT_WAIT_SECS: i64 = 3600;

/// How githost's plugin answers in the model's place once the agent's budget is spent
/// (plugins/githost/hooks/register.ts, SPENT), and how githost's model gateway begins its refusal
/// (apps/auth/src/claude/claude-ops.ts, SPENT), which Claude Code quotes in an API error: the turn
/// ends with either.
const BUDGET_SPENT: &str = "This agent's budget is spent";

/// How githost's plugin answers in the model's place while Claude Code there has never heard from githost
/// what the agent may spend (plugins/githost/hooks/register.ts, UNKNOWN).
const GITHOST_UNHEARD: &str = "githost hasn't said what this agent may still spend";

/// Whether githost's plugin gave the conversation's last answer itself, because Claude Code there couldn't
/// reach githost: the model was never given what the session was told (githost#1009).
pub(crate) fn kept_from_model(conversation: &Path) -> bool {
    last_records(conversation)
        .into_iter()
        .find(is_said)
        .is_some_and(|last| in_models_place(&last))
}

/// Whether a record is githost's plugin answering so, and not the agent.
pub(crate) fn in_models_place(record: &serde_json::Value) -> bool {
    record["type"] == "assistant"
        && record["message"]["content"][0]["text"]
            .as_str()
            .is_some_and(|t| t.starts_with(GITHOST_UNHEARD))
}

/// The error type githost's model gateway is to answer with once the agent's budget is spent
/// (platform's agent-life plan, piece 3), in place of the sentence.
const BUDGET_EXCEEDED: &str = "budget_exceeded_error";

/// What githost's model gateway answers with when there's no Claude secret the agent may use: the
/// error's type, and how its message begins (the engine's agent-egress.ts).
const NO_KEY: &str = "no_key_error";
const NO_KEY_SAYS: &str = "This agent has no Claude secret it can use";

/// How the conversation's last turn ended, when it ended without an answer.
#[derive(Debug, PartialEq)]
pub(crate) struct TurnEnd {
    /// Why, in githost's causes: `budget`, `limit`, `provider-away`, `credential`,
    /// `no-key`, `no-model` or `turn-refused`.
    pub cause: Cause,
    /// What the harness said, for people (at most 200 characters).
    pub text: String,
    /// When a limit resets (epoch ms).
    pub until: Option<i64>,
    /// When it ended (epoch ms), as the conversation has it: tells one failure from the next.
    pub at: Option<i64>,
}

impl TurnEnd {
    /// Whether what it's sent next may get through (a limit, or the provider away), so a message
    /// wakes it; otherwise it would fail again, and githost doesn't wake it.
    pub fn passing(&self) -> bool {
        matches!(
            self.cause,
            Cause::Limit | Cause::ProviderAway | Cause::BudgetSpent | Cause::NoKey
        )
    }

    /// Whether githost brings the session back by itself once it lifts, at `until` or when its budget
    /// is raised, or its person has to be told to put it right (a secret it can use), which its sleep
    /// does. Only then is it put to sleep before its idle timeout. Asleep on anything
    /// else (the provider away, a rate limit with no time), it would wait for something sent through
    /// githost, which a session with a timeout of 0 may never get.
    pub fn comes_back(&self) -> bool {
        self.until.is_some() || matches!(self.cause, Cause::BudgetSpent | Cause::NoKey)
    }

    /// Whether githost's gateway refused the call, rather than its plugin, which answers in githost's
    /// words alone. The gateway refuses with a little of the budget still left, so githost may not
    /// know that it's spent.
    pub fn refused_at_gateway(&self) -> bool {
        self.cause == Cause::BudgetSpent && !self.text.starts_with(BUDGET_SPENT)
    }
}

/// How the conversation's last turn ended, if not with an answer: Claude Code's process ends as
/// after any turn, so without this the session looks asleep with its work done.
pub(crate) fn turn_end(conversation: &Path) -> Option<TurnEnd> {
    let last = last_records(conversation).into_iter().find(is_said)?;
    let text = last["message"]["content"][0]["text"].as_str();
    let ended = last["timestamp"]
        .as_str()
        .and_then(crate::util::parse_time_ms);
    // Held at its budget: the plugin answers in the model's place, or the gateway refuses.
    // The plugin's answer begins with the words; the gateway's are quoted inside an API error, and
    // looked for only there, since an agent may well write about budgets in an answer of its own.
    let refused = last["isApiErrorMessage"] == json!(true)
        && (last["apiErrorType"] == BUDGET_EXCEEDED
            || text.is_some_and(|t| t.contains(BUDGET_SPENT) || t.contains(BUDGET_EXCEEDED)));
    if last["type"] == "assistant" && (refused || text.is_some_and(|t| t.starts_with(BUDGET_SPENT)))
    {
        return Some(TurnEnd {
            cause: Cause::BudgetSpent,
            text: text.unwrap_or(BUDGET_SPENT).chars().take(200).collect(),
            until: None,
            at: ended,
        });
    }
    if last["isApiErrorMessage"] != json!(true) {
        return None;
    }
    // Before the statuses: the gateway's 400 would read as the model's.
    if last["apiErrorType"] == NO_KEY
        || text.is_some_and(|t| t.contains(NO_KEY_SAYS) || t.contains(NO_KEY))
    {
        return Some(TurnEnd {
            cause: Cause::NoKey,
            text: text.unwrap_or(NO_KEY_SAYS).chars().take(200).collect(),
            until: None,
            at: ended,
        });
    }
    let text: String = text.unwrap_or("an error").chars().take(200).collect();
    // Claude Code says a usage limit several ways (2.1.3xx: `apiError` "usage_limit_reached",
    // `quotaLimits`, "You've hit your weekly limit · resets 2am (UTC)"): any of them is a limit.
    let status = last["apiErrorStatus"].as_u64();
    let usage = last["error"] == json!("rate_limit")
        || last["apiError"] == json!("usage_limit_reached")
        || last["quotaLimits"]["status"] == json!("rejected")
        || text.contains("hit your")
        || text.contains("usage limit")
        || text.contains("limit reached");
    // A limit or the provider away (5xx) passes: Claude Code gave up on it after its own tries, and
    // what comes next may well go through. Anything else the API refused it would refuse again.
    let cause = if usage || status == Some(429) {
        Cause::Limit
    } else if status.is_some_and(|s| s >= 500) {
        Cause::ProviderAway
    } else if matches!(status, Some(401 | 403))
        || last["apiErrorType"] == json!("authentication_error")
        // Its own words, with no status, once a sign-in has expired and couldn't be renewed.
        || text.contains("run /login")
    {
        Cause::Credential
    } else if status == Some(404) {
        // The only thing a turn names that may not be there is its model. The API answers the same
        // for one that doesn't exist and one this account can't use.
        Cause::NoModel
    } else {
        Cause::TurnRefused
    };
    // When the limit resets, as Claude Code noted it: seconds or milliseconds since the epoch, or
    // a time in words. A usage limit that doesn't say waits an hour: asleep with no time, nothing
    // would wake it but a message, and a limit is often hit with nobody about to send one. A rate
    // limit that doesn't say has no time: what it's sent next wakes it.
    let at = |v: &serde_json::Value| {
        v.as_i64()
            .map(|n| if n < 100_000_000_000 { n * 1000 } else { n })
            .or_else(|| {
                v.as_str()
                    .and_then(crate::util::parse_time)
                    .map(|t| t * 1000)
            })
    };
    let until = at(&last["apiErrorParams"]["rate_limit_info"]["resetsAt"])
        .or_else(|| at(&last["quotaLimits"]["resetsAt"]))
        .or_else(|| usage.then(|| (crate::util::now() + LIMIT_WAIT_SECS) * 1000))
        .filter(|_| cause == Cause::Limit);
    Some(TurnEnd {
        cause,
        text,
        until,
        at: ended,
    })
}

/// A command an agent left running in the background when its turn ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LeftRunning {
    /// As it was run.
    pub command: Option<String>,
    /// When it was put in the background, in seconds since the epoch.
    pub since: i64,
}

/// The commands left running in the background since `launched`, as the conversation has them: those Claude Code
/// put there, less those it said had ended and those the agent stopped. One from before `launched` ended with the
/// process that ran it. Read whole, a line at a time: one can have been started long before the last word.
pub(crate) fn left_running(conversation: &Path, launched: i64) -> Vec<LeftRunning> {
    use std::io::BufRead;
    let Ok(file) = std::fs::File::open(conversation) else {
        return Vec::new();
    };
    let mut asked = std::collections::HashMap::<String, String>::new();
    let mut going = Vec::<(String, LeftRunning)>::new();
    for line in std::io::BufReader::new(file).split(b'\n') {
        let Ok(line) = line else { break };
        let line = String::from_utf8_lossy(&line);
        // Most lines are none of these, and some are megabytes.
        if ![
            "\"Bash\"",
            "backgroundTaskId",
            "task-notification",
            "\"TaskStop\"",
        ]
        .iter()
        .any(|w| line.contains(w))
        {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if v["isSidechain"] == json!(true) || !is_said(&v) {
            continue;
        }
        let content = &v["message"]["content"];
        let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
        for b in blocks.iter().filter(|b| b["type"] == "tool_use") {
            let (id, input) = (b["id"].as_str(), &b["input"]);
            if b["name"] == "Bash"
                && let (Some(id), Some(command)) = (id, input["command"].as_str())
            {
                asked.insert(id.into(), command.into());
            }
            if b["name"] == "TaskStop"
                && let Some(task) = input["task_id"].as_str()
            {
                going.retain(|(t, _)| t != task);
            }
        }
        if let Some(task) = v["toolUseResult"]["backgroundTaskId"].as_str() {
            let since = (v["timestamp"].as_str())
                .and_then(crate::util::parse_time)
                .unwrap_or(launched);
            let command = (blocks.iter())
                .find_map(|b| b["tool_use_id"].as_str())
                .and_then(|id| asked.remove(id));
            if since >= launched {
                going.push((task.into(), LeftRunning { command, since }));
            }
        }
        // One without a status says how it's going, not that it ended.
        let said = content
            .as_str()
            .or_else(|| blocks.first().and_then(|b| b["text"].as_str()))
            .unwrap_or_default();
        if v["type"] == "user" && said.contains("<task-notification>") && said.contains("<status>")
        {
            going.retain(|(t, _)| !said.contains(&format!("<task-id>{t}</task-id>")));
        }
    }
    going.into_iter().map(|(_, c)| c).collect()
}

/// Whether the conversation's last turn was under way when its process went: its last record said is
/// a prompt or a tool's result the model hadn't answered, or the model asking for a tool. Read only
/// where nothing ran it to its end, as when the machine stopped under it. One that ended, with an
/// answer or without (`turn_end`), or was interrupted, wasn't; nor was a command a person ran at the
/// terminal. A model cut off in the middle of plain text reads as ended: Claude Code writes no sign
/// of a turn's end on every answer, so only a turn that certainly had more to do counts, and an
/// agent at rest is never woken for one it had finished.
pub(crate) fn mid_turn(conversation: &Path) -> bool {
    let Some(last) = last_records(conversation).into_iter().find(is_said) else {
        return false;
    };
    if last["isApiErrorMessage"] == json!(true) || last["isMeta"] == json!(true) {
        return false;
    }
    let content = &last["message"]["content"];
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
    let text = content
        .as_str()
        .or_else(|| blocks.first().and_then(|b| b["text"].as_str()))
        .unwrap_or_default();
    match last["type"].as_str() {
        Some("user") => !text.starts_with("[Request interrupted"),
        Some("assistant") => {
            last["message"]["stop_reason"] == json!("tool_use")
                || blocks.iter().any(|b| b["type"] == json!("tool_use"))
        }
        _ => false,
    }
}

/// What the conversation's newest answer really ran on.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Ran {
    /// The model that answered, which can differ from the one asked for.
    pub model: String,
    /// The effort sent; None when the request had none, since the model has no effort setting.
    pub effort: Option<String>,
}

/// What the conversation's newest answer ran on, or None when the file doesn't say, which isn't a
/// guess at what was chosen. Only the main conversation's answers count: a subagent's or one of
/// Claude Code's own small calls may use another model. So does only an answer whose request is in
/// the file: a resumed conversation begins with its old answers copied in without theirs, and they
/// say what it ran on before.
/// How Claude Code names the main conversation's requests: at a terminal and under `--bg`, and run
/// headless with `-p` (2.1.353). Its other sources (its own small calls, a subagent's) aren't listed
/// in its docs, so the main ones are named here and anything else is left out.
const MAIN_THREAD: [&str; 2] = ["repl_main_thread", "sdk"];

pub(crate) fn ran(conversation: &Path) -> Option<Ran> {
    let records = last_records(conversation);
    records.iter().enumerate().find_map(|(i, answer)| {
        if answer["type"] != "assistant" || answer["isSidechain"] == json!(true) {
            return None;
        }
        let model = answer["message"]["model"]
            .as_str()
            .filter(|m| !m.is_empty() && *m != "<synthetic>")?;
        let id = answer["requestRef"].as_str()?;
        let request = records[i..].iter().find(|r| {
            r["type"] == "api-request"
                && r["id"] == id
                && r["querySource"]
                    .as_str()
                    .is_some_and(|q| MAIN_THREAD.contains(&q))
        })?;
        Some(Ran {
            model: model.to_string(),
            effort: request["params"]["output_config"]["effort"]
                .as_str()
                .map(String::from),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_ran_is_the_newest_main_answers_whose_request_is_there() {
        let p = std::env::temp_dir().join(format!("githostd-ran-{}.jsonl", std::process::id()));
        let says = |lines: &[serde_json::Value]| {
            let text: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
            std::fs::write(&p, text.join("\n")).unwrap();
            ran(&p)
        };
        let request = |id: &str, source: &str, effort: Option<&str>| {
            let mut r = json!({ "type": "api-request", "id": id, "querySource": source,
                "params": { "model": "claude-opus-5-5" } });
            if let Some(e) = effort {
                r["params"]["output_config"] = json!({ "effort": e });
            }
            r
        };
        let answer = |id: Option<&str>, model: &str| {
            json!({ "type": "assistant", "isSidechain": false, "requestRef": id,
                "requestedModel": "claude-opus-5-5", "message": { "model": model } })
        };
        let on = |model: &str, effort: Option<&str>| {
            Some(Ran {
                model: model.into(),
                effort: effort.map(String::from),
            })
        };
        const MAIN: &str = "repl_main_thread";
        let first = [
            request("a", MAIN, Some("medium")),
            answer(Some("a"), "claude-opus-5-5"),
        ];
        assert_eq!(says(&first), on("claude-opus-5-5", Some("medium")));
        // Run headless with `-p`, every main request is the SDK's.
        assert_eq!(
            says(&[
                request("a", "sdk", Some("high")),
                answer(Some("a"), "claude-opus-5-5"),
            ]),
            on("claude-opus-5-5", Some("high"))
        );
        // One request answered in several lines, one per content block: the newest says.
        assert_eq!(
            says(&[
                request("a", MAIN, Some("low")),
                answer(Some("a"), "claude-sonnet-5-5"),
                answer(Some("a"), "claude-sonnet-5-5"),
            ]),
            on("claude-sonnet-5-5", Some("low"))
        );
        // The model that answered, not the one asked for; and no effort sent is said as none.
        assert_eq!(
            says(&[
                request("a", MAIN, None),
                answer(Some("a"), "claude-haiku-4-5")
            ]),
            on("claude-haiku-4-5", None)
        );
        // A resume's copied answers have no request here, and Claude Code's own words no model.
        assert_eq!(says(&[answer(Some("old"), "claude-sonnet-5-5")]), None);
        assert_eq!(says(&[answer(None, "<synthetic>")]), None);
        // Neither a subagent's answer nor a small call of Claude Code's own hides the last main one.
        let mut side = answer(Some("b"), "claude-haiku-5-5");
        side["isSidechain"] = json!(true);
        let mut lines = first.to_vec();
        lines.extend([
            request("b", MAIN, Some("low")),
            side,
            request("c", "session_summary", Some("low")),
            answer(Some("c"), "claude-haiku-5-5"),
            answer(None, "<synthetic>"),
        ]);
        assert_eq!(says(&lines), on("claude-opus-5-5", Some("medium")));
        assert_eq!(ran(Path::new("/nowhere")), None);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn only_an_agents_session_of_a_container_that_ended_is_forgotten() {
        let d = std::env::temp_dir().join(format!("githostd-left-{}", std::process::id()));
        let sessions = d.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let here = "linux::pid:[2]";
        let write = |pid: &str, session: &str, kind: &str, domain: &str| {
            let at = json!({ "pid": 1, "sessionId": session, "kind": kind, "pidDomain": domain });
            std::fs::write(sessions.join(format!("{pid}.json")), at.to_string()).unwrap();
        };
        write("1", "ours", "bg", "linux::pid:[1]");
        write("2", "ours", "bg", here);
        write("3", "ours", "interactive", "linux::pid:[1]");
        write("4", "another", "bg", "linux::pid:[1]");
        std::fs::write(
            sessions.join("5.json"),
            r#"{"sessionId":"ours","kind":"bg"}"#,
        )
        .unwrap();
        std::fs::write(sessions.join("1.ab.key"), "x").unwrap();
        forget_left_behind(&d, "ours", here);
        let mut left: Vec<String> = std::fs::read_dir(&sessions)
            .unwrap()
            .map(|f| f.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["1.ab.key", "2.json", "3.json", "4.json", "5.json"]);
        forget_left_behind(Path::new("/nowhere"), "ours", here);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_remote_control_link_is_read_from_the_terminal_and_nothing_else_is() {
        let out = "\u{1b}[2m/remote-control is active · open in the Claude app · \
                   https://claude.ai/code/session_01AbC-x_9\u{1b}[0m\n> working";
        assert_eq!(
            remote_link(out).as_deref(),
            Some("https://claude.ai/code/session_01AbC-x_9")
        );
        assert_eq!(remote_link("https://claude.ai/code/"), None);
        assert_eq!(remote_link("see https://claude.ai/settings"), None);
        let long = format!("https://claude.ai/code/{}", "a".repeat(201));
        assert_eq!(remote_link(&long), None);
    }

    #[test]
    fn a_links_end_is_read_where_claude_code_says_it_and_not_from_an_agents_words() {
        let up = "/remote-control is active · https://claude.ai/code/session_01AbC\n";
        let live = Some(RemoteSeen::Live(
            "https://claude.ai/code/session_01AbC".into(),
        ));
        let down = |why| Some(RemoteSeen::Down(why));
        assert_eq!(remote_seen(up), live);
        for (line, why) in [
            (
                "\u{1b}[2m  ⎿ \u{1b}[0mRemote Control disconnected.",
                "disconnected",
            ),
            (
                "/remote-control is no longer active. Run /remote-control to start a new session.",
                "disconnected",
            ),
            (
                "Remote Control stopped — the app running this session is signed out of Claude.",
                "signed-out",
            ),
            (
                "Remote Control stopped — the app running this session is now signed in to a different Claude account",
                "other-account",
            ),
            (
                "Remote Control stopped: the server refused to reconnect this computer.",
                "refused",
            ),
        ] {
            assert_eq!(remote_seen(&format!("{up}{line}\n> ")), down(why), "{line}");
            // Back since.
            assert_eq!(remote_seen(&format!("{line}\n{up}")), live, "{line}");
        }
        assert_eq!(
            remote_seen(&format!(
                "{up}I read that Remote Control disconnected, so I'll look.\n"
            )),
            live
        );
        // Never up, and why; and nothing said of it yet.
        assert_eq!(
            remote_seen("Remote Control did not start: no answer."),
            down("did-not-start")
        );
        assert_eq!(remote_seen("> working"), None);
    }

    /// githostd sends no cause that githost's list doesn't have, and none is left out of its own.
    #[test]
    fn every_link_cause_is_in_githosts_list() {
        let list = include_str!("../../../packages/lib/src/remote-control.ts");
        // Line by line: a checkout on Windows may end its lines with \r\n.
        for c in LINK_CAUSES {
            let line = format!("  \"{c}\",");
            assert!(list.lines().any(|l| l.trim_end() == line), "{c}");
        }
        for (_, c) in SAID {
            assert!(LINK_CAUSES.contains(c), "{c}");
        }
    }

    #[test]
    fn why_a_session_has_no_link_is_said_in_githostds_own_words() {
        assert_eq!(remote_problem("hello\nnothing here"), None);
        assert_eq!(
            remote_problem("x\nEnable Remote Control? (y/n) \n"),
            Some("asked-consent")
        );
        assert_eq!(
            remote_problem(
                "Error: Remote Control did not start, because sessions would skip part or all of the --settings file /a/b"
            ),
            Some("refused-settings")
        );
        assert_eq!(
            remote_problem("[bridge:init] something new and odd"),
            Some("other")
        );
        assert_eq!(
            remote_problem("Remote Control did not start: \"x\" got no answer."),
            Some("did-not-start")
        );
    }

    /// `claude --bg` exits at once, and what it started may hold its output open for as long as
    /// the container lives: a start on githost.ai waited on that for ever, its session "starting".
    #[cfg(unix)]
    #[test]
    fn a_child_that_leaves_its_pipes_held_is_answered_when_it_exits() {
        let began = Instant::now();
        let (code, out, _) = run_as(
            "/bin/sh",
            &[
                "-c".into(),
                "echo backgrounded; (sleep 60 &) ; exit 0".into(),
            ],
            None,
            &[("PATH".into(), "/usr/bin:/bin".into())],
            Duration::from_secs(30),
        )
        .unwrap();
        assert_eq!(code, 0);
        assert_eq!(out.trim(), "backgrounded");
        assert!(
            began.elapsed() < Duration::from_secs(10),
            "waited {:?} on a pipe its grandchild held",
            began.elapsed()
        );
    }

    fn row(status: Option<&str>, state: Option<&str>) -> Row {
        serde_json::from_value(serde_json::json!({ "status": status, "state": state })).unwrap()
    }

    /// As Claude Code 2.1.354 writes them.
    #[test]
    fn knows_the_commands_left_running_in_the_background() {
        let d = crate::util::TestDir::new("left-running");
        let file = d.join("n1.jsonl");
        let at = |min: u32| format!("2026-12-22T10:{min:02}:00.500Z");
        let secs = |min: u32| crate::util::parse_time(&at(min)).unwrap();
        let uses = |min, id: &str, name: &str, input: serde_json::Value| {
            json!({ "type": "assistant", "timestamp": at(min), "message": {
                "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }]
            } })
        };
        let put_back = |min, id: &str, task: &str| {
            json!({ "type": "user", "timestamp": at(min), "message": {
                "content": [{ "type": "tool_result", "tool_use_id": id, "content": "Command running" }]
            }, "toolUseResult": { "stdout": "", "backgroundTaskId": task } })
        };
        let notes = |min, task: &str, more: &str| {
            json!({ "type": "user", "timestamp": at(min), "message": { "content": format!(
                "<task-notification>\n<task-id>{task}</task-id>\n{more}</task-notification>"
            ) } })
        };
        let bash = |command: &str| json!({ "command": command, "run_in_background": true });
        let lines = [
            uses(1, "u1", "Bash", bash("before the launch")),
            put_back(1, "u1", "b1"),
            uses(3, "u2", "Bash", bash("cargo build")),
            put_back(3, "u2", "b2"),
            uses(4, "u3", "Bash", bash("sleep 5")),
            put_back(4, "u3", "b3"),
            uses(5, "u4", "Bash", bash("tsc --watch")),
            put_back(5, "u4", "b4"),
            notes(6, "b3", "<status>completed</status>\n"),
            notes(6, "b2", "<summary>Still going</summary>\n"),
            uses(7, "u5", "TaskStop", json!({ "task_id": "b4" })),
            put_back(8, "gone", "b5"),
        ];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(&file, text + "{\"type\":\"assistant\",\"Bash\"").unwrap();
        let left = |command: Option<&str>, min| LeftRunning {
            command: command.map(Into::into),
            since: secs(min),
        };
        assert_eq!(
            left_running(&file, secs(2)),
            [left(Some("cargo build"), 3), left(None, 8)]
        );
        assert_eq!(left_running(&d.join("none.jsonl"), 0), []);
    }

    #[test]
    fn finds_the_session_it_launched_whichever_id_claude_code_gave_it() {
        let row = |id: &str, sid: &str, cwd: &str, at: i64| Row {
            id: Some(id.into()),
            session_id: Some(sid.into()),
            cwd: cwd.into(),
            started_at: at,
            ..Row::default()
        };
        let found = |rows: &[Row], short: Option<&str>| {
            launched(rows, "ours", short, "/w/ada", 100).and_then(|r| r.session_id.clone())
        };
        let rows = [
            row("a1", "theirs", "/private/w/ada", 200),
            row("b2", "another", "/w/ada", 300),
        ];
        // Its own id, though the folder is named another way there and holds a newer one.
        assert_eq!(found(&rows, Some("a1")).as_deref(), Some("theirs"));
        assert_eq!(found(&rows, None).as_deref(), Some("another"));
        assert_eq!(found(&[row("b2", "old", "/w/ada", 50)], None), None);
        let ours = [rows[1].clone(), row("c3", "ours", "/w/ada", 200)];
        assert_eq!(found(&ours, Some("b2")).as_deref(), Some("ours"));
    }

    /// As Claude Code 2.1.348 writes it after each of these (githost#859).
    #[test]
    fn knows_when_claude_code_says_nothing_was_left_going() {
        let d = crate::util::TestDir::new("left-nothing");
        let file = d.join("state.json");
        let at = "2026-12-22T20:41:55.046Z";
        let wrote = crate::util::parse_time(at).unwrap();
        let says = |going: serde_json::Value| {
            let note =
                json!({ "state": "working", "tempo": "idle", "inFlight": going, "updatedAt": at });
            std::fs::write(&file, note.to_string()).unwrap();
            left_nothing(&file, wrote)
        };
        let count = |tasks: u32, queued: u32, kinds: &[&str]| json!({ "tasks": tasks, "queued": queued, "kinds": kinds, "drainableMonitors": 0 });
        for kind in ["session_cron", "local_bash", "monitor", "local_agent"] {
            assert!(!says(count(1, 0, &[kind])), "{kind}");
        }
        assert!(!says(count(0, 1, &[])), "something queued");
        assert!(!says(json!(null)), "no count");
        assert!(says(count(0, 0, &[])));
        assert!(left_nothing(&file, wrote + NOTED_WITHIN_SECS));
        assert!(
            !left_nothing(&file, wrote + NOTED_WITHIN_SECS + 1),
            "a note from before its last turn"
        );
        std::fs::write(&file, "{\"half").unwrap();
        assert!(!left_nothing(&file, wrote));
        assert!(!left_nothing(&d.join("none.json"), wrote));
    }

    #[test]
    fn sleeps_when_quiet_and_never_in_a_turn() {
        assert!(row(Some("idle"), Some("done")).may_sleep(120, 120, 0, false, false));
        assert!(!row(Some("idle"), Some("done")).may_sleep(119, 120, 0, false, false));
        assert!(row(None, Some("done")).may_sleep(120, 120, 0, false, false));
        assert!(!row(Some("busy"), Some("working")).may_sleep(100_000, 120, 0, true, false));
        assert!(!row(Some("busy"), Some("done")).may_sleep(100_000, 120, 0, true, false));
        // Out of one, with a command left running.
        assert!(!row(Some("busy"), Some("done")).may_sleep(WAITING_SECS - 1, 120, 0, false, false));
        assert!(row(Some("busy"), Some("done")).may_sleep(WAITING_SECS, 120, 0, false, false));
        assert!(!row(None, Some("working")).may_sleep(100_000, 120, 0, false, false));
        // Out of a turn, but read as still working: left for a while, not for good.
        assert!(!row(Some("idle"), Some("working")).may_sleep(
            WAITING_SECS - 1,
            120,
            0,
            false,
            false
        ));
        assert!(row(Some("idle"), Some("working")).may_sleep(WAITING_SECS, 120, 0, false, false));
        // With a question open: as long as it's left for its person, or the idle time where that's longer.
        let asks = row(Some("waiting"), Some("blocked"));
        assert!(!asks.may_sleep(ASKING_SECS - 1, 120, ASKING_SECS, false, false));
        assert!(asks.may_sleep(ASKING_SECS, 120, ASKING_SECS, false, false));
        assert!(!asks.may_sleep(WAITING_SECS, WAITING_SECS + 1, WAITING_SECS, false, false));
        // Read as still working, with nothing going: the reading was wrong. A command left running still counts.
        assert!(row(Some("idle"), Some("working")).may_sleep(120, 120, 0, false, true));
        assert!(!row(Some("idle"), Some("working")).may_sleep(119, 120, 0, false, true));
        assert!(!row(Some("idle"), Some("working")).may_sleep(120, 120, 0, true, true));
        assert!(!row(Some("busy"), Some("working")).may_sleep(120, 120, 0, false, true));
    }

    #[test]
    fn a_question_is_open_while_claude_code_says_it_waits() {
        let row = |s: &str| serde_json::from_str::<Row>(s).unwrap();
        let open =
            row(r#"{"status":"waiting","waitingFor":"permission prompt","state":"blocked"}"#);
        assert_eq!(open.asks(), Some("permission prompt"));
        assert_eq!(row(r#"{"status":"waiting"}"#).asks(), Some("input needed"));
        // A turn that ended on words to somebody is idle.
        assert_eq!(row(r#"{"status":"idle","state":"blocked"}"#).asks(), None);
    }

    #[test]
    fn a_turn_is_under_way_only_while_the_model_or_a_tool_had_more_to_do() {
        let p = std::env::temp_dir().join(format!("githostd-mid-{}.jsonl", std::process::id()));
        let at = |lines: &[&str]| {
            std::fs::write(&p, lines.join("\n")).unwrap();
            mid_turn(&p)
        };
        let prompt = r#"{"type":"user","message":{"content":"go"}}"#;
        let tool = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}],"stop_reason":null}}"#;
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        let answer = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}],"stop_reason":"end_turn"}}"#;
        let plain = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}],"stop_reason":null}}"#;
        let after = r#"{"type":"system","subtype":"turn_duration"}"#;
        let failed = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"API Error: 529"}]},"isApiErrorMessage":true,"apiErrorStatus":529}"#;
        let stopped = r#"{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;
        let command = r#"{"type":"user","isMeta":true,"message":{"content":"<local-command-stdout></local-command-stdout>"}}"#;
        // Told something, a tool running, or its result not yet answered: under way.
        assert!(at(&[prompt]));
        assert!(at(&[prompt, tool]));
        assert!(at(&[prompt, tool, result]));
        // Answered, with or without Claude Code saying the turn ended, and whatever it notes after.
        assert!(!at(&[prompt, tool, result, answer, after]));
        assert!(!at(&[prompt, plain]));
        // Ended without an answer, interrupted, or a person's own command: not under way.
        assert!(!at(&[prompt, failed]));
        assert!(!at(&[prompt, tool, stopped]));
        assert!(!at(&[prompt, answer, command]));
        // No conversation at all.
        assert!(!at(&[]));
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_turn_that_ended_without_an_answer_is_said_in_githosts_causes() {
        let p = std::env::temp_dir().join(format!("githostd-turn-{}.jsonl", std::process::id()));
        let said = r#"{"type":"user","message":{"content":"go"}}"#;
        // As Claude Code 2.1.348 writes it.
        let failed = r#"{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: 400 away"}]},"isApiErrorMessage":true,"apiErrorStatus":400}"#;
        let after = r#"{"type":"system","subtype":"turn_duration"}"#;
        let answered =
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#;
        std::fs::write(&p, [said, failed, after].join("\n")).unwrap();
        let told = |text: &str, cause: Cause| {
            Some(TurnEnd {
                cause,
                text: text.to_string(),
                until: None,
                at: None,
            })
        };
        assert_eq!(
            turn_end(&p),
            told("API Error: 400 away", Cause::TurnRefused)
        );
        assert!(!turn_end(&p).unwrap().passing());
        // A limit, or the provider away, passes; a sign-in refused is the credential's, and a model
        // there isn't is its own.
        for (status, text, cause) in [
            (429, "API Error: 429 rate_limit_error", Cause::Limit),
            (529, "API Error: 529 overloaded_error", Cause::ProviderAway),
            (500, "API Error: 500 api_error", Cause::ProviderAway),
            (
                401,
                "API Error: 401 authentication_error",
                Cause::Credential,
            ),
            (404, "API Error: 404 not_found_error", Cause::NoModel),
            (0, "Login expired · Please run /login", Cause::Credential),
        ] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true,
                "apiErrorStatus": status, "message": {"content": [{"type": "text", "text": text}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            assert_eq!(turn_end(&p), told(text, cause), "{status}");
            assert_eq!(
                turn_end(&p).unwrap().passing(),
                !matches!(cause, Cause::Credential | Cause::NoModel),
                "{status}"
            );
        }
        // A usage limit said only in words waits an hour, not for a message nobody may send.
        for text in [
            "You've hit your limit · resets 3pm (UTC)",
            "You've hit your weekly limit",
            "Claude usage limit reached",
            "5-hour limit reached",
        ] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true,
                "message": {"content": [{"type": "text", "text": text}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            let f = turn_end(&p).unwrap();
            let hour = (crate::util::now() + LIMIT_WAIT_SECS) * 1000;
            assert!(f.cause == Cause::Limit && f.passing(), "{text}");
            assert!(
                f.until
                    .is_some_and(|u| (hour - 5000..=hour + 5000).contains(&u)),
                "{text}: {f:?}"
            );
        }
        // The weekly limit as Claude Code 2.1.3xx wrote it on githost.ai (2026-12-17 00:20Z):
        // asleep until it resets, not failed.
        let weekly = r#"{"type":"assistant","isApiErrorMessage":true,"apiErrorStatus":429,"apiErrorType":"rate_limit_error","error":"rate_limit","apiError":"usage_limit_reached","apiErrorParams":{"rate_limit_info":{"status":"rejected","resetsAt":1797472800,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false},"plan_limit_line":"You've hit your weekly limit · resets 2am (UTC)"},"quotaLimits":{"status":"rejected","resetsAt":1797472800,"rateLimitType":"seven_day"},"message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"You've hit your weekly limit · resets 2am (UTC)"}]},"timestamp":"2026-12-17T00:20:48.395Z"}"#;
        std::fs::write(&p, [said, weekly, after].join("\n")).unwrap();
        assert_eq!(
            turn_end(&p),
            Some(TurnEnd {
                cause: Cause::Limit,
                text: "You've hit your weekly limit · resets 2am (UTC)".into(),
                until: Some(1_797_472_800_000),
                at: Some(1_797_466_848_395),
            })
        );
        // Without its own reset time, quotaLimits' is used.
        let record = json!({"type": "assistant", "isApiErrorMessage": true,
            "apiError": "usage_limit_reached", "quotaLimits": {"status": "rejected", "resetsAt": 1_797_472_800},
            "message": {"content": [{"type": "text", "text": "API Error"}]}});
        std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
        assert_eq!(turn_end(&p).and_then(|f| f.until), Some(1_797_472_800_000));
        // A limit that says when it resets, in seconds or milliseconds.
        for resets in [json!(1_797_400_000), json!(1_797_400_000_000_i64)] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 429,
                "apiErrorParams": {"rate_limit_info": {"resetsAt": resets}},
                "message": {"content": [{"type": "text", "text": "You've hit your limit"}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            assert_eq!(turn_end(&p).and_then(|f| f.until), Some(1_797_400_000_000));
        }
        // A failure for good has no time to wait for.
        let record = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 400,
            "apiErrorParams": {"rate_limit_info": {"resetsAt": 1_797_400_000}},
            "message": {"content": [{"type": "text", "text": "API Error: 400"}]}});
        std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
        assert_eq!(turn_end(&p).and_then(|f| f.until), None);
        std::fs::write(&p, [said, failed, after].join("\n")).unwrap();
        // It went on afterwards.
        std::fs::write(&p, [said, failed, said, answered, after].join("\n")).unwrap();
        assert_eq!(turn_end(&p), None);
        assert_eq!(turn_end(Path::new("/nowhere")), None);
        // Held at its budget: the plugin's answer in the model's place ends the turn.
        let spent = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"This agent's budget is spent, so nothing more was sent to the model."}]}}"#;
        std::fs::write(&p, [said, spent, after].join("\n")).unwrap();
        let budget = |p: &Path| turn_end(p).map(|t| t.cause);
        assert_eq!(budget(&p), Some(Cause::BudgetSpent));
        assert!(!turn_end(&p).unwrap().refused_at_gateway());
        // Or the gateway's refusal, as an API error.
        let refused = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 402,
            "message": {"content": [{"type": "text", "text": "API Error: 402 {\"type\":\"error\",\"error\":{\"type\":\"budget_exceeded_error\"}}"}]}});
        std::fs::write(&p, [said, &refused.to_string(), after].join("\n")).unwrap();
        assert_eq!(budget(&p), Some(Cause::BudgetSpent));
        assert!(turn_end(&p).unwrap().refused_at_gateway());
        std::fs::write(&p, [said, spent, said, answered, after].join("\n")).unwrap();
        assert_eq!(budget(&p), None);
        // No Claude secret it may use: by the gateway's type, or its words alone.
        for text in [
            "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"no_key_error\"}}",
            "API Error: 400 This agent has no Claude secret it can use. ANTHROPIC_API_KEY isn't for this agent.",
        ] {
            let refused = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 400,
                "message": {"content": [{"type": "text", "text": text}]}});
            std::fs::write(&p, [said, &refused.to_string(), after].join("\n")).unwrap();
            assert_eq!(budget(&p), Some(Cause::NoKey), "{text}");
            assert!(turn_end(&p).unwrap().passing());
        }
        // An ordinary answer that quotes both isn't one.
        let quotes = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"It says \"This agent's budget is spent\" and answers budget_exceeded_error."}]}}"#;
        std::fs::write(&p, [said, quotes, after].join("\n")).unwrap();
        assert_eq!(turn_end(&p), None);
        // Asleep before the idle timeout only for what githost wakes it from: not an outage, nor a
        // rate limit that doesn't say when it ends.
        let end = |cause, until| TurnEnd {
            cause,
            text: String::new(),
            until,
            at: None,
        };
        assert!(end(Cause::BudgetSpent, None).comes_back());
        assert!(end(Cause::NoKey, None).comes_back());
        assert!(end(Cause::Limit, Some(1)).comes_back());
        assert!(!end(Cause::Limit, None).comes_back());
        assert!(!end(Cause::ProviderAway, None).comes_back());
        let _ = std::fs::remove_file(&p);
    }
}
