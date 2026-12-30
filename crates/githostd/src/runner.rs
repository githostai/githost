//! The runner: pulls jobs from githost and does them, and reconciles what's running against what
//! githost believes. It holds no program state of its own: `state.json` only remembers which
//! sessions it started (ids, nonce, folder) so a restarted runner picks up where it was.

use crate::api::{Agent, Client, Job, Token};
use crate::cause::{Cause, Report};
use crate::choice::{Choice, Chose, Stands};
use crate::config::Config;
use crate::devcontainer::ImageAsked;
use crate::harness::{Begun, Claude, Launch, Native, RemoteSeen};
use crate::memory::Memory;
use crate::said::{Kept, Rules, RulesNow, Said, Sent, Under};
use crate::socket::Reach;
use crate::util::Real;
use crate::util::{now, now_ms, record, stamp};
use crate::{agent_folders, disk, ended, kept_zip, left_here, subagents, sweep};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, Instant, SystemTime};

pub type Res<T> = Result<T, String>;

/// Words given to Claude Code, and when.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Words {
    pub at: i64,
    pub text: String,
    /// Given a second time, since nothing came of the first.
    #[serde(default)]
    pub again: bool,
}

/// A conversation file (its name without `.jsonl`), and its length.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Stood {
    pub file: String,
    pub len: u64,
}

/// A question Claude Code has open in a session, as githost hears it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Asking {
    /// Claude Code's own word for the kind (`Row::asks`).
    #[serde(rename = "for")]
    pub kind: String,
    /// When it was first seen, in milliseconds.
    pub since: i64,
}

/// How a running session's last turn ended, where Claude refused it: the session is up and does nothing until
/// something begins another turn, and nothing else here says so (githost#915).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct FailedTurn {
    /// Why, in githost's causes (`Cause::name`).
    pub cause: String,
    /// The cause's sentence, as a session asleep for it says it.
    pub why: String,
    /// When it ended, in milliseconds.
    pub at: i64,
}

/// An app an agent left listening when its turn ended, for somebody to look at.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LeftUp {
    pub port: u16,
    pub program: Option<String>,
    /// When the turn ended that first left it there.
    pub since: i64,
}

/// What githost was told a session has listening. Not on Windows, where which programs are a session's isn't known, so
/// nothing is said.
#[cfg(unix)]
#[derive(Default, Clone)]
struct AppsTold {
    /// When it was last looked at, in seconds.
    at: i64,
    /// None until githost has heard, or refused, a first list.
    has: Option<serde_json::Value>,
}

#[cfg(unix)]
/// How long between two looks at what a session has listening while nothing else changes, in seconds: a look asks
/// every process.
const APPS_LOOK_SECS: i64 = 60;

#[cfg(unix)]
/// Whether to look: as a session comes up, whatever it has, since githost may hold what it had before; then
/// between its turns, when an app is there to be looked at.
fn apps_due(told: Option<&AppsTold>, in_turn: bool, now: i64) -> bool {
    told.is_none_or(|t| now - t.at >= APPS_LOOK_SECS && (!in_turn || t.has.is_none()))
}

#[cfg(unix)]
/// What githost has once a list was sent. Where the answer was lost it may hold that list or the one before, so
/// neither counts as told, and the next look sends whatever it finds. One refused for good isn't sent again.
fn apps_heard(
    sent: &Result<(), (bool, String)>,
    report: serde_json::Value,
) -> Option<serde_json::Value> {
    match sent {
        Err((true, _)) => None,
        Ok(()) | Err((false, _)) => Some(report),
    }
}

/// A command an agent left running after its turn that was stopped, having had as long as one may (program#474).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct CommandStopped {
    /// As it was run. None where the conversation doesn't say.
    pub command: Option<String>,
    /// In seconds since the epoch, both.
    pub started: i64,
    pub stopped: i64,
}

/// The apps listening now, the latest turn having ended at `ended`: one that was there before keeps the time it was
/// first left. `now`: each one's port, and its program.
fn left_up(before: &[LeftUp], now: Vec<(u16, Option<String>)>, ended: i64) -> Vec<LeftUp> {
    now.into_iter()
        .map(|(port, program)| {
            before
                .iter()
                .find(|b| b.port == port && b.program == program)
                .cloned()
                .unwrap_or(LeftUp {
                    port,
                    program,
                    since: ended,
                })
        })
        .collect()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Session {
    /// githost's session id.
    pub session: String,
    pub agent: Agent,
    pub native: Native,
    pub nonce: String,
    /// Its `nonce` was made for a launch that other agents here can't read it from (`Runner::apart`).
    #[serde(default)]
    pub apart: bool,
    pub workdir: PathBuf,
    /// `running` or `asleep`.
    pub state: String,
    /// Its machine stopped while it ran (its container ended, or a person's computer stopped in the
    /// middle of its turn), so it may have stopped in the middle of something. Until a wake tells it.
    #[serde(default)]
    pub cut: bool,
    /// Its codespace came back with its disk older than its last work: a conversation kept outside it was
    /// later than the disk's own. Until a wake tells it.
    #[serde(default)]
    pub went_back: bool,
    /// Claude Code died in the middle of its turn with nobody stopping it (githost#240): githost hears
    /// `harness-failed` as it goes to sleep, wakes it to carry on, and the wake says what happened.
    /// Until a wake tells it.
    #[serde(default)]
    pub crashed: bool,
    /// What Claude Code last asked somebody in it, from when the question opened until it's answered. Kept
    /// while it's asleep, where that ended with nobody having answered: until it's woken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asking: Option<Asking>,
    /// Its last turn, where Claude refused it: until another begins, or it sleeps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_turn: Option<FailedTurn>,
    /// The apps its agent left listening, as last looked at before it would sleep. Until it sleeps.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apps: Vec<LeftUp>,
    /// What it had listening when it last stopped (`stop_here`, or its process gone): each stopped with it. One
    /// it starts again after a wake is listed as running, and the next stop writes the list anew, so an app it
    /// chose not to start again is left out from then on (program#474, 1621).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apps_stopped: Vec<sweep::Stopped>,
    /// The commands it left running that were stopped as it last slept, having had as long as one may. Until a
    /// wake tells it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands_stopped: Vec<CommandStopped>,
    /// A turn ended since it was last launched, so a crash now begins a new row of them (githost#240):
    /// the transcript's size when it was launched, and whether a turn has ended past it.
    #[serde(default)]
    pub launched_size: u64,
    /// In a person's codespace, the secrets chosen for it that it isn't given there, as its
    /// conversation was last told.
    #[serde(default)]
    pub secrets_left: Vec<String>,
    #[serde(default)]
    pub turned: bool,
    /// githostd stopped its process itself (asleep when idle, a budget without the plugin, a login
    /// given back, never begun, ended), so its process gone isn't a crash. Until it's launched again.
    #[serde(default)]
    pub stopped_here: bool,
    /// What it left running is being stopped, or was: whatever ends now for it was stopped, and didn't fail. Until it's
    /// launched again.
    #[serde(skip)]
    pub swept: bool,
    /// The clones made behind it that aren't in its folder yet. It may sleep before they are, and an unfinished one
    /// goes with its machine, so a wake makes those that are left (githost#970).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owed: Vec<crate::api::Repo>,
    /// What it was launched with, until it answers: kept awake for it, and told again at its next
    /// wake if it never did.
    #[serde(default)]
    pub unheard: Option<Words>,
    pub started: i64,
    /// When the runner last started or woke it, until the session's MCP asks for its token.
    #[serde(default)]
    pub launched_at: Option<i64>,
    /// When the runner last woke it, 0 if it hasn't.
    #[serde(default)]
    pub woken: i64,
    /// Transcript bytes githost has: of what's sent of the conversation (said.rs), not of its file.
    #[serde(default)]
    pub transcript_offset: u64,
    /// Whether githost wants this session's transcript (`false` from the job: its program said
    /// off). A session adopted after a restart assumes yes; githost refuses an upload it doesn't want.
    #[serde(default = "yes")]
    pub transcripts: bool,
    /// Where in the conversation file githost's transcript for this session begins: 0, or for a
    /// session that resumed a stopped one, the file's length at the resume (what came before is
    /// the earlier session's transcript).
    #[serde(default)]
    pub transcript_base: u64,
    /// Where githost's transcript stood at `transcript_base`: `transcript_offset`, as every upload leaves both at
    /// the end of a line. In a session's record from 0.2.0 or before, which sent the file as it was, it's less,
    /// and what's between them is as many bytes of the file (`sent_to`).
    #[serde(default)]
    pub transcript_at_base: u64,
    /// The lines that say where something of its conversation stayed here: the last githost has, and any on
    /// their way to it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub transcript_kept: Vec<Kept>,
    /// The conversation `transcript_base` is a place in, once anything was sent from it.
    #[serde(default)]
    pub transcript_file: String,
    /// What its conversation was when githostd started, until githost has said its copy goes no further
    /// (`in_step`): a machine back on an older save has less of it than githost.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stood: Option<Stood>,
    /// A line of githostd's own that goes to githost before what's new: where its machine went back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_note: Option<String>,
    /// The size of each subagent's file when githost was last sent what it did, by the call that started it
    /// (subagents.rs), or when githost said it won't take it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub subagents: BTreeMap<String, u64>,
    /// The githost session whose settings files the conversation was launched with, when it isn't
    /// this one: a resume after a stop reuses the old launch's `--settings` and `--mcp-config`
    /// paths, so this session's credentials are written there.
    #[serde(default)]
    pub files_of: Option<String>,
    /// It was launched with githost's plugin, so its budget holds. What a resume brings back is what
    /// the session was launched with, so a `plugin_dir` set since doesn't reach it. False when the
    /// runner can't tell (a session taken back from githost).
    #[serde(default)]
    pub plugin: bool,
    /// How many launches in a row came up without its MCP server asking for its token in time. Once
    /// may be a slow computer, so it's launched again; twice, it's put to sleep, and its person is told
    /// (`Cause::NoGithost`). A wake counts anew.
    #[serde(default)]
    pub missed: u32,
    /// Its Remote Control link, as its terminal last showed it: githost shows it to the owner.
    /// Worked out again at each launch (a respawn keeps it, a resume makes a new one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_control_url: Option<String>,
    /// Whether that link is live, since when and why not, as its terminal last said (harness.rs
    /// `remote_seen`): reported beside the session while it runs. None until the terminal says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_control_link: Option<RemoteLink>,
    /// What its newest answer really ran on, read as each turn ends (harness.rs `ran`) and reported
    /// beside the session. None until a turn says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ran: Option<crate::harness::Ran>,
    /// The clone it began in, of the one repository its start was for: it goes on there while that's here (`cwd`),
    /// whatever its agent is given since, and in the agent's folder without it (githost#942).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub begins_in: Option<PathBuf>,
    /// What isn't used of its repository's Claude Code settings, and why, where it didn't begin in the clone: for its
    /// agent's page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_in_clone: Option<NotInClone>,
    /// The rules of its repository that hold though it didn't begin in the clone (githost#1034).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<crate::repo_settings::Rules>,
    /// Its repository's settings as they are on the default branch, whatever its clone has (githost#1080).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newest: Option<crate::repo_settings::Newest>,
    /// Its start is waiting for that clone's newest files.
    #[serde(skip)]
    pub getting: bool,
    /// That clone was made by this start, so it's as new as can be.
    #[serde(skip)]
    pub just_cloned: bool,
    /// What its role's program gives it (kit.rs), kept for every launch of the session.
    #[serde(default)]
    pub kit: crate::kit::Kit,
    /// The idle timeout githost set on its latest start, fresh, resume or wake, in minutes: 0 for
    /// never, None for the configured default. The session's own, so another agent's job on this
    /// machine doesn't change it, and kept, so a restart of githostd doesn't either.
    #[serde(default)]
    pub idle_timeout_minutes: Option<u64>,
    /// When its last wake or resume began (0: never). A hold its conversation ended on before then
    /// has lifted: a wake with nothing to say takes no turn, and leaves the old ending last.
    #[serde(default)]
    pub turn_from: i64,
}

/// Why only a repository's `ask` and `deny` rules are used on a person's own computer: for them, and for the agent.
const OWN_COMPUTER: (&str, &str) = (
    "on your own computer an agent begins in its own folder",
    "on your person's own computer you begin in your own folder",
);

/// For an agent with several repositories, of what they keep for Claude Code.
const SEVERAL: &str = "\n\nYou have several repositories, so none of their own Claude Code settings (.claude/settings.json \
                       and .mcp.json) are used. Where one keeps `ask` and `deny` rules there, read them once its clone \
                       is there, and keep to them.";

/// Why a session didn't begin in its repository's clone.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct NotInClone {
    /// For its agent's person, in sentences.
    pub said: String,
    /// The same for the agent, until it's launched with it. Its page says nothing before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tell: Option<String>,
}

impl Session {
    /// The folder Claude Code works in: the clone it began in, else the agent's own.
    fn cwd(&self) -> PathBuf {
        self.begins_in
            .as_ref()
            .filter(|c| c.join(".git").exists())
            .unwrap_or(&self.workdir)
            .clone()
    }

    /// Whether it signed in to githost neither time it was launched (`Session::missed`).
    fn without_githost(&self) -> bool {
        self.missed >= 2
    }
}

/// An idle timeout in seconds, None for never: githost's `minutes`, else the configured `default`
/// (0 is never in either).
fn idle_secs(minutes: Option<u64>, default: u64) -> Option<i64> {
    let secs = minutes.map_or(default, |m| m.saturating_mul(60));
    (secs > 0).then(|| i64::try_from(secs).unwrap_or(i64::MAX))
}

/// The machine's idle timeout as GitHub says it, in minutes (0: never), from its sessions': never if
/// any of them is, else the longest, since the machine stays up for each. Rounded up.
fn machine_idle_minutes(sessions: &[Option<u64>], default: u64) -> u64 {
    let default_only = [None];
    let each = if sessions.is_empty() {
        &default_only[..]
    } else {
        sessions
    };
    each.iter()
        .map(|m| idle_secs(*m, default))
        .try_fold(0, |most: i64, s| s.map(|s| most.max(s)))
        .map_or(0, |s| (s as u64).div_ceil(60))
}

/// A Remote Control link's state, as githost reads it (packages/lib/src/remote-control.ts).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct RemoteLink {
    pub live: bool,
    /// When githostd saw it become so (ms).
    pub since: i64,
    /// Why it isn't live, one of harness.rs `LINK_CAUSES`. None while it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

impl RemoteLink {
    /// The link as now seen: `before` itself where nothing changed, so `since` stays.
    fn seen(before: Option<RemoteLink>, seen: &RemoteSeen, at: i64) -> RemoteLink {
        let cause = match seen {
            RemoteSeen::Live(_) => None,
            RemoteSeen::Down(why) => Some((*why).to_string()),
        };
        match before {
            Some(b) if b.live == cause.is_none() && b.cause == cause => b,
            _ => RemoteLink {
                live: cause.is_none(),
                since: at,
                cause,
            },
        }
    }
}

fn yes() -> bool {
    true
}

/// Why each session ends when its computer leaves (`Runner::leave`), as githost shows it.
const LEFT_WHY: &str = "ended: its computer left githost";

/// What `Runner::leave` did with the sessions this computer held.
pub struct Leaving {
    /// Each session ended or stopped here: its agent, and what `end` answered (what was kept where).
    pub ended: Vec<(String, serde_json::Value)>,
    /// What isn't saved, a sentence each that says where it is. Empty when everything is.
    pub unsaved: Vec<String>,
    /// What no end saves and only this computer has, a line each that says where: files in no
    /// repository, and files too large.
    pub only_here: Vec<String>,
    /// Whether githost heard the report that ended them.
    pub told: Res<()>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct EndedFolder {
    pub workdir: PathBuf,
    pub at: i64,
    /// Every repository's work was kept (pushed, or nothing to push), so the folder may be reclaimed.
    pub kept: bool,
    /// The session whose files its conversation was launched with. Claude Code starts it with those
    /// paths however many sessions continue it, so each has to write its own there.
    #[serde(default)]
    pub files_of: Option<String>,
    /// Its last session was launched with githost's plugin (`Session::plugin`).
    #[serde(default)]
    pub plugin: bool,
    /// What its last session was told to run on (`api::Agent`): a resume on another names it.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// Where a retired agent's clones were saved while others here couldn't be (`Runner::save_again`), as answered:
    /// the next try leaves them as they are.
    #[serde(default)]
    pub saved: Vec<Value>,
    /// What each of those clones held then (clone_state.rs), by `repo`. Never sent.
    #[serde(default)]
    pub holds: BTreeMap<String, String>,
    /// What its last try couldn't save, as answered: on its own machine, a retire asked again makes downloads of
    /// this once nothing can be pushed any more (`Runner::save_again`).
    #[serde(default)]
    pub left: Vec<Value>,
    /// The agent was retired: it never comes back to its folder, which its person may delete (`clear`).
    #[serde(default)]
    pub retired: bool,
    /// Its repository's settings as its last session had them (`Session::newest`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newest: Option<crate::repo_settings::Newest>,
    /// The clone its last session began in (`Session::begins_in`), where a resume goes on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub begins_in: Option<PathBuf>,
    /// Its codespace's disk went back since its last session was told so (`Session::went_back`): that one ended with
    /// nobody waking it, so a session that goes on with its conversation is told instead (githost#1189).
    #[serde(default)]
    pub went_back: bool,
}

impl EndedFolder {
    /// `saved`, each with what its clone held: as agent_folders.rs reads them.
    fn saves(&self) -> Vec<Value> {
        let mut saves = self.saved.clone();
        for s in &mut saves {
            s["holds"] = json!(s["repo"].as_str().and_then(|r| self.holds.get(r)));
        }
        saves
    }
}

/// [`ended::Kept::stays_named`], of one as it's answered.
fn stays_named(k: &Value) -> bool {
    let mut notes = k["notes"].as_array().into_iter().flatten();
    k["result"] == "kept"
        || (k["result"] == "nothing" && notes.any(|n| n.as_str().is_some_and(ended::says_left_out)))
}

/// Those of `waits`, clones saved but for a file another try may read, that this try, which answered `now`, never got
/// to: githost gave it no token, or the clone wasn't back. What was said of each still stands, its branch too.
fn not_looked_at(waits: Vec<Value>, now: &[Value]) -> impl Iterator<Item = Value> {
    // One that was looked at says where it's pushed; what's said of a whole folder doesn't.
    waits.into_iter().filter(|w| {
        !now.iter()
            .any(|k| k["repo"] == w["repo"] && !k["url"].is_null())
    })
}

/// Why a clone's work isn't all saved, where `files` were too large for it: the first few by name.
fn too_large(files: &[PathBuf]) -> String {
    let named: Vec<String> = files
        .iter()
        .take(ended::NAMED)
        .map(|f| f.to_string_lossy().into_owned())
        .collect();
    let more = files.len() - named.len();
    format!(
        "{} file{} in it {} too large to save with the rest: {}{}",
        files.len(),
        if files.len() == 1 { "" } else { "s" },
        if files.len() == 1 { "was" } else { "were" },
        named.join(", "),
        if more == 0 {
            String::new()
        } else {
            format!(" and {more} more")
        }
    )
}

/// What each clone just saved held, by `repo`.
fn holds_of(kept: &[ended::Kept]) -> impl Iterator<Item = (String, String)> {
    let saved = kept.iter().filter(|k| k.result == "kept" && k.is_done());
    saved.filter_map(|k| Some((k.repo.clone(), k.holds.clone()?)))
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct State {
    /// By githost session id.
    pub sessions: BTreeMap<String, Session>,
    /// Folders of agents with no session here, by login.
    #[serde(default)]
    pub ended: BTreeMap<String, EndedFolder>,
    /// The time of each agent's last `ended/<login>/<time>` branch, so the next is later: two
    /// sessions of one agent ending within a second would otherwise name one branch, and the
    /// second push would be refused, its work not kept.
    #[serde(default)]
    pub ended_at: BTreeMap<String, i64>,
    /// A copy Claude Code went on in at a wake (harness.rs `wake`), by its conversation id, with the
    /// conversation it copied. Until the copy takes a turn it writes no file of its own, and that
    /// conversation is still the other one.
    #[serde(default)]
    pub copied_from: BTreeMap<String, String>,
    /// Answers to jobs that githost hasn't said it heard, by job id (`give_answer`): kept here, so
    /// a restart still gives them.
    #[serde(default)]
    pub owed: BTreeMap<String, serde_json::Value>,
}

/// What became of an answer given to githost (`Runner::say_answer`).
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Given {
    /// githost has it, or has no such job any more.
    Settled,
    /// githost answered that it can't take it now.
    Later,
    /// No word from githost: it may never have heard.
    Unheard,
}

/// Whether githost took this computer off: a 401 to the runner's own call or its socket, or the
/// socket closed as removed (4003, docs/api/runners.md).
fn credential_refused(error: &str) -> bool {
    error.contains("answered 401") || error.contains("closed it: 4003")
}

/// What an answer's failure means. One githost refuses for good is settled: said again, it would be
/// refused again.
fn given(error: &str) -> Given {
    if crate::api::Client::refused(error) {
        Given::Settled
    } else if error.contains("githost answered ") {
        Given::Later
    } else {
        Given::Unheard
    }
}

/// The time for an agent's next `ended/<login>/<time>` branch: now, or one second past its last
/// branch's if that's now or later, so no two ends of one agent name the same branch.
fn next_ended_at(last: Option<i64>, now: i64) -> i64 {
    last.map_or(now, |l| now.max(l + 1))
}

/// The credential lookups' view of `st`: nonce → (session, login).
fn creds_of(st: &State) -> HashMap<String, (String, String)> {
    st.sessions
        .values()
        .map(|s| (s.nonce.clone(), (s.session.clone(), s.agent.login.clone())))
        .collect()
}

fn live_of(st: &State) -> Vec<String> {
    st.sessions
        .values()
        .filter(|s| s.state == "running")
        .map(|s| s.session.clone())
        .collect()
}

impl State {
    /// As the runner in `home` last wrote it: empty where none has.
    pub fn saved(home: &Path) -> State {
        std::fs::read(home.join("state.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// For whoever stops the runner: which agents it couldn't stop (`Runner::put_to_sleep`), which go on
    /// without it, and how to end them. None when none do. `home` is the runner's.
    pub fn still_running(&self, home: &Path) -> Option<String> {
        let mut who: Vec<&str> = self
            .sessions
            .values()
            .filter(|s| s.state == "running")
            .map(|s| s.agent.login.as_str())
            .collect();
        who.sort_unstable();
        let (last, others) = who.split_last()?;
        let (are, they, them, each) = if others.is_empty() {
            ("1 agent is".to_string(), "It keeps", "it", "it")
        } else {
            (
                format!("{} agents are", who.len()),
                "They keep",
                "them",
                "each",
            )
        };
        let names = if others.is_empty() {
            last.to_string()
        } else {
            format!("{} and {last}", others.join(", "))
        };
        let (run, leave) = (
            crate::config::command(home, ""),
            crate::config::command(home, "leave"),
        );
        Some(format!(
            "{are} still running on this computer: {names}. githost-runner couldn't stop {them}. {they} going, \
             and spending, without githost-runner, and githost can't stop {them} while githost-runner is \
             stopped. To end {them}, run {run} and stop {each} from its page on githost. Or run \
             {leave}, which also takes this computer off githost."
        ))
    }
}

fn running_in(st: &State) -> usize {
    st.sessions
        .values()
        .filter(|s| s.state == "running")
        .count()
}

/// How long a job waits for githost to say what an agent in a person's codespace has of its secrets: past the
/// five minutes or so a busy object keeps the version before a deploy.
const SECRETS_WAIT: Duration = Duration::from_secs(6 * 60);
/// The same where every session here waits on it (the tick).
const SECRETS_WAIT_TICK: Duration = Duration::from_secs(15);

/// `ask`, again while githost doesn't answer or is briefly unable to (a 5xx), until `within` has passed or
/// `live` says no: after a second, then twice as long each time, up to thirty. A refusal is final.
fn ask_again<T>(
    within: Duration,
    live: impl Fn() -> bool,
    mut ask: impl FnMut() -> Res<T>,
) -> Res<T> {
    let end = Instant::now() + within;
    let mut wait = Duration::from_secs(1);
    loop {
        let e = match ask() {
            Ok(v) => return Ok(v),
            Err(e) => e,
        };
        let next = Instant::now() + wait;
        if crate::api::Client::refused(&e) || next > end {
            return Err(e);
        }
        while Instant::now() < next {
            if !live() {
                return Err(e);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

/// Whether a session may take its token to the MCP address its githost names: never in the clear,
/// unless githost itself is spoken to that way (a local one).
/// How long a session's start waits for githost's MCP server to answer (`mcp_answers`), and each
/// ask's own limit.
const MCP_WAIT: Duration = Duration::from_secs(60);
const MCP_ASK: Duration = Duration::from_secs(5);

/// Asks `answers` until it says yes or `within` has passed, waiting half a second after the first
/// no and twice as long after each one after, up to eight seconds. Whether it said yes.
fn wait_until(within: Duration, mut answers: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + within;
    let mut wait = Duration::from_millis(500);
    loop {
        if answers() {
            return true;
        }
        let now = Instant::now();
        if now >= end {
            return false;
        }
        std::thread::sleep(wait.min(end - now));
        wait = (wait * 2).min(Duration::from_secs(8));
    }
}

fn mcp_allowed(host: &str, url: &str) -> Res<()> {
    if url.is_empty() {
        return Err("githost didn't say where it serves MCP (GET /api/runner's mcp_url)".into());
    }
    if url.starts_with("https://") || (url.starts_with("http://") && host.starts_with("http://")) {
        return Ok(());
    }
    Err(format!(
        "githost says it serves MCP at {url}, which isn't https: the session's token isn't sent there"
    ))
}

/// For a session in a container whose disk is nearly full: how full, and what in its folder is
/// biggest, so it frees space before commands start failing. Empty when there's room. keys-lead's
/// disk filled with two copies of a rewritten repository's old history, and every command failed,
/// `df` included, with nothing said before.
fn disk_note(folder: &Path) -> String {
    let (free, total) = (disk::free(folder), disk::total(folder));
    if total == 0 || free == u64::MAX || (free > total / 5 && free > 2 << 30) {
        return String::new();
    }
    let mut big: Vec<(u64, PathBuf)> = std::fs::read_dir(folder)
        .map(|d| {
            d.flatten()
                .map(|e| (disk::size(&e.path()), e.path()))
                .collect()
        })
        .unwrap_or_default();
    big.sort_by_key(|b| std::cmp::Reverse(b.0));
    let list: Vec<String> = big
        .iter()
        .take(5)
        .map(|(n, p)| format!("{} {}", disk::gib(*n), p.display()))
        .collect();
    format!(
        "\n\nYour container's disk is nearly full: {} free of {}. When it fills, every command fails. \
         Free space first: a clone you no longer need can go (push what's unpushed, then delete it and clone \
         afresh if you need it); old history in a clone is kept by its reflog and remote-tracking branches \
         until `git fetch --prune origin && git reflog expire --expire=now --all && git gc --prune=now`. \
         Or ask whoever started you for a bigger size. Biggest in your folder: {}.",
        disk::gib(free),
        disk::gib(total),
        if list.is_empty() {
            "nothing".to_string()
        } else {
            list.join(", ")
        }
    )
}

/// Files and folders `unsaved_note` names, of each kind.
const UNSAVED_NAMED: usize = 10;

/// What no save of the home at `root` could read (memory.rs), said to its agent. Empty when there's none.
fn unsaved_note(root: &Path, unsaved: &BTreeMap<String, crate::memory::Unsaved>) -> String {
    let list = |gone: bool, older: &str| -> String {
        let all: Vec<_> = unsaved.iter().filter(|(_, u)| u.gone == gone).collect();
        let mut said: String = all
            .iter()
            .take(UNSAVED_NAMED)
            .map(|(rel, u)| {
                let at = root.join(crate::memory::path_of(rel)).display().to_string();
                let cut = if at.chars().count() > 300 { "…" } else { "" };
                let at: String = at.chars().take(300).collect();
                format!("\n- {at}{cut}{}", if u.older { older } else { "" })
            })
            .collect();
        if all.len() > UNSAVED_NAMED {
            said += &format!("\n- and {} more", all.len() - UNSAVED_NAMED);
        }
        said
    };
    let mut note = String::new();
    let gone = list(true, " (an older copy of it came back)");
    if !gone.is_empty() {
        note += &format!(
            "\n\ngithost-runner couldn't read these when it last saved your home folder, so they went with the \
             machine you had then:{gone}"
        );
    }
    let here = list(false, " (an older copy of it is saved)");
    if !here.is_empty() {
        note += &format!(
            "\n\ngithost-runner can't read these, so they aren't saved, and they go when this machine sleeps:{here}\n\
             If you need one, make it readable to the user you run as while the machine is up, or write it again, and \
             it's saved with the rest."
        );
    }
    note
}

/// What an agent is told whose own conversation came back as an older copy, its end not read by any save. Not that
/// githost has the rest: its copy is read from the same file, so it stops where the reading did.
const OLDER_CONVERSATION: &str = "The end of this conversation couldn't be read from the disk, so you're in an older \
     copy of it. You may have done more since than you remember. Look at your files, and at what you pushed and \
     posted, before you repeat anything.";

/// What's largest on a disk of githost's that's nearly full, counted once for each mark that repo's disk-ops.ts tells of.
#[derive(Default)]
struct Largest {
    /// How many marks the free space was under when this was counted, or began to be.
    mark: usize,
    counting: bool,
    /// Counted, and githost hasn't been told.
    due: bool,
    folders: Vec<(PathBuf, u64)>,
}

impl Largest {
    /// The free space is under `mark` marks: whether they're to be counted now. One count at a time: a mark passed
    /// meanwhile is counted after it.
    fn falls_under(&mut self, mark: usize) -> bool {
        if self.counting {
            return false;
        }
        if mark == 0 {
            *self = Largest::default();
        }
        let more = mark > self.mark;
        if more {
            self.mark = mark;
            self.counting = true;
        }
        more
    }

    fn counted(&mut self, folders: Vec<(PathBuf, u64)>) {
        (self.counting, self.due, self.folders) = (false, true, folders);
    }
}

/// How many of repo's marks `free` is under: 15%, 5% and 1% of the disk.
fn disk_mark(free: u64, total: u64) -> usize {
    if total == 0 || free == u64::MAX {
        return 0;
    }
    [15, 5, 1]
        .iter()
        .filter(|m| free < total / 100 * **m)
        .count()
}

/// For the first words: bundles an earlier session's end kept in the folder because githost
/// refused its push (ended.rs), each with what it holds. Empty when there are none.
fn kept_note(folder: &Path) -> String {
    let found = ended::bundles(folder);
    if found.is_empty() {
        return String::new();
    }
    let list: Vec<String> = found
        .iter()
        .map(|(n, len)| format!("\n- {n} ({})", disk::human(*len)))
        .collect();
    let keyed: Vec<&str> = found
        .iter()
        .filter(|(n, _)| ended::keyed(folder, n))
        .map(|(n, _)| n.as_str())
        .collect();
    let why = if keyed.is_empty() {
        String::new()
    } else {
        format!(
            " githost refused {} because something in it looks like a key or a secret. Before you push that work, \
             take the value out of the file, and out of any commit of yours that has it: githost refuses it for as \
             long as either does. If it's a real key, tell the person you work for, without the value itself.",
            keyed.join(" and ")
        )
    };
    format!(
        "\n\nAn earlier session ended with work githost wouldn't take as a push, so githost-runner kept it \
         in your folder as git bundles:{}\n`git bundle list-heads <file>` names the branch in each; \
         `git fetch <file> <branch>` in the clone takes it back. Push what you want to keep, then \
         delete the bundle: it's saved with your folder until you do.{why}",
        list.concat()
    )
}

/// How long a job's answer waits for the save before it: past this, it's answered unsaved.
const SAVE_BEFORE_ANSWER: Duration = Duration::from_secs(90);

/// The waits before a clone that didn't come back from the saved memory is tried again.
const RESTORE_AGAIN: [Duration; 4] = [
    Duration::from_secs(2),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];

/// How long a stop or a retire waits for the clones its agent's unpushed work is in. Past the 203 s the
/// largest home measured took, and short of the 20 minutes after which githost takes a job it has
/// offered ten times as never answered (jobs-sql.ts MAX_TRIES).
const ENDING_WAIT: Duration = Duration::from_secs(15 * 60);

/// How long an end waits for githost to take the last of its session: what's left of the conversation, its
/// subagents', and what it spent (githost#858). A deploy of githost takes less. The end's answer waits meanwhile,
/// so the session's token still works and githost shows it stopping; with the wait for its clones it's never more
/// than ENDING_WAIT.
const LAST_WORDS_WAIT: Duration = Duration::from_secs(5 * 60);

/// How an end waits for githost to take the last of its session.
#[derive(Clone, Copy)]
enum Waits {
    /// Where it is: until then, or LAST_WORDS_WAIT from when it's asked.
    Here(Option<Instant>),
    /// Never where it is: what githost can't take yet is left for the next time the end is asked for, until then.
    NextTry(Instant),
}

/// What became of the last of a session (`last_words`).
#[derive(Debug, PartialEq)]
struct LastWords {
    /// What was counted.
    uncounted: serde_json::Value,
    /// What's lost, in words.
    unsent: Vec<&'static str>,
    /// githost couldn't take it all at once.
    waited: bool,
}

/// What became of something sent to githost.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Took {
    /// githost has all of it.
    All,
    /// It won't have the rest, or not at this try, whatever is asked again now.
    NotAll,
    /// githost wasn't there to take it, or couldn't: it may at the next try.
    NotYet,
}

/// Whether what failed with `why` may go when it's sent again: githost wasn't reached, or answered that it
/// couldn't, and not that it won't.
fn may_go_yet(why: &str) -> bool {
    let status = why
        .split_once("githost answered ")
        .and_then(|(_, w)| w.get(..3))
        .and_then(|w| w.parse::<u16>().ok());
    status.is_none_or(|n| n >= 500 || n == 408 || n == 429)
}

/// Beside a clone that couldn't be made, or put back: why.
fn failed_note(dest: &Path) -> PathBuf {
    let mut n = dest.as_os_str().to_owned();
    n.push(".clone-failed");
    PathBuf::from(n)
}

/// How many bytes are under `dir`: a clone's progress.
fn bytes_under(dir: &Path) -> u64 {
    let Ok(list) = std::fs::read_dir(dir) else {
        return 0;
    };
    list.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => bytes_under(&e.path()),
            Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

/// `git clone` with `args`, into `into`, stopped when nothing more has arrived there for `stall`
/// or when `live` turns false. No bound on how long a clone that's moving takes.
fn clone_watched(
    args: &[String],
    env: &[(String, String)],
    into: &Path,
    stall: Duration,
    live: &dyn Fn() -> bool,
) -> Res<()> {
    use std::io::Read;
    let mut child = crate::sys::command("git")
        .args(crate::clones::UNTRUSTED)
        .args(crate::clones::no_hooks())
        .args(args)
        .env_clear()
        .env(crate::clones::PROTOCOLS.0, crate::clones::PROTOCOLS.1)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env(crate::lfs::POINTERS.0, crate::lfs::POINTERS.1)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("git clone: {e}"))?;
    let mut stderr = child.stderr.take();
    let said = std::thread::spawn(move || {
        let mut b = String::new();
        if let Some(e) = stderr.as_mut() {
            let _ = e.read_to_string(&mut b);
        }
        b
    });
    let (mut size, mut moved) = (0u64, Instant::now());
    let mut checked = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {}
            // Its end was read already, and only the sweep that stopped it does that (`sweep::alive`).
            #[cfg(unix)]
            Err(e) if e.raw_os_error() == Some(libc::ECHILD) => return Err(CUT.into()),
            Err(e) => return Err(format!("git clone: {e}")),
        }
        if checked.elapsed() >= Duration::from_secs(5) {
            checked = Instant::now();
            let now = bytes_under(into);
            if now != size {
                (size, moved) = (now, Instant::now());
            }
            let why = if !live() {
                Some("its session ended".to_string())
            } else if moved.elapsed() >= stall {
                Some(format!(
                    "nothing arrived for {} s, so it was stopped (timed out)",
                    stall.as_secs()
                ))
            } else {
                None
            };
            if let Some(why) = why {
                let _ = child.kill();
                let _ = child.wait();
                return Err(why);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let said = said.join().unwrap_or_default();
    if status.success() {
        crate::lfs::ready(into);
        Ok(())
    } else if status.code().is_none() {
        Err(CUT.into())
    } else {
        Err(said.trim().to_string())
    }
}

/// What a clone that was itself stopped by a signal says, as a session's sleep stops all that runs for it.
const CUT: &str = "it was stopped";

/// `clone_watched`, from the start again when it fails in a way that may pass.
fn clone_tried(
    args: &[String],
    env: &[(String, String)],
    into: &Path,
    live: &dyn Fn() -> bool,
) -> Res<()> {
    let mut tried = 0;
    loop {
        tried += 1;
        let _ = std::fs::remove_dir_all(into);
        match clone_watched(args, env, into, CLONE_STALL, live) {
            Err(e) if live() && tried < CLONE_TRIES && clone_may_pass(&e) => {
                std::thread::sleep(CLONE_BACKOFF * tried);
            }
            done => return done,
        }
    }
}

/// Move a finished clone into the agent's folder, whole: a rename, or a copy and delete where
/// githostd's own folder is on another filesystem.
fn move_into_place(from: &Path, to: &Path) -> Res<()> {
    if let Some(up) = to.parent() {
        std::fs::create_dir_all(up).map_err(|e| format!("{}: {e}", up.display()))?;
    }
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    // Copied under a name of its own beside the destination, then renamed, so the folder still
    // appears whole.
    let mut part = to.as_os_str().to_owned();
    part.push(".githost-cloning");
    let part = PathBuf::from(part);
    let _ = std::fs::remove_dir_all(&part);
    let out = crate::sys::command("cp")
        .arg("-a")
        .arg(from)
        .arg(&part)
        .output()
        .map_err(|e| format!("cp: {e}"))?;
    if !out.status.success() {
        let _ = std::fs::remove_dir_all(&part);
        return Err(format!(
            "moving the clone into place: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    std::fs::rename(&part, to).map_err(|e| format!("{}: {e}", to.display()))
}

fn at_capacity(capacity: usize) -> String {
    format!("this runner is at its capacity of {capacity} sessions")
}

/// How long a clone may go without a byte arriving before it's stopped and tried again. Not a bound
/// on the clone: a start doesn't wait on it, and a big clone that's moving takes as long as it
/// takes. A cold githost engine took minutes before its first byte (githost.ai, 2026-12-16), so
/// this is generous.
const CLONE_STALL: Duration = Duration::from_secs(1200);
/// How many times a clone that failed in a way that may pass is tried, and how long it waits
/// before each try again (that times the try).
const CLONE_TRIES: u32 = 5;
const CLONE_BACKOFF: Duration = Duration::from_secs(10);
/// The largest wiki cloned beside an agent's code unasked: a wiki is text, and one past this is mostly files
/// attached to it, which few agents need and every start would bring.
const WIKI_MOST: u64 = 50_000_000;

/// Whether a failed clone may go through if tried again: githost said so, or the connection broke
/// or timed out on the way. Refusals (not found, no access) won't.
fn clone_may_pass(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    !(e.contains("not found")
        || e.contains(" 403")
        || e.contains(" 401")
        || e.contains("authentication"))
        && [
            "try again",
            "early eof",
            "index-pack",
            "rpc failed",
            "timed out",
            "connection",
            " 500",
            " 502",
            " 503",
            " 504",
        ]
        .iter()
        .any(|w| e.contains(w))
}

/// Tries in a row without an answer before a report says so: about half a minute of them.
const UNANSWERED: usize = 6;

/// How long a session whose turn ended on a hold githost brings it back from (`TurnEnd::comes_back`)
/// is left for its last records to land before it's put to sleep for it.
const HELD_SECS: i64 = 5;

/// The plugin's file, in the session's folder, while Claude Code has lost githost's server: 2.1.354 gives up on
/// it for good, and 2.1.355 tries again about two minutes apart, so a wake is quicker (`GITHOST_CUT_OFF`). Kept over a sleep: the plugin reads its own `goal_unasked` as the session wakes.
const CUT_OFF_NOTE: &str = "cut-off.json";
#[derive(serde::Deserialize)]
struct CutOffNote {
    /// When Claude Code lost it (ms); null while it's connected.
    since: Option<i64>,
    /// Its last turn ended while githost couldn't be asked about its goal, and it hasn't been since.
    #[serde(default)]
    goal_unasked: bool,
}
/// The longest a session cut off from githost is idle before it's put to sleep: long enough that somebody
/// talking with it isn't likely partway through.
const CUT_OFF_QUIET_SECS: i64 = 30;
/// The longest a finished agent keeps its place while another waits for one: a message wakes it in seconds
/// (program#489).
const ROOM_QUIET_SECS: i64 = 30;
/// How long after an agent gives up its place githost may still answer as it was before.
const ROOM_SETTLES: Duration = Duration::from_secs(10);
/// Whether an agent waits for a place here, every one being taken, as githost last said.
#[derive(Default)]
struct Room {
    wanted: bool,
    /// When an agent here last gave its place up for it.
    made: Option<Instant>,
}
impl Room {
    /// githost's answer to what was asked at `asked`. One that may be from before a place was given up says
    /// nothing of now, and would cost a second agent its place.
    fn hear(&mut self, wanted: bool, asked: Instant) {
        if self.made.is_none_or(|at| asked >= at + ROOM_SETTLES) {
            self.wanted = wanted;
        }
    }
    fn make(&mut self) {
        *self = Room {
            wanted: false,
            made: Some(Instant::now()),
        };
    }
}

/// How often a long turn's transcript goes up while it grows and someone is watching it: the run
/// page's live view.
const LIVE_TAIL_SECS: i64 = 30;

const UNSAVED: &str = "saving the agent's memory failed";

/// The file in githostd's folder with what no save could read (`unsaved_note`), which a session's next tool call takes to
/// its agent (`helper::left_word`): the agent can do something about it only while its machine is up.
const UNSAVED_WORD: &str = "unsaved-word";

/// The same for a clone that came back once its agent was at work (`leave_clone_word`).
pub const CLONE_WORD: &str = "clone-word";

/// The file in a session's folder where its plugin notes what githost hasn't counted (`settle_uncounted`).
const UNCOUNTED: &str = "uncounted.json";

/// The file in a session's folder where its plugin says whether a data rule applies to it (`rules`).
const DATA_RULES: &str = "data-rules.json";

/// How long what was said waits for Claude Code to say whether a data rule covers it, before the session's page
/// says that it stays here. A little longer than the plugin takes a first answer for all its launch said (`RulesSaid`).
const RULES_WAIT: Duration = Duration::from_secs(65);

/// How long a container's last save is tried for. githost ends a container that won't go about this
/// long after it has no work (apps/engine container-life.ts).
const LAST_SAVE: Duration = Duration::from_secs(8 * 60);

/// How long an ended session's pushes to `ended/` are tried again while githost says to wait. What
/// still isn't pushed is then kept in the agent's folder, and it's inside [`LAST_SAVE`], so a
/// container has time left to save that folder.
const ENDED_PUSHES: Duration = Duration::from_secs(5 * 60);

/// A keep's answer for one clone: `kept` with the ref and commit, `nothing` unpushed, `unkept` for work
/// githost can't take (it refused the keep's token at the clone's refs, or the remote isn't on githost),
/// which nothing will change, or `failed` for a save githost would have taken. `repository` is
/// `owner/name` wherever the remote is on this githost; an `unkept` clone off it says its `url`.
fn keep_answer(host: &str, own: Option<&str>, repo: &Path, k: &ended::Kept) -> serde_json::Value {
    let mut v = json!({ "path": repo.display().to_string() });
    let repository = k
        .url
        .as_deref()
        .and_then(|u| crate::last_zips::on_githost(host, u));
    if let Some(r) = &repository {
        v["repository"] = json!(r);
        // A clone of the codespace's own repository: what its owners are told of, and only that.
        if own.is_some_and(|o| o.eq_ignore_ascii_case(r)) {
            v["own"] = json!(true);
        }
    }
    let why = || {
        if k.notes.is_empty() {
            "it wasn't kept".to_string()
        } else {
            k.notes.join("; ")
        }
    };
    // They go with the disk, which their person is told, by name.
    let left_beside = |v: &mut serde_json::Value| {
        if !k.left_out.is_empty() {
            let named: Vec<String> = k
                .left_out
                .iter()
                .take(ended::NAMED)
                .map(|n| n.chars().take(200).collect())
                .collect();
            v["left"] = json!({ "files": k.left_out.len(), "named": named });
        }
    };
    match (k.result, &k.ref_name, &k.sha) {
        // Asked again, it says so of a branch that has all the rest already.
        (_, on, _) if k.again.is_some() => {
            let rest = on
                .as_ref()
                .map(|on| format!("; all the rest is saved on {on}"));
            v["failed"] = json!(why() + &rest.unwrap_or_default());
        }
        ("kept", Some(r), Some(sha)) => {
            v["kept"] = json!({ "ref": format!("refs/heads/{r}"), "sha": sha });
            left_beside(&mut v);
        }
        ("nothing", _, _) => {
            v["nothing"] = json!(true);
            left_beside(&mut v);
        }
        _ if k.elsewhere => {
            v["unkept"] = json!(why());
            if repository.is_none()
                && let Some(u) = &k.remote
            {
                v["url"] = json!(u);
            }
        }
        _ => {
            v["failed"] = json!(why());
            if let Some(because) = k.because {
                v["because"] = json!(because);
            }
        }
    }
    v
}

/// Most clones a keep's answer names (auth's codespace-keep-ops.ts MAX_CLONES).
const KEEP_CLONES: usize = 64;

/// Where a person's codespace clones its repository as it opens, as in Codespaces.
pub fn workspaces() -> PathBuf {
    // A test's own folder, where nobody may write that one.
    std::env::var_os("GITHOSTD_WORKSPACES").map_or_else(|| "/workspaces".into(), PathBuf::from)
}

/// Whether the part of a ref after `refs/heads/ended/` is a name git takes: path parts of letters,
/// digits, `-`, `_` and `.`, none empty or starting with `.`, and none ending in `.lock`.
fn ref_part_ok(rest: &str) -> bool {
    !rest.is_empty()
        && rest.split('/').all(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && !p.ends_with(".lock")
                && !p.contains("..")
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
}

/// How long a keep's answer is tried: githost refuses the credential after 15 minutes, and the
/// answer says what that credential pushed.
const KEEP_ANSWER: Duration = Duration::from_secs(14 * 60);

/// The most jobs in flight at once, each on its own thread.
const MAX_JOBS: usize = 16;

/// The version last switched to (`read_versions`), in the runner's home.
const UPGRADED_TO: &str = "upgraded-to";
/// The last update its person asked for on its page (`Runner::update`), in the runner's home: the version that
/// goes on after it says how it went.
const LAST_UPDATE: &str = "last-update.json";
/// How long after an update that failed another is tried, however often it's asked for.
const UPDATE_AGAIN: Duration = Duration::from_secs(5 * 60);

/// The last update asked for on a computer's page: from which version, and to which or why not.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct LastUpdate {
    /// When it ended, in milliseconds.
    at: i64,
    from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failed: Option<String>,
    /// Nobody pressed anything: its page has it keep itself up to date (`Runner::keep_up`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    by_itself: bool,
}

/// How often a computer asks which version it may update to by itself, and how long after an update that failed it
/// asks again.
const ASK_EVERY: Duration = Duration::from_secs(3600);
const KEEP_UP_AGAIN_MS: i64 = 24 * 3_600_000;

/// When it asks first: at a time of its own within the hour, so computers that start together don't ask together.
fn first_ask() -> Duration {
    let n = u64::from(u16::from_le_bytes(crate::util::rand_bytes::<2>()));
    Duration::from_secs(60 + n % ASK_EVERY.as_secs())
}

/// Whether an update by itself waits, since the last one failed less than a day ago.
fn waits_after(last: Option<&LastUpdate>, now_ms: i64) -> bool {
    last.is_some_and(|l| l.failed.is_some() && (0..KEEP_UP_AGAIN_MS).contains(&(now_ms - l.at)))
}

/// Whether an update asked for now is tried: one at a time, and not soon after one that failed.
#[derive(Default)]
struct Updating {
    now: bool,
    not_before: Option<Instant>,
}

impl Updating {
    fn begin(&mut self, at: Instant) -> bool {
        if self.now || self.not_before.is_some_and(|t| at < t) {
            return false;
        }
        self.now = true;
        true
    }

    fn end(&mut self, failed: bool, at: Instant) {
        self.now = false;
        self.not_before = failed.then(|| at + UPDATE_AGAIN);
    }
}
/// How long a stop gives workflow jobs, cancelled, to end and say so: within the seconds launchd
/// and systemd give githostd before they kill it.
const WORKFLOWS_STOP: Duration = Duration::from_secs(8);

/// The versions a report says, so a computer's page can tell its person when one is out of date:
/// this program's, the one now installed where it was run from (another, after an upgrade, until it
/// switches to it), and Claude Code's. Each is absent when it can't be read.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Versions {
    pub running: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude: Option<String>,
    /// It can update itself when its person asks (update.rs): an install script put it here.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub updates: bool,
}

impl Versions {
    fn running() -> Versions {
        Versions {
            running: crate::util::version().to_string(),
            installed: None,
            claude: None,
            updates: false,
        }
    }
}

/// The version a githost-runner at `exe` says it is (`--version`), if it's one.
fn program_version(exe: &Path) -> Option<String> {
    let out = crate::sys::command(exe)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let said = String::from_utf8_lossy(&out.stdout);
    let mut words = said.split_whitespace();
    (out.status.success() && words.next() == Some("githost-runner"))
        .then(|| words.next().and_then(crate::util::a_version))
        .flatten()
}

/// The most lines with a picture that go in one upload, but the last: each is a request of its own, made in the
/// loop that also reports and sees who's awake.
const PICTURES_AT_ONCE: usize = 8;
/// The most subagents' conversations sent at one look, for the same reason.
const SUBAGENTS_AT_ONCE: usize = 4;
/// How long after githost couldn't take one the next try is.
const SUBAGENTS_AGAIN: Duration = Duration::from_secs(60);

/// Why some of a transcript wasn't sent (`Runner::stopped_short`).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Stopped {
    /// Claude Code's file of the conversation isn't where it's looked for.
    NoFile,
    /// What githost has ends where nothing here does.
    NoPlace,
    /// githost refused it, or wasn't reached.
    NotTaken,
    /// githost didn't take a picture, and the words went without it.
    NoPicture,
    /// githost didn't take what a subagent did.
    NoSubagent,
}

/// Putting back a large clone takes all of a small machine, and an agent whose wake went on beside one took 25 to 40 s to
/// have its message, where others took 7 (githost#995). So what nobody waits for comes once the agent is at work.
#[derive(Default)]
struct Way {
    /// Something waits for a clone, or for everything: that comes at once.
    clones_wanted: Mutex<Vec<PathBuf>>,
    all_wanted: AtomicBool,
    /// A job that launches a session has come.
    launching: AtomicBool,
    /// When this machine first asked githost for a job. Until then nothing here knows what it came up for.
    asked: std::sync::OnceLock<Instant>,
    /// When a session was launched here, first.
    launched: std::sync::OnceLock<Instant>,
    /// The clones small enough to make no way, and for a first turn to wait for.
    quick: std::sync::OnceLock<Vec<PathBuf>>,
    /// Those an agent was told are still coming. It's told when each is there.
    told: Mutex<Vec<PathBuf>>,
}

impl Way {
    fn wants(&self, clone: &Path) -> bool {
        self.clones_wanted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .any(|p| p.starts_with(clone) || clone.starts_with(p))
    }
}

/// The longest a clone makes way, from when it could have come, and from a launch whose agent has no turn to begin.
const MAKES_WAY: Duration = Duration::from_secs(30);
/// The longest it does with no such job, from when the machine first asked for one: it can be up for something else.
const MAKES_WAY_FOR_A_JOB: Duration = Duration::from_secs(2);
const MAKES_WAY_LAUNCHED: Duration = Duration::from_secs(10);
/// Clones of this many bytes together are quick: an agent looks for its clone as soon as it wakes, and one that found
/// none worked around it (githost#1201).
const QUICK: u64 = 64 << 20;
/// The longest a first turn waits for them, since how long they take isn't known.
const QUICK_WITHIN: Duration = Duration::from_secs(10);

pub struct Runner {
    /// Clones the memory's restore left for [`Runner::restore_behind`] that aren't back yet.
    coming: Option<crate::memory::Coming>,
    /// What no save could read, to be told at the next launch with words (`telling_unsaved`).
    unsaved: Option<crate::memory::ToTell>,
    /// Those of them in the file a running agent hears them from (`UNSAVED_WORD`).
    unsaved_word: Mutex<BTreeSet<String>>,
    /// [`Runner::restore_behind`] is at work: a clone not back yet may still come.
    restoring: AtomicBool,
    /// Of those, the ones that won't be back in this container, and why.
    not_back: Mutex<BTreeMap<PathBuf, String>>,
    /// Who [`Runner::restore_behind`] makes way for.
    way: Way,
    pub home: PathBuf,
    pub cfg: Config,
    pub api: Client,
    pub claude: Claude,
    /// This binary, for the helpers the sessions' settings name.
    pub exe: PathBuf,
    state: Mutex<State>,
    /// Each change to `state` is numbered; `saved` is the number state.json was last written
    /// at, so a slower writer never puts an older state over a newer one. The file is written
    /// outside the state lock: a lookup never waits on the disk.
    state_gen: AtomicU64,
    saved: Mutex<u64>,
    /// What a credential lookup reads, by nonce: (session, login). Replaced whole on every change
    /// to `state`, so a lookup takes no lock a job or a write holds.
    creds: RwLock<Arc<HashMap<String, (String, String)>>>,
    /// The sessions running, for the web sign-in door, replaced as `creds` is.
    live: RwLock<Arc<Vec<String>>>,
    /// When a helper last asked for each session's token, since the session was last launched (the wake check reads it).
    helper_at: Mutex<HashMap<String, i64>>,
    /// From when each launched session's time to sign in to githost counts: the launch, and `awake` as it was then,
    /// or when it was last seen not to have asked its model anything since.
    time_to_reach: Mutex<HashMap<String, (i64, i64)>>,
    /// Seconds this has been awake to look at its sessions, and when it last looked. A computer's own sleep isn't
    /// counted, nor is a look that took long: a session had no more time than this had.
    awake: AtomicI64,
    looked_at: AtomicI64,
    tokens: Mutex<HashMap<String, Token>>,
    /// One lock per agent, by login: an agent's jobs, and the reconcile's work on its session,
    /// take turns. Different agents never wait on each other: a slow clone holds only its own.
    agents: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub stopping: AtomicBool,
    /// githost refused this computer's own credential (401): it was removed there.
    removed: AtomicBool,
    /// The versions a report says (`Versions`), and when they were last read.
    versions: Mutex<(Versions, i64)>,
    /// Another version is installed where this program was run from: the loop ends as soon as no job
    /// is in flight, and `main` runs that one in its place (`switch_to`).
    switching: Mutex<Option<PathBuf>>,
    updating: Mutex<Updating>,
    git_http: ureq::Agent,
    last_report: Mutex<i64>,
    /// Held while answers are given, so the loop never asks for a job past one on its way.
    answering: Mutex<()>,
    /// Jobs whose answers are owed, and not to be given until a save has them (`owe`).
    unsaved_answers: Mutex<BTreeSet<String>>,
    /// The last report's body as sent: the next is sent only when it differs (the wiki's What-githost-may-cost,
    /// rule 3), or when a keepalive is due.
    last_sent: Mutex<Option<serde_json::Value>>,
    /// The sessions someone has open, as githost last said (`ReportAnswer::watched`): None until
    /// it says, and then every session counts as watched.
    watched: Mutex<Option<BTreeSet<String>>>,
    /// The machine's state as GitHub's codespaces name it (`Starting`, `Available`,
    /// `ShuttingDown`) and since when. Shutdown and Failed are githost's to see, never said here.
    machine: Mutex<(&'static str, i64)>,
    /// What happened that the person should hear once (a save that failed, a session that fell
    /// asleep on a limit): said in the next report, then gone.
    warnings: Mutex<Vec<String>>,
    /// What stands on this computer while githostd runs (a permission mode it replaced, a folder
    /// Claude Code doesn't trust, a sandbox that can't start), a sentence each: said in every report,
    /// so githost's page for the computer shows it until it no longer holds.
    conditions: Mutex<Vec<String>>,
    /// When the trust condition was last looked at again (s): while it stands, Claude Code's own
    /// file is read again at most every TRUST_RECHECK_SECS, so trusting the folder clears it.
    trust_checked: Mutex<i64>,
    /// How many looks running found the folder not trusted.
    trust_missed: AtomicU32,
    claude_checked: Mutex<i64>,
    /// Sessions asleep here that githost still takes for running (`tell_asleep`).
    untold: Mutex<BTreeSet<String>>,
    /// The helpers' address once bound.
    helper: Mutex<String>,
    /// In a person's own codespace, theirs, with a stand-in for each held back: for what runs as them
    /// (`door_env`), never an agent's session.
    persons_secrets: Vec<(String, String)>,
    /// Each agent's own, as githost gave them at its last launch (`agents_secrets`), none of them a name githostd
    /// sets itself: by its session in a codespace, and on its own machine under no session (`given_as`), where
    /// until the first launch they're those the machine started with (secrets.rs).
    given: Mutex<BTreeMap<String, Vec<(String, String)>>>,
    /// The time zone each agent's sessions keep, as githost said at the last launch (clock.rs): by the same key as
    /// `given`.
    zones: Mutex<BTreeMap<String, String>>,
    /// The one a codespace's person is in, as their last call on the machine door said.
    persons_zone: Mutex<Option<String>>,
    /// Where the machine's own clock and its time zones are: `/`.
    root: PathBuf,
    /// The names of every secret any agent has had here since githostd started. A shell opened in the machine has
    /// them, and a daemon that a `claude` run there started would give them to each session after, so a session
    /// has those it isn't given set to what the machine has for them itself, or else empty (`write_secrets`).
    had: Mutex<BTreeSet<String>>,
    /// The machine door, in a container whose start set its key (machine_door.rs).
    machine_door: Mutex<Option<Arc<crate::machine_door::Door>>>,
    /// A person's visit to the machine (an `open` job): when it was taken, and whose machine.
    visit: Mutex<Option<(Instant, String)>>,
    /// Where a sandboxed session's git asks, on Linux: loopback TCP, reached through the sandbox's
    /// own network proxy, since Linux's sandbox refuses every Unix socket (seccomp can't tell them
    /// apart by path, so `allowUnixSockets` is ignored there). Empty: the Unix socket, as anywhere
    /// else.
    sandbox_helper: Mutex<String>,
    /// Where githost serves MCP, once it has said (`mcp_url`).
    mcp: Mutex<Option<String>>,
    /// Sessions githost has live that can't be resumed here, to report as ended (with why).
    unresumable: Mutex<Vec<serde_json::Value>>,
    /// When the links it knows were last looked at (`look_at_links`).
    links_looked: Mutex<i64>,
    /// Per session: when its transcript was last sent, and the file's size at the last tick.
    transcript_at: Mutex<HashMap<String, (i64, u64)>>,
    /// Per session: its conversation's size when `turn_just_ended` last looked for a turn's end in it.
    ended_looked: Mutex<HashMap<String, u64>>,
    /// The size of a session's conversation when what ran was last read from it (`note_ran`).
    ran_read: Mutex<HashMap<String, u64>>,
    /// Per session: when what it left listening was last looked at (`app_left_up`).
    apps_looked: Mutex<HashMap<String, i64>>,
    /// Since when each session had been quiet as it was last said to be still up (`note_still_up`).
    still_up: Mutex<HashMap<String, i64>>,
    /// Per running session: what githost was told it has listening (`tell_apps`).
    #[cfg(unix)]
    apps_told: Mutex<HashMap<String, AppsTold>>,
    /// Per session: since when it has stayed up only for an app its agent left listening, until its next turn.
    up_since: Mutex<HashMap<String, i64>>,
    /// Per session: how many jobs' clones, histories and large files are being brought (`finish_behind`).
    bringing: Mutex<HashMap<String, usize>>,
    largest: Arc<Mutex<Largest>>,
    /// Per session: when its process was last listed as alive (`coming_up`).
    listed_alive: Mutex<HashMap<String, i64>>,
    /// The clones being made behind sessions.
    cloning: Cloning,
    /// When each session's last launch was seen to have signed in to githost.
    connected: Mutex<HashMap<String, i64>>,
    /// Per sleeping session: the app it stayed up for before that, until it's woken.
    stayed_up: Mutex<HashMap<String, crate::cause::KeptUp>>,
    /// A turn has ended since the last save, in a container.
    save_now: AtomicBool,
    /// Per session: the last look at what its agent hasn't pushed (`say_unpushed`).
    looked: Mutex<HashMap<String, crate::unpushed::Looked>>,
    /// The work here that no remote has, as a codespace at rest found it (`rest`); none while it's up.
    unpushed: Mutex<Option<serde_json::Value>>,
    /// The agents' folders as last looked at (agent_folders.rs), by login, and whether a report is owed them.
    folders: Mutex<(BTreeMap<String, agent_folders::Folder>, bool)>,
    /// Held while they're looked at.
    folders_looking: Mutex<()>,
    /// In a person's codespace, the agents their Stop holds, as githost last said, and its page there.
    held: Mutex<Vec<String>>,
    #[cfg(any(unix, test))]
    page: Mutex<Option<String>>,
    /// Held through a look and its report, so an older look never replaces a newer one.
    looking: Mutex<()>,
    /// Sessions whose transcript githost refused for good (413: a piece over 4 MiB, which the
    /// runner never sends, or its part guard); not sent again.
    transcript_refused: Mutex<std::collections::HashSet<String>>,
    /// The sessions whose transcript stopped short, each with why, as recorded (`stopped_short`).
    transcript_stopped: Mutex<std::collections::HashSet<(String, Stopped)>>,
    /// Subagents' files read and not sent, by session and call, each with its size then: at work again, though
    /// Claude Code says they're done, or staying on a person's computer. Not read again until they grow.
    subagents_at_work: Mutex<HashMap<(String, String), u64>>,
    /// Per session: when githost couldn't take a subagent's conversation, to try again a while later.
    subagents_wait: Mutex<HashMap<String, Instant>>,
    /// Sessions a report's answer asked to end that aren't yet, and since when (`end_until`).
    asked_to_end: Mutex<HashMap<String, Instant>>,
    /// By session, where in its conversation what's next waits for Claude Code to say whether a data rule
    /// covers it (`Said::waits`), and since when.
    rules_waits: Mutex<HashMap<String, (usize, Instant)>>,
    /// In a container, the newest expiry of the owner's Claude login the store has (claude_login.rs):
    /// a pair Claude Code refreshed past it goes back to the store. None: no session here holds it.
    /// The owner's Claude login this container holds for sessions under Remote Control.
    login: Mutex<Login>,
    /// The home of the person the sessions run as, where Claude Code keeps its sign-in.
    person: PathBuf,
    /// In a container: the agent's memory, kept outside it. One save at a time.
    memory: Option<Mutex<Memory>>,
    /// What this machine's calls to its gateway carry.
    runner_token: String,
    /// In a codespace, its agents' conversations as they're kept outside its disk (`conversations`).
    conversations: Option<Mutex<Memory>>,
    /// What a start, resume or wake left to do once its session runs, by session: clones to make
    /// and clones to put back (`finish_behind`).
    behind: Mutex<HashMap<String, Behind>>,
    /// The workflow jobs this computer runs (workflows.rs).
    workflows: crate::workflows::Workflows,
    /// Whether somebody is signed in to Claude here, unless this is an agent's own container.
    sign_in: Mutex<SignIn>,
    /// Claude Code's own sign-in is open at this terminal: githost hears that, and nothing starts until it ends
    /// (`signs_in`).
    signing_in: AtomicBool,
    room: Mutex<Room>,
    /// What `claude_stands_in_the_way` last said against Claude Code here, as the condition it stands as.
    claude_wanting: Mutex<Option<String>>,
    /// When the person's Claude Code settings were last written, as `claude_stands_in_the_way` last asked: written
    /// since, they may say something else.
    settings_asked: Mutex<[Written; 2]>,
    /// How many times running Claude Code couldn't list its sessions (`claude_may_be_gone`).
    claude_unlisted: AtomicU32,
    /// In a codespace, its person's login, once githost has said it since this started.
    persons_login: Mutex<Option<String>>,
    /// In a codespace, its person's credential while it has time left, as githost last gave it.
    persons: Mutex<Option<(String, crate::api::Token)>>,
    /// In a codespace, whether it stands by for its person's agents (choice.rs), kept on its disk; and
    /// whether githost has said so since this started, before which nothing is taken.
    choice: Mutex<Choice>,
    known: AtomicBool,
    /// When its person last chose here, since this started.
    chose_at: Mutex<Option<Instant>>,
    /// One report at a time in a codespace: each may say a choice, whose answer the next goes by.
    saying: Mutex<()>,
    /// It was stopped from its page: the agents at work here are to be put to sleep.
    stopped_elsewhere: AtomicBool,
    /// When this githostd last had githost, as it asked for a job: in seconds, 0 before the first.
    reached_at: AtomicI64,
    /// Its whole disk, saved as soon as its person has signed in.
    pub(crate) disk: crate::disk_save::DiskSave,
    /// The terminals a githost-runner is in front in, as the door names them (`GITHOST_TERMINAL`).
    in_front: Mutex<Vec<String>>,
    /// Who is told what agents do here, besides this process's own output: each githost-runner in front.
    told: Mutex<Vec<std::sync::mpsc::Sender<String>>>,
    /// Whether githost has taken a report from this githostd since it started.
    heard: AtomicBool,
    /// What to do once githost has heard this computer (`when_heard`).
    on_heard: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Set while githost saves this codespace's disk before stopping it (`rest`).
    resting: AtomicBool,
    /// A person's codespace, as it's set up. None anywhere else, or where its record can't be read.
    own: Option<crate::own_codespace::OwnCodespace>,
    /// Its setup is over, or there's none, so agents may start. Always so anywhere else.
    set_up: AtomicBool,
    /// Set by a keep (`keep_codespace`): the codespace was woken only to keep its work, so it takes
    /// no other job, before or after.
    keeping: AtomicBool,
    /// Jobs under way.
    at_work: AtomicUsize,
}

/// A clone a session was told is coming: `url` into `dest` (its `name` in the agent's folder).
#[derive(Clone, Debug)]
struct Coming {
    name: String,
    url: String,
    dest: PathBuf,
}

impl Coming {
    fn repo(&self) -> crate::api::Repo {
        crate::api::Repo {
            url: self.url.clone(),
            dir: Some(self.name.clone()),
        }
    }
}

/// Where clones are being made behind sessions: one at a time for each folder.
#[derive(Default)]
struct Cloning(Mutex<HashSet<PathBuf>>);

impl Cloning {
    /// The folder, for as long as what's returned is kept. Waited for while another clone has it; None once `live`
    /// says there's nothing to wait for.
    fn take(&self, dest: &Path, live: impl Fn() -> bool) -> Option<CloningOne<'_>> {
        while live() {
            let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            if all.insert(dest.to_path_buf()) {
                return Some(CloningOne(self, dest.to_path_buf()));
            }
            drop(all);
            std::thread::sleep(Duration::from_millis(500));
        }
        None
    }
}

struct CloningOne<'a>(&'a Cloning, PathBuf);

impl Drop for CloningOne<'_> {
    fn drop(&mut self) {
        let mut all = self.0.0.lock().unwrap_or_else(PoisonError::into_inner);
        all.remove(&self.1);
    }
}

/// What a session's job leaves to do after Claude Code is launched: a start never waits on a clone.
#[derive(Default, Debug)]
struct Behind {
    clones: Vec<Coming>,
    /// Clones the memory brought back without their objects, to put back (`wake_clones`).
    wake: bool,
    /// A clone that's there has more to come, its files kept in Git LFS or its history (`in_parts`).
    more: bool,
    /// Of its job's repositories, those the memory was still putting back: cloned instead if what
    /// comes back never finished cloning.
    restoring: Vec<Coming>,
    /// Its codespace's devcontainer.json to apply, once the clones are made (`apply_codespace`).
    devcontainer: bool,
}

/// How long a start waits for its repository's newest commits. Past it, the session begins in the agent's folder and the
/// clone is made behind it: githost gives a start 15 minutes, which whole clones of a large repository have used up.
const FILES_WITHIN: Duration = Duration::from_secs(150);
/// How long a start or a wake waits for githost to say what's in one file of its repository.
const RULES_WITHIN: Duration = Duration::from_secs(10);
/// How long it waits for its repository's newest commits, where the clone is there already.
const CATCH_UP_WITHIN: Duration = Duration::from_secs(30);
/// In the `.git` of a clone a session began in with its newest commits alone: where the rest comes from, until it's here.
const HISTORY_TO_COME: &str = "githost-history";
/// What its agent is told meanwhile.
const HISTORY_COMING: &str = "has only its newest commits so far. githost-runner is bringing the rest of its history and its \
     other branches now, in the background, and .git/githost-history is gone once they're here. You can read, change and \
     commit files meanwhile. Wait for the history before you merge, rebase, revert, or go by what git log says. \
     Fetch one branch if you must (git fetch origin <branch>): a plain fetch or pull would download all of it again.";

/// What an agent is told as it wakes on a new machine, of a clone whose history is still on its way back.
const HISTORY_LATER: &str = "Its files and your own branches, commits and stashes are all there. The older history, the other remote \
     branches and the tags are still coming back from your saved folder, in the background, and \
     .git/githost-names-to-come is gone once they're here. You can read, change and commit files meanwhile. Wait for \
     the history before you merge, rebase, revert, or go by what git log says. \
     Fetch one branch if you must (git fetch origin <branch>): a plain fetch or pull would download all of it again.";

/// What its agent is told while its large files are on their way.
const LARGE_COMING: &str = "keeps large files in Git LFS. githost-runner is bringing them now, in the background. Until \
     one is here, what's at its path is a pointer: a few lines of text that name it, and no broken file. \
     .git/githost-large-files is gone once they're all here, and otherwise says which aren't and what to do.";

/// What an agent is told where its repository's file at `path` asks for an image githost doesn't have: that machine
/// is here to be started, in Docker, and how. Nothing of the file runs on githost's own image, which it wasn't written
/// for, so the agent starts it when its work needs it, and pays for it in no other wake.
fn image_missing_note(workspace: &Path, path: &str, asked: &ImageAsked) -> String {
    let (asks, also) = match asked {
        ImageAsked::Image { image } => (format!("runs on the image {image}"), ""),
        ImageAsked::Build => ("is built from a Dockerfile".into(), ""),
        ImageAsked::Compose => (
            "is made of containers from a Compose file".into(),
            " Its other services, such as a database, are started with it, and are known by their names inside.",
        ),
    };
    let which = crate::devcontainer::up_args(workspace, path);
    format!(
        "\n\nThis repository describes the machine it's worked on in {path}: one that {asks}. Nothing starts it \
         for you, and nothing in that file has been run: this machine is githost's own image. Once the repository is cloned, start \
         it here, in Docker, when your work needs it, such as to build or test:\n\
         - devcontainer up {which}\n\
         - devcontainer exec {which} <command> runs a command in it.\n\
         The first time on a machine takes a few minutes, since it installs Docker, gets or builds the image, and runs the \
         file's own commands: run it in the background.{also} The clone's files are the same ones inside and out. Commit \
         and push from here. Inside, git is signed in to githost for the commands in that file alone, where it's as the \
         default branch has it; devcontainer exec --githost-git {which} <command> has it for one of yours. After a long sleep that machine is gone, with whatever its \
         database held: run devcontainer up again.\n\
         Those files can do anything on this machine as they're built and started. So start them from the repository's own \
         branches, and from somebody else's pull request only once you've read what it changes in them."
    )
}

/// How a codespace's setup went, for its agent's page: why its file wasn't applied, what it stopped at on this
/// container (`boot`), and the container's `size` where the file asked for it. None: nothing to say.
fn setup_said(cs: &Codespace, boot: &str, size: Option<&str>) -> Option<serde_json::Value> {
    let mut said = serde_json::Map::new();
    if cs.config.recovery {
        if let Some(why) = cs.config.notes.first() {
            said.insert("skipped".into(), json!(why));
        }
    } else {
        if let Some(size) = size.filter(|s| cs.config.size.as_deref() == Some(s)) {
            said.insert("size".into(), json!(size));
        }
        if let Some(image) = &cs.config.image_missing {
            said.insert("image".into(), json!(image));
        }
    }
    if let Some(failed) = cs.failed.as_ref().filter(|_| cs.boot == boot) {
        said.insert("failed".into(), json!(failed));
    }
    (!said.is_empty()).then(|| said.into())
}

/// An agent's codespace, as githostd keeps it between its jobs: the config from the start that
/// carried it, and how far applying it got. In githostd's own home, never the agent's folder.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Codespace {
    config: crate::devcontainer::Devcontainer,
    /// The goal repository's clone: where its commands run.
    workspace: PathBuf,
    /// The last phase done (devcontainer::Phase's name), none before the first.
    #[serde(default)]
    phase: Option<String>,
    #[serde(default)]
    at: i64,
    /// What stopped it, as its creation log says.
    #[serde(default)]
    failed: Option<String>,
    /// The environment its features added, as written.
    #[serde(default)]
    feature_env: Vec<(String, String)>,
    /// The container start its features were installed in (`container_start`): a new container has none.
    #[serde(default)]
    boot: String,
}

/// The devcontainer.json an agent's machine was given for the clone at `workspace`, as githostd keeps it in `home`.
pub fn devcontainer_kept(
    home: &Path,
    workspace: &Path,
) -> Option<crate::devcontainer::Devcontainer> {
    std::fs::read_dir(home.join("codespaces"))
        .ok()?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_slice::<Codespace>(&std::fs::read(e.path()).ok()?).ok())
        .find(|cs| same_folder(&cs.workspace, workspace))
        .map(|cs| cs.config)
}

/// The same folder on disk, however each is written.
pub(crate) fn same_folder(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// The repository folder a job's repository is cloned into: its `dir`, else its URL's last part.
fn repo_dir(r: &crate::api::Repo) -> String {
    r.dir.clone().unwrap_or_else(|| {
        r.url
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("repo")
            .trim_end_matches(".git")
            .to_string()
    })
}

/// The goal repository's folder among a job's repositories: the one whose URL names the goal's
/// repository, else the first (an `open` from REST create puts the codespace's repository first).
fn goal_dir(job: &Job) -> Option<String> {
    let goal = job
        .goal
        .as_ref()
        .and_then(|g| g["repo"].as_str())
        .map(|r| format!("/{}", r.trim_matches('/')));
    let named = goal.and_then(|g| {
        job.repos.iter().find(|r| {
            let u = r.url.trim_end_matches('/').trim_end_matches(".git");
            u.ends_with(&g)
        })
    });
    named.or(job.repos.first()).map(repo_dir)
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `s` as one word for the system's own shell, which is what runs Claude Code's `headersHelper`: cmd.exe on Windows,
/// where a single quote is a letter like any other and the command would name no program (githost#997). A Windows path
/// holds no double quote, and Git's bash reads a path in double quotes the same way. Hooks and git's helpers run in a
/// Unix shell on every system, so theirs are `quote`'s.
fn system_quote(s: &str) -> String {
    if cfg!(windows) {
        format!("\"{s}\"")
    } else {
        quote(s)
    }
}

/// An agent's folder under the root: its login's parts (`acme/reviewer` → `acme/reviewer`), each
/// checked so a login can't name a path outside the root.
/// The person's home, where Claude Code keeps its sign-in.
fn person_home() -> PathBuf {
    crate::util::person_home()
}

/// The lease on the owner's Claude login this container holds (claude_login.rs).
struct Held {
    /// The newest `expiresAt` the store has from here.
    known: i64,
    /// The seeding the lease is of; the store refuses an older one.
    generation: i64,
    renewed: Instant,
}

/// The owner's Claude login in this container: held, or spent. The store gives it once per
/// container start, so once given back or lost it's spent, and a session that needs it again
/// needs a new container (`needs_new_container`).
#[derive(Default)]
struct Login {
    held: Option<Held>,
    spent: bool,
    /// A session not under Remote Control was launched in this container start: unsandboxed, it
    /// could leave something asking the login door before githostd does, so the login isn't asked
    /// for here (#56) and a launch under Remote Control needs a new
    /// container, as when spent.
    others: bool,
}

/// What githostd keeps of the lease (never the pair) so that, started again in the same container,
/// it goes on renewing the lease it has and doesn't ask for what this container start was given.
/// In githostd's home, so saved with the agent's memory; `boot` keeps a new container from taking
/// it for its own.
#[derive(Serialize, Deserialize, Default, PartialEq, Debug)]
struct LeaseFile {
    boot: String,
    held: bool,
    generation: i64,
    known: i64,
    spent: bool,
    #[serde(default)]
    others: bool,
}

const LEASE_FILE: &str = "claude-login-lease.json";

/// A launch under Remote Control in a container whose login is spent (`Login`).
const SPENT: &str = "this container start already gave back the owner's Claude login, or ran a session \
                     not under Remote Control first, and githost gives the login once per container \
                     start, before anything else asks: the session starts in a new container";

/// This container start: the kernel's boot id and process 1's start time. Containers on one host
/// share a kernel, so its boot id alone can't tell one from the next. Process 1 lives as long as the
/// container does, so githostd started again in the same container reads the same start. Empty where
/// either can't be read (a person's macOS, which runs no container), and then a lease is never adopted.
#[cfg(not(test))]
fn container_start() -> String {
    let read = |p: &str| std::fs::read_to_string(p).unwrap_or_default();
    start_of(
        &read("/proc/sys/kernel/random/boot_id"),
        &read("/proc/1/stat"),
    )
    .unwrap_or_default()
}
/// In tests, one start that every call sees, whatever the OS: the tests are of what githostd does
/// with a start (adopting a lease, keeping a codespace's features), and macOS has no /proc to read.
#[cfg(test)]
fn container_start() -> String {
    "this-container-start".into()
}

/// A container start's name, from the kernel's boot id and process 1's `/proc/1/stat`.
fn start_of(boot: &str, stat: &str) -> Option<String> {
    let boot = boot.trim();
    // `pid (name) state …`: the name may hold spaces and parentheses, so the fields are counted
    // from its last one. The start time, in ticks since the kernel booted, is field 22 (proc(5)).
    let (_, after) = stat.rsplit_once(')')?;
    let ticks: u64 = after.split_whitespace().nth(19)?.parse().ok()?;
    (!boot.is_empty()).then(|| format!("{boot}/{ticks}"))
}

/// The lease as githostd left it in this container start, adopted: still held only if the file
/// is still there for Claude Code (otherwise it's lost, and spent).
fn adopt_login(home: &Path, person: &Path) -> Login {
    let Some(f) = std::fs::read(home.join(LEASE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<LeaseFile>(&b).ok())
        .filter(|f| !f.boot.is_empty() && f.boot == container_start())
    else {
        return Login::default();
    };
    if f.held && crate::claude_login::read(person).is_some() {
        Login {
            held: Some(Held {
                known: f.known,
                generation: f.generation,
                // Renewed at the next tick: how long it went unrenewed isn't known.
                renewed: Instant::now()
                    .checked_sub(LEASE_RENEW)
                    .unwrap_or_else(Instant::now),
            }),
            spent: false,
            others: f.others,
        }
    } else {
        Login {
            held: None,
            spent: f.spent || f.held,
            others: f.others,
        }
    }
}

/// What Windows' own programs need of the environment to start at all (`SystemRoot`: networking and
/// cryptography; `PATHEXT` and `ComSpec`: finding and running commands), where the person's things are
/// (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`), and where Claude Code finds Git Bash, if the person said.
pub const WINDOWS_ENV: &[&str] = &[
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "TEMP",
    "TMP",
    "CLAUDE_CODE_GIT_BASH_PATH",
];

/// What a session's `claude` has of the environment the runner was started in, with what `pass_env`
/// names. The machine door's key is githostd's alone, whatever that names.
pub fn env_kept(pass_env: &[String]) -> Vec<(String, String)> {
    let keys = [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "CLAUDE_CONFIG_DIR",
    ];
    let windows: &[&str] = if cfg!(windows) { WINDOWS_ENV } else { &[] };
    keys.into_iter()
        .chain(windows.iter().copied())
        .chain(pass_env.iter().map(String::as_str))
        .filter(|k| *k != crate::machine_door::KEY_ENV)
        .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v)))
        .collect()
}

/// In a session's `env`, each secret's name an agent has `had` here that isn't set: as the machine itself has it
/// (`base`), or else empty.
fn not_given(env: &mut serde_json::Value, had: &BTreeSet<String>, base: &[(String, String)]) {
    for k in had {
        if env.get(k).is_none() {
            let own = base.iter().find(|(name, _)| name == k);
            env[k] = own.map_or("", |(_, v)| v.as_str()).into();
        }
    }
}

/// The machine image's own ENV, `NAME=value` with a NUL after each, written as it's built (Dockerfile). A
/// person's computer has none.
const IMAGE_ENV: &str = "/opt/githost/image-env";

/// Of what an image's build had in its environment (`said`), what a shell or a session here needs too, such as
/// where its Rust or Java is: not what every shell sets for itself, what githostd or Claude Code is told, what
/// Docker gives each step of a build so that it can be traced, nor anything in `kept`.
fn image_env(said: &str, kept: &[(String, String)], pass_env: &[String]) -> Vec<(String, String)> {
    const ANY_SHELLS: &[&str] = &["HOSTNAME", "PWD", "OLDPWD", "SHLVL", "TERM", "_"];
    said.split('\0')
        .filter_map(|l| l.split_once('='))
        .filter(|(k, _)| crate::secrets::valid(k) && !ANY_SHELLS.contains(k))
        .filter(|(k, _)| *k != "TRACEPARENT" && !k.starts_with("OTEL_"))
        .filter(|(k, _)| *k != "PATH" && crate::devcontainer::may_set(k, pass_env))
        .filter(|(k, _)| !kept.iter().any(|(n, _)| n == k))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// Secrets Claude Code itself would sign in with: never in its process or its settings (under
/// Remote Control they stop it starting; otherwise githost's door signs it in, and a key in its
/// environment stops a background session for an approval nobody gives). The agent's commands get
/// them through `CLAUDE_ENV_FILE`, which Claude Code sources before each Bash command, and the
/// machine door's shell gets them directly.
pub const CLAUDE_SIGN_IN: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
];

/// `export NAME='value'` lines for `vars`, quoted for any POSIX shell.
pub fn exports(vars: &[(String, String)]) -> String {
    vars.iter()
        .map(|(k, v)| format!("export {k}='{}'\n", v.replace('\'', "'\\''")))
        .collect()
}

/// The file an agent's commands read as each runs in a container (`write_sourced`).
const SECRETS_NOW: &str = "secrets-now.sh";

/// A line that runs what `file` has in it as it's run, and is no failure when the file is gone.
fn sourcing(file: &Path) -> String {
    let quoted = file.display().to_string().replace('\'', "'\\''");
    format!("if [ -r '{quoted}' ]; then . '{quoted}'; fi\n")
}

/// Why a job isn't answered (its result's `unanswered`, which only the record sees): this githostd was
/// told to stop while the job waited for a clone. Any answer is the last word to githost, which would
/// take an agent as retired and delete its saved folder in time, its work never pushed. Unanswered, the
/// job goes to the next container, whose githostd still has the session; a stop is done as the
/// container ends, and the folder stays saved.
const LEFT_TO_NEXT: &str = "this githost-runner was stopped before the agent's clones were back from its saved \
                       folder, so the job is left to the next one";

/// The same, of the last of its conversation or what it spent.
const LEFT_UNSENT: &str =
    "githost couldn't take the last of the session yet, so its end is left to the next try";

/// Why githost gives a codespace's person no credential, in words.
fn persons_refusal(why: &str, by: Option<&str>) -> String {
    match (why, by) {
        ("no-access", _) => "you no longer have access to this codespace's repository".into(),
        ("not-allowed", Some(by)) => format!("{by} doesn't allow codespaces on this repository"),
        ("not-allowed", None) => "the repository's owner doesn't allow codespaces on it".into(),
        (other, _) => format!("githost gives no credential here: {other}"),
    }
}

/// How many agents a person's codespace of each size takes at once until its person says otherwise: 1 GiB of
/// memory each (packages/lib's AGENT_SIZE_ROOM, which the form shows, and says what was measured).
fn room_of(size: &str) -> usize {
    match size {
        "standard-2" => 6,
        "standard-3" => 8,
        "standard-4" => 12,
        _ => 4,
    }
}

/// A codespace's number of agents at once: `capacity` in its config.json, its person's to change, read each
/// time as on their computer. The first time, it's put there from the codespace's size, and the disk keeps
/// it. A file they've made without one, or one out of range, leaves it at the size's.
fn codespace_capacity(file: &Path, size: &str) -> usize {
    let room = room_of(size);
    let Ok(raw) = std::fs::read(file) else {
        let _ = std::fs::write(file, format!("{{\n  \"capacity\": {room}\n}}\n"));
        return room;
    };
    serde_json::from_slice::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v["capacity"].as_u64())
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| (1..=64).contains(n))
        .unwrap_or(room)
}

/// Whose folder the door is asked for, where it's one an agent left: named by its login, `owner/name`. A session's id
/// has no slash.
fn left_by(asked: Option<&str>) -> Option<&str> {
    asked.filter(|a| a.contains('/'))
}

/// The runner's machine, as its door opens it.
struct OnDoor(Arc<Runner>);

impl OnDoor {
    /// Look at the folder this agent left again and tell githost, beside whatever asked. Heard of once it's told.
    fn tell_of(&self, login: &str) -> std::sync::mpsc::Receiver<()> {
        let (r, login) = (self.0.clone(), login.to_string());
        let (said, heard) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            r.look_again(&login);
            if let Err(e) = r.report() {
                record(&r.home, json!({ "warning": format!("report: {e}") }));
            }
            let _ = said.send(());
        });
        heard
    }
}

impl crate::machine_door::Machine for OnDoor {
    fn keeps(&self) -> Option<PathBuf> {
        Some(self.0.home.join("unsaved"))
    }
    fn folder(&self, session: Option<&str>) -> Res<PathBuf> {
        self.0.door_folder(session)
    }
    fn env(&self, session: Option<&str>) -> Res<Vec<(String, String)>> {
        self.0.door_env(session)
    }
    fn in_zone(&self, zone: &str) {
        *self.0.persons_zone.lock().unwrap() = Some(zone.to_string());
    }
    fn computer(&self, session: Option<&str>) -> Option<crate::machine_door::Computer> {
        if self.0.cfg.container.is_some() {
            return None;
        }
        let owner = self.0.door_owner(session).ok().flatten();
        Some(crate::machine_door::Computer {
            name: self.0.cfg.name.clone().unwrap_or_default(),
            nonce: owner.map(|s| s.nonce).unwrap_or_default(),
        })
    }
    fn cloning(&self) -> bool {
        self.0.own.as_ref().is_some_and(|o| o.cloning())
    }
    fn history(&self) -> Option<&'static str> {
        self.0.own.as_ref()?.history_said().map(|h| h.name())
    }
    fn sessions_here(&self) -> Vec<(String, String, PathBuf)> {
        self.0
            .of_door_sessions(None, |s| vec![(s.nonce, s.workdir)])
            .into_iter()
            .map(|(login, (nonce, folder))| (login, nonce, folder))
            .collect()
    }
    fn stopped(&self, session: Option<&str>) -> Vec<(String, sweep::Stopped)> {
        self.0.of_door_sessions(session, |s| s.apps_stopped)
    }
    fn commands_stopped(&self, session: Option<&str>) -> Vec<(String, CommandStopped)> {
        self.0.of_door_sessions(session, |s| s.commands_stopped)
    }
    fn before(&self, shell: &str, first: bool) -> Option<Vec<String>> {
        if !self.0.own.as_ref()?.cloning() {
            return None;
        }
        let args = [
            &self.0.exe.display().to_string(),
            "first-shell",
            "--home",
            &self.0.home.display().to_string(),
            "--shell",
            shell,
        ];
        // githost-runner is typed into it: Claude's sign-in needs no repository, so it doesn't wait for one.
        let at_once = first && self.0.opens_on_runner(false);
        Some(
            args.into_iter()
                .chain(at_once.then_some("--at-once"))
                .map(String::from)
                .collect(),
        )
    }
    fn greeting(&self) -> Option<String> {
        // githost-runner says it itself (`first`).
        if self.0.opens_on_runner(false) {
            return None;
        }
        self.0.cfg.codespace().then(|| {
            let says = if self.0.stands_by() {
                READY.into()
            } else {
                GREETING.into()
            };
            // How its setup stands, where there's something to say.
            let about = self
                .0
                .own
                .as_ref()
                .map(|o| o.about(image_missing().as_deref()));
            match about.filter(|a| !a.is_empty()) {
                Some(about) => format!("{about}\n{says}"),
                None => says,
            }
        })
    }
    fn first(&self) -> Option<String> {
        self.0
            .opens_on_runner(true)
            .then(|| "githost-runner".to_string())
    }
    fn ended(&self, id: &str) {
        // The last one a githost-runner is in front in: with nowhere left to show itself, going on would be
        // hard to notice and hard to stop.
        if self.0.front_gone(id) {
            let r = self.0.clone();
            std::thread::spawn(move || r.stand_by(false));
        }
    }
    fn asked(&self, ask: crate::machine_door::OfCodespace) -> Option<Res<serde_json::Value>> {
        use crate::machine_door::OfCodespace;
        let r = &self.0;
        r.cfg.codespace().then(|| {
            match ask {
                OfCodespace::State => {}
                OfCodespace::Rest => r.rest()?,
                OfCodespace::Rise => r.rise(),
                OfCodespace::Unpushed => return Ok(r.unpushed_here()),
            }
            Ok(r.codespace_state())
        })
    }
    fn clear(&self, agent: &str, looked: i64) -> Option<crate::machine_door::Cleared> {
        let r = &self.0;
        r.cfg.codespace().then(|| {
            let cleared = r.clear(agent, looked);
            // The page reads what's here from the last report, so it hears of this before the answer: the folder gone,
            // or what's in it now. An answer never waits on githost for long.
            if matches!(&cleared, Ok(_) | Err((_, "changed" | "no-folder", _))) {
                let _ = self.tell_of(agent).recv_timeout(CLEAR_SAID);
            }
            cleared
        })
    }
    fn closed(&self, session: Option<&str>) {
        let Some(login) = left_by(session) else {
            return;
        };
        let seen = self.0.folders.lock().unwrap().0.get(login).cloned();
        if seen.is_none_or(|f| disk::changed_since(&f.path, f.looked_at)) {
            drop(self.tell_of(login));
        }
    }
    fn agent(&self, session: Option<&str>) -> Res<crate::machine_door::Agent> {
        self.0.door_agent(session)
    }
    fn following(&self, session: Option<&str>) -> Res<crate::machine_door::Following> {
        self.0.door_following(session)
    }
}

/// What a codespace is for, in a person's first terminal there: two lines, neither ahead of the other, and
/// kept to 41 columns for a phone.
const GREETING: &str = "\
claude          work with Claude here
githost-runner  let your agents work here

";

/// The same where agents start already, on its person's sign-in: nothing there needs typing for them.
const READY: &str = "\
Your agents can start here.
claude  work with Claude here yourself

";

/// A person's sign-in to Claude on their computer or in their codespace, as Claude Code last said
/// (`look_at_sign_in`).
#[derive(Default)]
struct SignIn {
    /// None: not known, since it hasn't answered.
    signed_in: Option<bool>,
    /// When Claude Code's files last changed, as they were when it was asked.
    files: [Option<SystemTime>; 2],
    asked: i64,
    /// Claude refused a turn over the sign-in written then. Claude Code goes on saying somebody is signed
    /// in (2.1.348, tried), so it's this that counts, until it writes another.
    refused: Option<SystemTime>,
}

/// How often Claude Code is asked again whether it's signed in when nothing it keeps has changed.
const SIGN_IN_AGAIN_SECS: i64 = 300;

/// In a codespace's runner's home: whether it stands by, and what githost hasn't answered (choice.rs).
const STANDING_BY: &str = "standing-by.json";
/// How long a choice counts as made just now by somebody in front of it, for saying it once more.
const JUST_NOW: Duration = Duration::from_secs(10);

/// How long a codespace going to sleep waits for the jobs under way.
const REST_WAIT: Duration = Duration::from_secs(60);

/// How long a visit to the machine keeps an idle container up after the door was last used.
/// The same window as the engine's life check for a container with a visit open.
const VISIT_IDLE: Duration = Duration::from_secs(10 * 60);

/// How long a launch under Remote Control waits for its link before its job is answered without
/// one (a tick finds it later).
const REMOTE_URL_WAIT: Duration = Duration::from_secs(10);

/// How often the lease is renewed; it lasts five minutes.
const LEASE_RENEW: Duration = Duration::from_secs(60);

/// How long deleting a folder waits for githost to hear of it (`clear`).
const CLEAR_SAID: Duration = Duration::from_secs(10);

/// How soon the lease is asked again while the file's token has expired unrefreshed.
const LEASE_RETRY: Duration = Duration::from_secs(10);

/// The waits between tries to put back a login's last refresh, before its file goes. What lets it go
/// (a session's end, the next launch) waits for them: seconds while the store refuses, and about two
/// minutes if it hangs, at thirty seconds a try. That costs less than its owner signing in again.
const LAST_REFRESH_AGAIN: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
];

/// Why the sessions under Remote Control stopped: the store took the login back.
const LOGIN_LOST: &str = "the owner's Claude login was taken back (Remote Control turned off, the agent \
                          stopped, another container took it, or its lease lapsed), so its session \
                          under Remote Control was put to sleep; its next wake starts in a new container";

/// Why they stopped: the owner forgot the login.
const LOGIN_GONE: &str = "the owner removed their Claude login from githost, so its session under \
                          Remote Control was put to sleep; its next wake starts in a new container";

/// Where githostd keeps the sandboxed sessions' helper address (`sandbox_helper`).
const SANDBOX_HELPER_FILE: &str = "helper-tcp";

/// The files in githost-runner's home that a session, or this computer, is known to githost by.
const KEYS: [&str; 3] = ["sessions/*/settings.json", "state.json", "runner-token"];

/// What the session's sandbox may reach: githost (git over HTTP to it, from any shell), and the
/// runner's helper socket. Claude Code's sandbox refuses every other connection by default, and git
/// to githost fails at connect without this (the first real run). A githost on loopback needs
/// `allowLocalBinding` on macOS, which opens every localhost port to the session: a known edge of
/// running githost on the same machine.
pub fn sandbox_network(host: &str, helper: &str) -> serde_json::Value {
    let mut net = serde_json::Map::new();
    let authority = host
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(host)
        .split('/')
        .next()
        .unwrap_or("");
    let https = host.starts_with("https://");
    let (name, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.is_empty() && !p.contains(']') && p.parse::<u16>().is_ok() => {
            (h.to_string(), p.to_string())
        }
        _ => (
            authority.to_string(),
            if https { "443" } else { "80" }.to_string(),
        ),
    };
    let bare = name
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let loopback = bare == "localhost" || bare == "::1" || bare.starts_with("127.");
    if !name.is_empty() {
        let mut domains = vec![json!(format!("{name}:{port}"))];
        if bare == "localhost" {
            domains.push(json!(format!("127.0.0.1:{port}")));
        }
        net.insert("allowedDomains".into(), json!(domains));
    }
    if loopback || crate::helper::is_tcp(helper) {
        net.insert("allowLocalBinding".into(), json!(true));
    }
    // A helper on loopback is reached through the sandbox's proxy, which runs outside it: named
    // like any host, by its port alone.
    if let Some(a) = helper.strip_prefix("tcp:") {
        let mut domains = net
            .get("allowedDomains")
            .and_then(|d| d.as_array().cloned())
            .unwrap_or_default();
        domains.push(json!(a));
        net.insert("allowedDomains".into(), json!(domains));
    }
    if !crate::helper::is_tcp(helper) {
        net.insert("allowUnixSockets".into(), json!([helper]));
    }
    serde_json::Value::Object(net)
}

/// Claude Code's folder for this person.
pub fn claude_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::util::person_home().join(".claude"))
}

/// When a file of settings was last written. None: there's none.
type Written = Option<std::time::SystemTime>;

/// When the person's own Claude Code settings, and theirs for agents, were last written.
fn settings_written(home: &Path) -> [Written; 2] {
    let at = |p: PathBuf| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    [
        at(claude_dir().join("settings.json")),
        crate::agents_settings::file(home).and_then(at),
    ]
}

/// Whether Claude Code settings, as their file's text, name a model of their own to fall back to.
fn names_fallback(settings: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(settings)
        .is_ok_and(|v| v.get("fallbackModel").is_some())
}

/// The agents' folders, from githostd's state as it was saved. None where it can't be read.
fn agent_folders(state: &[u8]) -> Vec<PathBuf> {
    let st: State = serde_json::from_slice(state).unwrap_or_default();
    let here = st.sessions.into_values().map(|s| s.workdir);
    here.chain(st.ended.into_values().map(|f| f.workdir))
        .collect()
}

pub fn folder_for(root: &Path, login: &str) -> Res<PathBuf> {
    let parts: Vec<&str> = login.split('/').collect();
    if parts.is_empty()
        || parts.len() > 3
        || parts.iter().any(|p| {
            p.is_empty()
                || p.starts_with('.')
                || !p
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        })
    {
        return Err(format!("login {login:?} can't name a folder"));
    }
    Ok(parts.iter().fold(root.to_path_buf(), |p, x| p.join(x)))
}

/// What Claude Code writes in ~/.claude about its running processes. After a kill these say the
/// conversation is open "on another machine or container", and a resume then opens a copy of it,
/// under another id and without its settings, plugin or tools.
const CLAUDE_PROCESSES: [&str; 4] = ["sessions", "daemon", "daemon.lock", "daemon.status.json"];

/// Where a session's clones are made before they're moved into its folder: githostd's, which a session
/// can't write, and a save leaves out. One made in a session's own files was saved half made, and
/// again when it was whole.
fn staging_dir(home: &Path, key: &str) -> PathBuf {
    home.join("clones").join(key)
}

/// What a save of a container's agent leaves out of its home folder, `person`; `home` is githostd's.
fn not_saved(person: &Path, home: &Path) -> Vec<PathBuf> {
    let mut skip = vec![
        // Made again by whoever needs them.
        person.join(".cache"),
        person.join(".npm/_cacache"),
        person.join(".claude/plugins/marketplaces"),
        home.join("tmp"),
        home.join("clones"),
        home.join("githostd.sock"),
        // It says what this machine has.
        home.join(UNSAVED_WORD),
        home.join(CLONE_WORD),
        // A person's own sign-in to Claude, where someone signed in here: theirs, and never
        // githost's to keep. It ends with the container. Under Remote Control it can still be here at the
        // last save, while its last refresh waits to be put back.
        crate::claude_login::file(person),
    ];
    skip.extend(CLAUDE_PROCESSES.map(|p| person.join(".claude").join(p)));
    skip
}

/// In a container, before anything runs: the agent's memory put back (its home folder, which holds
/// githostd's own), and Claude Code's first-run state for an agent that's new.
pub fn remember(home: &Path, cfg: &Config, token: &str) -> Res<Memory> {
    let c = cfg.agents_machine().ok_or("not in an agent's container")?;
    let person = PathBuf::from(std::env::var_os("HOME").ok_or("HOME isn't set")?);
    if !home.starts_with(&person) {
        return Err(format!(
            "githost-runner's home {} has to be in {}, which is what's saved",
            home.display(),
            person.display()
        ));
    }
    let store = crate::memory::Http::new(&format!("{}/disk", c.gateway), token);
    // Clones are kept whole (objects and all): a restore from the saved folder takes a minute or
    // two, where one fetched again from githost waits on githost building a pack for it, which took
    // up to 14 minutes for githost/program (clones.rs). Clones saved without their objects before
    // this are still woken (wake_clones).
    //
    // What a turn needs comes back now, before the job is taken: the conversation, ~/.claude,
    // githostd's record. The clones in the agent's folder, most of a home's bytes, come back after, on
    // a thread of their own (Runner::restore_behind), each folder appearing whole (liveness.md: a cold start's first
    // act within 15 s typically, 60 s at worst).
    let mut memory =
        Memory::new(&person, not_saved(&person, home), Box::new(store)).records_first(is_record);
    let found = memory
        .restore_but_clones(
            home.join("state.json")
                .strip_prefix(&person)
                .unwrap_or(home),
            agent_folders,
        )
        .map_err(|e| format!("putting the agent's memory back: {e}"))?;
    let r = &memory.restored;
    record(
        home,
        json!({
            "restored": found, "ms": r.ms as u64, "packs": r.packs, "files": r.files,
            "bytes": r.bytes, "packs_ms": r.packs_ms as u64,
            "clones_later": r.clones_later, "clone_bytes_later": r.clone_bytes_later,
        }),
    );
    settle_in(home, cfg, &person, false)?;
    Ok(memory)
}

/// How long a codespace's start goes on asking for its agents' conversations.
const CONVERSATIONS_WITHIN: Duration = Duration::from_secs(30);

/// In a person's codespace, before anything runs: its disk came back whole, with what the last container's
/// processes had left on it. After a crash that disk can be half an hour old, so its agents' conversations and
/// githostd's record are also kept outside it, every minute (githost#742), and the later of the two is used.
pub fn wake_codespace(home: &Path, cfg: &Config, token: &str) -> Res<Memory> {
    let person = person_home();
    let c = cfg.container.as_ref().ok_or("not in a container")?;
    let store = crate::memory::Http::new(&format!("{}/disk", c.gateway), token);
    let mut kept = Memory::new(&person, vec![], Box::new(store)).records_first(is_record);
    // What can't be read is lost at the next save, which keeps the disk's older ones instead, so it's asked for
    // through a short outage. Not for longer: its person's terminal waits on this.
    let from = Instant::now();
    let restored = loop {
        match kept.restore_later() {
            Err(_) if from.elapsed() < CONVERSATIONS_WITHIN => {
                std::thread::sleep(Duration::from_secs(1));
            }
            done => break done,
        }
    };
    // After an ordinary stop there's nothing later to put back: the disk is saved last. One that couldn't be
    // asked may have been.
    let went_back = restored.as_ref().map_or(true, |files| !files.is_empty());
    match restored {
        Ok(files) if files.is_empty() => {}
        Ok(files) => record(home, json!({ "conversations_later": files.len() })),
        // The disk's own are whole, only older.
        Err(e) => record(
            home,
            json!({ "warning": format!("putting back the agents' conversations: {e}") }),
        ),
    }
    settle_in(home, cfg, &person, went_back)?;
    Ok(kept)
}

/// A session's own folder under the runner's home: its settings, and its plugin's notes.
fn files_of(home: &Path, s: &Session) -> PathBuf {
    home.join("sessions")
        .join(s.files_of.as_deref().unwrap_or(&s.session))
}

/// Which files say how much of a conversation githost has, and which of it stays here.
fn is_record(rel: &str) -> bool {
    rel.ends_with("/state.json") || rel.ends_with(&format!("/{DATA_RULES}"))
}

/// What a codespace keeps outside its disk: githostd's record, and each agent session's conversation, by its id,
/// with what of it stays here. A person's own are never among them, even one begun in an agent's folder.
fn conversations(st: &State, home: &Path, claude: &Path) -> Vec<PathBuf> {
    let projects = claude.join("projects");
    let mut kept = vec![home.join("state.json")];
    for s in st.sessions.values() {
        // What of the conversation stays here. Without it, what's of it that githost hasn't got is held back.
        kept.push(files_of(home, s).join(DATA_RULES));
        let mut id = Some(&s.native.session_id);
        // A copy's own, and what it copied (a few copies deep, at most).
        for _ in 0..8 {
            let Some(at) = id else { break };
            if let Some(p) = Runner::conversation_file(&projects, at, &s.cwd()) {
                // Its helpers' conversations and its long tool results are in a folder beside it.
                kept.push(p.with_extension(""));
                kept.push(p);
            }
            kept.push(claude.join("tasks").join(at));
            id = st.copied_from.get(at);
        }
    }
    kept
}

/// A new container on what the last one kept: nothing it was running is still there, Claude Code's first
/// run is behind it, and it trusts the agents' folder.
/// `went_back`: its disk is older than what was kept of its last work.
fn settle_in(home: &Path, cfg: &Config, person: &Path, went_back: bool) -> Res<()> {
    for p in &CLAUDE_PROCESSES.map(|p| person.join(".claude").join(p)) {
        if p.is_dir() {
            std::fs::remove_dir_all(p).map_err(|e| format!("{}: {e}", p.display()))?;
        } else if p.exists() {
            std::fs::remove_file(p).map_err(|e| format!("{}: {e}", p.display()))?;
        }
    }
    let state = crate::trust::state_file();
    if !state.exists() {
        if let Some(d) = state.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(&state, b"{\"hasCompletedOnboarding\":true}").map_err(|e| e.to_string())?;
    }
    crate::trust::trust_root(&cfg.root(home))?;
    // Every process went with the last container, whatever the record says of them.
    let record = home.join("state.json");
    if let Ok(b) = std::fs::read(&record) {
        let mut st: State =
            serde_json::from_slice(&b).map_err(|e| format!("{}: {e}", record.display()))?;
        for s in st.sessions.values_mut() {
            lay_down(s);
            s.went_back |= went_back;
        }
        crate::util::write_private(&record, &serde_json::to_vec_pretty(&st).unwrap())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// A session as the last container's record has it, in a new one: asleep, and cut off if it ran.
fn lay_down(s: &mut Session) {
    s.cut |= s.state == "running";
    s.state = "asleep".into();
}

const CUT_OFF: &str = "The machine you were working on stopped";

/// Words a session was launched with and never answered, given to it again in the same conversation.
fn given_again(text: &str) -> String {
    format!(
        "The conversation as saved has no answer from you to this, so here it is again. You may have \
         begun on it:\n{text}"
    )
}

/// What a session woken after Claude Code crashed under it is told (githost#240). Resumed without a
/// word, it would wait: nothing tells it that its turn was cut off.
const CRASHED: &str = "Claude Code crashed in the middle of your last turn, and was started again. \
     You're in the same conversation, with your files as they were when it crashed. Commands \
     that were running are gone, and so is anything you'd started in the background. What you had \
     already pushed or posted did happen. The last command you ran may be missing from your \
     conversation, since Claude Code ended before it was written down: if it may be what crashed \
     it, don't run it again. Check where things stand before you repeat anything, then carry on. If you had finished, end your turn.";

/// How githost says a command was stopped under a session (packages/lib/src/causes.ts COMMAND_STOPPED).
const COMMAND_STOPPED: &str =
    "a command it left running was stopped, having had as long as one may";

/// How long githost is out of reach before the person who runs this is told.
const OUT_OF_REACH: Duration = Duration::from_secs(60);

/// Whether githost can be reached, for the person at the terminal: said once when it hasn't been for a while, and
/// once when it can be again. A drop that's over sooner, as each time a laptop is opened, goes unsaid.
#[derive(Default)]
struct OutOfReach {
    since: Option<Instant>,
    said: bool,
}

impl OutOfReach {
    /// What there is to say, now that githost was `reached` or not.
    fn now(&mut self, reached: bool, at: Instant) -> Option<&'static str> {
        if reached {
            let said = std::mem::take(self).said;
            return said.then_some("Connected to {site} again.");
        }
        let since = *self.since.get_or_insert(at);
        if self.said || at.duration_since(since) < OUT_OF_REACH {
            return None;
        }
        self.said = true;
        Some("Can't reach {site}. githost-runner keeps trying, and the agents here keep running.")
    }
}

/// The most of a command that's told, in characters.
const COMMAND_SAID: usize = 300;

/// A command as it's told: all of it, or its beginning.
pub(crate) fn command_said(command: &str) -> String {
    let mut said: String = command.chars().take(COMMAND_SAID).collect();
    if said.len() < command.len() {
        said.push('…');
    }
    said
}

/// What an agent is told of the commands it had left running, stopped as it was put to sleep (program#474). It was
/// waiting for their end, so nothing else would tell it; and told only that they stopped, it would run them again.
/// `own`: on a person's own computer, where one may go on for as long as a place for an agent is free.
fn commands_stopped(stopped: &[CommandStopped], own: bool) -> String {
    let one = |c: &CommandStopped| {
        let ran = spell_ran(c.stopped - c.started);
        match &c.command {
            Some(command) => {
                format!("after {ran}:\n{}", command_said(command))
            }
            None => format!("after {ran}."),
        }
    };
    let what = match stopped {
        [] => {
            "You had left a command running when your last turn ended, and it was stopped.".into()
        }
        [c] => format!(
            "You had left a command running when your last turn ended, and it was stopped {}",
            one(c)
        ),
        all => format!(
            "You had left commands running when your last turn ended, and they were stopped.\n{}",
            all.iter()
                .map(|c| format!("- Stopped {}", one(c)))
                .collect::<Vec<_>>()
                .join("\n")
        ),
    };
    let most = crate::harness::COMMAND_SECS / 3600;
    let limit = if own {
        format!(
            "On this computer a command can go on for {most} hours after your turn ends, and longer only while a \
             place for another agent is free."
        )
    } else {
        format!("A command can go on for {most} hours after your turn ends, and no longer.")
    };
    format!(
        "{what}\n\n{limit} Run again as it was, it would be stopped the same way, and you wouldn't be woken for it a \
         second time. So run it in shorter parts, or as a workflow, where a job can take six hours. If neither will \
         do, say so to whoever you answer to."
    )
}

/// "2 hours 5 minutes".
fn spell_ran(secs: i64) -> String {
    let some = |n: i64, what: &str| match n {
        0 => None,
        1 => Some(format!("1 {what}")),
        n => Some(format!("{n} {what}s")),
    };
    let minutes = secs / 60;
    let said: Vec<_> = [some(minutes / 60, "hour"), some(minutes % 60, "minute")]
        .into_iter()
        .flatten()
        .collect();
    if said.is_empty() {
        "less than a minute".into()
    } else {
        said.join(" ")
    }
}

/// What an end saved of `workdir` when githost gave no token to push with, as when the agent was revoked, and
/// whether that's all there was: with no repository in it, there was nothing to push.
fn saved_without_a_token(workdir: &Path, why: &str) -> (Vec<ended::Kept>, bool) {
    if ended::no_repos(workdir) {
        return (vec![], true);
    }
    let failed = ended::Kept::folder_failed(format!("no token to push with: {why}"));
    (vec![failed], false)
}

const HELD: &str = "Your last turn ended on an error before you were done";

/// What a session woken after its last turn failed on something that has since been put right, or may have, is
/// told (githost#744). Resumed without a word, Claude Code waits: a turn that failed is over, to it, and what
/// began the turn counts as heard. A failure that would only come again gives githost's own wake nothing to
/// say, or it would send the session into it over and over. Somebody who pressed Wake (`pressed`) wants
/// another try (githost#844). They may not know why the turn failed, so nothing here says that they do.
fn held(end: &crate::harness::TurnEnd, pressed: bool) -> Option<String> {
    let why = match end.cause {
        Cause::Limit => "Claude's usage limit was reached",
        Cause::ProviderAway => "Claude's API kept failing",
        Cause::BudgetSpent => "your budget was spent",
        Cause::NoKey => "there was no Claude key that you could use",
        Cause::Credential => "Claude refused the key or sign-in you run on",
        Cause::NoModel if pressed => "there was no model by the name you run on",
        _ if pressed => {
            return Some(format!(
                "{HELD}: Claude refused it, saying \u{201c}{}\u{201d}. Somebody pressed Wake, so try \
                 again, in the same conversation. If something you sent caused it, such as a file or a picture \
                 that's too large, go on without it. Say what went wrong to whoever you \
                 answer to if it matters to them, and carry on from where you stopped. If you had finished, end \
                 your turn.",
                end.text.trim()
            ));
        }
        _ => return None,
    };
    Some(format!(
        "{HELD}: {why}. You've been started again, in the same conversation. Carry on from where you \
         stopped. If you had finished, end your turn."
    ))
}

/// What a session is told that somebody woke with nothing wrong and nothing else to say: resumed without a word,
/// it would sit there until it slept again (githost#844).
const PRESSED: &str = "Somebody pressed Wake, so you're started again, in the same conversation. Look at whether anything has changed for \
     you, and carry on with what's left to do. If you're still waiting for something, or had finished, say so in \
     a sentence and end your turn.";

/// What a session is said to wait for (`note_asking`) where nobody is signed in to Claude on its computer, beside
/// Claude Code's own kinds of question.
const SIGN_IN: &str = "sign-in";

/// How githost says a codespace's sign-in ended under a session (repo's cut-ops.ts SIGNED_OUT).
const SIGNED_OUT: &str = "nobody was signed in to Claude there any more";

/// How githost says a session slept with its goal still to be asked about (repo's cut-ops.ts GOAL_UNASKED). The
/// plugin asks, and says what's due, so nothing is said here.
const GOAL_UNASKED: &str = "githost couldn't be asked about its goal as its last turn ended";

/// How githost says a session slept without its model hearing what it was told, as Claude Code there couldn't
/// reach githost (packages/lib/src/causes.ts GITHOST_AWAY).
const GITHOST_AWAY: &str = "Claude Code on its computer couldn't reach githost";

/// What a session woken for that is told where the words it was launched with aren't kept any more.
const GITHOST_BACK: &str = "Claude Code couldn't reach githost, so your last turn never got to you: githost's plugin \
     answered it in your place. Read what you were told last, and go on with it.";

/// How githost says a githostd put a session to sleep in the middle of its turn, as its machine was stopped
/// (repo's cut-ops.ts MACHINE_STOPPED). A machine that ended by itself has other words, from the engine.
const PUT_TO_SLEEP: &str = "its machine stopped in the middle of its turn";

/// What a session is told once somebody has signed in again: only its sign-in ended, and its computer is
/// the same one. The codespace may have slept meanwhile, so nothing it ran is still running.
const SIGNED_IN: &str = "Claude stopped taking the sign-in on this computer in the middle of your last \
     turn, and somebody has signed in again since. You're in the same conversation, on the same \
     computer, with your files as they were. Commands that were running are gone, and so is anything \
     you'd started in the background. What you had already pushed or posted did happen. Check where \
     things stand before you repeat anything, then carry on. If you had finished, end your turn.";

/// What a session is told, once, that was between turns when its codespace's machine died: nothing of it was cut
/// off, but the disk it wakes on may be older than what it did last. One that's restarted on it is told the same
/// (`resume`), cut off or not: it has words of its own to go on with.
const WENT_BACK: &str = "The codespace you work in stopped without warning since your last turn, and its disk came \
     back as it was last saved, which can be up to half an hour before that. If you changed files or made \
     commits shortly before it stopped and didn't push them, check that they're still there.";

/// What a woken session is told when its machine stopped under it in the middle of its turn, and how,
/// when githost said. Resumed without a word, Claude Code waits: nothing tells it that its turn was
/// cut off. On a person's computer (githost-runner stopped, or the computer shut down) its files are
/// as they were; in a container, its home folder is as last saved. A person's codespace that they stopped, or
/// that went to sleep, saved its whole disk first; one that ended by itself has it as last saved, which `how`
/// says the age of.
fn cut_off(how: Option<&str>, in_container: bool, codespace: bool, went_back: bool) -> String {
    if how == Some(SIGNED_OUT) && !went_back {
        return SIGNED_IN.to_string();
    }
    // Told its files are whole when they aren't, it would never look, so both signs have to say so.
    let saved_first = codespace && how == Some(PUT_TO_SLEEP) && !went_back;
    if codespace && !saved_first {
        return format!(
            "{CUT_OFF} while this session was running{}. It was started again, and you're in the same \
             conversation, which may be missing its last minute. Its whole disk went back further, to when it was \
             last saved, which can be up to half an hour before the stop: what your conversation says you did after \
             that isn't in your files unless you pushed it, and commits you made and didn't push are gone. Commands \
             that were running are gone too, and so is anything you'd started in the background. What you had \
             already pushed or posted did happen. Check where things stand before you repeat anything, then carry \
             on with what you were asked. If you had finished, end your turn.",
            how.map(|h| format!(" ({h})")).unwrap_or_default()
        );
    }
    if !in_container || saved_first {
        return format!(
            "{CUT_OFF} while this session was running{}. You're in the same conversation, on the same \
             computer, with your files as they were when it stopped. Commands that were running are \
             gone, and so is anything you'd started in the background. What you had already pushed or \
             posted did happen. Check where things stand before you repeat anything, then carry on. If \
             you had finished, end your turn.",
            how.map(|h| format!(" ({h})")).unwrap_or_default()
        );
    }
    format!(
        "{CUT_OFF} while this session was running{}. You're on a new \
         one, in the same conversation. Your home folder is as it was last saved, which may be a \
         minute or so before the stop: your last changes may be missing, commands that were running \
         are gone, and so are packages you installed outside your home folder, node_modules that \
         were installed rather than committed, and build output such as target. \
         What you had already pushed or posted did happen. Check where things stand before you \
         repeat anything, then carry on. If you had finished, end your turn.",
        how.map(|h| format!(" ({h})")).unwrap_or_default()
    )
}

/// The tmpfs the sessions' secrets files go on (`Runner::secrets_dir`).
const SHM: &str = "/dev/shm";

/// The folder on /dev/shm for this githostd's sessions' secrets: named for its home, so two
/// githostds (tests, a person's computer) never share one.
fn shm_root(home: &Path) -> PathBuf {
    // FNV-1a over the path's bytes: stable across Rust releases, so an upgraded githostd still
    // finds (and removes) the folders it made before.
    let h = home
        .as_os_str()
        .as_encoded_bytes()
        .iter()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
        });
    Path::new(SHM).join(format!("githostd-{h:016x}"))
}

/// A fresh folder `name`, mode 0700, in `root`: `root` made 0700 if it isn't there, and trusted
/// only if it's a real folder (never a link), ours, and 0700, since /dev/shm is anyone's to write
/// and `root`'s name can be guessed (#138). `name` is made new: anything there is
/// removed first. None when any of that doesn't hold; the caller falls back to its own folder.
#[cfg(windows)]
fn private_dir_in(_: &Path, _: &str) -> Option<PathBuf> {
    // Only for /dev/shm, which Windows hasn't got (`on_tmpfs`).
    None
}

#[cfg(unix)]
fn private_dir_in(root: &Path, name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match std::fs::DirBuilder::new().mode(0o700).create(root) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    let m = std::fs::symlink_metadata(root).ok()?;
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    if !m.file_type().is_dir() || m.uid() != me || m.permissions().mode() & 0o777 != 0o700 {
        return None;
    }
    let d = root.join(name);
    match std::fs::symlink_metadata(&d) {
        Ok(m) if m.file_type().is_dir() => std::fs::remove_dir_all(&d).ok()?,
        Ok(_) => std::fs::remove_file(&d).ok()?,
        Err(_) => {}
    }
    std::fs::DirBuilder::new().mode(0o700).create(&d).ok()?;
    Some(d)
}

/// Whether `p` is on a tmpfs: memory, never a disk.
fn on_tmpfs(p: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else {
            return false;
        };
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        // SAFETY: a valid C string and a zeroed statfs to fill.
        if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
            return false;
        }
        // f_type's and the magic's types differ between targets.
        #[allow(clippy::unnecessary_cast)]
        let tmpfs = st.f_type as i64 == libc::TMPFS_MAGIC as i64;
        tmpfs
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = p;
        false
    }
}

/// The conversation files in `dir` or a folder in it (a conversation's subagents write beside it), each with when it
/// was last written, in seconds since the epoch.
fn conversations_in(dir: &Path) -> Vec<(i64, PathBuf)> {
    fn look(dir: &Path, deeper: u32, found: &mut Vec<(i64, PathBuf)>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = entry.path();
            if p.is_dir() {
                if deeper > 0 {
                    look(&p, deeper - 1, found);
                }
            } else if p.extension().is_some_and(|e| e == "jsonl")
                && let Ok(t) = std::fs::metadata(&p).and_then(|m| m.modified())
                && let Ok(d) = t.duration_since(std::time::UNIX_EPOCH)
            {
                found.push((d.as_secs() as i64, p));
            }
        }
    }
    let mut found = Vec::new();
    look(dir, 2, &mut found);
    found
}

/// The newest write to any conversation file in `dir`, or None when there's none to see.
fn newest_write(dir: &Path) -> Option<i64> {
    conversations_in(dir).into_iter().map(|(at, _)| at).max()
}

/// When anything was last said in `dir`'s conversations, or None when there's none to see. By the time the last of it
/// says it was written: Claude Code also touches a conversation's file every hour without adding to it (2.1.348), which
/// by the file's own time read as an agent that's never quiet for longer than that (program#474). A file that has no
/// times in it goes by its own.
fn last_said(dir: &Path) -> Option<i64> {
    latest(dir, crate::harness::last_time)
}

/// When either side last said something there, which a line that Claude Code or a plugin adds after a turn isn't:
/// githost's own that it can't be reached came 80 seconds after one (githost#859).
fn last_spoken(dir: &Path) -> Option<i64> {
    latest(dir, crate::harness::last_spoken)
}

/// The latest `time` of `dir`'s conversations. One that has none goes by when its file was written.
fn latest(dir: &Path, time: fn(&Path) -> Option<i64>) -> Option<i64> {
    let mut files = conversations_in(dir);
    files.sort_unstable_by_key(|(at, _)| std::cmp::Reverse(*at));
    let mut last: Option<i64> = None;
    for (wrote, p) in files {
        // Nothing in it is later than its last write.
        if last.is_some_and(|l| l >= wrote) {
            break;
        }
        let said = time(&p).map_or(wrote, |t| t.min(wrote));
        last = last.max(Some(said));
    }
    last
}

/// Whether Claude has answered in the conversation since `at`, be it with an error. What githost's plugin answered
/// in its place, for want of githost, is no answer: Claude never heard what was said (githost#1009).
fn answered_since(conversation: &Path, at: i64) -> bool {
    crate::harness::last_records(conversation)
        .iter()
        .find(|v| v["type"] == "assistant" && !crate::harness::in_models_place(v))
        .and_then(|v| v["timestamp"].as_str())
        // Unreadable, it counts as not answered: held at most `begin_most_secs`, where a lost word is never
        // heard of again.
        .and_then(crate::util::parse_time)
        .is_some_and(|t| t >= at)
}

/// How many times Claude Code has asked Claude since anything was last said: more than a few, and
/// its asks are failing (it logs each try, and why only once it gives up).
fn unanswered(conversation: &Path) -> usize {
    crate::harness::last_records(conversation)
        .iter()
        .take_while(|v| !crate::harness::is_said(v))
        .filter(|v| v["type"] == "api-request")
        .count()
}

/// Most of a transcript githost takes at once.
const MAX_PIECE: usize = 4 << 20;

/// Where the piece of a transcript that starts at `from` ends: at a line's end, so that a key it prints isn't cut
/// in two, whose first half would be stored before githost could tell what it was. A line still being written waits
/// for its end, unless the session is over (`last`), and one longer than a piece goes in several.
fn piece_end(data: &[u8], from: usize, last: bool) -> usize {
    let most = data.len().min(from + MAX_PIECE);
    if last && most == data.len() {
        return most;
    }
    match data[from..most].iter().rposition(|&b| b == b'\n') {
        Some(at) => from + at + 1,
        None if most - from == MAX_PIECE => most,
        None => from,
    }
}

/// Where in its conversation file (`transcript_file`) what githost has of a session ends.
fn sent_to(s: &Session) -> u64 {
    s.transcript_base + s.transcript_offset.saturating_sub(s.transcript_at_base)
}

/// What githost's copy of a conversation says where its machine went back: `back` is when the last thing in
/// `whole`, all that's left of it here, was written, and empty where nothing says. githost's copy may end inside
/// a line, so this begins by ending it.
fn went_back_line(whole: &[u8]) -> String {
    let back = whole
        .rsplit(|&b| b == b'\n')
        .filter_map(|l| serde_json::from_slice::<serde_json::Value>(l).ok())
        .find_map(|l| Some(l["timestamp"].as_str()?.to_string()))
        .unwrap_or_default();
    format!("\n{}\n", json!({ "type": "githost", "back": back }))
}

/// Where a copy of a conversation goes past the one it copied: the end of the copy's last line holding
/// a record of the original. Claude Code keeps each record's `uuid` when it writes a copy.
fn after_copied(copy: &[u8], copied: &[u8]) -> u64 {
    let id = |l: &[u8]| -> Option<String> {
        serde_json::from_slice::<serde_json::Value>(l).ok()?["uuid"]
            .as_str()
            .map(String::from)
    };
    let known: std::collections::HashSet<String> =
        copied.split(|&b| b == b'\n').filter_map(id).collect();
    let mut at = 0;
    let mut end = 0;
    for l in copy.split_inclusive(|&b| b == b'\n') {
        at += l.len();
        if id(l.strip_suffix(b"\n").unwrap_or(l)).is_some_and(|u| known.contains(&u)) {
            end = at;
        }
    }
    end as u64
}

/// How long after its launch a session may take to be listed as alive.
const LAUNCH_SECS: i64 = 5;

/// How a condition that Claude Code doesn't trust the agents' folder begins.
const NOT_TRUSTED: &str = "Claude Code doesn't trust";

/// What a computer's page says while Claude Code says nobody is signed in to it there. It may be wrong (a Mac's
/// keychain is locked to whoever came in over ssh), and nothing here waits for it, so it says no more than that.
const NO_SIGN_IN: &str = "Couldn't find a Claude Code sign-in on this computer: if agents don't work here, run \
                          `claude auth login` there. A key set only in a shell doesn't count, since agents \
                          don't get it";

/// How often, at most, a standing trust condition is looked at again.
const TRUST_RECHECK_SECS: i64 = 5;
/// The same while the folder is trusted: Claude Code's settings may be large, and are read whole.
const TRUST_LOOK_SECS: i64 = 60;

/// How often, at most, a Claude Code that's missing or too old is looked for again: it's a process each time.
const CLAUDE_RECHECK_SECS: i64 = 15;

/// A condition as githost shows it: the person's home folder as `~`, since others who may run
/// agents on an organization's computer read its page.
fn homeless(said: &str) -> String {
    home_as_tilde(said, &person_home())
}

/// `home` as `~` where a path in `said` begins with it, by its own name or by where links lead (a Mac's
/// `/var` is `/private/var`), and never partway through one.
fn home_as_tilde(said: &str, home: &Path) -> String {
    let sep = std::path::MAIN_SEPARATOR;
    let mut said = said.to_string();
    for home in [home.real().unwrap_or_default(), home.to_path_buf()] {
        let home = home.to_string_lossy();
        let home = home.trim_end_matches(std::path::is_separator);
        if home.is_empty() {
            continue;
        }
        let folder = format!("{home}{sep}");
        let mut out = String::new();
        let mut rest = said.as_str();
        while let Some(at) = rest.find(&folder) {
            let (before, after) = rest.split_at(at);
            out.push_str(before);
            if out.ends_with(|c: char| c.is_alphanumeric() || "/\\_-.~".contains(c)) {
                out.push_str(&folder);
            } else {
                out.push('~');
                out.push(sep);
            }
            rest = &after[folder.len()..];
        }
        out.push_str(rest);
        said = out;
    }
    said
}

/// A job under way, counted (`Runner::at_work`) until it's dropped.
struct AtWork(Arc<Runner>);

impl AtWork {
    fn new(r: &Arc<Runner>) -> AtWork {
        r.at_work.fetch_add(1, Ordering::SeqCst);
        AtWork(r.clone())
    }
}

impl Drop for AtWork {
    fn drop(&mut self) {
        self.0.at_work.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Whether git can read the repository at `url` and it has no branch or tag at all.
fn is_empty_repository(url: &str, env: &[(String, String)]) -> bool {
    crate::sys::command("git")
        .args(crate::clones::UNTRUSTED)
        .args(["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60"])
        .args(["ls-remote", "-q", "--", url])
        .env_clear()
        .env(crate::clones::PROTOCOLS.0, crate::clones::PROTOCOLS.1)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .output()
        .is_ok_and(|o| o.status.success() && o.stdout.is_empty())
}

/// The image this machine's repository asks for, where githost had only its standard one to give.
fn image_missing() -> Option<String> {
    std::env::var("GITHOST_IMAGE_MISSING")
        .ok()
        .filter(|i| !i.is_empty())
}

/// A job's clones being brought, for the session named (`Runner::bringing`).
struct Bringing<'a>(&'a Runner, String);

impl Drop for Bringing<'_> {
    fn drop(&mut self) {
        let mut of = self
            .0
            .bringing
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(n) = of.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                of.remove(&self.1);
            }
        }
    }
}

impl Runner {
    pub fn new(
        home: PathBuf,
        cfg: Config,
        runner_token: &str,
        memory: Option<Memory>,
    ) -> Arc<Runner> {
        let state: State = std::fs::read(home.join("state.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let login = adopt_login(&home, &person_home());
        let codespace = cfg.codespace();
        let own = codespace
            .then(|| crate::own_codespace::OwnCodespace::load(&home))
            .and_then(|own| {
                own.map_err(|e| {
                    let w = format!("this codespace's record of its setup can't be read, so nothing of it runs: {e}");
                    record(&home, json!({ "warning": w }));
                })
                .ok()
            });
        let choice = std::fs::read(home.join(STANDING_BY))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let at_start = crate::secrets::agents(&cfg.pass_env);
        let names = at_start.iter().map(|(k, _)| k.clone());
        let had = names.filter(|k| !CLAUDE_SIGN_IN.contains(&k.as_str()));
        let had = Mutex::new(had.collect());
        let given = Mutex::new(BTreeMap::from([(String::new(), at_start)]));
        let persons_secrets = crate::secrets::persons(&cfg.pass_env);
        let claude = Claude {
            program: cfg.claude.clone(),
            plugin_dir: cfg.plugin_dir.clone(),
            permission_mode: cfg.permission_mode.clone(),
            model: cfg.model.clone(),
            effort: cfg.effort.clone(),
            setting_sources: cfg.setting_sources.clone(),
            strict_mcp: cfg.strict_mcp,
            resume_repeats_flags: cfg.resume_repeats_flags,
        };
        let api = Client::new(cfg.runner_host(), runner_token);
        let runner_token = runner_token.to_string();
        let exe = crate::claude_code::this_program();
        // A refusal's body says why (stopped, not in the grant): ended.rs reads it.
        let disk = crate::disk_save::DiskSave::new(
            cfg.container
                .as_ref()
                .filter(|c| c.codespace)
                .map(|c| c.gateway.as_str()),
        );
        let git_http: ureq::Agent = ureq::Agent::config_builder()
            .user_agent(crate::util::USER_AGENT)
            .timeout_global(Some(Duration::from_secs(600)))
            .http_status_as_error(false)
            .build()
            .into();
        let workflows = crate::workflows::Workflows::new(&home, cfg.container.is_some());
        let (memory, conversations) = if cfg.codespace() {
            (None, memory)
        } else {
            (memory, None)
        };
        // Whether one launched just before this began has signed in went with the last githost-runner. It's taken to
        // have: one that did would otherwise be stopped in its turn.
        let launched = state.sessions.values().filter(|s| s.launched_at.is_some());
        let helper_at = launched.map(|s| (s.session.clone(), now())).collect();
        Arc::new(Runner {
            home,
            cfg,
            conversations: conversations.map(Mutex::new),
            api,
            claude,
            exe,
            creds: RwLock::new(Arc::new(creds_of(&state))),
            live: RwLock::new(Arc::new(live_of(&state))),
            state: Mutex::new(state),
            state_gen: AtomicU64::new(0),
            saved: Mutex::new(0),
            helper_at: Mutex::new(helper_at),
            time_to_reach: Mutex::default(),
            awake: AtomicI64::new(0),
            looked_at: AtomicI64::new(now()),
            tokens: Mutex::default(),
            agents: Mutex::default(),
            stopping: AtomicBool::new(false),
            removed: AtomicBool::new(false),
            versions: Mutex::new((Versions::running(), 0)),
            switching: Mutex::new(None),
            updating: Mutex::default(),
            git_http,
            last_report: Mutex::new(0),
            answering: Mutex::new(()),
            unsaved_answers: Mutex::default(),
            last_sent: Mutex::new(None),
            watched: Mutex::new(None),
            machine: Mutex::new(("Starting", now())),
            warnings: Mutex::default(),
            conditions: Mutex::default(),
            trust_checked: Mutex::new(0),
            trust_missed: AtomicU32::new(0),
            claude_checked: Mutex::new(0),
            untold: Mutex::default(),
            helper: Mutex::default(),
            machine_door: Mutex::default(),
            visit: Mutex::default(),
            persons_secrets,
            given,
            had,
            zones: Mutex::default(),
            persons_zone: Mutex::default(),
            root: PathBuf::from("/"),
            sandbox_helper: Mutex::default(),
            mcp: Mutex::default(),
            unresumable: Mutex::default(),
            links_looked: Mutex::default(),
            transcript_at: Mutex::default(),
            ended_looked: Mutex::default(),
            ran_read: Mutex::default(),
            apps_looked: Mutex::default(),
            still_up: Mutex::default(),
            #[cfg(unix)]
            apps_told: Mutex::default(),
            up_since: Mutex::default(),
            bringing: Mutex::default(),
            largest: Arc::default(),
            listed_alive: Mutex::default(),
            connected: Mutex::default(),
            cloning: Cloning::default(),
            stayed_up: Mutex::default(),
            save_now: AtomicBool::new(false),
            looked: Mutex::default(),
            unpushed: Mutex::default(),
            folders: Mutex::default(),
            folders_looking: Mutex::default(),
            held: Mutex::default(),
            #[cfg(any(unix, test))]
            page: Mutex::default(),
            looking: Mutex::default(),
            transcript_refused: Mutex::default(),
            transcript_stopped: Mutex::default(),
            subagents_at_work: Mutex::default(),
            subagents_wait: Mutex::default(),
            asked_to_end: Mutex::default(),
            rules_waits: Mutex::default(),
            login: Mutex::new(login),
            person: person_home(),
            coming: memory.as_ref().map(Memory::coming),
            unsaved: memory.as_ref().map(Memory::unsaved),
            unsaved_word: Mutex::default(),
            restoring: AtomicBool::new(false),
            not_back: Mutex::default(),
            way: Way::default(),
            memory: memory.map(Mutex::new),
            runner_token,
            behind: Mutex::default(),
            workflows,
            sign_in: Mutex::default(),
            signing_in: AtomicBool::new(false),
            room: Mutex::default(),
            claude_wanting: Mutex::default(),
            settings_asked: Mutex::default(),
            claude_unlisted: AtomicU32::new(0),
            persons_login: Mutex::new(own.as_ref().and_then(|o| o.login())),
            persons: Mutex::default(),
            choice: Mutex::new(choice),
            known: AtomicBool::new(!codespace),
            chose_at: Mutex::default(),
            saying: Mutex::default(),
            stopped_elsewhere: AtomicBool::new(false),
            reached_at: AtomicI64::new(0),
            disk,
            in_front: Mutex::default(),
            told: Mutex::default(),
            heard: AtomicBool::new(false),
            on_heard: Mutex::default(),
            resting: AtomicBool::new(false),
            set_up: AtomicBool::new(
                own.as_ref()
                    .is_none_or(|o| o.setup().is_some_and(|s| s.over())),
            ),
            own,
            keeping: AtomicBool::new(false),
            at_work: AtomicUsize::new(0),
        })
    }

    /// Change the state, then write state.json, outside the state lock (newest wins).
    fn with_state<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let (r, at, bytes) = {
            let mut g = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let r = f(&mut g);
            *self.creds.write().unwrap() = Arc::new(creds_of(&g));
            *self.live.write().unwrap() = Arc::new(live_of(&g));
            let at = self.state_gen.fetch_add(1, Ordering::SeqCst) + 1;
            (r, at, serde_json::to_vec_pretty(&*g).unwrap_or_default())
        };
        let mut saved = self.saved.lock().unwrap();
        if at > *saved {
            let _ = crate::util::write_private(&self.home.join("state.json"), &bytes);
            *saved = at;
        }
        r
    }

    /// Save the agent's memory, in a container. Called before githost hears that a session sleeps or
    /// a job is done, because from then on the container may be stopped. False: it isn't saved, and
    /// what changed since the last save is only on this disk.
    fn save(&self) -> bool {
        matches!(self.save_within(None), Some(Ok(())))
    }

    /// The memory, waiting at most `within` for a save another thread is making (`None`: as long as
    /// it takes). None when it's still busy then. A lock a panicking thread left is taken as it is:
    /// what's in it is the last state written, and a job must still answer.
    fn memory_within(&self, within: Option<Duration>) -> Option<std::sync::MutexGuard<'_, Memory>> {
        Self::held_within(self.memory.as_ref()?, within)
    }

    fn held_within(
        m: &Mutex<Memory>,
        within: Option<Duration>,
    ) -> Option<std::sync::MutexGuard<'_, Memory>> {
        let Some(within) = within else {
            return Some(m.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        };
        let until = Instant::now() + within;
        loop {
            match m.try_lock() {
                Ok(g) => return Some(g),
                Err(std::sync::TryLockError::Poisoned(e)) => return Some(e.into_inner()),
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(200));
                }
                Err(std::sync::TryLockError::WouldBlock) => return None,
            }
        }
    }

    /// `save`, waiting at most `within` for one already under way. None: still busy then. An error
    /// says why it failed, in words for the person whose work it is.
    fn save_within(&self, within: Option<Duration>) -> Option<Result<(), String>> {
        let Some(m) = self.memory.as_ref().or(self.conversations.as_ref()) else {
            return Some(Ok(()));
        };
        let from = std::time::Instant::now();
        let mut m = Self::held_within(m, within)?;
        if self.conversations.is_some() {
            // Read, never `with_state`, which writes the record again: each save would then find it changed.
            let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            m.only(conversations(&st, &self.home, &claude_dir()));
        }
        self.hear_unsaved();
        let saved = m.save();
        self.leave_unsaved();
        let saved = saved.and_then(|s| {
            // The rest is saved. These may be readable at the next try, so this one isn't the last.
            if s.unread > 0 {
                return Err(format!(
                    "{} of its files or folders couldn't be read, and are kept as last saved",
                    s.unread
                ));
            }
            Ok(s)
        });
        Some(match saved {
            Ok(s) => {
                if s.sent > 0 {
                    crate::warn!(
                        "githost-runner: saved {} of {} files, {} bytes sent, {} ms",
                        s.changed,
                        s.files,
                        s.sent,
                        from.elapsed().as_millis()
                    );
                }
                Ok(())
            }
            // The next save takes everything this one didn't. The next report says it too, for githost's log.
            Err(e) => {
                let w = format!("{UNSAVED}: {e}");
                record(&self.home, json!({ "warning": w }));
                // Once a report, however many saves failed since the last one.
                let mut warnings = self.warnings.lock().unwrap();
                warnings.retain(|x| !x.starts_with(UNSAVED));
                warnings.push(w.clone());
                Err(w)
            }
        })
    }

    /// Whether a session sleeps here that githost still takes for running. One woken or ended since
    /// isn't owed: its job's answer says where it stands.
    fn owes_word(&self) -> bool {
        let untold = self.untold.lock().unwrap().clone();
        self.sessions()
            .iter()
            .any(|s| s.state == "asleep" && untold.contains(&s.session))
    }

    /// Tell githost a session is asleep, if it hasn't heard: once its memory is saved, because from
    /// then on its container may go, and its disk with it. What fails, the next tick does again.
    /// Called with the agent's lock held.
    fn tell_asleep(&self, session: &str) {
        if !self.untold.lock().unwrap().contains(session) || !self.save() {
            return;
        }
        let mut report = Report::status(crate::cause::WAITING);
        let why = self.session(session).and_then(|s| {
            // Its machine stopped in the middle of its turn (`note_cut_off`): githost wakes it.
            if s.cut {
                report = Report::waiting(Some(Cause::MachineStopped), None);
                return None;
            }
            // Claude Code crashed in the middle of its turn (`tick`): githost wakes it, up to its
            // limit of such stops in a row, and says why once it gives up.
            if s.crashed && !s.cut {
                report = Report::waiting(Some(Cause::HarnessFailed), None);
                report.after_turn = s.turned;
                return None;
            }
            if !s.commands_stopped.is_empty() {
                report = Report::waiting(Some(Cause::CommandStopped), None);
                return None;
            }
            // Before what became of its words: without githost's tools nothing it's told gets anywhere.
            if s.without_githost() {
                record(
                    &self.home,
                    json!({ "session": session, "asleep": Cause::NoGithost.name() }),
                );
                report = Report::waiting(Some(Cause::NoGithost), None);
                return Some(Cause::NoGithost.sentence().into());
            }
            // Before how its last turn ended, which was before it was told this. A message or a start
            // gives it the same words again; what waits for it already doesn't wake it.
            if self.never_began(&s) {
                record(
                    &self.home,
                    json!({ "session": session, "asleep": Cause::Unanswered.name() }),
                );
                report = Report::waiting(Some(Cause::Unanswered), None);
                return Some(format!(
                    "its last turn failed: {}",
                    Cause::Unanswered.sentence()
                ));
            }
            // Woken, it's given the words again, with a new connection to githost.
            if self.kept_from_model(&s) {
                record(
                    &self.home,
                    json!({ "session": session, "asleep": Cause::GithostAway.name() }),
                );
                report = Report::waiting(Some(Cause::GithostAway), None);
                return None;
            }
            let ended = self.ended_without_answer(&s);
            match (ended, self.unheard(&s)) {
                // Its budget spent: a hold, asleep until it's funded, which wakes it.
                (Some(e), _) if e.cause == Cause::BudgetSpent => {
                    record(
                        &self.home,
                        json!({ "session": session, "asleep": e.cause.name(), "harness_said": e.text }),
                    );
                    report = Report::waiting(Some(e.cause), None);
                    // githost finds what funding wakes by the budget's own ledger, or by these words
                    // where the gateway refused before the ledger had run out (githost#126).
                    e.refused_at_gateway()
                        .then(|| format!("its last turn failed: {}", e.cause.sentence()))
                }
                // A limit or an outage: a plain sleep, so what it's sent next wakes it, and its
                // backoff bounds the wakes while the limit holds. The harness's words stay in this
                // machine's record; githost hears the cause's sentence.
                (Some(e), _) if e.passing() && e.cause != Cause::NoKey => {
                    record(
                        &self.home,
                        json!({ "session": session, "asleep": e.cause.name(), "harness_said": e.text }),
                    );
                    self.warnings.lock().unwrap().push(format!(
                        "session {session} of {} is asleep: {}",
                        s.agent.login,
                        e.cause.sentence()
                    ));
                    report = Report::waiting(Some(e.cause), e.until);
                    None
                }
                // Failed until someone puts it right: said to whoever made it. A message or a start
                // wakes it; what waits for it already doesn't (it would fail again).
                (Some(e), _) => {
                    record(
                        &self.home,
                        json!({ "session": session, "asleep": e.cause.name(), "harness_said": e.text }),
                    );
                    if e.cause == Cause::Credential {
                        self.sign_in_refused();
                    }
                    let sentence = e.cause.sentence_on(s.agent.model.as_deref());
                    report = Report::waiting(Some(e.cause), None);
                    report.message = Some(sentence.clone());
                    Some(format!("its last turn failed: {sentence}"))
                }
                // Not a failure: whatever cut it short (it was stopped before its first turn, say),
                // what it's sent next wakes it. Said here only, so githost's Inbox hears it's asleep;
                // its backoff bounds the wakes if it goes on not answering.
                (None, Some(_)) => {
                    let w = format!(
                        "session {session} of {} went to sleep without answering what it was last told",
                        s.agent.login
                    );
                    record(&self.home, json!({ "warning": w }));
                    // With the runner's next report, where a session that keeps not answering shows.
                    self.warnings.lock().unwrap().push(w);
                    None
                }
                (None, None) => None,
            }
        });
        // Anything else that holds it comes first: put right, that wakes it, and its plugin asks then.
        report.goal_unasked = why.is_none()
            && report.cause.is_none()
            && self
                .session(session)
                .and_then(|s| self.cut_off_note(&s))
                .is_some_and(|n| n.goal_unasked);
        report.kept_up = self
            .stayed_up
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(session)
            .cloned();
        // Before githost hears it's asleep: a codespace's queue then holds its wake until somebody signs in.
        if self.cfg.codespace() && report.cause == Some(Cause::Credential) {
            let _ = self.report();
        }
        match self
            .api
            .report_state(session, "asleep", why.as_deref(), &report)
        {
            Ok(()) => {
                self.untold.lock().unwrap().remove(session);
            }
            Err(e) => {
                // It has no such session, and won't have: there's nobody to tell.
                if e.contains("githost answered 404") {
                    self.untold.lock().unwrap().remove(session);
                }
                record(
                    &self.home,
                    json!({ "warning": format!("telling githost {session} is asleep: {e}") }),
                );
            }
        }
    }

    /// Whether a job's answer waits for the save after it. Once githost hears a job is done it may
    /// let the container go, and its disk with it, unless the job left its session running: then
    /// the container stays while the session runs, and the periodic save and the sleep's save keep
    /// it. A save can take minutes (a large clone; R2 slow), and until githost hears, a session that
    /// is already working reads "starting" (githost.ai, 2026-12-16: 156 s).
    fn saves_before_answering(&self, job: &Job) -> bool {
        !job.session
            .as_deref()
            .and_then(|s| self.session(s))
            .is_some_and(|s| s.state == "running")
    }

    /// Save before the container ends, trying again while githost is away: this disk goes with it.
    /// False when it gave up after `within`.
    fn save_last(&self, within: Duration, between: Duration) -> bool {
        let from = std::time::Instant::now();
        while !self.save() {
            if from.elapsed() >= within {
                return false;
            }
            std::thread::sleep(between);
        }
        true
    }

    /// SIGTERM or SIGINT: stop, saving at once rather than when the jobs and the long poll are done.
    /// Cloudflare's stop for inactivity kills the container about 5 s after its SIGTERM (measured
    /// 2026-12-15; the wiki's What-we-learned-about-Cloudflare-Containers).
    /// Whoever is connected over ssh hears why first, which takes about two seconds, and none where nobody is.
    pub fn stop_by_signal(&self) {
        #[cfg(unix)]
        if let Some(door) = self.machine_door.lock().unwrap().clone() {
            let why = if self.cfg.codespace() {
                "This codespace is stopping."
            } else {
                "This machine is stopping."
            };
            door.leave(why, Duration::from_secs(3));
        }
        self.stopping.store(true, Ordering::Relaxed);
        self.save();
    }

    /// The agent's lock (see `agents`).
    fn agent_lock(&self, login: &str) -> Arc<Mutex<()>> {
        self.agents
            .lock()
            .unwrap()
            .entry(login.to_string())
            .or_default()
            .clone()
    }

    fn session(&self, id: &str) -> Option<Session> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(id)
            .cloned()
    }

    pub fn sessions(&self) -> Vec<Session> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .values()
            .cloned()
            .collect()
    }

    fn root(&self) -> PathBuf {
        self.cfg.root(&self.home)
    }

    fn helper_addr(&self) -> String {
        let h = self.helper.lock().unwrap().clone();
        if h.is_empty() {
            self.cfg.helper(&self.home)
        } else {
            h
        }
    }

    /// Bind the helpers' address. A TCP port chosen once is reused, so sessions started before a
    /// restart still reach the runner.
    fn bind_helper(self: &Arc<Self>) -> Res<()> {
        let want = self.cfg.helper(&self.home);
        let saved = self.home.join("helper-addr");
        let mut tries = vec![want.clone()];
        if want.starts_with("tcp:")
            && want.ends_with(":0")
            && let Ok(prev) = std::fs::read_to_string(&saved)
        {
            tries.insert(0, prev.trim().to_string());
        }
        let mut last = String::new();
        for a in tries {
            let me = self.clone();
            match crate::helper::serve(&a, move |n, by| me.lookup(n, by)) {
                Ok(bound) => {
                    let _ = std::fs::write(&saved, &bound);
                    let unix = !crate::helper::is_tcp(&bound);
                    *self.helper.lock().unwrap() = bound;
                    if unix && cfg!(target_os = "linux") {
                        self.bind_sandbox_helper();
                    }
                    return Ok(());
                }
                Err(e) => {
                    last = format!(
                        "couldn't open {a}, where agents' git asks githost-runner for access: {e}. To have it \
                         somewhere else, set `helper` to another path in {}",
                        crate::trust::shown(&self.home.join("config.json"))
                    )
                }
            }
        }
        Err(last)
    }

    /// The helpers again on loopback TCP, for sandboxed sessions' git on Linux (`sandbox_helper`),
    /// on the port it had before if it can, so sessions started before a restart still reach it.
    /// Over TCP the peer's user isn't checked; the nonce is what answers. No sandboxed session can read
    /// another's, since the files that have them are closed to it (`apart`), and no other account on the computer can
    /// read any: it's only in files and environments that are this user's, never on a command line. Failing is a warning: those sessions' git then can't fetch.
    fn bind_sandbox_helper(self: &Arc<Self>) {
        let saved = self.home.join(SANDBOX_HELPER_FILE);
        let mut tries = vec!["tcp:127.0.0.1:0".to_string()];
        if let Ok(prev) = std::fs::read_to_string(&saved) {
            tries.insert(0, prev.trim().to_string());
        }
        let mut last = String::new();
        for a in tries {
            let me = self.clone();
            match crate::helper::serve(&a, move |n, by| me.lookup(n, by)) {
                Ok(bound) => {
                    let _ = std::fs::write(&saved, &bound);
                    *self.sandbox_helper.lock().unwrap() = bound;
                    return;
                }
                Err(e) => last = format!("sandboxed sessions' helpers at {a}: {e}"),
            }
        }
        record(&self.home, json!({ "warning": last }));
    }

    /// Where a session's git asks: the loopback door where there is one, since any session's sandbox may
    /// be on (its person's setting, its program's or its repository's).
    fn git_helper_addr(&self) -> String {
        let tcp = self.sandbox_helper.lock().unwrap().clone();
        if tcp.is_empty() {
            self.helper_addr()
        } else {
            tcp
        }
    }

    /// A new key for a session about to be launched whose own could have been read by another agent here: one from
    /// before keys were closed to them. Once, since a terminal open on it goes on with the key it has.
    fn key_apart(&self, s: &mut Session) {
        if s.apart || !self.cfg.persons() {
            return;
        }
        s.apart = true;
        s.nonce = crate::util::hex(&crate::util::rand_bytes::<24>());
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                (x.apart, x.nonce) = (true, s.nonce.clone());
            }
        });
    }

    /// Whether this runner opens the web sign-in door (web_door.rs): only in githost's container,
    /// whose loopback is one agent's, running one session at a time. A container that could run
    /// more than one would need a door per session, so it opens none.
    pub fn web_door(&self) -> bool {
        self.cfg.agents_machine().is_some() && self.cfg.capacity == 1
    }

    /// Open the web sign-in door, where `web_door` says to. Failing to is a warning: the agent
    /// works on, signed out of githost's pages.
    fn open_web_door(self: &Arc<Self>) {
        if !self.web_door() {
            return;
        }
        let me = self.clone();
        let opened = crate::web_door::serve(
            crate::web_door::PORT,
            self.cfg.host().to_string(),
            move |next| me.web_session(next),
        );
        if let Err(e) = opened {
            let w = format!(
                "the web sign-in door at 127.0.0.1:{}: {e}",
                crate::web_door::PORT
            );
            record(&self.home, json!({ "warning": w }));
            self.warnings.lock().unwrap().push(w);
        }
    }

    /// Open the machine door (machine_door.rs): in a container whose start gave it a key, and on a person's
    /// own computer with a key of githost-runner's own, which githost reaches through the runner's own
    /// connection (door_bridge.rs), since nothing reaches into a computer. A container without a key keeps it
    /// shut, saying nothing: githost hasn't asked for it. Failing to open is a warning.
    fn open_machine_door(self: &Arc<Self>) {
        let key = if self.cfg.container.is_none() {
            crate::machine_door::own_key()
        } else {
            crate::machine_door::key()
        };
        let Some(door) = crate::machine_door::Door::new(key, OnDoor(self.clone())) else {
            return;
        };
        // Nobody follows a session yet: what an earlier githostd said would keep its plugin writing for nobody.
        for d in std::fs::read_dir(self.home.join("sessions"))
            .into_iter()
            .flatten()
            .flatten()
        {
            crate::follow::nobody_follows(&d.path().join(crate::follow::NOW));
        }
        // What an earlier githostd's tunnels left (tunnel_sshd.rs): their sshds died with it.
        #[cfg(unix)]
        crate::tunnel_sshd::sweep();
        #[cfg(unix)]
        if self.cfg.container.is_some() && !crate::tunnel_sshd::root().1 {
            let w =
                "no tmpfs at /dev/shm: `gh codespace ssh` sessions here get no codespace secrets"
                    .to_string();
            record(&self.home, json!({ "warning": w }));
            self.warnings.lock().unwrap().push(w);
        }
        // githost reaches a container's door at its port, on every address; a computer's, through
        // door_bridge.rs, on loopback at whichever port was free, since one computer may run several
        // githost-runners.
        let inside = self.cfg.container.is_some();
        let at = crate::machine_door::address(inside);
        let port = if inside { crate::machine_door::PORT } else { 0 };
        match crate::machine_door::serve(door.clone(), at, port) {
            Ok(bound) => {
                crate::door_bridge::door_at(bound);
                #[cfg(unix)]
                if inside && let Err(e) = door.serve_ssh_shells(&self.home) {
                    let w = format!(
                        "shells over `gh codespace ssh` here end with their connection: {e}"
                    );
                    record(&self.home, json!({ "warning": w }));
                    self.warnings.lock().unwrap().push(w);
                }
                *self.machine_door.lock().unwrap() = Some(door);
            }
            Err(e) => {
                let w = format!("the machine door on {at}:{port}: {e}");
                record(&self.home, json!({ "warning": w }));
                self.warnings.lock().unwrap().push(w);
            }
        }
    }

    /// The session a person steps into, as `claude attach` opens it: Claude Code's own view of a
    /// background session, where what's typed is the agent's next message and leaving stops nothing.
    /// Only one that's running: attaching to one asleep would start it with nobody having woken it.
    fn door_agent(&self, session: Option<&str>) -> Res<crate::machine_door::Agent> {
        let s = match session {
            None => self.door_session(),
            Some(id) => self.sessions().into_iter().find(|s| s.session == id),
        }
        .ok_or("no agent has a session here")?;
        if s.state != "running" {
            return Err("the agent is asleep".into());
        }
        Ok(crate::machine_door::Agent {
            show: vec![
                self.cfg.claude.clone(),
                "attach".into(),
                s.native.id.clone(),
            ],
            id: s.native.id,
            session: s.session,
        })
    }

    /// Where a page that follows the agent looks (follow.rs). Asleep, it does nothing there's to see, and what it last
    /// said is still there.
    fn door_following(&self, session: Option<&str>) -> Res<crate::machine_door::Following> {
        let s = match session {
            None => self.door_session(),
            Some(id) => self.sessions().into_iter().find(|s| s.session == id),
        }
        .ok_or("no agent has a session here")?;
        Ok(crate::machine_door::Following {
            away: (s.state != "running").then(|| "the agent is asleep".into()),
            record: self.transcript_path(&s),
            now: self.files_dir(&s).join(crate::follow::NOW),
            asking: s.asking.as_ref().map(|a| json!(a)),
            session: s.session,
            folder: s.workdir,
        })
    }

    /// The newest session here, which the machine door shows in an agent's machine.
    fn door_session(&self) -> Option<Session> {
        self.sessions().into_iter().max_by_key(|s| s.started)
    }

    /// Whose the door's folder and shells are: the session asked for, or with none the machine's own.
    /// That's its agent's newest session in an agent's machine, and nobody's in a person's codespace,
    /// however many agents work there.
    fn door_owner(&self, asked: Option<&str>) -> Res<Option<Session>> {
        match asked {
            Some(id) => {
                let s = self.sessions().into_iter().find(|s| s.session == id);
                s.map(Some)
                    .ok_or_else(|| "that agent has no session here".into())
            }
            None if self.cfg.codespace() => Ok(None),
            None => Ok(self.door_session()),
        }
    }

    /// What `of` says of the sessions the door shows, such as the apps that stopped with their agents, each with the
    /// agent's login: on a person's own computer those of the session the door was opened for, and in a machine of
    /// githost's everybody's there, as its ports are.
    fn of_door_sessions<T>(
        &self,
        asked: Option<&str>,
        of: impl Fn(Session) -> Vec<T>,
    ) -> Vec<(String, T)> {
        let one = if self.cfg.container.is_none() {
            match self.door_owner(asked) {
                Ok(Some(s)) => Some(s.session),
                _ => return Vec::new(),
            }
        } else {
            None
        };
        self.sessions()
            .into_iter()
            .filter(|s| one.as_ref().is_none_or(|o| *o == s.session))
            .flat_map(|s| {
                let login = s.agent.login.clone();
                of(s).into_iter().map(move |a| (login.clone(), a))
            })
            .collect()
    }

    /// In a person's codespace, the folder an agent with no session there left, retired or not. Looked up by its login
    /// among those kept here, and never made of it.
    fn left_folder(&self, login: &str) -> Res<PathBuf> {
        let gone = || format!("{login} left no folder here");
        if !self.cfg.codespace() {
            return Err(gone());
        }
        let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if st.sessions.values().any(|s| s.agent.login == login) {
            return Err(format!(
                "{login} has started here again, and works in this folder: open it from your codespace's page"
            ));
        }
        let left = st.ended.get(login).map(|f| f.workdir.clone());
        left.filter(|f| f.is_dir()).ok_or_else(gone)
    }

    /// The folder the machine door shows (`door_owner`): one an agent left (`left_folder`), a session's, in a person's codespace its
    /// repository (their home until that's cloned), or, with no session in an agent's machine, the folder of the agent a visit came for.
    fn door_folder(&self, asked: Option<&str>) -> Res<PathBuf> {
        if let Some(login) = left_by(asked) {
            return self.left_folder(login);
        }
        if let Some(s) = self.door_owner(asked)? {
            return Ok(s.workdir);
        }
        if let Some(repository) = self.own.as_ref().and_then(|o| o.workspace()) {
            return Ok(repository);
        }
        if self.cfg.codespace()
            && let Some(home) = std::env::var_os("HOME")
        {
            return Ok(PathBuf::from(home));
        }
        let login = self
            .visit
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, l)| l.clone())
            .ok_or("no agent's folder is here yet")?;
        let f = folder_for(&self.root(), &login)?;
        if !f.is_dir() {
            return Err("the agent's folder isn't here yet".into());
        }
        Ok(f)
    }

    /// What the agent whose session it is has here of its secrets: those of its last launch (`agents_secrets`), and
    /// the saved keys given to it since (`set_key`).
    fn given_to(&self, session: &str) -> Vec<(String, String)> {
        let given = self.given.lock().unwrap_or_else(PoisonError::into_inner);
        given
            .get(self.given_as(session))
            .cloned()
            .unwrap_or_default()
    }

    /// Where `given` has them: by session in a codespace, and on an agent's own machine for whatever session it
    /// runs, and for what runs there before any.
    fn given_as<'a>(&self, session: &'a str) -> &'a str {
        if self.cfg.codespace() { session } else { "" }
    }

    /// A saved key the agent was just given, set for each command it runs from here (githost#757): its stand-in,
    /// in the file its commands read as they start (`files`). What it began before doesn't have it.
    fn set_key(&self, job: &Job) -> Res<serde_json::Value> {
        const WITHIN: Duration = Duration::from_secs(20);
        let key = job
            .key
            .as_ref()
            .filter(|k| crate::secrets::valid(&k.name))
            .ok_or("a key job names the key")?;
        let session = job.session.as_deref().unwrap_or_default();
        let s = self
            .with_state(|st| st.sessions.get(session).cloned())
            .ok_or("no such session here")?;
        if self.cfg.container.is_none() || crate::secrets::reserved(&key.name, &[]) {
            return Err(format!("{} can't be set here", key.name));
        }
        let given = self.api.agent_key(session, key, WITHIN)?;
        let Some(stand_in) = given.stand_in else {
            let why = given.not_set.unwrap_or_default();
            return Ok(
                json!({ "ok": false, "key": why, "error": format!("{} isn't set", key.name) }),
            );
        };
        // From its start, or a job taken twice. Only what's here says so: an answer can be lost on its way.
        let there = (key.name.clone(), stand_in.clone());
        if self.given_to(session).contains(&there) {
            return Ok(json!({ "ok": true, "key": "already", "hosts": given.hosts }));
        }
        {
            let mut all = self.given.lock().unwrap_or_else(PoisonError::into_inner);
            let mine = all.entry(self.given_as(session).to_string()).or_default();
            mine.retain(|(k, _)| *k != key.name);
            mine.push((key.name.clone(), stand_in));
        }
        // Not there: it hasn't been launched here, and its launch writes it.
        if let Some(dir) = self.secrets_there(&s) {
            self.write_sourced(&s, &dir)?;
        }
        Ok(json!({ "ok": true, "key": "set", "hosts": given.hosts }))
    }

    /// The second of the two files an agent's commands read in a container, in `dir`, with what it's given now
    /// (`files`).
    fn write_sourced(&self, s: &Session, dir: &Path) -> Res<PathBuf> {
        // Held until it's written, so a launch and a key given at once don't leave it without the key.
        let all = self.given.lock().unwrap_or_else(PoisonError::into_inner);
        let given = all.get(self.given_as(&s.session)).map_or(&[][..], |g| g);
        let now = dir.join(SECRETS_NOW);
        crate::util::write_private(&now, exports(given).as_bytes())
            .map_err(|e| format!("the session's secrets file: {e}"))?;
        Ok(now)
    }

    /// The folder its launch wrote its secrets' files in (`secrets_dir`, which would make it anew), if it has.
    fn secrets_there(&self, s: &Session) -> Option<PathBuf> {
        let key = s.files_of.as_deref().unwrap_or(&s.session);
        [
            shm_root(&self.home).join(key),
            crate::config::session_tmp(&self.home, key),
        ]
        .into_iter()
        .find(|d| d.join(SECRETS_NOW).is_file())
    }

    /// In a container, ask githost for the agent's secrets, at each launch: a person's codespace wasn't started for
    /// it, and its own machine may have started long before, so what that one had may have changed since
    /// (githost#815). They take the place of what it had. When they can't be read the launch fails, as its machine
    /// wouldn't start: asked again for `within` first, as that machine's start is. Answers those it isn't given.
    /// Before the launch, and before what it's told is noted, since how long it takes to begin is counted from
    /// then (`stuck`).
    fn agents_secrets(
        &self,
        s: &Session,
        within: Duration,
        over: &AtomicBool,
    ) -> Res<crate::secrets::Told> {
        if self.cfg.container.is_none() {
            return Ok(crate::secrets::Told::default());
        }
        // Nor does a codespace going to sleep wait for it (`rest`).
        let live = || {
            !self.stopping.load(Ordering::Relaxed)
                && !self.resting.load(Ordering::SeqCst)
                && !over.load(Ordering::Relaxed)
        };
        let whose = self.given_as(&s.session).to_string();
        let mut tries = 0;
        loop {
            let before = self.given_to(&s.session);
            let answer = ask_again(within, live, || self.api.agents_secrets(&s.session))
                .map_err(|e| crate::cause::tag(Cause::SecretsUnread, e))?;
            let mut all = self.given.lock().unwrap_or_else(PoisonError::into_inner);
            // A key given while it asked (`set_key`) may be missing from the answer.
            tries += 1;
            if tries < 3 && all.get(&whose).is_some_and(|now| *now != before) {
                continue;
            }
            let mut zones = self.zones.lock().unwrap_or_else(PoisonError::into_inner);
            match answer.zone {
                Some(zone) => zones.insert(whose.clone(), zone),
                None => zones.remove(&whose),
            };
            drop(zones);
            let given = answer.secrets.into_iter().collect();
            let given = crate::secrets::usable(&given, &self.cfg.pass_env);
            all.insert(whose, given);
            return Ok(answer.told);
        }
    }

    /// What each launch waits for githost to say, asked side by side since none needs another's answer: the
    /// session's token, its agent's secrets (`agents_secrets`), and whether its MCP server answers. In a row they
    /// took about twice as long as the slowest (githost#856). Once one is refused, none is asked
    /// again, though an ask already under way is waited for.
    fn ready_to_launch(&self, s: &Session, within: Duration) -> Res<crate::secrets::Told> {
        let over = AtomicBool::new(false);
        let ends = |_: &String| over.store(true, Ordering::Relaxed);
        std::thread::scope(|side| {
            let token = side.spawn(|| self.token_for(&s.session).inspect_err(ends));
            side.spawn(|| self.mcp_answers(s, &over));
            let told = self.agents_secrets(s, within, &over).inspect_err(ends);
            token.join().unwrap()?;
            told
        })
    }

    /// `prompt`, and in a new conversation what to do about a codespace's repository whose history couldn't be
    /// brought: an agent would otherwise find out halfway, from a merge that makes no sense.
    fn telling_history(&self, s: &Session, prompt: String) -> String {
        let words = self.own.as_ref().and_then(|o| o.without_history());
        match words {
            Some(words) if !prompt.is_empty() && self.transcript_path(s).is_none() => {
                format!("{prompt}\n\n{words}")
            }
            _ => prompt,
        }
    }

    /// `prompt`, and in a new conversation that the machine's clock is UTC, where its session doesn't keep the clock of
    /// whoever the agent works for: an organization's agent answers to several people, each on their own.
    fn telling_clock(&self, s: &Session, prompt: String) -> String {
        if prompt.is_empty()
            || self.agents_zone(&s.session).is_some()
            || self.cfg.container.is_none()
            || self.transcript_path(s).is_some()
            || !crate::clock::is_utc(&self.root)
            || self.has_tz(
                s,
                &self
                    .codespace_env(&s.agent.login)
                    .into_iter()
                    .map(|(k, v)| (k, v.into()))
                    .collect(),
            )
        {
            return prompt;
        }
        format!("{prompt}\n\n{}", crate::clock::UTC_WORDS)
    }

    /// `prompt`, with what it isn't given of its secrets when its conversation hasn't been told. Told
    /// only with something else to say: a launch with no words of its own leaves it for the next.
    fn telling_secrets(&self, s: &Session, prompt: String, told: &crate::secrets::Told) -> String {
        if prompt.is_empty() {
            return prompt;
        }
        let names = told.names();
        let new = self.transcript_path(s).is_none();
        let before = self.with_state(|st| {
            st.sessions
                .get_mut(&s.session)
                .map(|x| std::mem::replace(&mut x.secrets_left, names.clone()))
        });
        match told.words() {
            Some(words) if new || before.as_ref() != Some(&names) => {
                format!("{prompt}\n\n{words}")
            }
            _ => prompt,
        }
    }

    /// `prompt`, and what of the agent's home no save could read, once: only the agent can do something about it, and
    /// only while the machine is up. A wake with no words of its own, as by a message its plugin gives it, has them left
    /// for its first tool.
    fn telling_unsaved(&self, prompt: String) -> String {
        if prompt.is_empty() {
            self.leave_unsaved();
            return prompt;
        }
        let (Some(unsaved), Some(coming)) = (&self.unsaved, &self.coming) else {
            return prompt;
        };
        self.hear_unsaved();
        let mut unsaved = unsaved.lock().unwrap_or_else(PoisonError::into_inner);
        self.unsaved_word
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
        let _ = std::fs::remove_file(self.home.join(UNSAVED_WORD));
        prompt + &self.unsaved_words(coming.root(), &std::mem::take(&mut *unsaved))
    }

    /// `unsaved_note`, but its own conversation, which came back as an older copy, said in words before the rest. Only
    /// githost's own machines have any of this, and those have one agent each.
    fn unsaved_words(
        &self,
        root: &Path,
        unsaved: &BTreeMap<String, crate::memory::Unsaved>,
    ) -> String {
        let sessions = self.sessions();
        let own = |rel: &str, u: &crate::memory::Unsaved| {
            let id = rel
                .rsplit('/')
                .next()
                .and_then(|n| n.strip_suffix(".jsonl"));
            u.gone
                && u.older
                && id.is_some_and(|id| sessions.iter().any(|s| s.native.session_id == id))
        };
        let mut rest = unsaved.clone();
        rest.retain(|rel, u| !own(rel, u));
        let older = if rest.len() < unsaved.len() {
            format!("\n\n{OLDER_CONVERSATION}")
        } else {
            String::new()
        };
        older + &unsaved_note(root, &rest)
    }

    /// What the agent has taken from where `leave_unsaved` left it is told. Before a save, which writes down for the next
    /// machine what isn't.
    fn hear_unsaved(&self) {
        let Some(unsaved) = &self.unsaved else {
            return;
        };
        let mut unsaved = unsaved.lock().unwrap_or_else(PoisonError::into_inner);
        let mut word = self
            .unsaved_word
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if !word.is_empty() && !self.home.join(UNSAVED_WORD).exists() {
            unsaved.retain(|rel, _| !word.contains(rel));
            word.clear();
        }
    }

    /// The same for an agent at work, left where its next tool call takes it.
    fn leave_unsaved(&self) {
        let (Some(unsaved), Some(coming)) = (&self.unsaved, &self.coming) else {
            return;
        };
        self.hear_unsaved();
        let unsaved = unsaved.lock().unwrap_or_else(PoisonError::into_inner);
        let mut word = self
            .unsaved_word
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let file = self.home.join(UNSAVED_WORD);
        let now: BTreeSet<String> = unsaved.keys().cloned().collect();
        if now == *word {
            return;
        }
        let part = file.with_extension("part");
        let left = if now.is_empty() {
            std::fs::remove_file(&file)
        } else {
            std::fs::write(&part, self.unsaved_words(coming.root(), &unsaved))
                .and_then(|()| std::fs::rename(&part, &file))
        };
        // What couldn't be left is tried again at the next save.
        if left.is_ok() {
            *word = now;
        }
    }

    /// The time zone the agent whose session it is keeps, where this machine can keep it (clock.rs).
    fn agents_zone(&self, session: &str) -> Option<String> {
        let zones = self.zones.lock().unwrap_or_else(PoisonError::into_inner);
        crate::clock::tz(&self.root, zones.get(self.given_as(session))?)
    }

    /// Whether its session's `TZ` is set already, on purpose: in the `env` its settings have so far, its secrets, the
    /// machine's image, or the settings its program, its person or its repository gives Claude Code.
    fn has_tz(&self, s: &Session, env: &serde_json::Map<String, serde_json::Value>) -> bool {
        use crate::clock::{TZ, set_in};
        let named = |vars: &[(String, String)]| vars.iter().any(|(k, _)| k == TZ);
        let file = |p: PathBuf| std::fs::read(p).is_ok_and(|b| set_in(&b));
        env.get(TZ).is_some_and(|set| set != "")
            || named(&self.given_to(&s.session))
            || named(&self.base_env())
            || s.kit
                .settings
                .as_ref()
                .is_some_and(|k| k.get("env").is_some_and(|e| e[TZ].is_string()))
            || crate::repo_settings::in_clone(&s.cwd()).any(|v| set_in(v.to_string().as_bytes()))
            || [claude_dir().join("settings.json")]
                .into_iter()
                .chain(crate::agents_settings::file(&self.home))
                .any(file)
    }

    /// `plain_door_env`, and for a codespace's person what its setup sets, then their own time zone where nothing
    /// has set one. An agent's has both from its settings.
    fn door_env(&self, asked: Option<&str>) -> Res<Vec<(String, String)>> {
        let mut env = self.plain_door_env(asked)?;
        let agents = left_by(asked).is_none() && asked.is_some();
        if !self.cfg.codespace() || agents {
            return Ok(env);
        }
        if let Some(own) = &self.own {
            let machines = self.base_env();
            for (k, v) in own.environment(&|w| self.own_place(w, env.clone())) {
                // Over what the machine has, and under their secrets and what githost set for them.
                let is = |of: &[(String, String)]| {
                    of.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
                };
                if is(&env) == is(&machines) {
                    env.retain(|(n, _)| *n != k);
                    env.push((k, v));
                }
            }
        }
        if !env.iter().any(|(k, _)| k == crate::clock::TZ) {
            let zone = self.persons_zone.lock().unwrap().clone();
            let zone = zone.and_then(|z| crate::clock::tz(&self.root, &z));
            env.extend(zone.map(|z| (crate::clock::TZ.to_string(), z)));
        }
        Ok(env)
    }

    /// What a shell from the machine door runs with: what Claude Code's session runs with (its
    /// settings' `env` over the runner's plain environment) when it works as one (`door_owner`), or the
    /// plain one.
    fn plain_door_env(&self, asked: Option<&str>) -> Res<Vec<(String, String)>> {
        // In a folder an agent left nobody works but its codespace's person, so it's as in their own.
        let asked = match left_by(asked) {
            Some(login) => self.left_folder(login).map(|_| None)?,
            None => asked,
        };
        let mut env = self.base_env();
        let owner = self.door_owner(asked)?;
        // On an agent's own machine, with no session there too: what runs is the agent's either way.
        let given = match &owner {
            Some(s) => self.given_to(&s.session),
            None if self.cfg.codespace() => Vec::new(),
            None => self.given_to(""),
        };
        let settings = owner.and_then(|s| {
            std::fs::read(self.files_dir(&s).join("settings.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        });
        let vars = settings.as_ref().and_then(|v| v["env"].as_object());
        // The plain environment is somebody else's: in a codespace, its person's.
        if asked.is_some() && vars.is_none() {
            return Err("that agent's settings can't be read here".into());
        }
        if let Some(vars) = vars {
            for (k, v) in vars {
                let Some(v) = v.as_str() else { continue };
                env.retain(|(n, _)| n != k);
                env.push((k.clone(), v.to_string()));
            }
        }
        // Every secret, the sign-in ones too, over whatever stand-in the session's settings had.
        for (k, v) in given {
            env.retain(|(n, _)| *n != k);
            env.push((k, v));
        }
        // Never a session's: marked as that (sweep.rs), it'd be ended when the agent sleeps.
        env.retain(|(n, _)| n != "CLAUDE_ENV_FILE" && n != "GITHOST_SESSION");
        if self.cfg.codespace() && asked.is_none() {
            env.retain(|(n, _)| !self.persons_secrets.iter().any(|(k, _)| k == n));
            env.extend(self.persons_secrets.iter().cloned());
            env.retain(|(n, _)| n != "GITHOST_URL");
            env.push(("GITHOST_URL".into(), self.cfg.host().to_string()));
            env.extend(self.persons_git());
            // As Codespaces sets it, and what the shell's prompt names them by (prompt.sh).
            if let Some(login) = &*self.persons_login.lock().unwrap() {
                env.retain(|(n, _)| n != "GITHUB_USER");
                env.push(("GITHUB_USER".into(), login.clone()));
            }
        }
        Ok(env)
    }

    /// How git in a codespace's person's terminal, and gh through it (gh.sh), signs in to githost as them: it
    /// asks githostd at its own address, as no session (`persons_credential`). Only for githost: every helper
    /// configured before it is cleared for githost's host, and their helpers for anywhere else stay.
    fn persons_git(&self) -> Vec<(String, String)> {
        let host = self.cfg.host();
        let helper = format!(
            "!{} credential --socket {}",
            quote(&self.exe.display().to_string()),
            quote(&self.helper_addr())
        );
        [
            ("GIT_CONFIG_COUNT", "2".into()),
            ("GIT_CONFIG_KEY_0", format!("credential.{host}.helper")),
            ("GIT_CONFIG_VALUE_0", String::new()),
            ("GIT_CONFIG_KEY_1", format!("credential.{host}.helper")),
            ("GIT_CONFIG_VALUE_1", helper),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect()
    }

    /// An `open` job: a person is visiting the machine. Nothing starts; the container stays up for
    /// the visit (`visiting`).
    fn open_visit(&self, job: &Job) -> Res<serde_json::Value> {
        *self.visit.lock().unwrap() = Some((Instant::now(), job.agent.login.clone()));
        // Its files are what they came for, and no agent is launched to make way for.
        self.way.all_wanted.store(true, Ordering::Relaxed);
        Ok(json!({ "ok": true }))
    }

    /// Whether Claude Code brought an asleep session's process back by itself, with no turn under way
    /// (githost#470). Its supervisor does that for one that ended without githostd stopping it, as when
    /// its machine stops under it, once a machine started for a visit lists its sessions. Nobody resumed
    /// it, so it's still asleep. In a turn, or with a person typing in it, it was resumed for real.
    fn brought_back(&self, s: &Session, row: Option<&crate::harness::Row>) -> bool {
        s.state == "asleep"
            && row.is_some_and(|r| r.alive() && r.status.as_deref() == Some("idle"))
            && !self.has_company(s)
    }

    /// Whether githostd has had githost lately. A take waits up to 25 seconds, and is asked again at once.
    fn reaches_githost(&self) -> bool {
        now() - self.reached_at.load(Ordering::Relaxed) <= 30
    }

    /// Whether the plugin says Claude Code has lost githost's server, since the session last came up: a
    /// note from before (a machine that stopped under it) is of a process that's gone.
    fn cut_off_from_githost(&self, s: &Session) -> bool {
        self.cut_off_note(s)
            .and_then(|n| n.since)
            .is_some_and(|ms| ms / 1000 > s.woken.max(s.started))
    }

    fn cut_off_note(&self, s: &Session) -> Option<CutOffNote> {
        let text = std::fs::read(self.files_dir(s).join(CUT_OFF_NOTE)).ok()?;
        serde_json::from_slice(&text).ok()
    }

    /// Whether a person has this session open in a terminal and typed in it lately.
    fn has_company(&self, s: &Session) -> bool {
        let door = self.machine_door.lock().unwrap().clone();
        door.is_some_and(|d| d.with_agent(&s.native.id, VISIT_IDLE))
    }

    /// Whether a person keeps the container up. Someone at work in a terminal or connected over SSH does,
    /// whether or not the machine was woken for them: its agent falling asleep mustn't end what they're
    /// running. So does a visit, once opened, while the machine was used within `VISIT_IDLE` (counting
    /// from the visit's start). A page left open with nobody using it doesn't.
    fn visiting(&self) -> bool {
        let door = self.machine_door.lock().unwrap().clone();
        if door
            .as_ref()
            .is_some_and(|d| d.at_work(VISIT_IDLE) || d.held())
        {
            return true;
        }
        let Some((at, _)) = self.visit.lock().unwrap().clone() else {
            return false;
        };
        let last = door.map_or(at, |d| d.last_activity().max(at));
        last.elapsed() < VISIT_IDLE
    }

    /// A sign-in for the browser of the one session running here, landing on `next`.
    fn web_session(&self, next: &str) -> crate::web_door::Signed {
        let live = self.live.read().unwrap().clone();
        let session = match live.as_slice() {
            [s] => s.clone(),
            [] => {
                return Err((
                    503,
                    "no session is running in this container to sign in".into(),
                ));
            }
            _ => {
                return Err((
                    409,
                    "more than one session runs here, so the door can't tell whose browser this is"
                        .into(),
                ));
            }
        };
        let token = self
            .token_for(&session)
            .map_err(|e| (502, format!("the session's credential: {e}")))?;
        Client::new(self.cfg.host(), &token.token).web_session(&session, next)
    }

    /// The environment `claude` runs in, from nothing: never CLAUDECODE, CLAUDE_CODE_* or AI_AGENT
    /// from wherever the runner was started.
    pub fn base_env(&self) -> Vec<(String, String)> {
        let mut env = env_kept(&self.cfg.pass_env);
        let said = std::fs::read_to_string(IMAGE_ENV).unwrap_or_default();
        // None of the agent's secrets: Claude Code's daemon keeps the environment it was started with, and gives
        // it to every session after, whatever each has of its own (`files`, githost#815).
        env.extend(image_env(&said, &env, &self.cfg.pass_env));
        env
    }

    // ---- credentials ----

    /// The session's current token, minted or renewed when it has less than ten minutes left.
    fn token_for(&self, session: &str) -> Res<Token> {
        if let Some(t) = self.tokens.lock().unwrap().get(session)
            && t.expires_at - now() > 600
        {
            return Ok(t.clone());
        }
        let t = self.api.token(session)?;
        self.tokens
            .lock()
            .unwrap()
            .insert(session.to_string(), t.clone());
        Ok(t)
    }

    /// For the helpers: the login and token of the session whose nonce this is, and in a codespace, asked as no
    /// session, its person's (`persons_credential`). It reads the snapshot (`creds`): no job, reconcile or state
    /// write delays it.
    pub fn lookup(
        &self,
        nonce: &str,
        asker: crate::helper::Asker,
    ) -> Result<(String, String), String> {
        if nonce.is_empty() && self.cfg.codespace() {
            return self.persons_credential();
        }
        let (session, login) = self
            .creds
            .read()
            .unwrap()
            .get(nonce)
            .cloned()
            .ok_or(crate::helper::NOT_HERE)?;
        if asker == crate::helper::Asker::Mcp {
            self.helper_at
                .lock()
                .unwrap()
                .insert(session.clone(), now());
        }
        let t = self
            .token_for(&session)
            .map_err(|e| format!("githost didn't give the session's credential: {e}"))?;
        Ok((login, t.token))
    }

    /// What `git` and `gh` use in a codespace as its person: their own credential, for its one repository,
    /// renewed when it has less than ten minutes left. What githost says instead is said in words; githost not
    /// answering is said as that, never as access ended.
    fn persons_credential(&self) -> Result<(String, String), String> {
        let mut held = self.persons.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((login, t)) = held.as_ref()
            && t.expires_at - now() > 600
        {
            return Ok((login.clone(), t.token.clone()));
        }
        match self.api.persons_credential() {
            Ok(crate::api::PersonsCredential::Given {
                token,
                expires_at,
                login,
            }) => {
                *held = Some((
                    login.clone(),
                    crate::api::Token {
                        token: token.clone(),
                        expires_at,
                        ref_name: None,
                    },
                ));
                Ok((login, token))
            }
            Ok(crate::api::PersonsCredential::None { why, by }) => {
                *held = None;
                Err(persons_refusal(&why, by.as_deref()))
            }
            Err(e) => Err(format!(
                "githost couldn't be asked for your credential just now, so try again in a moment ({e})"
            )),
        }
    }

    // ---- launching ----

    fn files(&self, s: &Session, cwd: &Path) -> Res<(PathBuf, PathBuf)> {
        let dir = self.files_dir(s);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let exe = quote(&self.exe.display().to_string());
        let addr = self.helper_addr();
        let host = self.cfg.host();
        let git_addr = self.git_helper_addr();
        // A running session keeps this command through an upgrade of githostd, so a newer one has to
        // go on answering it (as with `alive`'s). It takes the session's nonce
        // from GITHOST_SESSION, below: any account on the computer can read a command line.
        let helper = format!("!{exe} credential --socket {}", quote(&git_addr));
        let email = s.agent.email.clone();
        let name = s.agent.name.clone();
        let mut env = serde_json::Map::new();
        for (k, v) in [
            ("GITHOST_URL", host.to_string()),
            ("GITHOST_AGENT", s.agent.login.clone()),
            ("GITHOST_SESSION", s.nonce.clone()),
            // Where the plugin notes what githost hasn't counted (`settle_uncounted`).
            (
                "GITHOST_UNCOUNTED",
                dir.join(UNCOUNTED).display().to_string(),
            ),
            // Where it keeps what's going on now, for a page that follows the agent (follow.rs).
            (
                "GITHOST_NOW",
                dir.join(crate::follow::NOW).display().to_string(),
            ),
            // Where it says that Claude Code has lost githost's server (`cut_off_from_githost`).
            (
                "GITHOST_CUT_OFF",
                dir.join(CUT_OFF_NOTE).display().to_string(),
            ),
            // Git asks the runner for the agent's credential on githost, and only there. The
            // empty helper first clears every helper configured before it (system, global, the
            // repository's), so nothing else, like the person's keychain, answers for githost.
            // And what git would otherwise start from a repository's own config, whoever runs git in
            // the session's folders, Claude Code included: this outranks the repository's.
            // A plain `git push` goes to the branch of the same name. On a person's computer the
            // sandbox keeps `.git/config` read-only, so `push -u` can't record an upstream, and
            // without this every plain push after it would be refused for having none.
            ("GIT_CONFIG_COUNT", "7".into()),
            ("GIT_CONFIG_KEY_0", "credential.helper".into()),
            ("GIT_CONFIG_VALUE_0", String::new()),
            ("GIT_CONFIG_KEY_1", format!("credential.{host}.helper")),
            ("GIT_CONFIG_VALUE_1", helper),
            ("GIT_CONFIG_KEY_2", format!("credential.{host}.useHttpPath")),
            ("GIT_CONFIG_VALUE_2", "false".into()),
            ("GIT_CONFIG_KEY_3", "core.fsmonitor".into()),
            ("GIT_CONFIG_VALUE_3", "false".into()),
            ("GIT_CONFIG_KEY_4", "core.pager".into()),
            ("GIT_CONFIG_VALUE_4", "cat".into()),
            ("GIT_CONFIG_KEY_5", "protocol.ext.allow".into()),
            ("GIT_CONFIG_VALUE_5", "never".into()),
            ("GIT_CONFIG_KEY_6", "push.default".into()),
            ("GIT_CONFIG_VALUE_6", "current".into()),
            ("GIT_PAGER", "cat".into()),
            ("GIT_AUTHOR_NAME", name.clone()),
            ("GIT_AUTHOR_EMAIL", email.clone()),
            ("GIT_COMMITTER_NAME", name),
            ("GIT_COMMITTER_EMAIL", email),
            ("GIT_TERMINAL_PROMPT", "0".into()),
        ] {
            env.insert(k.into(), v.into());
        }
        if self.cfg.persons() {
            // Where it says whether a data rule keeps what's said here (`data_rules`).
            env.insert(
                "GITHOST_DATA_RULES".into(),
                dir.join(DATA_RULES).display().to_string().into(),
            );
        }
        if self.web_door() {
            // Where its browser signs in to githost's pages as the agent (web_door.rs).
            env.insert(
                "GITHOST_SIGNIN".into(),
                crate::web_door::address(crate::web_door::PORT).into(),
            );
        }
        // What their person set for agents alone, if anything (agents_settings.rs).
        let theirs = match self.cfg.persons() {
            true => crate::agents_settings::read(&self.home)?,
            false => None,
        };
        let limited = theirs.is_some() || crate::agents_settings::sandboxed(&claude_dir());
        // The platform's settings (handover §1): no worktree isolation (E28), no auto-memory (E30),
        // a sandbox writing only the agent's folder that can reach the runner's socket. Chrome is
        // off by flag (E29); plugins are only the one passed by flag (E27).
        // A temporary folder of the session's own: zsh writes here-documents under TMPPREFIX
        // (/tmp/zsh by default), which the sandbox refuses.
        let tmp = self.tmp_dir(s)?;
        // Everything else the session's shell depends on, set here: the daemon's environment
        // may be another session's (session_env).
        let person = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        for (k, v) in crate::session_env::vars(
            &crate::session_env::Paths {
                tmp: &tmp,
                files: &dir,
                workdir: &s.workdir,
                runner: &exe,
            },
            &person,
            &self.cfg.blank_env,
        )
        .map_err(|e| format!("the session's environment: {e}"))?
        {
            env.insert(k, v.into());
        }
        // What the runner was told to pass on (pass_env): in a container, the stand-ins for the agent's
        // saved keys. Set here too, not only in the daemon's environment, which may be another's.
        for k in &self.cfg.pass_env {
            if let Ok(v) = std::env::var(k) {
                env.insert(k.clone(), v.into());
            }
        }
        // The daemon may be one its person's own Claude Code started, with their secrets.
        for (k, _) in &self.persons_secrets {
            if !env.contains_key(k) {
                env.insert(k.clone(), "".into());
            }
        }
        // Its codespace's containerEnv and remoteEnv, and what its features add: never a name githostd
        // sets or depends on (PATH included), nor over what the session's own settings set. One only
        // set empty (session_env BLANK) isn't set.
        for (k, v) in self.codespace_env(&s.agent.login) {
            if env.get(&k).is_none_or(|set| set == "") {
                env.insert(k, v.into());
            }
        }
        if self.cfg.container.is_some()
            && !self.has_tz(s, &env)
            && let Some(zone) = self.agents_zone(&s.session)
        {
            env.insert(crate::clock::TZ.into(), zone.into());
        }
        // A GitHub sign-in given on purpose stands: the agent's own secret (set below), or the person's in
        // their Claude Code settings.
        let given = self.given_to(&s.session);
        let own = std::fs::read_to_string(claude_dir().join("settings.json")).unwrap_or_default();
        for k in crate::session_env::GITHUB_SIGN_IN {
            if env.get(*k).is_none_or(|set| set != "") {
                continue;
            }
            if given.iter().any(|(name, _)| name == k) {
                env.remove(*k);
            } else if let Some(given) = crate::session_env::github_given(&own, k) {
                env.insert((*k).into(), given.into());
            }
        }
        // In a container the agent's secrets are in two files, both on /dev/shm and never saved (`secrets_dir`),
        // removed when the session ends: one its commands read, whose path is here, and the settings Claude Code
        // is given, for its hooks and the MCP servers it starts (below).
        let secrets = self.secrets_dir(s, &tmp);
        if self.cfg.container.is_some() {
            let f = secrets.join("secrets.sh");
            env.insert("CLAUDE_ENV_FILE".into(), f.display().to_string().into());
        }
        // Whether Claude Code's sandbox is on is the person's setting, as in their own sessions, or in an
        // agent's own container its program's or its repository's. Where it is, the agent's folders, githost
        // and githostd's helper are named so its work and its git go through, and every other host is Claude Code's to decide.
        let mut sandbox = json!({
            "filesystem": {
                "allowWrite": [s.workdir.display().to_string(), tmp.display().to_string()]
            },
            "network": sandbox_network(host, &git_addr)
        });
        if sandbox["network"]
            .as_object()
            .map(|o| o.is_empty())
            .unwrap_or(true)
        {
            sandbox.as_object_mut().unwrap().remove("network");
        }
        // What's closed to it of the other agents here, and of githost-runner's own (apart.rs).
        let apart = self
            .cfg
            .persons()
            .then(|| self.apart(s, cwd, &dir, &tmp, &secrets, limited));
        if self.cfg.persons() {
            // For its commands always as where they're limited: a sandbox can be turned on in more places than are
            // read here, an organization's settings among them, and where it's off this is nothing.
            let commands = self.apart(s, cwd, &dir, &tmp, &secrets, true);
            crate::kit::add(&mut sandbox["filesystem"], commands.sandbox());
        }
        // githost's own tools are allowed, as a program's servers are (kit.rs): githost gives them for
        // the agent's work. Everything else is Claude Code's to decide.
        let mut settings = json!({
            "worktree": { "bgIsolation": "none" },
            "env": env,
            "sandbox": sandbox,
            "permissions": { "allow": ["mcp__githost"] }
        });
        // A session acts only while githostd runs: one left running when githostd was killed is
        // refused every tool, the shell and githost's tools too, until githostd runs again
        // (`helper::answers`). Only sessions githostd starts have it: it's in their own settings.
        // It's a layer, not the boundary: hooks run in the Claude Code they hold, so what holds when
        // this doesn't run is githost's, which refuses deliveries to a session it has asleep and
        // leaves a moved session's token able only to save its work (#229).
        let word = match self.unsaved {
            Some(_) => format!(
                " --word {}",
                quote(&self.home.join(UNSAVED_WORD).display().to_string())
            ),
            None => String::new(),
        };
        let word = match &apart {
            Some(apart) => {
                let f = dir.join(crate::apart::FILE);
                crate::util::write_private(&f, &serde_json::to_vec_pretty(apart).unwrap())
                    .map_err(|e| format!("{}: {e}", f.display()))?;
                format!("{word} --apart {}", quote(&f.display().to_string()))
            }
            None => word,
        };
        settings["hooks"] = json!({ "PreToolUse": [{ "hooks": [{
            "type": "command",
            "command": format!("{exe} alive --socket {}{word} || exit 2", quote(&self.helper_addr())),
            "onFailure": "block"
        }] }] });
        if let Some(c) = &self.cfg.container {
            if !c.codespace {
                // Everything that works on this machine or reads the web, skills (one that names its own
                // `allowed-tools` is refused otherwise, #918), and githost's own tools. Not
                // Claude Code's bypass mode: that asks a person to accept a disclaimer, which isn't
                // githost's to accept for them.
                settings["permissions"] = json!({ "allow": [
                    "Bash", "Read", "Edit", "Write", "NotebookEdit", "Skill", "WebFetch", "WebSearch",
                    "mcp__githost"
                ] });
                // Its repository's own MCP servers, which Claude Code would otherwise ask about, of nobody, before
                // the session begins. Its hooks run by the same word (`begin_in_clone`).
                if cwd != s.workdir {
                    settings["enableAllProjectMcpServers"] = json!(true);
                    // And their tools, which nobody is there to allow either. A `deny` or `ask` rule on one still wins.
                    if let Some(allow) = settings["permissions"]["allow"].as_array_mut() {
                        allow.extend(crate::kit::tools_of(cwd));
                    }
                    // A repository's `disableAllHooks` would take githost's plugin with it: its messages and its budget.
                    settings["disableAllHooks"] = json!(false);
                }
            }
            if c.codespace && cwd != s.workdir {
                // Its own folder, for its notes and its wiki's clone: the session begins in the clone beside those.
                settings["permissions"]["additionalDirectories"] = json!([s.workdir]);
                // Only where it's the repository that turns them off: a person may have done so everywhere.
                if crate::repo_settings::turns_hooks_off(cwd) {
                    settings["disableAllHooks"] = json!(false);
                }
            }
            if c.codespace {
                // On the person's own sign-in, straight to Anthropic, as on their computer.
            } else if s.agent.remote_control {
                // Claude Code signs in with the owner's login (claude_login.rs) and talks to
                // Anthropic itself: Remote Control refuses a token and any other base URL, and
                // needs what "nonessential traffic" turns off.
            } else {
                // Claude Code asks the gateway, which puts the real one in this placeholder's
                // place. A key in the environment would wait for someone to approve it. A helper
                // would win over a token, so there's one or the other.
                if c.claude_token {
                    settings["env"]["CLAUDE_CODE_OAUTH_TOKEN"] = json!("githost-adds-the-token");
                } else {
                    settings["apiKeyHelper"] = json!("echo githost-adds-the-key");
                }
                settings["env"]["ANTHROPIC_BASE_URL"] = json!(format!("{}/claude", c.gateway));
                settings["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = json!("1");
            }
            // Claude Code's own ten tries last about three minutes, and then its turn ends where it
            // was. An hour of them rides out githost, or Claude, being away.
            settings["env"]["CLAUDE_CODE_MAX_RETRIES"] = json!("100");
            // The image's browsers (browsers/browsers.ts), where it has them.
            for k in [
                "GITHOST_BROWSER",
                "GITHOST_PLAYWRIGHT",
                "GITHOST_PLAYWRIGHT_VERSION",
            ] {
                if let Some(v) = person(k) {
                    settings["env"][k] = json!(v);
                }
            }
        }
        // Claude Code's small calls on a model the session may use (ANTHROPIC_SMALL_FAST_MODEL is the
        // older name for the same thing).
        if let Some(m) = &s.agent.small_model {
            settings["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = json!(m);
            settings["env"]["ANTHROPIC_SMALL_FAST_MODEL"] = json!(m);
        }
        // Where Claude refuses the model githost chose, Claude Code goes on with this one; without it
        // each turn fails (2.1.354, against a stand-in's 404, 403 and 400). One set by the person,
        // the program or the repository stands: ours would win over theirs.
        if let Some(m) = &s.agent.fallback_model {
            let own = |p: PathBuf| std::fs::read(p).is_ok_and(|b| names_fallback(&b));
            if !s
                .kit
                .settings
                .as_ref()
                .is_some_and(|k| k.contains_key("fallbackModel"))
                && !own(claude_dir().join("settings.json"))
                && !crate::repo_settings::in_clone(cwd).any(|v| v.get("fallbackModel").is_some())
                && !theirs
                    .as_ref()
                    .is_some_and(|t| t.contains_key("fallbackModel"))
            {
                settings["fallbackModel"] = json!([m]);
            }
        }
        let container = self.cfg.container.is_some();
        let mut settings = match theirs {
            Some(theirs) => {
                let closed = self.closed_settings(&dir, &s.workdir);
                crate::agents_settings::under(settings, theirs, &closed)
            }
            None => crate::kit::settings(settings, &s.kit, !self.cfg.persons()),
        };
        if self.cfg.persons() {
            crate::kit::add(
                &mut settings,
                json!({ "permissions": { "deny": self.closed_keys() } }),
            );
        }
        if let Some(rules) = &s.rules {
            crate::kit::add(&mut settings, rules.now());
        }
        if let Some(newest) = &s.newest {
            let began = s.begins_in.as_deref().unwrap_or(cwd);
            let clone = s.rules.as_ref().map_or(began, |r| &r.clone);
            crate::kit::add(&mut settings, newest.rules(clone));
        }
        let mut mcp = crate::kit::mcp(
            json!({
                "type": "http",
                "url": self.mcp_url()?,
                "headersHelper": format!(
                    "{} token --socket {}",
                    system_quote(&self.exe.display().to_string()),
                    system_quote(&addr)
                )
            }),
            &s.kit,
            container,
        );
        // The repository's own servers, given here where Claude Code would otherwise load the person's with them, which
        // act as the person (`Launch::repositorys`).
        if self.cfg.codespace() && cwd != s.workdir {
            let persons = std::fs::read(claude_dir().join("settings.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            if let Some(all) = mcp["mcpServers"].as_object_mut() {
                // Whole or not at all: a name that's taken is githost's, or its program's.
                for (name, server) in crate::repo_settings::servers_of(cwd, &persons) {
                    all.entry(name).or_insert(server);
                }
            }
        }
        let (sp, mp) = (dir.join("settings.json"), dir.join("mcp.json"));
        crate::util::write_private(&sp, &serde_json::to_vec_pretty(&settings).unwrap())
            .map_err(|e| e.to_string())?;
        crate::util::write_private(&mp, &serde_json::to_vec_pretty(&mcp).unwrap())
            .map_err(|e| e.to_string())?;
        if container {
            let with = self.write_secrets(s, &secrets, settings)?;
            return Ok((with, mp));
        }
        Ok((sp, mp))
    }

    /// The rules that keep an agent from changing what limits it, where its person set limits for agents: their
    /// settings, what a session is given in `dir`, and the files Claude Code adds from the person's own folder
    /// and the agent's, whose lists would add to these. Its commands' sandbox keeps to the same rules.
    /// Of its own folder `workdir`, all that Claude Code would run outside the sandbox at its next start: the hooks
    /// that settings, skills and subagents name, and servers. Its repositories' are in their clones, for it to work on.
    fn closed_settings(&self, dir: &Path, workdir: &Path) -> Vec<String> {
        let mut closed: Vec<String> = [
            crate::agents_settings::file(&self.home).unwrap_or_default(),
            self.home.join("config.json"),
            dir.join("settings.json"),
            claude_dir().join("settings.json"),
            workdir.join(".mcp.json"),
            workdir.join(".claude/**"),
        ]
        .iter()
        .map(|p| crate::agents_settings::no_edit(p))
        .collect();
        closed.push("Edit(.claude/settings*.json)".into());
        closed
    }

    /// The rules against reading what one agent could act as another with, or as this computer: each session's key and
    /// the computer's credential. No agent's work needs them, whoever limits it or not. The sandbox and the hook
    /// before each tool hold the same (`apart`); these are for the commands Claude Code reads the paths of, where
    /// there's no sandbox.
    fn closed_keys(&self) -> Vec<String> {
        let all = crate::config::everyones(&self.home);
        // A project joined after this session began has a home of its own too.
        [self.home.clone(), all.to_path_buf(), all.join("projects/*")]
            .iter()
            .flat_map(|h| KEYS.map(|k| h.join(k)))
            .map(|p| crate::agents_settings::no_read(&p))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    /// Whether the folder agents' folders are in can be closed to them but for their own.
    fn root_closes(&self) -> bool {
        let person = crate::util::person_home();
        crate::apart::closable(&self.root(), Some(&person), &[&self.exe])
    }

    /// What to say where a person limits their agents and has their folders somewhere that can't be closed: they're
    /// open to each other.
    pub fn agents_open(&self) -> Option<String> {
        let limited = matches!(crate::agents_settings::read(&self.home), Ok(Some(_)));
        (self.cfg.persons() && self.cfg.container.is_none() && limited && !self.root_closes()).then(|| {
            format!(
                "Your settings for agents don't keep them out of each other's folders here, because those are in {}, \
                 which has other things of yours too. Set `root` in {} to a folder with nothing else in it",
                self.root().display(),
                self.home.join("config.json").display()
            )
        })
    }

    /// What's closed to `s` of the other agents here and of githost-runner's own, and what of it is the session's and
    /// open. Where its person limits agents (`limited`), that's githost-runner's whole folder, wherever agents' folders
    /// are, and the files with agents' secrets; else what has keys alone, since an agent reaches what its person can.
    fn apart(
        &self,
        s: &Session,
        cwd: &Path,
        dir: &Path,
        tmp: &Path,
        secrets: &Path,
        limited: bool,
    ) -> crate::apart::Apart {
        let mut closed = if limited {
            let mut all = vec![crate::config::everyones(&self.home).to_path_buf()];
            if self.root_closes() {
                all.push(self.root());
            }
            all
        } else {
            crate::apart::keys(&self.home)
        };
        if self.cfg.container.is_some() && on_tmpfs(Path::new(SHM)) {
            closed.push(shm_root(&self.home));
        }
        let mut open = vec![s.workdir.clone(), cwd.to_path_buf(), tmp.to_path_buf()];
        // Its shell's and its git's, which its commands read.
        let mut readable = ["env.sh", "gitconfig", "gitignore"]
            .map(|f| dir.join(f))
            .to_vec();
        if self.cfg.container.is_some() {
            readable.push(secrets.to_path_buf());
        }
        // githost's plugin, which a session goes on with as it was at its launch: every version's is in one folder.
        readable.push(self.home.join("plugin"));
        readable.extend(self.cfg.plugin_dir.clone());
        // To tell its person what holds it.
        readable.extend(crate::agents_settings::file(&self.home));
        readable.push(self.exe.clone());
        // Where its git asks for the agent's sign-in; on Linux that's over TCP (`sandbox_helper`).
        if cfg!(target_os = "macos") {
            readable.push(self.helper_addr().into());
        }
        // Each folder once, and only what's closed around it needs opening.
        let all = closed.clone();
        closed.retain(|c| !all.iter().any(|a| a != c && c.starts_with(a)));
        closed.sort();
        closed.dedup();
        for list in [&mut open, &mut readable] {
            list.retain(|o| closed.iter().any(|c| o.starts_with(c)));
            list.sort();
            list.dedup();
        }
        crate::apart::Apart {
            closed,
            open,
            readable,
            home: self.home.clone(),
        }
    }

    /// In a container, the files in `dir` that have the agent's secrets, and which of them is the settings it's
    /// launched with: `settings`, with the secrets in its `env`. Claude Code gives those to each session's hooks and MCP
    /// servers over whatever its daemon was started with. The ones it would sign in with are for the agent's
    /// commands alone. A name `settings` sets already isn't the secret's to set, for either.
    fn write_secrets(
        &self,
        s: &Session,
        dir: &Path,
        mut settings: serde_json::Value,
    ) -> Res<PathBuf> {
        use crate::session_env::{BLANK, GITHUB_SIGN_IN};
        let blank = |k: &str| {
            BLANK.contains(&k) && !GITHUB_SIGN_IN.contains(&k)
                || self.cfg.blank_env.iter().any(|b| b == k)
        };
        let given = {
            let mut all = self.given.lock().unwrap_or_else(PoisonError::into_inner);
            let given = all
                .entry(self.given_as(&s.session).to_string())
                .or_default();
            given.retain(|(k, _)| {
                CLAUDE_SIGN_IN.contains(&k.as_str())
                    || !blank(k) && settings["env"].get(k).is_none_or(|set| set == "")
            });
            given.clone()
        };
        let written = |f: PathBuf, bytes: &[u8]| {
            crate::util::write_private(&f, bytes)
                .map_err(|e| format!("the session's secrets file: {e}"))?;
            Ok::<_, String>(f)
        };
        // The first is there from the first launch, whatever it has, and reads the second each time: a key given to
        // the agent while it works goes in that one. Claude Code may keep what it read of the first, so that one
        // never changes.
        let now = self.write_sourced(s, dir)?;
        written(dir.join("secrets.sh"), sourcing(&now).as_bytes())?;
        let base = self.base_env();
        let mut had = self.had.lock().unwrap_or_else(PoisonError::into_inner);
        not_given(&mut settings["env"], &had, &base);
        for (k, v) in given {
            if !CLAUDE_SIGN_IN.contains(&k.as_str()) {
                had.insert(k.clone());
                settings["env"][k] = v.into();
            }
        }
        drop(had);
        written(
            dir.join("settings.json"),
            &serde_json::to_vec_pretty(&settings).unwrap(),
        )
    }

    /// Where githost serves MCP: asked once, when a session first needs it. A session with no
    /// tools of githost's can't work, so it isn't launched without this.
    /// Waits, up to MCP_WAIT, for githost's MCP server to answer at the session's address, before
    /// Claude Code dials it. Claude Code dials a session's servers once, as it starts: one it
    /// can't reach then stays failed for the whole session, and the agent never reads its session
    /// or what's sent to it (githost#470). A computer waking from sleep, or changing networks, can
    /// start one before its network is back. Past MCP_WAIT, Claude Code starts anyway, and
    /// githost's page says what's sent to it isn't getting through.
    /// `over`: the launch it's for won't be, so there's nothing to wait for.
    fn mcp_answers(&self, s: &Session, over: &AtomicBool) {
        let Ok(url) = self.mcp_url() else { return };
        let api = &self.api;
        if !wait_until(MCP_WAIT, || {
            over.load(Ordering::Relaxed) || api.answers(&url, MCP_ASK)
        }) {
            record(
                &self.home,
                json!({ "session": s.session, "warning": format!("githost's MCP server didn't answer at {url} in {} seconds: Claude Code starts without it", MCP_WAIT.as_secs()) }),
            );
        }
    }

    fn mcp_url(&self) -> Res<String> {
        let mut known = self.mcp.lock().unwrap();
        if let Some(url) = &*known {
            return Ok(url.clone());
        }
        let url = self.api.me()?.mcp_url;
        mcp_allowed(self.cfg.host(), &url)?;
        *known = Some(url.clone());
        Ok(url)
    }

    /// Where the session's secrets file goes: a folder of its own on /dev/shm, memory, when that's a
    /// tmpfs, so it's never on the disk a snapshot or a save could take (codespaces' prebuild
    /// snapshots hold the root filesystem for 30 days); else its temporary folder `tmp`, which
    /// nothing saves either. Made 0700, and removed with the session's temporary folder
    /// (`remove_tmp`).
    fn secrets_dir(&self, s: &Session, tmp: &Path) -> PathBuf {
        let key = s.files_of.as_deref().unwrap_or(&s.session);
        if !on_tmpfs(Path::new(SHM)) {
            return tmp.to_path_buf();
        }
        private_dir_in(&shm_root(&self.home), key).unwrap_or_else(|| tmp.to_path_buf())
    }

    /// Remove a session's temporary folder, what's left of its clones being made, and its secrets'
    /// folder on /dev/shm.
    fn remove_tmp(&self, key: &str) {
        let _ = std::fs::remove_dir_all(staging_dir(&self.home, key));
        let _ = std::fs::remove_dir_all(crate::config::session_tmp(&self.home, key));
        let _ = std::fs::remove_dir_all(shm_root(&self.home).join(key));
    }

    /// The session's temporary folder (writable in its sandbox), made if missing.
    fn tmp_dir(&self, s: &Session) -> Res<PathBuf> {
        let key = s.files_of.as_deref().unwrap_or(&s.session);
        let d = crate::config::session_tmp(&self.home, key);
        std::fs::create_dir_all(&d).map_err(|e| format!("{}: {e}", d.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700));
        }
        Ok(d)
    }

    /// `told`: what it's told of its secrets. The caller has it from `ready_to_launch`, which is also the wait for what
    /// Claude Code needs of githost.
    fn launch(&self, s: &Session, prompt: String, told: &crate::secrets::Told) -> Res<Launch> {
        // Whatever asks for its sign-in from here on is this launch's. Going by the time instead would miss one that
        // asked before Claude Code's command came back, which can take half a minute beside a large history.
        self.helper_at.lock().unwrap().remove(&s.session);
        // Launched again: a stop from before is no longer what its process being gone would mean,
        // and no turn of this launch has ended yet.
        let size = self
            .transcript_path(s)
            .and_then(|p| std::fs::metadata(p).ok())
            .map_or(0, |m| m.len());
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.stopped_here = false;
                x.swept = false;
                x.turned = false;
                x.launched_size = size;
            }
        });
        if s.agent.remote_control {
            self.ready_for_remote_control(s)?;
        } else if self.cfg.agents_machine().is_some() {
            // The owner's login here, from a session under Remote Control: an unsandboxed session
            // could read it. It's given back first (the file gone, the lease let go, spent), and
            // this launch goes to a new container (#56).
            if self.holds_login() {
                self.give_back_login();
                return Err(SPENT.into());
            }
            if !self
                .login
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .others
            {
                self.set_login(|l| l.others = true);
            }
        }
        // Once for the whole launch: its clone may come back between two looks.
        let cwd = s.cwd();
        let (settings, mcp) = self.files(s, &cwd)?;
        // Trusting the agents' root covers a folder only while it isn't a git repository: one that
        // has become a clone takes its trust from itself, and `claude` refuses it ("Workspace not
        // trusted"), as a resume did on run.githost.ai. So such a folder is trusted itself, looked at
        // before each launch since it can become one between two. Any other needs no line of its own in
        // the person's file (tried with Claude Code 2.1.348 on Linux and a Mac). Another session may
        // write that line away before Claude Code reads it: `Claude::launches` sees to that.
        if let Err(e) = std::fs::create_dir_all(&s.workdir)
            .map_err(|e| e.to_string())
            .and_then(|()| crate::trust::trust_if_repository(&cwd))
        {
            record(
                &self.home,
                json!({ "warning": format!("trusting {}: {e}", cwd.display()) }),
            );
        }
        // The one-time "Enable Remote Control?" can't be asked of a session with no terminal, as
        // `claude --bg` starts it; the owner said yes by opting the agent in. Only in a container:
        // on a person's own computer the state file is theirs, and so is the question, for every
        // session they start there. `state_file` is githostd's own HOME's, which is the sessions'
        // in a container (they run as githostd's user); a launch as another user would need its own.
        if s.agent.remote_control
            && self.cfg.agents_machine().is_some()
            && let Err(e) = crate::trust::consent_to_remote_control(&crate::trust::state_file())
        {
            record(
                &self.home,
                json!({ "warning": format!("answering Remote Control's question: {e}") }),
            );
        }
        // Last, once nothing above can fail: what's marked as told has been.
        let prompt = self.telling_history(s, prompt);
        let prompt = self.telling_secrets(s, prompt, told);
        let prompt = self.telling_clock(s, prompt);
        let prompt = self.telling_unsaved(prompt);
        Ok(Launch {
            trusts: self.cfg.container.is_some().then(|| self.root()),
            repositorys: cwd != s.workdir && self.cfg.agents_machine().is_some(),
            prompt,
            session_uuid: s.native.session_id.clone(),
            name: s.agent.login.clone(),
            settings,
            mcp,
            env: self.base_env(),
            remote_control: s.agent.remote_control,
            model: s.agent.model.clone(),
            effort: s.agent.effort.clone(),
            rechosen: false,
            // On a computer a wake gives no flags, and Claude Code reads the settings afresh.
            mode_now: (self.cfg.codespace()
                && self.cfg.permission_mode.is_none()
                && self.cfg.setting_sources.is_none())
            .then(|| {
                crate::claude_code::mode_now(
                    &claude_dir(),
                    &cwd,
                    crate::agents_settings::file(&self.home).as_deref(),
                )
            })
            .flatten(),
            workdir: cwd,
        })
    }

    /// What a session under Remote Control needs before it's launched. Its spend never passes the
    /// door, so githost's plugin, which holds each request at the budget, is the only thing that
    /// stops it: no plugin, no launch. In a container, the owner's Claude login from the store,
    /// written where Claude Code reads it (claude_login.rs).
    fn ready_for_remote_control(&self, s: &Session) -> Res<()> {
        if !s.plugin {
            return Err(crate::cause::tag(
                Cause::NoPlugin,
                format!(
                    "{} is under Remote Control, whose spend doesn't pass githost's door, and its session \
                 doesn't run githost's plugin, which is then the only thing holding it to its budget. \
                 Renew it: a new session starts with the plugin",
                    s.agent.login
                ),
            ));
        }
        let Some(c) = self.cfg.agents_machine() else {
            // On a person's own computer, and in their codespace, Claude Code is on that person's own login already.
            return Ok(());
        };
        // Given once per container start: a later launch here (a wake after a sleep) uses the
        // lease and the file it has; once given back or lost, a new container start is needed.
        {
            let login = self.login.lock().unwrap_or_else(PoisonError::into_inner);
            if login.spent || login.others {
                return Err(SPENT.into());
            }
            if login.held.is_some() && crate::claude_login::read(&self.person).is_some() {
                return Ok(());
            }
        }
        // No sign-in for the model: the session can't start, and that's the credential's.
        let credential = |e: String| crate::cause::tag(Cause::Credential, e);
        let (pair, generation) = crate::claude_login::Store::new(c.login_door())
            .take()
            .map_err(|e| {
                if e == crate::claude_login::NEXT_START {
                    self.set_login(|l| l.spent = true);
                    return SPENT.into();
                }
                credential(e)
            })?;
        crate::claude_login::write(&self.person, &pair).map_err(credential)?;
        self.set_login(|l| {
            l.held = Some(Held {
                known: crate::claude_login::expires_at(&pair).unwrap_or(0),
                generation,
                renewed: Instant::now(),
            })
        });
        Ok(())
    }

    /// Change what's held, and write down what a githostd started again here needs of it.
    fn set_login(&self, change: impl FnOnce(&mut Login)) {
        let mut l = self.login.lock().unwrap_or_else(PoisonError::into_inner);
        change(&mut l);
        let f = LeaseFile {
            boot: container_start(),
            held: l.held.is_some(),
            generation: l.held.as_ref().map_or(0, |h| h.generation),
            known: l.held.as_ref().map_or(0, |h| h.known),
            spent: l.spent,
            others: l.others,
        };
        if let Err(e) = crate::util::write_private(
            &self.home.join(LEASE_FILE),
            serde_json::to_string(&f).unwrap_or_default().as_bytes(),
        ) {
            record(
                &self.home,
                json!({ "warning": format!("writing down the Claude login's lease: {e}") }),
            );
        }
    }

    /// A session under Remote Control's link, from its terminal, waited for up to `wait` (it's
    /// printed once Remote Control connects, which can be after `claude --bg` returns). Kept on the
    /// session, so the next report carries it; not found, the next tick looks again. With a `wait`
    /// the session was just launched, so what was known before is gone.
    fn note_remote_link(&self, session: &str, wait: Duration) -> Option<String> {
        let s = self.sessions().into_iter().find(|x| x.session == session)?;
        if !s.agent.remote_control {
            return None;
        }
        let env = self.base_env();
        let began = Instant::now();
        let seen = loop {
            let seen = self.claude.remote_link(&s.native, &env);
            if matches!(seen, Some(RemoteSeen::Live(_))) || began.elapsed() >= wait {
                break seen;
            }
            std::thread::sleep(Duration::from_millis(500));
        };
        let launched = !wait.is_zero();
        let (url, before) = if launched {
            (None, None)
        } else {
            (s.remote_control_url.clone(), s.remote_control_link.clone())
        };
        let url = match &seen {
            Some(RemoteSeen::Live(u)) => Some(u.clone()),
            _ => url,
        };
        let link = match &seen {
            Some(seen) => Some(RemoteLink::seen(before, seen, now() * 1000)),
            None => before,
        };
        if link == s.remote_control_link && url == s.remote_control_url {
            return url;
        }
        if let Some(l) = &link
            && link != s.remote_control_link
        {
            record(
                &self.home,
                json!({ "session": session, "agent": s.agent.login, "remote_control": l }),
            );
        }
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(session) {
                x.remote_control_url = url.clone();
                x.remote_control_link = link;
            }
        });
        url
    }

    /// Look at the links of the sessions running under Remote Control: each one not known yet, and
    /// the others every `link_look_secs`.
    fn look_at_links(&self) {
        let due = {
            let mut at = self.links_looked.lock().unwrap();
            let due = now() - *at >= self.cfg.link_look_secs as i64;
            if due {
                *at = now();
            }
            due
        };
        for s in self.sessions() {
            if s.agent.remote_control
                && s.state == "running"
                && (due || s.remote_control_link.is_none())
            {
                self.note_remote_link(&s.session, Duration::ZERO);
            }
        }
    }

    /// Whether a job would launch a session under Remote Control in a container whose login is
    /// spent. It isn't answered: githostd ends the container (`run`), and the job, unheard, comes
    /// to a new one, whose start the store gives the login to.
    fn needs_new_container(&self, job: &Job) -> bool {
        if self.cfg.agents_machine().is_none()
            || !matches!(job.kind.as_str(), "start" | "resume" | "wake" | "fresh")
        {
            return false;
        }
        // Not under Remote Control, where the owner's login is: given back before anything of
        // the job runs, and the job comes to a new container.
        if !job.agent.remote_control {
            if self.holds_login() {
                self.give_back_login();
                return true;
            }
            return false;
        }
        let (spent, others) = {
            let l = self.login.lock().unwrap_or_else(PoisonError::into_inner);
            (l.spent, l.others)
        };
        // After a session not under Remote Control, it's spent from here: the container ends
        // once nothing runs (`run`), and the job comes to a new one.
        if others && !spent {
            self.set_login(|l| l.spent = true);
        }
        spent || others
    }

    /// Each tick: whether somebody is signed in to Claude here, for githost to hold what would start in a
    /// codespace until they are, and to say it of any other computer. Claude Code is asked, when its files
    /// changed or now and then. The sign-in is never read: only when its file changed. Not in an agent's own
    /// container, whose sign-in is githost's to give.
    fn look_at_sign_in(&self) {
        if !self.tells_sign_in() {
            return;
        }
        let changed = |p: PathBuf| p.metadata().and_then(|m| m.modified()).ok();
        let files = [self.sign_in_changed(), changed(crate::trust::state_file())];
        {
            let was = self.sign_in.lock().unwrap();
            // Signed in, its state file changes with every turn and says nothing new; signed out, it's where
            // a Console account's sign-in shows, or one kept elsewhere (a Mac's is in its keychain).
            let same = match was.signed_in {
                Some(true) => files[0] == was.files[0],
                _ => files == was.files,
            };
            // A codespace's agents wait for the answer, so there it's asked until there is one.
            let answered = was.signed_in.is_some() || !self.cfg.codespace();
            if same && now() - was.asked < SIGN_IN_AGAIN_SECS && answered {
                return;
            }
        }
        let said = crate::claude_code::signed_in(&self.cfg.claude, &self.base_env());
        let mut s = self.sign_in.lock().unwrap();
        // A sign-in, or Claude Code's renewal of one: the disk saved before it may hold one that no longer
        // works. Not at the first look, which finds what the disk came with.
        let new = s.asked != 0 && files[0].is_some() && files[0] != s.files[0];
        s.refused = s.refused.filter(|at| files[0] == Some(*at));
        s.signed_in = if s.refused.is_some() {
            Some(false)
        } else {
            said
        };
        (s.files, s.asked) = (files, now());
        if new && s.signed_in == Some(true) {
            self.disk.want();
        }
    }

    /// Whether githost is told who's signed in here: anywhere but an agent's own container.
    fn tells_sign_in(&self) -> bool {
        self.cfg.codespace() || self.cfg.container.is_none()
    }

    /// In a codespace, Claude refused a turn for want of a sign-in it takes: nobody is signed in, as far
    /// as an agent is concerned, until Claude Code writes another.
    fn sign_in_refused(&self) {
        let at = self.sign_in_changed();
        if self.cfg.codespace() && at.is_some() {
            let mut s = self.sign_in.lock().unwrap();
            (s.refused, s.signed_in, s.files[0]) = (at, Some(false), at);
        }
    }

    /// When Claude Code last wrote its sign-in here.
    fn sign_in_changed(&self) -> Option<SystemTime> {
        crate::claude_login::file(&self.person)
            .metadata()
            .and_then(|m| m.modified())
            .ok()
    }

    /// What githost asks of a codespace before it decides to save or stop it: whether it's resting, and when
    /// the sign-in last changed (ms), so a disk saved before that is saved again.
    pub fn codespace_state(&self) -> serde_json::Value {
        let at = self
            .sign_in_changed()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        json!({
            "resting": self.resting.load(Ordering::SeqCst),
            "signed_in": self.sign_in.lock().unwrap().signed_in,
            "sign_in_at": at,
        })
    }

    /// githost is about to save this codespace's disk and stop it: no more work is taken, what's under way
    /// finishes, each agent is put to sleep and githost told, and the disk has everything. An error leaves it
    /// working, and says why. `rise` undoes it.
    pub fn rest(&self) -> Res<()> {
        self.resting.store(true, Ordering::SeqCst);
        if let Err(e) = self.all_asleep() {
            self.rise();
            return Err(e);
        }
        // githost keeps it for as long as this sleeps: what's here that a delete would lose.
        // Both looks at once, so its sleep waits for one look's time.
        std::thread::scope(|both| {
            both.spawn(|| self.look_at_folders());
            if self.cfg.codespace() {
                *self.unpushed.lock().unwrap() = Some(self.unpushed_here());
            }
        });
        let _ = self.report();
        // SAFETY: takes nothing and can't fail.
        #[cfg(unix)]
        unsafe {
            libc::sync()
        };
        Ok(())
    }

    /// Every agent here asleep, once the jobs under way are done. Nothing more may be being taken.
    fn all_asleep(&self) -> Res<()> {
        if !wait_until(REST_WAIT, || self.at_work.load(Ordering::SeqCst) == 0) {
            return Err("a job here is still under way".into());
        }
        self.put_to_sleep();
        if self.running() > 0 {
            return Err("an agent here couldn't be put to sleep".into());
        }
        Ok(())
    }

    /// `run`, its machine noted as in use each minute until it's done, so githost doesn't put it to sleep in the middle.
    fn while_used<R>(&self, run: impl FnOnce() -> R) -> R {
        std::thread::scope(|s| {
            let (over, wait) = std::sync::mpsc::channel::<()>();
            s.spawn(move || {
                while wait.recv_timeout(Duration::from_secs(60))
                    == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    if let Some(door) = self.machine_door.lock().unwrap().clone() {
                        door.note(crate::machine_door::Use::Sign);
                    }
                }
            });
            let ran = run();
            drop(over);
            ran
        })
    }

    /// Make a person's codespace ready to work in (own_codespace.rs), and then let agents start. It asks
    /// githost what the codespace is opened on until it answers. Where githost doesn't say, there's nothing
    /// to do.
    #[cfg(any(unix, test))]
    fn open_codespace(&self) {
        let Some(own) = &self.own else { return };
        let live = || !self.stopping.load(Ordering::Relaxed);
        let mut told = false;
        let opened = loop {
            match self.api.opened() {
                Ok(opened) => break opened,
                Err(e) if !told => {
                    told = true;
                    record(
                        &self.home,
                        json!({ "codespace": "asking what it's opened on", "why": e }),
                    );
                }
                Err(_) => {}
            }
            std::thread::sleep(Duration::from_secs(5));
            if !live() {
                return;
            }
        };
        if let Some(opened) = opened {
            self.persons_login.lock().unwrap().clone_from(&opened.login);
            self.page.lock().unwrap().clone_from(&opened.page);
            if let Some(git) = &opened.git {
                self.name_commits(git);
            }
            // Somebody's own `retry-setup` may have come first.
            let _turn = own.turn();
            self.make_ready(own, &opened, None, &|_| {});
        }
        if live() {
            self.set_up.store(true, Ordering::SeqCst);
        }
    }

    /// What a person opening a shell here is told of the agents their Stop holds; none when it holds none.
    #[cfg(any(unix, test))]
    pub(crate) fn held_line(&self) -> Option<String> {
        crate::own_codespace::held_line(
            &self.held.lock().unwrap(),
            self.page.lock().unwrap().as_deref(),
        )
    }

    /// Its setup, begun or gone on with, with the access of `session`'s agent, or its person's with none.
    fn make_ready(
        &self,
        own: &crate::own_codespace::OwnCodespace,
        opened: &crate::own_codespace::Opened,
        session: Option<&str>,
        say: &dyn Fn(&crate::own_codespace::Setup),
    ) {
        let live = || !self.stopping.load(Ordering::Relaxed);
        let machine = crate::own_codespace::Machine {
            root: workspaces(),
            start: container_start(),
            missing: image_missing(),
            logs: vec![
                crate::devcontainer::CREATION_LOG.into(),
                self.home.join("own-codespace.log"),
            ],
            cache: self.home.join("features"),
            clone: &|r, to| self.clone_own(r, to, session, &live),
            large: &|r, work| {
                if let Ok((_, env)) = self.own_origin(r, session) {
                    self.large_files(work, &env, &live);
                }
            },
            history: &|r, work, by| self.history_own(r, work, by, session, &live),
            // With what a terminal of its person's has, or of `session`'s agent.
            place: &|w| {
                let env = self.plain_door_env(session);
                self.own_place(w, env.unwrap_or_else(|_| self.base_env()))
            },
            shells: &|dc, place, env| self.write_shell(dc, place, env),
            live: &live,
            told: &|s| {
                record(&self.home, json!({ "setup": s }));
                // Before githost hears it's over: it may answer with work.
                if s.over() {
                    self.set_up.store(true, Ordering::SeqCst);
                    // What it made shouldn't have to be made twice if the machine dies before its next
                    // save. Once a codespace: a wake finds it over already, and tells nothing.
                    self.disk.want();
                }
                say(s);
                let _ = self.report();
            },
        };
        // A setup under way is a sign of use, so the codespace doesn't sleep in the middle of it.
        let ran = self.while_used(|| own.open(opened, &machine));
        if let Err(e) = ran {
            record(
                &self.home,
                json!({ "warning": format!("this codespace's setup: {e}") }),
            );
        }
    }

    /// Whose the person's commits here are, in their own git config, where they haven't said.
    #[cfg(any(unix, test))]
    fn name_commits(&self, git: &crate::own_codespace::Git) {
        let Ok(env) = self.plain_door_env(None) else {
            return;
        };
        let config = |args: &[&str]| {
            crate::sys::command("git")
                .args(["config", "--global"])
                .args(args)
                .env_clear()
                .envs(env.iter().map(|(k, v)| (k, v)))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        };
        for (key, value) in [("user.name", &git.name), ("user.email", &git.email)] {
            if !config(&["--get", key]) {
                config(&[key, value]);
            }
        }
    }

    /// `githost-runner retry-setup`: the setup that failed, or ran without its history, run again for its person,
    /// or for the agent whose session's nonce this is, with that one's own access. Says each step, then how it
    /// ended; true once set up.
    pub fn retry_setup(&self, nonce: Option<&str>, say: &dyn Fn(&str)) -> bool {
        use crate::own_codespace::Setup;
        let run = || -> Res<bool> {
            let own = self
                .own
                .as_ref()
                .ok_or("This isn't a person's codespace.")?;
            let session = match nonce {
                None => None,
                Some(n) => Some(
                    self.sessions()
                        .into_iter()
                        .find(|s| s.nonce == n)
                        .ok_or("That agent has no session here.")?
                        .session,
                ),
            };
            let session = session.as_deref();
            let _turn = own.try_turn().ok_or("The setup is still running.")?;
            // Before anything changes: an agent whose access can't be read runs nothing.
            self.door_env(session)?;
            let opened = self
                .api
                .opened()
                .map_err(|e| format!("githost can't be reached, so nothing was run: {e}"))?
                .ok_or("githost doesn't say what this codespace is opened on.")?;
            let now = match own.setup_file() {
                None => None,
                Some((file, path)) => {
                    let text = std::fs::read_to_string(&file)
                        .map_err(|e| format!("{path} can't be read: {e}"))?;
                    let dc = self.api.read_devcontainer(&path, &text)?;
                    if dc.recovery {
                        // The first note is why; the rest is of a codespace made with the file as it is.
                        return Err(dc.notes.into_iter().next().unwrap_or_default());
                    }
                    Some(dc)
                }
            };
            own.again(now, session.is_some())?;
            if let Some(s) = own.setup() {
                say(&own.step_line(&s));
                let _ = self.report();
            }
            let first = own.setup();
            self.make_ready(own, &opened, session, &|s| {
                if !s.over() && Some(s) != first.as_ref() {
                    say(&own.step_line(s));
                }
            });
            Ok(match own.setup() {
                Some(Setup::Done) => {
                    say("The setup finished. A new terminal has what it set.");
                    true
                }
                Some(Setup::Failed { why, log }) => {
                    say(&format!(
                        "It failed again: {why}\nThe log: {}",
                        log.display()
                    ));
                    false
                }
                _ => {
                    say("The codespace is stopping. The setup goes on when it's back.");
                    false
                }
            })
        };
        run().unwrap_or_else(|e| {
            say(&e);
            false
        })
    }

    /// A codespace's repository cloned as its person, or as `session`'s agent: its newest commits alone, so that its
    /// files are there in seconds, and whole when that can't be had.
    ///
    /// Two commits, not one: git takes the last it has for the first there ever was, so with one, an amend loses its
    /// parent and a revert deletes every file. More would only move that further back, and one big commit among them
    /// can cost as much as the whole (program#489: 2 s at two, 25 s at five).
    fn clone_own(
        &self,
        r: &crate::own_codespace::Repository,
        to: &Path,
        session: Option<&str>,
        live: &dyn Fn() -> bool,
    ) -> Res<crate::own_codespace::Cloned> {
        let (url, env) = self.own_origin(r, session)?;
        self.files_first(url, &env, Some(&r.branch), to, live)
    }

    /// `clone_own`, of `url` with `env`: on `branch`, or the repository's default one.
    fn files_first(
        &self,
        url: String,
        env: &[(String, String)],
        branch: Option<&str>,
        to: &Path,
        live: &dyn Fn() -> bool,
    ) -> Res<crate::own_codespace::Cloned> {
        use crate::own_codespace::Cloned;
        let newest = self
            .newest_commits(&url, env, branch, to, live)
            .and_then(|cloned| {
                if cloned != Cloned::Branch {
                    return Ok(cloned);
                }
                let every = ["fetch", "-q", "--tags", "origin"];
                crate::clones::git(&to.join(".git"), &every, env, None).map(|_| Cloned::Whole)
            });
        match newest {
            Ok(cloned) => return Ok(cloned),
            Err(e) if !live() => return Err(e),
            Err(e) => record(
                &self.home,
                json!({ "clone_failed": url, "depth": 2, "why": e }),
            ),
        }
        let mut args: Vec<String> = vec!["clone".into(), "-q".into()];
        args.extend(branch.map(|b| format!("--branch={b}")));
        args.extend(["--".into(), url, to.display().to_string()]);
        clone_tried(&args, env, to, live).map(|()| Cloned::Whole)
    }

    /// The newest commits of `url`, cloned to `to` in one try: `Whole` where that's all there is.
    fn newest_commits(
        &self,
        url: &str,
        env: &[(String, String)],
        branch: Option<&str>,
        to: &Path,
        live: &dyn Fn() -> bool,
    ) -> Res<crate::own_codespace::Cloned> {
        use crate::own_codespace::Cloned;
        let _ = std::fs::remove_dir_all(to);
        let to_said = to.display().to_string();
        // A repository with nothing in it has no branch to name, and opens as an empty clone on the
        // branch the person chose, so their first push makes it.
        if is_empty_repository(url, env) {
            let mut args: Vec<String> = vec![];
            if let Some(branch) = branch {
                args.extend(["-c".into(), format!("init.defaultBranch={branch}")]);
            }
            args.extend(["clone", "-q", "--", url, &to_said].map(String::from));
            return clone_tried(&args, env, to, live).map(|()| Cloned::Whole);
        }
        let mut args: Vec<String> = vec!["clone".into(), "-q".into()];
        args.extend(branch.map(|b| format!("--branch={b}")));
        args.extend(["--depth=2", "--", url, &to_said].map(String::from));
        clone_watched(&args, env, to, CLONE_STALL, live)?;
        // A depth narrows what later fetches bring to this one branch.
        let every = [
            "config",
            "remote.origin.fetch",
            crate::history::EVERY_BRANCH,
        ];
        let git_dir = to.join(".git");
        crate::clones::git(&git_dir, &every, &[], None)?;
        Ok(if git_dir.join("shallow").exists() {
            Cloned::Files
        } else {
            Cloned::Branch
        })
    }

    /// The rest of a codespace's repository, brought into its clone at `work` as whoever cloned it: a whole clone at
    /// `by`, which githost streams from the packs it stores, joined to it (history.rs).
    fn history_own(
        &self,
        r: &crate::own_codespace::Repository,
        work: &Path,
        by: &Path,
        session: Option<&str>,
        live: &dyn Fn() -> bool,
    ) -> Res<()> {
        let (url, env) = self.own_origin(r, session)?;
        self.history_from(&url, &env, work, by, live)
    }

    /// `history_own`, of `url` with `env`.
    fn history_from(
        &self,
        url: &str,
        env: &[(String, String)],
        work: &Path,
        by: &Path,
        live: &dyn Fn() -> bool,
    ) -> Res<()> {
        let [set, packs] = crate::history::IN_PACKS;
        let args = [
            set,
            packs,
            "clone",
            "-q",
            "--bare",
            "--",
            url,
            &by.display().to_string(),
        ]
        .map(String::from);
        clone_tried(&args, env, by, live)?;
        if crate::history::join(work, by, || self.memory_within(None))? {
            return Ok(());
        }
        // Its branch was rewritten since its files came. githost may still have what it was made on, and git asks for it.
        crate::clones::git(
            &work.join(".git"),
            &["fetch", "-q", "--unshallow", "origin"],
            env,
            None,
        )
        .map(|_| ())
    }

    /// Where a codespace's repository is, and the environment its git runs in as its person, or as `session`'s agent.
    fn own_origin(
        &self,
        r: &crate::own_codespace::Repository,
        session: Option<&str>,
    ) -> Res<(String, Vec<(String, String)>)> {
        let mut env = self.plain_door_env(session)?;
        env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
        Ok((
            format!("{}/{}.git", self.cfg.host().trim_end_matches('/'), r.name),
            env,
        ))
    }

    /// Where a codespace's setup runs, and what it runs with before what the setup's file adds.
    fn own_place(
        &self,
        workspace: &Path,
        base_env: Vec<(String, String)>,
    ) -> crate::devcontainer::Place {
        use sha2::Digest;
        let kept = |k: &str, or: &str| std::env::var(k).unwrap_or_else(|_| or.into());
        crate::devcontainer::Place {
            workspace: workspace.to_path_buf(),
            user: kept("USER", "agent"),
            home: kept("HOME", "/").into(),
            id: crate::util::hex(&sha2::Sha256::digest(
                workspace.as_os_str().as_encoded_bytes(),
            ))[..32]
                .to_string(),
            base_env,
            pass_env: self.cfg.pass_env.clone(),
        }
    }

    /// Whether an agent may start or wake here now.
    pub fn stands_by(&self) -> bool {
        !self.cfg.codespace()
            || (self.known.load(Ordering::SeqCst) && self.choice.lock().unwrap().on)
    }

    /// Whether an agent's start would be taken now: standing by, and a person's codespace set up first
    /// (`open_codespace`), so none works in a repository still being made ready.
    fn starts_now(&self) -> bool {
        self.stands_by() && self.set_up.load(Ordering::SeqCst)
    }

    /// Whether `job` may be run now: in a codespace that isn't standing by, or isn't set up yet, only what
    /// ends or stops an agent. One not taken is held by githost and offered again.
    fn takes(&self, job: &Job) -> bool {
        !matches!(job.kind.as_str(), "start" | "wake" | "resume" | "fresh") || self.starts_now()
    }

    /// The person's choice, made in this codespace: stand by for their agents, or stop, which puts those
    /// at work here to sleep. githost is told at once, since its record decides. An error is that it
    /// couldn't be: the choice holds here meanwhile, and is said with the next report that reaches it.
    pub fn stand_by(&self, yes: bool) -> Res<()> {
        *self.chose_at.lock().unwrap() = Some(Instant::now());
        self.choosing(|c| c.choose(yes));
        record(&self.home, json!({ "standing_by": yes }));
        // Before the agents are asleep too: they can take a while, and nothing should be sent meanwhile.
        let told = self.report();
        if !yes && !self.choice.lock().unwrap().on {
            if let Err(e) = self.all_asleep() {
                record(&self.home, json!({ "warning": format!("stopping: {e}") }));
            }
            let _ = self.report();
        }
        told
    }

    /// Whether githost has answered for whatever was last chosen here.
    pub fn choice_heard(&self) -> bool {
        self.known.load(Ordering::SeqCst) && !self.choice.lock().unwrap().owes()
    }

    /// Change the choice, keeping it on the disk before anything goes by it.
    fn choosing<T>(&self, change: impl FnOnce(&mut Choice) -> T) -> T {
        let mut c = self.choice.lock().unwrap();
        let was = c.clone();
        let out = change(&mut c);
        if *c != was {
            let kept = serde_json::to_vec(&*c)
                .map_err(|e| e.to_string())
                .and_then(|b| {
                    crate::util::write_private(&self.home.join(STANDING_BY), &b)
                        .map_err(|e| e.to_string())
                });
            if let Err(e) = kept {
                record(
                    &self.home,
                    json!({ "warning": format!("keeping the choice to stand by: {e}") }),
                );
            }
        }
        out
    }

    /// githost's word on whether this codespace stands by, `said` it or not. Whether there's more to say.
    fn hear_choice(&self, stands: Option<Stands>, said: Option<bool>) -> bool {
        let was = self.choice.lock().unwrap().on;
        let more = self.choosing(|c| match (stands, said) {
            // An agent's own container started as a codespace by hand (tests/system/walk-own-codespace.ts).
            (None, _) => {
                c.alone();
                false
            }
            (Some(s), Some(again)) => c.answered(s, again),
            (Some(s), None) => {
                c.heard(s);
                c.owes()
            }
        });
        let first = !self.known.swap(true, Ordering::SeqCst);
        if was && !more && !first && !self.choice.lock().unwrap().on {
            record(
                &self.home,
                json!({ "standing_by": false, "from": "githost" }),
            );
            self.stopped_elsewhere.store(true, Ordering::SeqCst);
            self.say_here(crate::sign_in::STOPPED_ELSEWHERE);
        }
        // Pressed on a page, not typed here: githost-runner is put in front where its person can see it,
        // in a terminal of its own beside whatever they have open, so a sign-in it needs is there. The first answer
        // is no press: a person's first terminal asks for it, and opens on githost-runner by it (`OnDoor::first`).
        if said.is_none() && !was && !first && self.opens_on_runner(false) {
            self.open_runner();
        }
        more
    }

    /// githost-runner in a new terminal for whoever has one open here (machine_door.rs `open_running`).
    fn open_runner(&self) {
        #[cfg(unix)]
        if let Some(door) = self.machine_door.lock().unwrap().clone() {
            let home = self.home.clone();
            std::thread::spawn(move || {
                if let Err(e) = door.open_running("githost-runner") {
                    record(
                        &home,
                        json!({ "warning": format!("githost-runner's terminal: {e}") }),
                    );
                }
            });
        }
    }

    /// In a codespace that has just come up: ask githost whether it stands by. Its disk may be from before
    /// its person last chose. False until githost has answered.
    fn choice_known(&self) -> bool {
        self.known.load(Ordering::SeqCst) || self.report().is_ok()
    }

    /// A githost-runner is in front in `terminal`: ending that one on its page stops it, as Ctrl-C does.
    pub fn front_in(&self, terminal: &str) {
        self.in_front.lock().unwrap().push(terminal.to_string());
    }

    /// It's no longer in front there. True when it was, and it's in front nowhere now.
    pub fn front_gone(&self, terminal: &str) -> bool {
        let mut front = self.in_front.lock().unwrap();
        let Some(i) = front.iter().position(|t| t == terminal) else {
            return false;
        };
        front.remove(i);
        front.is_empty()
    }

    /// Whether a person's first terminal here should open on githost-runner: a codespace whose person has
    /// it stand by (one made for agents does from the start, and any after a sleep), with nobody signed in to
    /// Claude and githost-runner in front in no terminal. It leads them through that sign-in; once there is one,
    /// agents start without it, and the terminal is theirs (program#489). Where githost's word isn't in yet, `ask` waits for it.
    fn opens_on_runner(&self, ask: bool) -> bool {
        self.cfg.codespace()
            && self.in_front.lock().unwrap().is_empty()
            && (if ask {
                self.choice_known()
            } else {
                self.known.load(Ordering::SeqCst)
            })
            && self.choice.lock().unwrap().on
            && !self.seems_signed_in()
    }

    /// Whether somebody is signed in to Claude here, as Claude Code last said. Before it has, as after a wake,
    /// whether it keeps a sign-in.
    fn seems_signed_in(&self) -> bool {
        let said = self.sign_in.lock().unwrap().signed_in;
        said.unwrap_or_else(|| self.sign_in_changed().is_some())
    }

    /// Do `f` once githost has taken a report from this githostd, and its jobs' socket is open or has had
    /// its few seconds: what the computer's page says then is what it says here, not seconds ahead of it.
    pub fn when_heard(&self, f: impl FnOnce() + Send + 'static) {
        *self.on_heard.lock().unwrap_or_else(PoisonError::into_inner) = Some(Box::new(f));
    }

    /// Have the person sign in to Claude Code while this computer is already on githost, so its page says what
    /// it waits for and not that it's offline (githost#639). Called before `run`, which takes no job until
    /// `open` has returned. Then what it found is asked afresh and said.
    pub fn signs_in(self: &Arc<Self>, open: impl FnOnce(&Self) + Send + 'static) {
        self.signing_in.store(true, Ordering::SeqCst);
        let me = self.clone();
        std::thread::spawn(move || {
            open(&me);
            me.sign_in.lock().unwrap().asked = 0;
            me.look_at_sign_in();
            me.signing_in.store(false, Ordering::SeqCst);
            if !me.stopping.load(Ordering::Relaxed) {
                let _ = me.report();
            }
        });
    }

    pub fn signing_in(&self) -> bool {
        self.signing_in.load(Ordering::SeqCst)
    }

    /// Whether Claude Code is missing, too old or refuses to start here, so no agent can start yet.
    pub fn wants_claude(&self) -> bool {
        self.claude_wanting.lock().unwrap().is_some()
    }

    /// Whether it's on its way out: stopped, or taken off githost.
    pub fn ending(&self) -> bool {
        self.stopping.load(Ordering::Relaxed) || self.removed.load(Ordering::Relaxed)
    }

    /// What stops every agent from starting here now, in githost's words (packages/lib/src/cannot-start.ts).
    /// Only what's certain: Claude Code saying nobody is signed in can be wrong, and is `claude_signed_in`'s.
    fn cannot_start(&self) -> Option<&'static str> {
        if self.wants_claude() {
            return Some("claude-missing");
        }
        if self.untrusted() {
            return Some("not-trusted");
        }
        self.signing_in().then_some("signing-in")
    }

    fn say_if_heard(&self) {
        if !self.heard.load(Ordering::SeqCst) || self.cannot_start().is_some() {
            return;
        }
        let f = self
            .on_heard
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(f) = f {
            f();
        }
    }

    /// What agents do here from now on, a line each, for a githost-runner in front.
    pub fn tell_me(&self) -> std::sync::mpsc::Receiver<String> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(tx);
        rx
    }

    /// githost's name, as a person says it.
    fn site(&self) -> &str {
        let host = self.cfg.host();
        host.split_once("://").map_or(host, |(_, name)| name)
    }

    fn say_here(&self, line: &str) {
        self.told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|t| t.send(line.to_string()).is_ok());
    }

    /// The agents at work here now, by login.
    pub fn at_work_here(&self) -> Vec<String> {
        self.sessions()
            .into_iter()
            .filter(|s| s.state == "running")
            .map(|s| s.agent.login)
            .collect()
    }

    /// Whether somebody is signed in to Claude here, asked now.
    pub fn signed_in_now(&self) -> Option<bool> {
        self.sign_in.lock().unwrap().asked = 0;
        self.look_at_sign_in();
        self.sign_in.lock().unwrap().signed_in
    }

    /// Whether somebody is signed in to Claude here, as last heard. It follows Claude Code's own files (`tick`).
    pub fn signed_in(&self) -> bool {
        self.sign_in.lock().unwrap().signed_in == Some(true)
    }

    /// Take work again: what githost was about to stop is wanted after all.
    pub fn rise(&self) {
        self.resting.store(false, Ordering::SeqCst);
        *self.unpushed.lock().unwrap() = None;
    }

    /// Each tick, in a container: a login Claude Code refreshed goes back to the store, so the next
    /// container (a wake, a renew) starts from it and not from a refresh token already spent; and
    /// the lease is renewed each minute, or at once when the file's token has expired unrefreshed
    /// (Claude Code's own refresh failed: the store may have a new login for it). The answer may be
    /// a new login (`reseed`), or that it's lost or forgotten (`lose_login`). The store is asked
    /// with no lock held: a slow answer holds up nothing else.
    fn keep_login(&self) {
        self.ask_store(true);
    }

    /// Only a refresh put back, as the lease is about to be let go: a renewal would gain nothing, and
    /// a store that hangs would cost it thirty seconds. False while the store hasn't answered for one.
    fn keep_refresh(&self) -> bool {
        self.ask_store(false)
    }

    /// `keep_login`'s call to the store, or `keep_refresh`'s. False while the file holds a refresh the
    /// store hasn't answered for.
    fn ask_store(&self, renew: bool) -> bool {
        let Some(c) = self.cfg.agents_machine() else {
            return true;
        };
        let Some((known, generation, since)) = self
            .login
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .held
            .as_ref()
            .map(|h| (h.known, h.generation, h.renewed.elapsed()))
        else {
            return true;
        };
        let due = renew
            && (since >= LEASE_RENEW
                || (since >= LEASE_RETRY
                    && crate::claude_login::expired(&self.person, crate::util::now() * 1000)));
        let store = crate::claude_login::Store::new(c.login_door());
        let (answer, at, refreshed) = match crate::claude_login::refreshed(&self.person, known) {
            Some((pair, at)) => (store.put(&pair, generation), at, true),
            None if due => (store.renew(generation), known, false),
            None => return true,
        };
        use crate::claude_login::Answer;
        match answer {
            Ok(Answer::Held { .. }) => self.set_login(|l| {
                if let Some(h) = l.held.as_mut().filter(|h| h.generation == generation) {
                    h.known = h.known.max(at);
                    h.renewed = Instant::now();
                }
            }),
            Ok(Answer::Reseeded { pair, generation }) => self.reseed(&pair, generation),
            Ok(Answer::Lost) => self.lose_login(LOGIN_LOST),
            Ok(Answer::Gone) => self.lose_login(LOGIN_GONE),
            // Not answered: tried again next tick. Unanswered for five minutes, the lease lapses,
            // and the next answer says it's lost.
            Err(e) => {
                record(&self.home, json!({ "warning": e }));
                return !refreshed;
            }
        }
        true
    }

    /// The owner set a new login, and the store gave it to this lease (claude_login.rs): the
    /// sessions under Remote Control here are stopped, the new pair written, the lease taken on
    /// under its generation, and the sessions brought back on it (`claude respawn`: the same
    /// Remote Control link). Stopped first, so no Claude Code still holding the old pair refreshes
    /// it over the new one. A session that can't be brought back sleeps, and its next wake brings it
    /// back on the new login.
    fn reseed(&self, pair: &serde_json::Value, generation: i64) {
        let env = self.base_env();
        let running: Vec<Session> = self
            .sessions()
            .into_iter()
            .filter(|s| s.agent.remote_control && s.state == "running")
            .collect();
        for s in &running {
            if let Err(e) = self.stop_here(s, &env) {
                record(&self.home, json!({ "session": s.session, "warning": e }));
            }
        }
        if let Err(e) = crate::claude_login::write(&self.person, pair) {
            record(&self.home, json!({ "warning": e }));
            self.lose_login(
                "the owner's Claude login was set again and couldn't be written here, so its \
                 sessions under Remote Control were put to sleep",
            );
            return;
        }
        self.set_login(|l| {
            l.held = Some(Held {
                known: crate::claude_login::expires_at(pair).unwrap_or(0),
                generation,
                renewed: Instant::now(),
            });
        });
        record(
            &self.home,
            json!({ "login": "the owner's Claude login was set again: its sessions under Remote Control restarted on it" }),
        );
        for s in &running {
            match self
                .ready_to_launch(s, SECRETS_WAIT_TICK)
                .and_then(|told| self.launch(s, String::new(), &told))
                .and_then(|l| self.claude.wake(&s.native, &l))
            {
                Ok(native) => self.with_state(|st| {
                    if let Some(x) = st.sessions.get_mut(&s.session) {
                        x.native = native;
                        x.launched_at = Some(now());
                    }
                }),
                Err(e) => {
                    // Asleep at the next tick, and its next wake brings it back here, on the new login.
                    record(&self.home, json!({ "session": s.session, "warning": e }));
                }
            }
        }
    }

    /// This container no longer has the login (`why`, `LOGIN_LOST` or `LOGIN_GONE`). The file goes
    /// first, before anything is said, so nothing here refreshes a chain another holds and no
    /// session keeps a working login. Then the sessions under it are stopped, not ended: the next
    /// tick puts each to sleep with its conversation, the container (spent) ends once nothing runs,
    /// and what next wakes one comes to a new container, where it goes on as its agent is now: on
    /// the login again if it's set and Remote Control is on, on the setup-token if it's off.
    fn lose_login(&self, why: &str) {
        crate::claude_login::remove(&self.person);
        self.set_login(|l| {
            l.held = None;
            l.spent = true;
        });
        record(&self.home, json!({ "warning": why }));
        self.stop_remote_control(why);
    }

    /// Stop the sessions under Remote Control here, keeping their conversations (`lose_login`).
    fn stop_remote_control(&self, why: &str) {
        let env = self.base_env();
        for s in self.sessions() {
            if s.agent.remote_control && s.state == "running" {
                record(
                    &self.home,
                    json!({ "session": s.session, "agent": s.agent.login, "stopping": why }),
                );
                if let Err(e) = self.stop_here(&s, &env) {
                    record(&self.home, json!({ "session": s.session, "warning": e }));
                }
            }
        }
    }

    /// When a session under Remote Control ends here, unless another here still runs under it.
    fn let_go_of_login(&self, ended: &str) {
        let others = self
            .sessions()
            .iter()
            .any(|x| x.session != ended && x.agent.remote_control && x.state == "running");
        if !others {
            self.give_back_login();
        }
    }

    /// Whether the owner's login is here: its lease held, or its file on disk.
    fn holds_login(&self) -> bool {
        self.login
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .held
            .is_some()
            || crate::claude_login::file(&self.person).exists()
    }

    /// Its last refresh kept, the lease given back and the file gone: when the last session under
    /// it ends, and when githostd stops (a container ending with its session asleep gives it back
    /// too, so the next container's start isn't refused while the lease runs out).
    fn give_back_login(&self) {
        let Some(c) = self.cfg.agents_machine() else {
            return;
        };
        let holding = self
            .login
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .held
            .is_some();
        if !holding {
            // A file without a lease (a githostd started again after losing it): gone too.
            if crate::claude_login::file(&self.person).exists() {
                crate::claude_login::remove(&self.person);
                self.set_login(|l| l.spent = true);
            }
            return;
        }
        // Once the file's gone nothing can keep the refresh in it, and its owner would have to sign in
        // again, so a store that can't take it now is asked a few times more.
        let mut waits = LAST_REFRESH_AGAIN.into_iter();
        while !self.keep_refresh() {
            let Some(wait) = waits.next() else {
                break;
            };
            std::thread::sleep(wait);
        }
        let still = self
            .login
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .held
            .is_some();
        if still && let Err(e) = crate::claude_login::Store::new(c.login_door()).release() {
            record(&self.home, json!({ "warning": e }));
        }
        crate::claude_login::remove(&self.person);
        self.set_login(|l| {
            l.held = None;
            l.spent = true;
        });
    }

    /// Whether Claude Code has listed a session's process as alive since its last wake.
    fn seen_up(&self, s: &Session) -> bool {
        self.listed_alive
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&s.session)
            .is_some_and(|at| *at >= s.woken)
    }

    /// Whether a session woken for a message is still to hear it. Such a wake says nothing to it (its plugin fetches
    /// the message), so it has no words to be waited for by: it's waited for until it finishes a turn, or githostd
    /// stops it itself.
    fn yet_to_hear(&self, s: &Session) -> bool {
        let finished = || {
            self.transcript_path(s)
                .is_some_and(|p| answered_since(&p, s.turn_from) && !crate::harness::mid_turn(&p))
        };
        s.woken > 0 && !s.stopped_here && self.unheard(s).is_none() && !finished()
    }

    /// Whether a session woken lately may still be on its way up: its process hasn't been listed as alive since.
    /// For a while it may only not be listed yet. After that, for as long as an agent launched with words is given, it's
    /// slow if something of it runs, and calling it gone would end that and lose the message it was woken for
    /// (githost#1015). With nothing there it has failed, and githost wakes it again. Once seen up, it's gone as soon as
    /// it's listed as gone.
    fn coming_up(&self, s: &Session, listed_at: i64) -> bool {
        let within = |secs: u64| s.woken + i64::try_from(secs).unwrap_or(i64::MAX / 2) > listed_at;
        !self.seen_up(s)
            && self.yet_to_hear(s)
            && (within(self.cfg.listed_secs)
                || within(self.cfg.begin_secs) && sweep::started(&s.nonce))
    }

    /// Whether githost's plugin answered its last turn in its model's place, for want of githost.
    fn kept_from_model(&self, s: &Session) -> bool {
        self.transcript_path(s)
            .is_some_and(|p| crate::harness::kept_from_model(&p))
    }

    /// What a session was launched with and hasn't answered, as its conversation has it.
    fn unheard<'a>(&self, s: &'a Session) -> Option<&'a Words> {
        s.unheard.as_ref().filter(|w| {
            !self
                .transcript_path(s)
                .is_some_and(|p| answered_since(&p, w.at))
        })
    }

    /// Note what a session is about to be launched with (`Session::unheard`).
    fn telling(&self, session: &str, text: String) -> String {
        self.told(session, &text, false);
        text
    }

    fn told(&self, session: &str, text: &str, again: bool) {
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(session) {
                x.unheard = (!text.is_empty()).then(|| Words {
                    at: now(),
                    text: text.into(),
                    again,
                });
            }
        });
    }

    /// How far the session got on what it was last told, as its conversation has it.
    fn begun(&self, s: &Session, w: &Words) -> Begun {
        self.transcript_path(s)
            .map_or(Begun::No, |p| crate::harness::begun_since(&p, w.at))
    }

    /// Told twice, it asked its model nothing either time.
    fn never_began(&self, s: &Session) -> bool {
        self.unheard(s)
            .is_some_and(|w| w.again && self.begun(s, w) != Begun::Asked)
    }

    /// Whether a running session has had long enough to begin on what it was told, and hasn't.
    /// Claude Code's own word for it (idle, busy) isn't asked: one that's stuck can say either.
    fn stuck(&self, s: &Session, w: &Words) -> bool {
        let long = |secs: u64| i64::try_from(secs).unwrap_or(i64::MAX);
        let wait = long(self.cfg.begin_secs);
        let wait = match self.begun(s, w) {
            Begun::Asked => return false,
            Begun::Told => wait,
            // Nothing of it yet: a slow computer is given longer the second time.
            Begun::No => wait.saturating_mul(if w.again { 2 } else { 1 }),
        };
        // Claude Code writing there is getting ready, however slowly.
        let wrote = self.project_dir(s).and_then(|d| newest_write(&d));
        now() - w.at >= long(self.cfg.begin_most_secs)
            || now() - w.at.max(wrote.unwrap_or(0)) >= wait
    }

    /// Stop a session that never began on what it was told, and give it the same words again, once.
    /// In its own conversation if it has one, else in a new one: it has said nothing to lose. Called
    /// with the agent's lock held.
    fn begin_again(&self, s: &Session, w: &Words, env: &[(String, String)]) -> Res<()> {
        self.launch_again(s, Some(w), env, false)
    }

    /// Stop a session that hasn't signed in to githost, and launch it again, once, with the words it was
    /// last told: with none of githost's tools, its plugin keeps it from its model. The flags are given
    /// again too, in case Claude Code resumed it without them. Called with the agent's lock held.
    fn again_for_githost(&self, s: &Session, env: &[(String, String)]) -> Res<()> {
        self.launch_again(s, s.unheard.as_ref(), env, true)
    }

    fn launch_again(
        &self,
        s: &Session,
        w: Option<&Words>,
        env: &[(String, String)],
        flags: bool,
    ) -> Res<()> {
        let mut s = s.clone();
        // Noted first: whatever becomes of this, it isn't tried a third time.
        if let Some(w) = w {
            self.told(&s.session, &w.text, true);
        }
        self.stop_and_wait(&s, env)?;
        self.sweep_left(&s);
        let (behind, waiting) = self.plan_behind(&s, &s.owed)?;
        let told = w.map_or_else(String::new, |w| match self.begun(&s, w) {
            Begun::No => w.text.clone(),
            _ => given_again(&w.text),
        }) + &waiting;
        let there = self.transcript_path(&s).is_some();
        let plugin = if there {
            self.resumes_with_plugin(s.plugin || flags)
        } else {
            s.native.session_id = crate::util::uuid();
            self.budget_plugin().is_ok()
        };
        if s.agent.budget && !plugin {
            return Err("it has a budget, and nothing would count what it spends".into());
        }
        let secrets = self.ready_to_launch(&s, SECRETS_WAIT_TICK)?;
        self.key_apart(&mut s);
        let mut l = self.launch(&s, told, &secrets)?;
        l.rechosen = flags;
        // Again, as it's launched: what its last process wrote as it ended isn't this one's.
        if let Some(w) = w {
            self.told(&s.session, &w.text, true);
        }
        let native = if there {
            self.claude.wake(&s.native, &l)?
        } else {
            self.claude.start(&l)?
        };
        self.leave_behind(&s.session, behind);
        self.with_state(|st| {
            if native.session_id != s.native.session_id {
                st.copied_from
                    .insert(native.session_id.clone(), s.native.session_id.clone());
            }
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.native = native.clone();
                x.launched_at = Some(now());
                x.remote_control_url = None;
                x.plugin = plugin;
            }
        });
        Ok(())
    }

    /// Stop a session's process as githostd's own act: noted on the session first, so the tick doesn't
    /// take its process gone for a crash (githost#240).
    fn stop_here(&self, s: &Session, env: &[(String, String)]) -> Res<()> {
        // Before the stop: Claude Code may end what it started, and the sweep ends the rest.
        let apps = sweep::apps_of(&s.nonce, &s.workdir, false);
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                // Asked to stop a second time, its apps may be gone already.
                if !x.stopped_here || !apps.is_empty() {
                    x.apps_stopped = apps;
                }
                x.stopped_here = true;
            }
        });
        self.claude.stop(&s.native, env)
    }

    /// Stop what a session whose process is gone left running, noted on the session first: on an agent's own machine a
    /// clone being made for it ends here too, and hasn't failed (githost#970).
    fn sweep_left(&self, s: &Session) -> Vec<sweep::Swept> {
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.swept = true;
            }
        });
        let grace = Duration::from_secs(5);
        if self.clones_in_parts() {
            sweep::sweep(&s.nonce, &s.workdir, &[], grace)
        } else {
            sweep::sweep_but_clones(&s.nonce, &s.workdir, grace)
        }
    }

    /// Stop a session's process, and see it gone: a conversation resumed while Claude Code still
    /// takes it for running goes on in a copy.
    fn stop_and_wait(&self, s: &Session, env: &[(String, String)]) -> Res<()> {
        let alive = || -> Res<bool> {
            Ok(self.claude.list(env)?.iter().any(|r| {
                (r.session_id.as_deref() == Some(&s.native.session_id)
                    || (!s.native.id.is_empty() && r.id.as_deref() == Some(&s.native.id)))
                    && r.alive()
            }))
        };
        if !alive()? {
            return Ok(());
        }
        let stopped = self.stop_here(s, env);
        if stopped.is_err() {
            // Claude Code couldn't end it, as when its background service hangs.
            return self.gone(s, &stopped, env);
        }
        let began = Instant::now();
        while alive()? {
            if began.elapsed() > Duration::from_secs(10) {
                return Err("it's still running 10 s after it was stopped".into());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Ok(())
    }

    fn prompt(&self, job: &Job) -> String {
        let mut p = if job.kind == "resume" {
            format!(
                "You were stopped, and you're started again: this conversation goes on where it \
                 stopped. You are {} on githost ({}), in a new session. {QUOTED}",
                job.agent.login,
                self.cfg.host()
            )
        } else {
            format!(
                "Begin. You are {} on githost ({}). {QUOTED}",
                job.agent.login,
                self.cfg.host()
            )
        };
        if let Some(g) = &job.goal {
            // Set with the start, by whoever started it; a goal set since, by someone the job doesn't say.
            let by = (job.kind != "resume")
                .then_some(job.by.as_deref())
                .flatten();
            p += &goal_line(g, by);
        }
        if job.worked_before {
            p += &worked_line(job.moved_from.is_some() || job.stopped_on.is_some());
        }
        // In a container nobody answers this session's terminal (the first run's turns ended in
        // questions and sat blocked). On a person's computer, they may be watching it in their own
        // Claude Code (`claude attach`) and type into it (#164), but nothing says they are.
        p += if self.cfg.codespace() {
            "\nYou're in a codespace of the person who made it, who may be watching this session and may \
             type into it, and other agents may be working here too. When you need something from a \
             person, ask on githost (a comment on your goal, or a mention), then end your turn: their \
             answer wakes you."
        } else if self.cfg.container.is_some() {
            "\nNo one watches this terminal. When you need a person, ask on githost (a comment \
             on your goal, or a mention), then end your turn: their answer wakes you."
        } else {
            "\nYou're on the computer of the person who runs it, who may be watching this session and \
             may type into it. When you need something from a person, ask on githost (a comment on \
             your goal, or a mention), then end your turn: their answer wakes you."
        };
        p += &format!(
            "\nAn app you leave running, detached or not, stops when you go to sleep, about {} minutes after your latest \
             turn ends. Say so to anybody you tell about it, and stop one that nobody needs. A build or a \
             test run left in the background keeps you up for {} hours at most.",
            crate::harness::WAITING_SECS / 60,
            crate::harness::COMMAND_SECS / 3600
        );
        p += &to_show(
            self.cfg.transcripts,
            self.cfg.container.is_some() && std::env::var_os("GITHOST_BROWSER").is_some(),
        );
        // Every image of githost's has gh.sh there; a person's own computer may have a gh of its own.
        if self.cfg.container.is_some() && Path::new("/usr/local/bin/gh").exists() {
            p += GH_LINE;
        }
        if self.cfg.container.is_some() && Path::new("/usr/local/bin/docker").exists() {
            p += DOCKER_LINE;
        }
        // Nobody may be there to answer, so what Claude Code won't allow unasked is refused. The
        // person can allow it only if they hear which one.
        p += "\nIf a tool you need is refused, say in your githost status which one and what it was \
              for, then carry on without it where you can: the person who can allow it reads that.";
        // In a container only the home is kept across sleeps, and Claude Code's own guidance sends
        // scratch work to $CLAUDE_JOB_DIR/tmp, which isn't: agents cloned and built venvs there and
        // remade them at every wake, leaving the runner's clones unused (sh-sysdog's break-it run 3).
        if self.memory.is_some()
            && let Ok(folder) = folder_for(&self.root(), &job.agent.login)
        {
            p += &format!(
                "\nYour folder, {}, is kept while you sleep; $CLAUDE_JOB_DIR/tmp and other \
                 temporary folders aren't. Keep clones, virtual environments and anything you'll want \
                 after a wake in your folder{}. Build \
                 caches (cargo's registry, pnpm's store, target/, node_modules) aren't kept either, so \
                 the first build after a wake fetches them again, and `--offline` fails until it has.",
                folder.display(),
                if job.repos.is_empty() {
                    ""
                } else {
                    ": the repositories you were given are cloned there"
                }
            );
        }
        // Else it takes an empty folder for its code, and reports on that (githost#938). A conversation that goes on
        // has its folder already.
        if job.repos.is_empty() && job.kind != "resume" {
            p += &format!(
                "\nThis start named no repository, so none was cloned for you, and your folder itself isn't one. If your \
                 work needs code, githost's `repos` tool lists your repositories, and `git clone {}/<owner>/<name>.git` \
                 in your folder gets one. If you can't tell which one is meant, ask.",
                self.cfg.host()
            );
        }
        if let Some(taken) = &job.taken_over {
            p += &taken_line(taken);
        }
        if let Some(from) = &job.moved_from {
            p += &moved_line(from, &job.agent.login);
        }
        if let Some(from) = &job.stopped_on {
            p += &stopped_line(from, &job.agent.login);
        }
        if let Some(at) = &job.asked_at {
            p += &late_line(at, job.by.as_deref(), crate::util::now());
        }
        if let Some(m) = job.message.as_deref().filter(|m| !m.trim().is_empty()) {
            p += &format!(
                "\n\nFrom {}, who started you{}:\n{}",
                job.by.as_deref().unwrap_or("the person"),
                if job.kind == "resume" { " again" } else { "" },
                quoted(m)
            );
        }
        p
    }

    fn running(&self) -> usize {
        running_in(
            &self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }

    /// githost-runner's own folder here, where its config.json is.
    pub fn home(&self) -> &Path {
        &self.home
    }

    /// How many agents may run at once. On a person's computer it's read from config.json each time, so
    /// a number they change counts from the next start, with nothing stopped. One that can't be read (the
    /// file half saved) leaves it as it was when githost-runner started. A codespace's is its own the same
    /// way (`codespace_capacity`).
    pub fn capacity(&self) -> usize {
        let file = self.home.join("config.json");
        if self.cfg.codespace() {
            return codespace_capacity(&file, &std::env::var("GITHOST_SIZE").unwrap_or_default());
        }
        if self.cfg.container.is_some() || !file.exists() {
            return self.cfg.capacity;
        }
        crate::config::Config::load(&self.home).map_or(self.cfg.capacity, |c| c.capacity)
    }

    fn at_capacity(&self) -> Res<()> {
        let capacity = self.capacity();
        if self.running() >= capacity {
            return Err(at_capacity(capacity));
        }
        Ok(())
    }

    /// For waking `session`: the others running, not counting it. One still marked running whose
    /// process is gone (a container that started again holds its state but none of its processes)
    /// would otherwise take its own place, and a runner of one session, as every container is,
    /// would refuse to wake the only agent it has.
    fn at_capacity_besides(&self, session: &str) -> Res<()> {
        let others = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .values()
            .filter(|s| s.state == "running" && s.session != session)
            .count();
        let capacity = self.capacity();
        if others >= capacity {
            return Err(at_capacity(capacity));
        }
        Ok(())
    }

    fn check_disk(&self) -> Res<()> {
        let root = self.root();
        let _ = std::fs::create_dir_all(&root);
        let free = disk::free(&root);
        if free < self.cfg.min_free_bytes {
            self.reclaim(true);
            let free = disk::free(&root);
            if free < self.cfg.min_free_bytes {
                // Whoever may read this agent reads why it didn't start, so the folders, which name the
                // person's other agents, are said only here (githost#778).
                let theirs = self.ended_folders();
                if let Some((_, folders)) = &theirs {
                    crate::warn!(
                        "githost-runner: the disk is nearly full, so no agent starts here. Agents that \
                         ended left folders you can delete once you've kept what you want: {folders}"
                    );
                }
                return Err(crate::cause::tag(
                    Cause::DiskFull,
                    format!(
                        "the disk is nearly full: {} free, the runner keeps {} free{}",
                        disk::gib(free),
                        disk::gib(self.cfg.min_free_bytes),
                        theirs.map_or(String::new(), |(bytes, _)| format!(
                            ". The folders of agents that ended take {} there: githost-runner names the \
                             largest where it runs",
                            disk::human(bytes)
                        ))
                    ),
                ));
            }
        }
        Ok(())
    }

    /// For a person whose disk is nearly full: the folders of agents that ended here, largest first, which
    /// only they delete, and what they take in all. None where there are none.
    fn ended_folders(&self) -> Option<(u64, String)> {
        if !self.cfg.persons() {
            return None;
        }
        let ended: Vec<PathBuf> = {
            let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.ended.values().map(|f| f.workdir.clone()).collect()
        };
        let mut folders: Vec<(u64, PathBuf)> = ended
            .into_iter()
            .filter(|d| d.is_dir())
            .map(|d| (disk::size(&d), d))
            .collect();
        if folders.is_empty() {
            return None;
        }
        folders.sort_by(|a, b| b.cmp(a));
        let named: Vec<String> = folders
            .iter()
            .take(3)
            .map(|(n, d)| format!("{} ({})", crate::trust::shown(d), disk::human(*n)))
            .collect();
        let more = match folders.len() - named.len() {
            0 => String::new(),
            n => format!(" and {n} more"),
        };
        let bytes = folders.iter().map(|(n, _)| n).sum();
        Some((bytes, format!("{}{more}", named.join(", "))))
    }

    /// Can this runner keep a budget, and if not, why? Only githost's plugin, inside the session,
    /// reports what an agent spends and stops it when that's all it has. Claude Code starts without a
    /// plugin it can't find, and a relative path would be looked for in each agent's folder.
    fn budget_plugin(&self) -> Res<()> {
        let Some(d) = &self.cfg.plugin_dir else {
            return Err("this runner's config.json has no `plugin_dir`".into());
        };
        let not = |what: &str| {
            Err(format!(
                "this runner's `plugin_dir`, {}, {what}",
                d.display()
            ))
        };
        if !d.is_absolute() {
            return not("isn't an absolute path");
        }
        let Ok(raw) = std::fs::read(d.join(".claude-plugin/plugin.json")) else {
            return not("has no plugin in it");
        };
        let v: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        if v["name"] != "githost" {
            return not("isn't githost's plugin");
        }
        Ok(())
    }

    /// Without the plugin a budget would look like one and hold nothing, so an agent with one
    /// doesn't run here. githost refuses a start or a renew itself once this runner has reported
    /// that it can't keep budgets (`report`); this is for what it can't have known.
    fn check_budget(&self, job: &Job) -> Res<()> {
        if !job.agent.budget {
            return Ok(());
        }
        let login = &job.agent.login;
        self.budget_plugin().map_err(|why| {
            format!(
                "{login} has a budget, and nothing here would count what it spends or stop it: {why}. \
                 Take `plugin_dir` out of config.json, so githost-runner uses the one it carries, and \
                 restart githost-runner"
            )
        })
    }

    /// Whether a session can start here: Claude Code is there, and new enough. Not asked in a
    /// container, where githost made it so.
    fn check_claude(&self) -> Res<()> {
        if !self.cfg.persons() {
            return Ok(());
        }
        crate::claude_code::claude_ready(&self.cfg.claude, &self.base_env())
    }

    /// What's in the way of every agent here: `check_claude`'s, or, on a person's machine, that Claude Code
    /// refuses to start by their own settings (`claude_code::wont_start`). That takes a moment, so it isn't asked of
    /// every start: only as githost-runner starts, when those settings change, and of a session that ended
    /// before it began.
    fn claude_stands_in_the_way(&self) -> Option<String> {
        *self.settings_asked.lock().unwrap() = settings_written(&self.home);
        if let Err(w) = self.check_claude() {
            return Some(w);
        }
        if !self.cfg.persons() {
            return None;
        }
        match crate::agents_settings::read(&self.home) {
            Err(w) => Some(w),
            Ok(theirs) => {
                crate::claude_code::wont_start(&self.cfg.claude, &self.base_env(), theirs.as_ref())
            }
        }
    }

    /// Whether no agent can start here until Claude Code is put right, asked now and said if it's news.
    fn claude_refuses(&self) -> bool {
        if self.wants_claude() {
            return true;
        }
        let Some(w) = self.claude_stands_in_the_way() else {
            return false;
        };
        self.tell_person(&w);
        self.claude_is_wanting(&w);
        true
    }

    // ---- jobs ----

    /// Owe githost a job's answer before the save that comes first, so what's saved has it: a
    /// container that dies with its answer unheard leaves the next one to give it, and not to be
    /// handed a job whose session is gone. `give_answer` gives it, once the save is done.
    fn owe(&self, job: &str, v: &serde_json::Value) {
        self.unsaved_answers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(job.to_string());
        self.with_state(|st| st.owed.insert(job.to_string(), v.clone()));
    }

    /// Give githost a job's answer, owed until it has it. Lost (a connection dropped as a renewal
    /// was answered), githost would take the job as never answered: it would put back the session
    /// that ended here, and have the new one stopped.
    fn give_answer(&self, job: &str, v: &serde_json::Value) {
        let _g = self
            .answering
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.with_state(|st| st.owed.insert(job.to_string(), v.clone()));
        self.unsaved_answers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(job);
        self.say_answer(job, v);
    }

    /// On a machine that has just come up, Claude Code's first run takes a second or two while its program is read
    /// from a disk nothing has read yet, and a later one a tenth of that (githost#856). So the first is one nobody
    /// waits for, beside everything a start does before it launches an agent. It's given a settings folder of its own,
    /// since it writes there and so does a launch (trust.rs).
    fn read_claude_early(self: &Arc<Self>) {
        // Its version is read after, here: a run for it now would wait just as long.
        self.versions.lock().unwrap().1 = now();
        let me = self.clone();
        std::thread::spawn(move || {
            let from = Instant::now();
            let apart = std::env::temp_dir().join(format!(
                "githost-first-{}",
                crate::util::hex(&crate::util::rand_bytes::<6>())
            ));
            let mut env = me.base_env();
            env.retain(|(k, _)| k != "CLAUDE_CONFIG_DIR");
            env.push(("CLAUDE_CONFIG_DIR".into(), apart.display().to_string()));
            let listed = me.claude.list(&env);
            let _ = std::fs::remove_dir_all(&apart);
            let mut said = json!({ "claude_read_ms": from.elapsed().as_millis() as u64 });
            if let Err(e) = listed {
                said["warning"] = json!(format!("Claude Code's first run: {e}"));
            }
            record(&me.home, said);
            me.versions.lock().unwrap().1 = 0;
            me.read_versions();
        });
    }

    /// Read what's installed and which Claude Code is here, at most once a keepalive (`report_secs`):
    /// each is a process run. On a person's computer, another version of this program installed where it was
    /// run from is switched to (`switching`), unless it's stopping anyway.
    fn read_versions(&self) {
        {
            let mut v = self.versions.lock().unwrap();
            if now() - v.1 < self.cfg.report_secs as i64 {
                return;
            }
            v.1 = now();
        }
        let ours = self.cfg.container.is_none();
        let installed = ours.then(|| program_version(&self.exe)).flatten();
        let claude = crate::claude_code::claude_version(&self.cfg.claude, &self.base_env());
        let versions = Versions {
            installed: installed.clone(),
            claude,
            updates: ours && crate::update::ours(&self.exe, &person_home()).is_some(),
            ..Versions::running()
        };
        self.versions.lock().unwrap().0 = versions.clone();
        let Some(to) = installed.filter(|i| *i != versions.running) else {
            return;
        };
        let mut s = self.switching.lock().unwrap();
        if s.is_some() {
            return;
        }
        // Once for each version installed: one that, run, says it's another (a half-written upgrade,
        // a copy whose `--version` lies) isn't run again and again, and its computer's page says
        // which version is installed and which runs.
        let tried = self.home.join(UPGRADED_TO);
        if std::fs::read_to_string(&tried).is_ok_and(|t| t == to) {
            return;
        }
        if let Err(e) = std::fs::write(&tried, &to) {
            record(
                &self.home,
                json!({ "warning": format!("{}: {e}", tried.display()) }),
            );
            return;
        }
        record(
            &self.home,
            json!({ "upgraded": { "running": versions.running, "installed": to, "at": self.exe } }),
        );
        *s = Some(self.exe.clone());
    }

    /// Its person pressed Update now on its page: put the newest version where this one was run from, which is then
    /// switched to as any installed there is (`read_versions`), and say how it went.
    fn update(&self) {
        let lock = || self.updating.lock().unwrap_or_else(PoisonError::into_inner);
        if self.cfg.container.is_some() || !lock().begin(Instant::now()) {
            return;
        }
        let from = program_version(&self.exe).unwrap_or_else(|| Versions::running().running);
        // Others may read the computer's page, so why one failed never leaves here with the person's home in it.
        let done = crate::update::ours(&self.exe, &person_home())
            .ok_or("This githost-runner wasn't installed by githost's own install command".into())
            .and_then(|at| {
                crate::update::update(
                    &crate::update::GitHub::new(&self.home),
                    &at,
                    &from,
                    program_version,
                )
            })
            .map_err(|e: String| homeless(&e));
        lock().end(done.is_err(), Instant::now());
        self.updated(from, done, false);
    }

    /// Ask githost which version this computer may update to by itself, and put it in place as `update` does. Only over
    /// HTTPS, only where an install script put this one, never a build between two releases, and not for a day after
    /// an update that failed. githost answers nothing unless its page has it keep itself up to date.
    fn keep_up(&self) {
        let lock = || self.updating.lock().unwrap_or_else(PoisonError::into_inner);
        let from = program_version(&self.exe).unwrap_or_else(|| Versions::running().running);
        if self.cfg.container.is_some()
            || !self.cfg.host().starts_with("https://")
            || !crate::update::asks(&from)
            || waits_after(self.last_update().as_ref(), now() * 1000)
        {
            return;
        }
        let Some(at) = crate::update::ours(&self.exe, &person_home()) else {
            return;
        };
        let ask = || {
            self.api.next_version(&from).unwrap_or_else(|e| {
                record(&self.home, json!({ "warning": e }));
                None
            })
        };
        let Some(offer) = ask() else { return };
        if !lock().begin(Instant::now()) {
            return;
        }
        let github = crate::update::GitHub::new(&self.home);
        let done = crate::update::take(&github, &at, &from, &offer, ask, program_version)
            .map_err(|e| homeless(&e));
        lock().end(done.is_err(), Instant::now());
        match done.transpose() {
            Some(done) => self.updated(from, done, true),
            // Nothing changed here, and nothing failed: it asks again in an hour.
            None => record(
                &self.home,
                json!({ "update": { "from": from, "not_offered_any_more": offer.version() } }),
            ),
        }
    }

    /// Say how an update went, here and on the computer's page, and switch to what's there now.
    fn updated(&self, from: String, done: Result<String, String>, by_itself: bool) {
        let last = LastUpdate {
            at: now() * 1000,
            from,
            to: done.as_ref().ok().cloned(),
            failed: done.err(),
            by_itself,
        };
        record(&self.home, json!({ "update": last }));
        if let Err(e) = crate::util::write_private(
            &self.home.join(LAST_UPDATE),
            json!(last).to_string().as_bytes(),
        ) {
            record(
                &self.home,
                json!({ "warning": format!("{LAST_UPDATE}: {e}") }),
            );
        }
        self.versions.lock().unwrap().1 = 0;
        self.read_versions();
        let _ = self.report();
    }

    fn last_update(&self) -> Option<LastUpdate> {
        let said = std::fs::read(self.home.join(LAST_UPDATE)).ok()?;
        serde_json::from_slice(&said).ok()
    }

    /// Whether the session, quiet for `quiet` seconds, stays up for an app its agent left listening, so that
    /// somebody told of it can look: `WAITING_SECS` from the end of its latest turn, whichever turn started the app.
    /// Its agent says that time each time it's asked to leave one up. Counted once for each app, an app a second turn
    /// was asked to leave running stopped two minutes after that turn (program#489).
    /// Asked only when it would sleep otherwise, and looked at once a minute, as a look asks every process.
    fn stays_up(&self, s: &Session, quiet: i64) -> bool {
        let up = self.app_left_up(s, quiet);
        if up {
            self.up_since
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .entry(s.session.clone())
                .or_insert_with(now);
        }
        up
    }

    /// Whether an agent waits for a place here that a finished one could give it.
    fn wants_room(&self) -> bool {
        self.room.lock().unwrap().wanted
    }

    /// Whether the session, with a command still running after its turn, stays up until that ends: a build or a test
    /// run, which its agent expects to be woken by (`COMMAND_SECS`). One that has something listening is an app left
    /// up to be looked at, whose time `stays_up` has just counted. On a person's own computer nobody pays for the
    /// time, so it stays up for as long as it keeps no other agent from a place.
    fn waits_for_a_command(&self, s: &Session, quiet: i64) -> bool {
        let time = quiet < crate::harness::COMMAND_SECS
            || self.on_own_computer() && self.running() < self.capacity();
        time && self.left_no_app(s)
    }

    /// A session quiet for longer than a command may go on, and still up where somebody pays for the time: which test
    /// keeps it up, in the log, once for each time it goes quiet. One stayed up so, with nothing to say why (program#474).
    fn note_still_up(&self, s: &Session, why: impl FnOnce() -> serde_json::Value) {
        if s.state != "running" || self.on_own_computer() {
            return;
        }
        let (quiet, _) = self.quiet_for(s);
        {
            let mut said = self.still_up.lock().unwrap_or_else(PoisonError::into_inner);
            let since = now() - quiet;
            if !still_up_due(said.get(&s.session).copied(), since, quiet) {
                return;
            }
            said.insert(s.session.clone(), since);
        }
        record(
            &self.home,
            json!({ "session": s.session, "agent": s.agent.login, "still_up": { "quiet_secs": quiet, "why": why() } }),
        );
    }

    /// On a machine of githost's, whether its disk is newly nearly full and its largest folders are counted, so githost is
    /// told now (githost#891): the first word of it names what could go, and an agent that fills a disk in a minute hears
    /// before it's full. The count is its own thread's, since a full disk's may take a while.
    fn disk_due(&self) -> bool {
        const COUNTS: Duration = Duration::from_secs(30);
        if self.cfg.container.is_none() {
            return false;
        }
        let root = self.root();
        let mut last = self.largest.lock().unwrap_or_else(PoisonError::into_inner);
        if last.falls_under(disk_mark(disk::free(&root), disk::total(&root))) {
            let to = self.largest.clone();
            std::thread::spawn(move || {
                let found = disk::largest(&person_home(), 3, 100 << 20, Instant::now() + COUNTS);
                let mut to = to.lock().unwrap_or_else(PoisonError::into_inner);
                to.counted(found.unwrap_or_default());
            });
        }
        last.due
    }

    /// What a report says of the disk: nothing while its largest folders are being counted, and them once they are.
    fn say_disk(&self, body: &mut serde_json::Value) {
        self.disk_due();
        let mut last = self.largest.lock().unwrap_or_else(PoisonError::into_inner);
        if last.counting {
            return;
        }
        last.due = false;
        let root = self.root();
        body["disk_free"] = json!(disk::free(&root));
        body["disk_total"] = json!(disk::total(&root));
        let home = person_home();
        let said: Vec<_> = last
            .folders
            .iter()
            // One deleted since makes no more room.
            .filter(|(path, _)| path.exists())
            .map(|(path, bytes)| {
                let at = path.strip_prefix(&home).unwrap_or(path);
                json!({ "path": format!("~/{}", at.display()), "bytes": bytes })
            })
            .collect();
        if !said.is_empty() {
            body["disk_largest"] = json!(said);
        }
    }

    fn left_no_app(&self, s: &Session) -> bool {
        self.session(&s.session).is_some_and(|x| x.apps.is_empty())
    }

    /// Whether this is a person's own computer, and not a codespace.
    fn on_own_computer(&self) -> bool {
        self.cfg.persons() && !self.cfg.codespace()
    }

    /// The session, quiet for `quiet` seconds, was stopped with a command it had left running, which had had as long
    /// as one may: githost wakes it once to say so, and the wake tells it which.
    fn note_command_stopped(&self, s: &Session, quiet: i64) {
        let stopped = now();
        let mut all: Vec<_> = self
            .transcript_path(s)
            .map(|p| crate::harness::left_running(&p, s.launched_at.unwrap_or(0)))
            .unwrap_or_default()
            .into_iter()
            .map(|c| CommandStopped {
                command: c.command,
                started: c.since,
                stopped,
            })
            .collect();
        if all.is_empty() {
            all.push(CommandStopped {
                command: None,
                started: stopped - quiet,
                stopped,
            });
        }
        record(
            &self.home,
            json!({ "session": s.session, "agent": s.agent.login, "commands_stopped": all.len() }),
        );
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.commands_stopped = all;
            }
        });
    }

    fn app_left_up(&self, s: &Session, quiet: i64) -> bool {
        let up = |apps: &[LeftUp]| !apps.is_empty() && quiet < crate::harness::WAITING_SECS;
        let last = self
            .apps_looked
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(s.session.clone(), now());
        // A look from before the latest turn ended doesn't know what that turn left.
        if let Some(at) = last
            && now() - at < 60.min(quiet)
        {
            self.apps_looked
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(s.session.clone(), at);
            return up(&s.apps);
        }
        #[cfg(unix)]
        let there = crate::ports::of_session(&s.nonce, &s.workdir)
            .into_iter()
            .map(|l| (l.port, l.program))
            .collect();
        // Which are a session's isn't known on Windows.
        #[cfg(windows)]
        let there = vec![];
        let apps = left_up(&s.apps, there, now() - quiet);
        let up = up(&apps);
        if apps != s.apps {
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.apps = apps;
                }
            });
        }
        up
    }

    #[cfg(unix)]
    /// Tell githost what a running session has listening, where that's not what it was last told, beside the tick. Sent
    /// where its conversation isn't kept too: a port and a server's name are none of what was said, and only who may
    /// open the machine, where they could look, reads them.
    fn tell_apps(self: &Arc<Self>, s: &Session, in_turn: bool) {
        {
            let mut told = self
                .apps_told
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !apps_due(told.get(&s.session), in_turn, now()) {
                return;
            }
            // Before the look, so no other tick starts one.
            told.entry(s.session.clone()).or_default().at = now();
        }
        let (me, s) = (self.clone(), s.clone());
        std::thread::spawn(move || {
            let there = crate::ports::of_session(&s.nonce, &s.workdir);
            me.say_apps(&s, crate::ports::told(&there));
        });
    }

    #[cfg(unix)]
    fn say_apps(&self, s: &Session, report: serde_json::Value) {
        let before = self
            .apps_told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&s.session)
            .cloned();
        // Asleep since: what it had stopped with it, and the last list says what that was.
        if before.is_none_or(|t| t.has.as_ref() == Some(&report)) {
            return;
        }
        let sent = self.api.apps(&s.session, &report);
        if let Err((again, m)) = &sent {
            record(
                &self.home,
                json!({ "session": s.session, "warning": m, "again": again }),
            );
        }
        if let Some(t) = self
            .apps_told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_mut(&s.session)
        {
            t.has = apps_heard(&sent, report);
        }
    }

    /// The session is asleep: which app it stayed up for, if one, for githost to hear with that.
    fn note_stayed_up(&self, s: &Session) {
        let since = self
            .up_since
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&s.session);
        self.apps_looked
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&s.session);
        #[cfg(unix)]
        self.apps_told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&s.session);
        // The one that was left last is what it was up for at the end.
        if let Some(since) = since
            && let Some(app) = s.apps.iter().max_by_key(|a| a.since)
        {
            self.stayed_up
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(
                    s.session.clone(),
                    crate::cause::KeptUp {
                        port: app.port,
                        program: app.program.clone(),
                        seconds: now() - since,
                    },
                );
        }
    }

    /// What Claude Code asks somebody in a running session, or that it asks nothing any more: githost hears each
    /// once, since a report goes when what it says has changed.
    fn note_asking(&self, s: &Session, asks: Option<&str>) {
        if s.asking.as_ref().map(|a| a.kind.as_str()) == asks {
            return;
        }
        let asking = asks.map(|kind| Asking {
            kind: kind.into(),
            since: now() * 1000,
        });
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.asking = asking;
            }
        });
    }

    /// That the session's last turn failed for good while it's up, or that it didn't or another has begun: githost
    /// hears each once, as `note_asking`'s. Not what passes: githost hears of that as the session sleeps for it, and a
    /// message goes through once it has.
    fn note_failed(&self, s: &Session, ended: Option<crate::harness::TurnEnd>) {
        let was = s.failed_turn.as_ref();
        let failed = ended.filter(|t| !t.passing()).map(|t| {
            let cause = t.cause.name().to_string();
            // A record with no time keeps the one it was first seen at.
            let seen = was.filter(|w| w.cause == cause).map(|w| w.at);
            FailedTurn {
                why: format!(
                    "its last turn failed: {}",
                    t.cause.sentence_on(s.agent.model.as_deref())
                ),
                at: t.at.or(seen).unwrap_or_else(|| now() * 1000),
                cause,
            }
        });
        if failed.as_ref() == was {
            return;
        }
        // Whoever is at the computer is likely looking here.
        if let Some(f) = &failed {
            self.tell_person(&format!("{}: {}", s.agent.login, f.why));
        }
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.failed_turn = failed;
            }
        });
    }

    /// Whether the session, up on a person's own computer, can do nothing until somebody signs in to Claude there:
    /// Claude refused its last turn for that, and Claude Code doesn't say anybody has signed in since. It's left
    /// up (`tick`), as they may be signing in in this very session, so githost hears what it waits for.
    fn wants_sign_in(&self, s: &Session) -> bool {
        self.on_own_computer()
            && self.signed_in_now() != Some(true)
            && self
                .ended_without_answer(s)
                .is_some_and(|t| t.cause == Cause::Credential)
    }

    /// A running session whose process is gone, put to sleep or dead: what's left of it swept, what
    /// its plugin couldn't report settled, its transcript uploaded, and githost told it's asleep.
    /// Called with the agent's lock held.
    fn fell_asleep(&self, s: &Session, crashed: bool) {
        self.tell_person(&format!("{} is asleep", s.agent.login));
        // Its process went by itself: nothing noted its apps (`stop_here`).
        if self.session(&s.session).is_some_and(|x| !x.stopped_here) {
            let apps = sweep::apps_of(&s.nonce, &s.workdir, crashed);
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.apps_stopped = apps;
                }
            });
        }
        let swept = self.sweep_left(s);
        if let Ok(t) = self.token_for(&s.session) {
            self.settle_uncounted(s, &t.token);
        }
        self.nothing_now(s);
        self.note_stayed_up(s);
        self.upload_transcript(s, false);
        self.send_subagents(s, true);
        self.note_ran(s);
        // Before its state changes: the container ends when nothing runs and githost has been told so.
        self.untold.lock().unwrap().insert(s.session.clone());
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.state = "asleep".into();
                x.crashed |= crashed;
                x.apps.clear();
            }
        });
        self.tell_asleep(&s.session);
        record(
            &self.home,
            json!({ "session": s.session, "agent": s.agent.login, "state": "asleep", "swept": swept,
                "ended": swept.len(), "seen_up": s.woken == 0 || self.seen_up(s) }),
        );
        // Last: whatever ends githost-runner may give it only seconds.
        if self.unpushed_due(s, false) {
            self.say_unpushed(s);
        }
    }

    /// Its person stopped githost-runner (Ctrl-C, a SIGTERM, or the terminal closing), so its agents
    /// stop with it, as `claude rc`'s session ends with its terminal: nothing of githost's goes on
    /// running here that its person can't see. Each running session is stopped, keeping its
    /// conversation, and is asleep as an idle one is. One in the middle of its turn is marked cut, so
    /// githost wakes it when githost-runner runs again and it's told to check where things stand.
    /// Not when going on as a newer version, which adopts them running (`switch_to`), and not in a
    /// container, whose stop githost hears from outside it. How many were put to sleep.
    pub fn put_to_sleep(&self) -> usize {
        let env = self.base_env();
        // All at once, each under its agent's lock: whatever ends githost-runner may give it only
        // seconds (a console closing on Windows gives about 5), so the time is the slowest stop's,
        // not the sum of them.
        std::thread::scope(|scope| {
            let stops: Vec<_> = self
                .sessions()
                .into_iter()
                .map(|s| {
                    let env = &env;
                    scope.spawn(move || self.put_one_to_sleep(&s.session, &s.agent.login, env))
                })
                .collect();
            stops
                .into_iter()
                .map(|t| t.join())
                .filter(|slept| matches!(slept, Ok(true)))
                .count()
        })
    }

    /// `put_to_sleep` for one session, if it's running: whether it's asleep now.
    fn put_one_to_sleep(&self, session: &str, login: &str, env: &[(String, String)]) -> bool {
        let lock = self.agent_lock(login);
        let _g = lock.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(s) = self.session(session).filter(|s| s.state == "running") else {
            return false;
        };
        let mid_turn = self
            .transcript_path(&s)
            .is_some_and(|p| crate::harness::mid_turn(&p));
        if let Err(e) = self.stop_and_wait(&s, env) {
            record(
                &self.home,
                json!({ "warning": format!("putting session {} to sleep: {e}", s.session) }),
            );
            return false;
        }
        if mid_turn {
            record(
                &self.home,
                json!({ "session": s.session, "agent": s.agent.login, "cut": Cause::MachineStopped.name() }),
            );
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.cut = true;
                }
            });
        }
        let Some(s) = self.session(&s.session) else {
            return false;
        };
        self.fell_asleep(&s, false);
        true
    }

    /// The program to run in this one's place, when another version is installed (`read_versions`).
    pub fn switch_to(&self) -> Option<PathBuf> {
        self.switching.lock().unwrap().clone()
    }

    /// The version installed where this one was run from, as it was last read.
    pub fn installed(&self) -> Option<String> {
        self.versions.lock().unwrap().0.installed.clone()
    }

    fn owes_answers(&self) -> bool {
        let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        !st.owed.is_empty()
    }

    /// Give every answer owed but those waiting on a save, and what became of the worst of them.
    /// `Unheard`, githost couldn't be reached: nothing is asked of it until it has heard them, since
    /// asking is when it gives up on a job long unanswered.
    fn give_owed(&self) -> Given {
        let _g = self
            .answering
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let owed = self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .owed
            .clone();
        let unsaved = self
            .unsaved_answers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let mut worst = Given::Settled;
        for (job, v) in owed.iter().filter(|(job, _)| !unsaved.contains(*job)) {
            worst = worst.max(self.say_answer(job, v));
            if worst == Given::Unheard {
                break;
            }
        }
        worst
    }

    /// A `workflow` job: taken from githost, answered, and then run on its own thread (workflows.rs).
    /// Answered before it runs: any answer is final, and the job reports for itself. False when
    /// githostd stopped before it had an answer, and gave none.
    fn workflow(&self, job: &Job) -> bool {
        let Some((v, go)) = self.workflows.take(
            &self.api,
            job,
            crate::workflows::TAKE_WITHIN,
            &self.stopping,
        ) else {
            return false;
        };
        record(
            &self.home,
            json!({ "job": job.id, "kind": job.kind, "workflow": job.workflow.as_ref().map(|w| format!("{}/{}", w.repo_id, w.job_id)), "result": v }),
        );
        self.give_answer(&job.id, &v);
        if let Some(go) = go {
            self.workflows.go(go);
        }
        true
    }

    fn say_answer(&self, job: &str, v: &serde_json::Value) -> Given {
        let g = match self.api.ack(job, v) {
            Ok(()) => Given::Settled,
            Err(e) => {
                record(&self.home, json!({ "warning": format!("ack {job}: {e}") }));
                given(&e)
            }
        };
        if g == Given::Settled {
            self.with_state(|st| st.owed.remove(job));
        }
        g
    }

    /// One job, under its agent's lock: on its own thread (`run`), so another agent's slow
    /// clone, start or keep never delays it.
    /// `handle`, answering even when it panics: a job thread that dies takes its answer with it, and
    /// githost offers the job again for ever (keys-lead's stop, on a full disk).
    pub fn answer(&self, job: &Job) -> serde_json::Value {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.handle(job))) {
            Ok(v) => v,
            Err(p) => {
                let why = p
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or_else(|| p.downcast_ref::<&str>().copied())
                    .unwrap_or("a panic");
                let v = crate::cause::failure(
                    &job.kind,
                    &format!("githost-runner failed on this job: {why}"),
                );
                record(
                    &self.home,
                    json!({ "job": job.id, "kind": job.kind, "agent": job.agent.login, "panicked": why }),
                );
                v
            }
        }
    }

    pub fn handle(&self, job: &Job) -> serde_json::Value {
        // Before the lock: a history that came back while this waited for the agent's last session to end would take
        // the machine from its launch (githost#1044).
        if matches!(job.kind.as_str(), "start" | "resume" | "wake" | "fresh") {
            self.way.launching.store(true, Ordering::Relaxed);
        }
        let lock = self.agent_lock(&job.agent.login);
        let _g = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Every job brings the agent's current identity; a session taken back from githost
        // learns its name and email here.
        if !job.agent.email.is_empty() {
            self.with_state(|st| {
                for s in st
                    .sessions
                    .values_mut()
                    .filter(|s| s.agent.login == job.agent.login)
                {
                    // Not what it runs on: that's what it was launched with until it's launched again. A restart on
                    // another model names the new one here, while the old session is still held (githost#1185).
                    s.agent = crate::api::Agent {
                        model: s.agent.model.take(),
                        effort: s.agent.effort.take(),
                        ..job.agent.clone()
                    };
                }
            });
        }
        self.take_idle_timeout(job);
        let r = match job.kind.as_str() {
            "start" => self.start(job),
            "resume" => self.resume(job),
            "wake" => self.wake(job),
            "fresh" => self.fresh(job),
            "stop" => self.stop(job),
            "retire" => self.retire(job),
            "save" => self.save_left(job),
            "remove" => self.remove(job),
            "key" => self.set_key(job),
            "open" => self.open_visit(job),
            k => Err(format!("this runner doesn't know job kind {k:?}")),
        };
        let v = match r {
            Ok(v) => v,
            Err(e) => crate::cause::failure(&job.kind, &e),
        };
        record(
            &self.home,
            json!({ "job": job.id, "kind": job.kind, "agent": job.agent.login, "session": job.session, "result": v }),
        );
        if let Some(line) = said_of(job, &v) {
            self.tell_person(&line);
        }
        v
    }

    /// One plain line on githost-runner's output, for the person who runs it: an agent arriving on
    /// their computer, or leaving it. The same line whatever the output goes to, and a write that
    /// fails (a terminal gone) is nothing to stop for. A container's output isn't anyone's to read; in a
    /// codespace, each githost-runner in front of this one says it.
    fn tell_person(&self, line: &str) {
        let line = format!("{} {line}", crate::util::clock());
        if self.cfg.container.is_none() {
            crate::say::out(&line);
        }
        self.told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|t| t.send(line.clone()).is_ok());
    }

    fn start(&self, job: &Job) -> Res<serde_json::Value> {
        let session = job.session.clone().ok_or("a start job needs a session")?;
        if let Some(s) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(&session)
        {
            return Ok(
                json!({ "ok": true, "native_id": s.native.session_id, "workdir": s.workdir }),
            );
        }
        if let Some(other) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .values()
            .find(|s| s.agent.login == job.agent.login)
        {
            return Err(format!(
                "{} already has session {} on this runner",
                job.agent.login, other.session
            ));
        }
        self.check_budget(job)?;
        self.check_claude()?;
        self.at_capacity()?;
        self.check_disk()?;
        let workdir = folder_for(&self.root(), &job.agent.login)?;
        std::fs::create_dir_all(&workdir).map_err(|e| format!("{}: {e}", workdir.display()))?;
        let workdir = workdir.real().map_err(|e| e.to_string())?;
        let mut s = Session {
            session: session.clone(),
            agent: job.agent.clone(),
            native: Native {
                id: String::new(),
                session_id: crate::util::uuid(),
            },
            nonce: crate::util::hex(&crate::util::rand_bytes::<24>()),
            apart: true,
            workdir: workdir.clone(),
            state: "running".into(),
            cut: false,
            went_back: false,
            crashed: false,
            asking: None,
            failed_turn: None,
            apps: Vec::new(),
            apps_stopped: Vec::new(),
            commands_stopped: Vec::new(),
            stopped_here: false,
            swept: false,
            owed: Vec::new(),
            launched_size: 0,
            secrets_left: Vec::new(),
            turned: false,
            unheard: None,
            started: now(),
            launched_at: Some(now()),
            woken: 0,
            transcript_offset: 0,
            transcripts: job.transcripts != Some(false),
            transcript_base: 0,
            transcript_at_base: 0,
            transcript_file: String::new(),
            stood: None,
            transcript_kept: Vec::new(),
            transcript_note: None,
            subagents: BTreeMap::new(),
            files_of: None,
            plugin: self.budget_plugin().is_ok(),
            missed: 0,
            kit: job.kit.clone().unwrap_or_default(),
            idle_timeout_minutes: job.idle_timeout_minutes,
            turn_from: 0,
            remote_control_url: None,
            remote_control_link: None,
            ran: None,
            begins_in: None,
            not_in_clone: None,
            rules: None,
            newest: None,
            getting: false,
            just_cloned: false,
        };
        // The session is the runner's from here, so the helpers answer for it while it clones.
        // Capacity is checked again as the slot is taken: other agents' starts run alongside.
        let capacity = self.capacity();
        let prior = self.with_state(|st| {
            if running_in(st) >= capacity {
                return Err(at_capacity(capacity));
            }
            st.sessions.insert(session.clone(), s.clone());
            Ok(st.ended.remove(&job.agent.login))
        })?;
        let r = (|| {
            let secrets = self.ready_to_launch(&s, SECRETS_WAIT)?;
            self.keep_devcontainer(job, &workdir);
            let begins = self.begin_in_clone(&mut s, job);
            s.newest = prior.as_ref().and_then(|e| e.newest.clone());
            let begins = begins + &self.catch_up(&mut s, job, true);
            let (mut behind, note) = self.plan_behind(&s, &job.repos)?;
            let note = begins + &note;
            let (wiki, beside) = self.wiki_beside(&s, job, true);
            behind.clones.extend(wiki);
            let l = self.launch(
                &s,
                self.telling(&session, self.prompt(job) + &beside) + &note,
                &secrets,
            )?;
            record(
                &self.home,
                json!({ "session": session, "launching": "claude --bg" }),
            );
            let native = self.claude.start(&l)?;
            self.leave_behind(&session, behind);
            Ok(native)
        })();
        match r {
            Ok(native) => {
                // Its MCP has until the wake check from now, when Claude Code was launched: a long
                // clone before it isn't the plugin failing to come.
                self.with_state(|st| {
                    if let Some(x) = st.sessions.get_mut(&session) {
                        x.native = native.clone();
                        x.launched_at = Some(now());
                    }
                });
                Ok(json!({ "ok": true, "native_id": native.session_id, "workdir": workdir }))
            }
            Err(e) => {
                // Nothing of the agent's ran: the folder is as it was before (kept or not, as
                // its last session left it), and the files holding this session's nonce go.
                self.with_state(|st| {
                    st.sessions.remove(&session);
                    st.ended.insert(
                        job.agent.login.clone(),
                        prior.unwrap_or(EndedFolder {
                            workdir,
                            at: now(),
                            kept: true,
                            files_of: None,
                            plugin: false,
                            model: None,
                            effort: None,
                            saved: Vec::new(),
                            holds: BTreeMap::new(),
                            left: Vec::new(),
                            retired: false,
                            begins_in: None,
                            newest: None,
                            went_back: false,
                        }),
                    );
                });
                self.tokens.lock().unwrap().remove(&session);
                let _ = std::fs::remove_dir_all(self.home.join("sessions").join(&session));
                self.remove_tmp(&session);
                Err(e)
            }
        }
    }

    /// git's environment for running it as the session's agent: githost's credential from the
    /// runner, and no other (the empty helper clears every one configured before it).
    ///
    /// A clone it makes has the repository's files byte for byte, as the agent's own git reads them, which has none of
    /// the computer's settings (session_env.rs). Git for Windows comes set to give every file Windows' line endings:
    /// an agent that changed one line then changed the whole file, and a clone nobody had touched was saved as work
    /// not pushed (githost#997). A repository that wants them says so in its .gitattributes, which still holds.
    fn git_as(&self, s: &Session) -> Vec<(String, String)> {
        let helper = format!(
            "!{} credential --socket {}",
            quote(&self.exe.display().to_string()),
            quote(&self.helper_addr())
        );
        let mut env = self.base_env();
        env.extend(
            [
                ("GITHOST_SESSION", s.nonce.clone()),
                ("GIT_TERMINAL_PROMPT", "0".to_string()),
                ("GIT_CONFIG_COUNT", "3".into()),
                ("GIT_CONFIG_KEY_0", "credential.helper".into()),
                ("GIT_CONFIG_VALUE_0", String::new()),
                ("GIT_CONFIG_KEY_1", "credential.helper".into()),
                ("GIT_CONFIG_VALUE_1", helper),
                ("GIT_CONFIG_KEY_2", "core.autocrlf".into()),
                ("GIT_CONFIG_VALUE_2", "false".into()),
                (crate::lfs::GO_ON.0, crate::lfs::GO_ON.1.into()),
            ]
            .map(|(k, v)| (k.to_string(), v)),
        );
        env
    }

    /// In a container: the clones its memory brought back without their objects, made whole from
    /// githost as the agent (clones.rs), before its session is launched or woken. One that can't be
    /// is left as it is, its saved work kept, and the session goes on: its other work shouldn't wait
    /// on one clone. What it returns is for the agent: a paragraph for each clone still waiting
    /// (empty when there's none), so it doesn't work on in a clone it takes to be whole.
    fn wake_clones(&self, s: &Session) -> String {
        self.wake_clones_of(s, false)
    }

    /// `wake_clones`; for a stop (`ending`), only clones with no objects at all, which have nothing
    /// to keep until they're back, and not while a save holds the memory: a clone left readable can
    /// be kept as it is, and a stop mustn't wait minutes on a fetch or a save (keys-lead's stops on
    /// a full disk went unanswered).
    fn wake_clones_of(&self, s: &Session, ending: bool) -> String {
        let bound = ending.then_some(Duration::from_secs(30));
        let Some(mut waiting) = self.memory_within(bound).map(|m| m.waiting_clones()) else {
            return String::new();
        };
        if ending {
            waiting.retain(|g| !g.join("objects").is_dir());
        }
        let env = if waiting.is_empty() {
            Vec::new()
        } else {
            self.git_as(s)
        };
        // One wake at a time (a stop can come while a start is waking them), and each clone's fetch
        // alongside the others': a wake waits on the slowest, not on all of them in turn.
        static WAKING: Mutex<()> = Mutex::new(());
        let _one = WAKING.lock().unwrap_or_else(|e| e.into_inner());
        let woken: Vec<(PathBuf, Res<Vec<String>>, Duration)> = std::thread::scope(|scope| {
            let env = &env;
            let all: Vec<_> = waiting
                .into_iter()
                .map(|g| {
                    scope.spawn(move || {
                        let began = Instant::now();
                        let r = crate::clones::wake(&g, env, crate::clones::FETCH_LIMIT);
                        (g, r, began.elapsed())
                    })
                })
                .collect();
            all.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        let mut note = String::new();
        for (g, r, took) in woken {
            let repo = g.parent().unwrap_or(&g).display().to_string();
            record(
                &self.home,
                match r {
                    Ok(said) => {
                        if !said.is_empty() {
                            note += &crate::clones::lost(&g, &said);
                        }
                        json!({ "session": s.session, "woke": repo, "ms": took.as_millis() as u64, "lost": said })
                    }
                    Err(e) => {
                        note += &crate::clones::still_waiting(&g, &e);
                        json!({ "session": s.session, "not_woken": repo, "why": e })
                    }
                },
            );
        }
        note
    }

    /// What a session's start leaves to do once it runs, and what to tell it of that. A start never
    /// waits on a clone: githost's engine can take minutes before a clone's first byte, and a session
    /// that isn't launched hears nothing meanwhile (githost.ai, 2026-12-16: starts cloning
    /// githost/program ran out their 15 minutes). So the session is launched first and told which
    /// clones are coming and where; `finish_behind` makes them after.
    ///
    /// Each repository of `repos` that isn't in the folder yet is coming, and so is one whose clone
    /// never finished (a start cut off mid-clone, saved and brought back: `clones::unfinished`),
    /// which is taken away first. Clones the memory brought back without their objects are put back
    /// after too; one of those that never finished is taken away, and said.
    fn plan_behind(&self, s: &Session, repos: &[crate::api::Repo]) -> Res<(Behind, String)> {
        self.quick_clones_back(s);
        let mut note = String::new();
        let mut clones = Vec::new();
        let mut restoring = Vec::new();
        // Clones of this agent's the memory is still putting back: never cloned again over.
        let coming: Vec<PathBuf> = self
            .coming
            .as_ref()
            .map(|c| c.paths())
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.starts_with(&s.workdir))
            .collect();
        if !coming.is_empty() {
            note += "\n\nThese are coming back from your saved folder now, in the background, so you \
                     can begin meanwhile:";
            self.way
                .told
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .extend(coming.iter().cloned());
            for p in &coming {
                note += &format!("\n- {}", p.display());
            }
            note += "\nIf your work needs one, wait for it rather than work around it: `until [ -e <folder> ] || \
                     [ -e <folder>.clone-failed ]; do sleep 1; done`. You're told when it's there. Each folder appears only when it's complete (it's put back elsewhere and moved \
                     into place), so one that's there has everything you left in it. The older history of a large one \
                     comes after it: until then its .git/githost-names-to-come or .git/githost-history is \
                     there, git log stops short, and fetching, merging, rebasing and reverting should wait. \
                     Don't clone one again meanwhile: if something else is at its path by then, yours is \
                     put beside it as <folder>.from-memory. One that can't be put back leaves why in \
                     <folder>.clone-failed, and stays saved. A git worktree of one works once that \
                     clone is back.";
        }
        for p in self
            .coming
            .as_ref()
            .map(|c| c.histories())
            .unwrap_or_default()
            .iter()
            .filter(|p| p.starts_with(&s.workdir))
        {
            note += &format!("\n\nYour clone in {} is back. {HISTORY_LATER}", p.display());
        }
        for r in repos {
            let name = repo_dir(r);
            if name.is_empty() || name.contains("..") || name.starts_with('/') {
                return Err(format!("repository folder {name:?} isn't a plain name"));
            }
            let dest = s.workdir.join(&name);
            if coming.contains(&dest) {
                restoring.push(Coming {
                    name,
                    url: r.url.clone(),
                    dest,
                });
                continue;
            }
            if crate::clones::unfinished(&dest) {
                record(
                    &self.home,
                    json!({ "session": s.session, "unfinished_clone": dest, "cloning_again": r.url }),
                );
                std::fs::remove_dir_all(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
            }
            if dest.exists() {
                continue;
            }
            let _ = std::fs::remove_file(failed_note(&dest));
            clones.push(Coming {
                name,
                url: r.url.clone(),
                dest,
            });
        }
        // Whether one still coming was saved without its objects isn't known until it's back.
        let mut wake = !coming.is_empty();
        if let Some(m) = &self.memory {
            for g in m.lock().unwrap().waiting_clones() {
                let repo = g.parent().unwrap_or(&g).to_path_buf();
                if crate::clones::unfinished(&repo) {
                    let _ = std::fs::remove_dir_all(&repo);
                    record(
                        &self.home,
                        json!({ "session": s.session, "unfinished_clone": repo, "removed": true }),
                    );
                    note += &format!(
                        "\n\n{} was a clone that never finished (no branches, nothing checked out), \
                         saved as it was when it was cut off. githost-runner took it away: clone it again \
                         if you need it.",
                        repo.display()
                    );
                } else {
                    wake = true;
                    note += &format!(
                        "\n\n{} came back from your saved folder without its history, and githost-runner \
                         is fetching it back now, in the background, so git there fails until it's \
                         done. It's done when {} exists; if it can't be, {} says why, and what you \
                         have there is kept.",
                        repo.display(),
                        g.join("objects").display(),
                        g.join(crate::clones::AGAIN).display()
                    );
                }
            }
        }
        if self.memory.is_some() {
            note += &disk_note(&s.workdir);
        }
        note += &kept_note(&s.workdir);
        let devcontainer =
            self.cfg.agents_machine().is_some() && self.codespace(&s.agent.login).is_some();
        let skipped = self
            .codespace(&s.agent.login)
            .filter(|cs| cs.config.recovery)
            .and_then(|cs| cs.config.notes.into_iter().next());
        if let Some(why) = skipped.filter(|_| devcontainer) {
            note += &format!(
                "\n\nThis repository has a setup for the machine it's worked on. {why} Read it first, and run \
                 what your work needs."
            );
        } else if devcontainer {
            if let Some(cs) = self.codespace(&s.agent.login)
                && let Some(asked) = &cs.config.image_missing
            {
                note += &image_missing_note(&cs.workspace, &cs.config.path, asked);
            } else {
                note += &format!(
                    "\n\nThis codespace's devcontainer.json is applied once its repository is cloned: \
                 its features installed and its lifecycle commands run, in the background. What it \
                 says is in {}. Its environment, PATH included, is in {}: source it in a shell that \
                 needs what its features installed.",
                    crate::devcontainer::CREATION_LOG,
                    std::env::var_os("HOME")
                        .map(PathBuf::from)
                        .unwrap_or_default()
                        .join(".githost/devcontainer.sh")
                        .display()
                );
            }
        }
        if !clones.is_empty() {
            note += "\n\ngithost-runner is cloning these for you now, in the background, so you can begin \
                     meanwhile:";
            for c in &clones {
                note += &format!("\n- {} into {}", c.url, c.dest.display());
            }
            note += if self.clones_in_parts() {
                "\nEach folder appears once all its newest files are in it (it's made elsewhere and moved into \
                 place). The older history and the other branches come after that, and until they're here the \
                 clone's .git/githost-history is there. You can read, change and commit files meanwhile. Wait for \
                 the history before you merge, rebase, revert, or go by what git log says."
            } else {
                "\nEach folder appears only when its clone is complete (it's made elsewhere and \
                 moved into place), so one that's there is whole."
            };
            note += " A clone that fails is tried \
                     again; one that can't be made leaves why in <folder>.clone-failed beside it, and \
                     you can clone it yourself. Where a clone's .git/githost-large-files exists, some of \
                     its files are kept in Git LFS and aren't there: it says which, and how to bring them.";
        }
        let parts = self.in_parts(s);
        for clone in &parts {
            let which = if s.begins_in.as_ref() == Some(clone) {
                "The clone".to_string()
            } else {
                format!("Your clone in {}", clone.display())
            };
            if clone.join(".git").join(HISTORY_TO_COME).exists() {
                note += &format!("\n\n{which} {HISTORY_COMING}");
            }
            if crate::lfs::to_come(clone) {
                note += &format!("\n\n{which} {LARGE_COMING}");
            }
        }
        Ok((
            Behind {
                clones,
                wake,
                more: !parts.is_empty(),
                restoring,
                devcontainer,
            },
            note,
        ))
    }

    /// The repository's wiki, to clone beside its code once the session runs, and what the agent is told of it
    /// (githost/program#477). Nothing about it can fail a start. `begins`: a conversation begins, which hasn't heard of
    /// a wiki that's there already, or too large to clone; one that goes on has.
    fn wiki_beside(&self, s: &Session, job: &Job, begins: bool) -> (Option<Coming>, String) {
        let Some(wiki) = &job.wiki else {
            return (None, String::new());
        };
        let name = repo_dir(&crate::api::Repo {
            url: wiki.url.clone(),
            dir: None,
        });
        if name.is_empty() || name.contains("..") {
            return (None, String::new());
        }
        let dest = s.workdir.join(&name);
        let at = dest.display();
        let coming = self
            .coming
            .as_ref()
            .is_some_and(|c| c.paths().contains(&dest));
        let what = "This repository's wiki, where its people and agents write down what they know about it,";
        if !coming && crate::clones::unfinished(&dest) {
            let _ = std::fs::remove_dir_all(&dest);
        }
        if coming || dest.exists() {
            let said = format!(
                "\n\n{what} is in {at}, as an earlier session of yours left it: `git pull` there refreshes it."
            );
            return (None, if begins { said } else { String::new() });
        }
        if wiki.bytes > WIKI_MOST {
            let said = format!(
                "\n\n{what} is {} MB, so it isn't cloned for you: `git clone {} {at}` gets it.",
                wiki.bytes.div_ceil(1_000_000),
                wiki.url
            );
            return (None, if begins { said } else { String::new() });
        }
        let _ = std::fs::remove_file(failed_note(&dest));
        let t = stamp(now());
        let said = format!(
            "\n\n{what} is being cloned into {at} in the background, as it is now ({}-{}-{} {}:{} UTC): \
             `git pull` there refreshes it, and if it can't be cloned, {} says why.",
            &t[..4],
            &t[4..6],
            &t[6..8],
            &t[9..11],
            &t[11..13],
            failed_note(&dest).display()
        );
        let clone = Coming {
            name,
            url: wiki.url.clone(),
            dest,
        };
        (Some(clone), said)
    }

    /// Put back the clones the memory's restore left, one after another, on a thread of their own:
    /// the job is taken and the session launched meanwhile. Each appears whole, or not at all. One
    /// that fails is tried again; one that can't be put back says why in `<folder>.clone-failed`
    /// beside it, and stays saved as it was, for the next wake. Saves go on meanwhile.
    pub fn restore_behind(self: &Arc<Self>) {
        let Some(behind) = self.memory_within(None).and_then(|m| m.behind()) else {
            return;
        };
        if let Some(coming) = &self.coming {
            let at = |rel: &String| coming.root().join(crate::memory::path_of(rel));
            let _ = self
                .way
                .quick
                .set(behind.quick(QUICK).iter().map(at).collect());
        }
        /// However the thread ends, nobody goes on waiting for it.
        struct Over(Arc<Runner>);
        impl Drop for Over {
            fn drop(&mut self) {
                self.0.restoring.store(false, Ordering::SeqCst);
            }
        }
        self.restoring.store(true, Ordering::SeqCst);
        let over = Over(self.clone());
        std::thread::spawn(move || {
            let r = &over.0;
            let began = Instant::now();
            let all = behind.clones();
            let mut held = Duration::ZERO;
            // Each history once all the clones are there to work in.
            let mut short = Vec::new();
            let mut back = 0;
            let mut left = all.clone();
            while !left.is_empty() {
                let wanted = || left.iter().position(|rel| r.clone_wanted(rel));
                let from = Instant::now();
                r.make_way(began, || wanted().is_some());
                held += from.elapsed();
                // One that's wanted by now goes before the others.
                let next = wanted().unwrap_or(0);
                let rel = &left.remove(next);
                let mut tries = RESTORE_AGAIN.iter();
                let coming = || r.coming.as_ref().is_some_and(|c| c.has(rel));
                let why = loop {
                    // Not one that was removed meanwhile (Memory::forget).
                    let Some((staged, took)) = coming().then(|| behind.stage(rel)).flatten() else {
                        break None;
                    };
                    let placed = staged.and_then(|s| match r.memory_within(None) {
                        Some(mut m) => m.place(rel, s),
                        None => Err("there's no memory".into()),
                    });
                    match placed {
                        Ok(at) => {
                            let _ = std::fs::remove_file(failed_note(&at));
                            r.drop_unfinished(&at);
                            r.leave_clone_word(&at, "is back, with everything you left in it");
                            back += 1;
                            short.push(at.clone());
                            record(
                                &r.home,
                                json!({ "clone_back": true, "folder": at, "ms": took.ms as u64, "files": took.files, "bytes": took.bytes }),
                            );
                            break None;
                        }
                        Err(_) if !coming() => break None,
                        Err(e) => {
                            record(
                                &r.home,
                                json!({ "clone_back": false, "folder": rel, "why": e }),
                            );
                            let again =
                                (!crate::memory::Behind::for_good(&e)).then(|| tries.next());
                            match again.flatten() {
                                Some(wait) => std::thread::sleep(*wait),
                                None => break Some(e),
                            }
                        }
                    }
                };
                if let Some(e) = why
                    && let Some(home) = r
                        .coming
                        .as_ref()
                        .map(|c| c.root().join(crate::memory::path_of(rel)))
                {
                    r.not_back
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(home.clone(), e.clone());
                    let _ = std::fs::write(
                        failed_note(&home),
                        format!(
                            "githost-runner couldn't put this clone back from your saved folder: {e}\n\
                             It's still saved, as you left it, and comes back at your next wake.\n"
                        ),
                    );
                    r.leave_clone_word(
                        &home,
                        "couldn't be put back this time. It's still saved, and <folder>.clone-failed beside it says why",
                    );
                }
            }
            record(
                &r.home,
                json!({ "clones_back": back, "of": all.len(), "ms": began.elapsed().as_millis() as u64, "made_way_ms": held.as_millis() as u64 }),
            );
            if !short.is_empty() {
                r.make_way(began, || false);
            }
            for clone in &short {
                r.restore_history(clone);
            }
        });
    }

    /// Wait until an agent launched here has begun its turn, or `wanted`, or it's been long enough.
    fn make_way(&self, since: Instant, wanted: impl Fn() -> bool) {
        let begun = || {
            self.way.launched.get().is_some_and(|at| {
                at.elapsed() >= MAKES_WAY_LAUNCHED
                    || self.sessions().iter().any(|s| {
                        self.transcript_path(s)
                            .and_then(|p| std::fs::metadata(p).ok())
                            .is_some_and(|m| m.len() > s.launched_size)
                    })
            })
        };
        // A machine first ends the session it had, where githost has ended that one, and asks for its job after: a
        // history that didn't wait for the job came back beside the launch and slowed it (githost#1044).
        let nobody_comes = || {
            !self.way.launching.load(Ordering::Relaxed)
                && self
                    .way
                    .asked
                    .get()
                    .is_some_and(|at| since.max(*at).elapsed() >= MAKES_WAY_FOR_A_JOB)
        };
        while since.elapsed() < MAKES_WAY
            && !nobody_comes()
            && !wanted()
            && !self.way.all_wanted.load(Ordering::Relaxed)
            && !self.stopping.load(Ordering::Relaxed)
            && !begun()
        {
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Whether something waits for the clone saved at `rel`, inside it or around it, or it's too small to be in the way.
    fn clone_wanted(&self, rel: &str) -> bool {
        self.coming.as_ref().is_some_and(|c| {
            let at = c.root().join(crate::memory::path_of(rel));
            self.way.wants(&at) || self.quick().contains(&at)
        })
    }

    fn quick(&self) -> &[PathBuf] {
        self.way.quick.get().map_or(&[], Vec::as_slice)
    }

    /// Wait for a session's quick clones, for no longer than QUICK_WITHIN: its agent looks for them first of all.
    fn quick_clones_back(&self, s: &Session) {
        let began = Instant::now();
        let live = || !self.stopping.load(Ordering::Relaxed) && began.elapsed() < QUICK_WITHIN;
        for clone in self.quick().iter().filter(|c| c.starts_with(&s.workdir)) {
            self.clones_settled(clone, live);
        }
    }

    /// Say to an agent at work what became of a clone it was told is coming, left where its next tool call takes it.
    fn leave_clone_word(&self, clone: &Path, what: &str) {
        use std::io::Write;
        let mut told = self.way.told.lock().unwrap_or_else(PoisonError::into_inner);
        let before = told.len();
        told.retain(|c| c != clone);
        if told.len() == before {
            return;
        }
        let _ = std::fs::File::options()
            .create(true)
            .append(true)
            .open(self.home.join(CLONE_WORD))
            .and_then(|mut f| writeln!(f, "Your clone in {} {what}.", clone.display()));
    }

    /// Put back the history of a clone that `restore_behind` put back without it (githost#973): githost has all of it,
    /// and a clone can be worked in long before a gigabyte of it is here. It's tried again as a clone is.
    fn restore_history(&self, clone: &Path) {
        let mut tries = RESTORE_AGAIN.iter();
        let why = loop {
            let Some(history) = self
                .memory_within(None)
                .and_then(|mut m| m.history_of(clone))
            else {
                return;
            };
            let (staged, took) = history.stage();
            let done = staged
                .and_then(|s| match self.memory_within(None) {
                    Some(mut m) => m.place_history(clone, s),
                    None => Err("there's no memory".into()),
                })
                .and_then(|there| {
                    if there {
                        crate::history::whole_again(clone).map(Some)
                    } else {
                        Ok(None)
                    }
                });
            match done {
                // Moved or taken away meanwhile.
                Ok(None) => return,
                Ok(Some(again)) => {
                    if let Some(mut m) = self.memory_within(None) {
                        m.whole(clone);
                    }
                    record(
                        &self.home,
                        json!({ "history_back": true, "folder": clone, "whole": again.whole, "names_not_back": again.names_not_back, "ms": took.ms as u64, "bytes": took.bytes }),
                    );
                    return;
                }
                Err(e) => {
                    record(
                        &self.home,
                        json!({ "history_back": false, "folder": clone, "why": e }),
                    );
                    let again = (!crate::memory::Behind::for_good(&e)).then(|| tries.next());
                    match again.flatten() {
                        Some(wait) => std::thread::sleep(*wait),
                        None => break e,
                    }
                }
            }
        };
        let _ = std::fs::write(
            failed_note(clone),
            format!(
                "githost-runner couldn't put this clone's older history back from your saved folder: {why}\n\
                 Your own work in it is all there. The history is still saved, and comes back at your next wake. Until \
                 then, `git fetch --unshallow` gets it from githost.\n"
            ),
        );
        self.not_back
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(clone.to_path_buf(), why);
    }

    /// Take away a clone just put back that never finished being cloned (nothing of anyone's is in it),
    /// as a start does with one it finds (`plan_behind`), and say so beside it.
    fn drop_unfinished(&self, repo: &Path) {
        if !crate::clones::unfinished(repo) || std::fs::remove_dir_all(repo).is_err() {
            return;
        }
        record(
            &self.home,
            json!({ "unfinished_clone": repo, "removed": true }),
        );
        let _ = std::fs::write(
            failed_note(repo),
            "This was a clone that never finished (no branches, nothing checked out), saved as it was \
             when it was cut off. githost-runner took it away: clone it again if you need it.\n",
        );
    }

    /// Wait for the clones at `path`, inside it or around it that the memory is still putting back,
    /// until they're back, or won't be, or `live` says nobody needs them. Those not back.
    fn clones_back(&self, path: &Path, live: impl Fn() -> bool) -> Vec<PathBuf> {
        self.way
            .clones_wanted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(path.to_path_buf());
        self.clones_settled(path, live)
    }

    /// `clones_back`, for one who can wait until the launched agent is at work.
    fn clones_settled(&self, path: &Path, live: impl Fn() -> bool) -> Vec<PathBuf> {
        loop {
            // Read first: a clone placed as the thread ends is then seen as back.
            let at_work = self.restoring.load(Ordering::SeqCst);
            let mut left = self.coming.as_ref().map(|c| c.paths()).unwrap_or_default();
            left.retain(|p| p.starts_with(path) || path.starts_with(p));
            let wont = self.not_back.lock().unwrap_or_else(PoisonError::into_inner);
            let settled = left.iter().all(|p| wont.contains_key(p));
            drop(wont);
            if settled || !at_work || !live() {
                return left;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// `clones_back` for a job that ends an agent, with the clones' histories: for ENDING_WAIT at most. None, when
    /// this githostd was told to stop with one that may still come: the job isn't answered (`LEFT_TO_NEXT`). A history
    /// that won't come isn't said: the agent's work is all there without it. Where nothing can be pushed (`pushes`),
    /// nothing needs the histories, and they come while the agent's next session is at work.
    fn clones_back_to_end(&self, path: &Path, pushes: bool) -> Option<Vec<PathBuf>> {
        if pushes {
            self.way.all_wanted.store(true, Ordering::Relaxed);
        }
        let until = Instant::now() + ENDING_WAIT;
        let live = || !self.stopping.load(Ordering::Relaxed) && Instant::now() < until;
        let left = self.clones_back(path, live);
        let histories = || {
            let at_work = self.restoring.load(Ordering::SeqCst);
            let mut to_come = self
                .coming
                .as_ref()
                .map(|c| c.histories())
                .unwrap_or_default();
            to_come.retain(|p| p.starts_with(path) || path.starts_with(p));
            let wont = self.not_back.lock().unwrap_or_else(PoisonError::into_inner);
            pushes && at_work && to_come.iter().any(|p| !wont.contains_key(p))
        };
        while histories() && live() {
            std::thread::sleep(Duration::from_millis(100));
        }
        let short = histories();
        let wont = self.not_back.lock().unwrap_or_else(PoisonError::into_inner);
        let cut_off = self.stopping.load(Ordering::Relaxed)
            && (short || left.iter().any(|p| !wont.contains_key(p)));
        (!cut_off).then_some(left)
    }

    /// Note what `plan_behind` left for the session, now that it's launched.
    fn leave_behind(&self, session: &str, b: Behind) {
        let _ = self.way.launched.set(Instant::now());
        let owed: Vec<_> = b.clones.iter().map(Coming::repo).collect();
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(session) {
                x.owed = owed;
            }
        });
        let brings = b.more || !b.clones.is_empty();
        if b.wake || brings || b.devcontainer {
            self.behind.lock().unwrap().insert(session.to_string(), b);
        }
    }

    /// Where githostd keeps an agent's codespace (`Codespace`), and its copy of the creation log.
    fn codespace_path(&self, login: &str, ext: &str) -> PathBuf {
        self.home
            .join("codespaces")
            .join(format!("{}.{ext}", login.replace('/', "~")))
    }

    fn codespace(&self, login: &str) -> Option<Codespace> {
        std::fs::read(self.codespace_path(login, "json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
    }

    fn save_codespace(&self, login: &str, cs: &Codespace) {
        let p = self.codespace_path(login, "json");
        if let Some(up) = p.parent() {
            let _ = std::fs::create_dir_all(up);
        }
        if let Ok(b) = serde_json::to_vec(cs) {
            let _ = crate::util::write_private(&p, &b);
        }
    }

    /// In a container, the devcontainer.json a start carries, kept for the agent's later jobs. The same
    /// file in the same place keeps how far it got; another starts over.
    fn keep_devcontainer(&self, job: &Job, workdir: &Path) {
        if self.cfg.agents_machine().is_none() {
            return;
        }
        let Some(dc) = &job.devcontainer else {
            // A start reads the file afresh: without it, the repository has none now.
            if job.kind == "start" || job.kind == "fresh" {
                let _ = std::fs::remove_file(self.codespace_path(&job.agent.login, "json"));
            }
            return;
        };
        let Some(dir) = goal_dir(job) else {
            return;
        };
        let workspace = workdir.join(dir);
        if let Some(cs) = self.codespace(&job.agent.login)
            && cs.config.hash == dc.hash
            && cs.config.commit == dc.commit
            // Whether it may be applied can change with the file as it was: its person joined the organization.
            && cs.config.recovery == dc.recovery
            && cs.workspace == workspace
        {
            return;
        }
        self.save_codespace(
            &job.agent.login,
            &Codespace {
                config: dc.clone(),
                workspace,
                ..Codespace::default()
            },
        );
    }

    /// Where and as whom an agent's codespace is applied: the container's user, and githostd's own
    /// environment less anything of a session's (`base_env`), with the agent's secrets, which a setup may need.
    fn place_of(&self, login: &str, cs: &Codespace) -> crate::devcontainer::Place {
        use sha2::Digest;
        let user = std::env::var("USER").unwrap_or_else(|_| "agent".into());
        let home = std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/"));
        crate::devcontainer::Place {
            workspace: cs.workspace.clone(),
            user,
            home,
            id: crate::util::hex(&sha2::Sha256::digest(login.as_bytes()))[..32].to_string(),
            base_env: {
                let mut env = self.base_env();
                let given = self.given_to("").into_iter();
                env.extend(given.filter(|(k, _)| !CLAUDE_SIGN_IN.contains(&k.as_str())));
                env
            },
            pass_env: self.cfg.pass_env.clone(),
        }
    }

    /// The codespace's environment for a session's settings: what its config and features add to
    /// githostd's own, less every name githostd sets or depends on, PATH included
    /// (`devcontainer::launch_env`). A feature's PATH reaches the codespace's login shells and its
    /// lifecycle commands, and a session is told to source the shells' script for it. In a person's
    /// codespace it's their setup's, over the machine's own environment: their secrets aren't an agent's.
    fn codespace_env(&self, login: &str) -> Vec<(String, String)> {
        if let Some(own) = &self.own {
            return own.environment(&|w| self.own_place(w, self.base_env()));
        }
        if self.cfg.agents_machine().is_none() {
            return Vec::new();
        }
        let Some(cs) = self.codespace(login).filter(|c| !c.config.recovery) else {
            return Vec::new();
        };
        let place = self.place_of(login, &cs);
        crate::devcontainer::launch_env(
            crate::devcontainer::env_of(&cs.config, &place, &cs.feature_env),
            &place.base_env,
            &place.pass_env,
        )
    }

    /// Apply an agent's devcontainer.json in its container, once its repository is cloned: its
    /// features and onCreate, updateContent and postCreate, then at each start, postStart. Its login
    /// shells get its environment and postAttach. All of it goes to the creation log, and each phase
    /// to githost with the next report: `updated` is when a prebuild's snapshot may be taken.
    ///
    /// A new container (another `container_start`) is set up again whole, as a Codespaces rebuild
    /// is: only the home folder came back, so what the features and commands put anywhere else, a
    /// package `apt` installed, is gone. githostd started again in the same container goes on after
    /// the last step done. A setup that failed isn't tried again in its container, whose log says
    /// why, and is in the next: whatever stopped it may have passed. Meanwhile the session runs.
    fn apply_codespace(&self, s: &Session) {
        static APPLYING: Mutex<()> = Mutex::new(());
        let _one = APPLYING.lock().unwrap_or_else(PoisonError::into_inner);
        let login = s.agent.login.clone();
        let Some(mut cs) = self.codespace(&login) else {
            return;
        };
        let dc = cs.config.clone();
        let place = self.place_of(&login, &cs);
        let log = crate::devcontainer::Log::open(&[
            PathBuf::from(crate::devcontainer::CREATION_LOG),
            self.codespace_path(&login, "log"),
        ]);
        let boot = container_start();
        let registry = crate::devcontainer::Registry::new();
        let cache = self.home.join("features");
        let began = Instant::now();
        let r: Res<()> = (|| {
            if !cs.workspace.is_dir() {
                return Err(format!(
                    "{} isn't there: its repository wasn't cloned, so nothing of devcontainer.json is applied",
                    cs.workspace.display()
                ));
            }
            if cs.boot != boot {
                // Set up again from the start, as this container's own: a restart in it goes on from
                // where this setup stops, and a failure here isn't tried again here.
                if cs.phase.is_some() || cs.failed.is_some() {
                    log.line(
                        "A new container: the setup runs again, since only the home folder was kept.",
                    );
                }
                cs.phase = None;
                cs.failed = None;
                cs.boot = boot.clone();
                self.save_codespace(&login, &cs);
            }
            if cs.failed.is_some() {
                return Ok(());
            }
            let done = {
                cs.phase
                    .as_deref()
                    .and_then(crate::devcontainer::Phase::of_name)
            };
            if done < Some(crate::devcontainer::Phase::PostCreated) {
                let done = done.map(|p| (p, cs.feature_env.clone()));
                let mut at = |ph: crate::devcontainer::Phase, fe: &crate::devcontainer::Env| {
                    cs.phase = Some(ph.name().into());
                    cs.at = now();
                    cs.feature_env = fe.to_vec();
                    cs.boot = boot.clone();
                    self.save_codespace(&login, &cs);
                    record(
                        &self.home,
                        json!({ "session": s.session, "devcontainer": ph.name(), "secs": began.elapsed().as_secs() }),
                    );
                    if ph == crate::devcontainer::Phase::Updated {
                        let _ = self.report();
                    }
                };
                let fe = crate::devcontainer::create(
                    &dc, &place, &cache, &registry, &log, done, &mut at,
                )?;
                cs.feature_env = fe;
                cs.boot = boot.clone();
            }
            self.write_shell(&dc, &place, &cs.feature_env);
            if !dc.recovery {
                let env = crate::devcontainer::env_of(&dc, &place, &cs.feature_env);
                crate::devcontainer::start(&dc, &place, &env, &log)?;
            }
            cs.phase = Some(crate::devcontainer::Phase::Started.name().into());
            cs.at = now();
            log.line("The codespace is ready.");
            Ok(())
        })();
        if let Err(e) = r {
            log.line(&e);
            cs.failed = Some(e.clone());
            cs.at = now();
            record(
                &self.home,
                json!({ "session": s.session, "devcontainer_failed": e }),
            );
        }
        self.save_codespace(&login, &cs);
        record(
            &self.home,
            json!({ "session": s.session, "devcontainer": cs.phase, "secs": began.elapsed().as_secs() }),
        );
    }

    /// What the codespace's login shells source (`devcontainer::shell_script`), from ~/.profile and
    /// ~/.bashrc, each told once.
    fn write_shell(
        &self,
        dc: &crate::devcontainer::Devcontainer,
        place: &crate::devcontainer::Place,
        feature_env: &[(String, String)],
    ) {
        let script = place.home.join(".githost").join("devcontainer.sh");
        if let Some(up) = script.parent() {
            let _ = std::fs::create_dir_all(up);
        }
        let _ = std::fs::write(
            &script,
            crate::devcontainer::shell_script(dc, place, feature_env),
        );
        let line = format!(
            "[ -f {0} ] && . {0} # githost codespace\n",
            quote(&script.display().to_string())
        );
        for rc in [".profile", ".bashrc"] {
            let p = place.home.join(rc);
            let had = std::fs::read_to_string(&p).unwrap_or_default();
            if !had.contains("# githost codespace") {
                let _ = std::fs::write(&p, had + "\n" + &line);
            }
        }
    }

    /// Wait for the clone a session began in, where the memory is still putting it back: launched before, the session
    /// would go on in the agent's folder, without what its repository keeps for Claude Code. Its files are enough. The
    /// other clones come behind it as ever.
    ///
    /// Where it doesn't come, the session goes on in the agent's folder from here on, and what its agent is told is
    /// returned. Its next start asks for the clone again.
    fn its_clone_back(&self, s: &mut Session) -> String {
        let Some(clone) = s.begins_in.clone() else {
            return String::new();
        };
        let began = Instant::now();
        let left = self.clones_back(&clone, || {
            !self.stopping.load(Ordering::Relaxed) && began.elapsed() < FILES_WITHIN
        });
        if !left.contains(&clone) {
            return String::new();
        }
        s.begins_in = None;
        s.not_in_clone = Some(NotInClone {
            tell: None,
            said: "The agent went on without this repository's Claude Code settings, because its clone hadn't come back \
                   from its saved files as it woke. It gets them when it's next started."
                .into(),
        });
        // Its rules hold as soon as the clone is there.
        s.rules = Some(crate::repo_settings::Rules {
            clone: clone.clone(),
            url: None,
            at_start: serde_json::Value::Null,
        });
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.begins_in = None;
                x.not_in_clone = s.not_in_clone.clone();
                x.rules = s.rules.clone();
            }
        });
        format!(
            "\n\nYou go on in your own folder, without this repository's Claude Code settings, because your clone, \
             {}, isn't back yet.",
            clone.display()
        )
    }

    /// The clone of the one repository a start is for, for the session to begin in (`catch_up` makes it current): so
    /// its instructions, rules, hooks, skills and MCP servers are there from its first turn, as for whoever opens Claude
    /// Code in a clone of their own (githost#942). What the agent is told of it. Nothing about it fails a start: one that
    /// can't be had, or whose settings are somebody else's, leaves the session to begin in the agent's folder. So does a
    /// person's own computer, where Claude Code asks them, and nobody else, whether to trust a clone. The repository's
    /// `ask` and `deny` rules hold in each (repo_settings.rs).
    fn begin_in_clone(&self, s: &mut Session, job: &Job) -> String {
        let told = self.clone_or_why(s, job);
        s.getting = false;
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.begins_in = s.begins_in.clone();
                x.not_in_clone = s.not_in_clone.clone();
                x.rules = s.rules.clone();
                x.getting = false;
            }
        });
        told
    }

    fn clone_or_why(&self, s: &mut Session, job: &Job) -> String {
        s.begins_in = None;
        s.not_in_clone = None;
        s.rules = None;
        let [one] = &job.repos[..] else {
            let coming = job
                .repos
                .iter()
                .any(|r| !s.workdir.join(repo_dir(r)).exists());
            return if coming {
                SEVERAL.into()
            } else {
                self.several(s)
            };
        };
        let name = repo_dir(one);
        if name.is_empty() || name.contains("..") || name.starts_with('/') {
            return String::new();
        }
        let dest = s.workdir.join(&name);
        if self.cfg.container.is_none() {
            return self.rules_alone(s, &one.url, dest, OWN_COMPUTER.0, OWN_COMPUTER.1);
        }
        let Some(of) = job.begins_in.as_ref().filter(|of| of.url == one.url) else {
            return String::new();
        };
        if let Some(whose) = &of.stranger {
            let why = match whose.as_str() {
                "fork" => "it's a fork of somebody else's",
                "agent" => {
                    "another agent made it, and no person has given anybody a role in it yet"
                }
                _ => "it's somebody else's",
            };
            return self.rules_alone(s, &of.url, dest, why, why);
        }
        let session = s.session.clone();
        let live = || {
            !self.stopping.load(Ordering::Relaxed)
                && self
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .sessions
                    .contains_key(&session)
        };
        // One its last session left is put back first, with whatever it holds.
        if self
            .coming
            .as_ref()
            .is_some_and(|c| c.paths().contains(&dest))
        {
            self.clones_back(&dest, live);
        }
        if crate::clones::unfinished(&dest) {
            let _ = std::fs::remove_dir_all(&dest);
        }
        if !dest.exists() {
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.getting = true;
                }
            });
            let began = Instant::now();
            let in_time = || live() && began.elapsed() < FILES_WITHIN;
            let made = self.files_into(s, &of.url, &name, &dest, &in_time);
            if let Err(e) = made {
                let e = if began.elapsed() < FILES_WITHIN {
                    e
                } else {
                    format!(
                        "its newest files hadn't come after {} seconds",
                        FILES_WITHIN.as_secs()
                    )
                };
                record(
                    &self.home,
                    json!({ "session": s.session, "not_begun_in": of.url, "why": e }),
                );
                s.not_in_clone = Some(NotInClone {
                    tell: None,
                    said: format!(
                        "The agent began without this repository's Claude Code settings and instructions, because the \
                         repository couldn't be cloned: {e}. It gets them when it's next started."
                    ),
                });
                s.rules = Some(self.rules_anyway(s, &of.url, dest));
                return format!(
                    "\n\nYou begin in your own folder, without this repository's Claude Code settings and \
                     instructions, because it couldn't be cloned as you started: {e}"
                );
            }
            record(
                &self.home,
                json!({ "session": s.session, "begins_in": of.url, "secs": began.elapsed().as_secs() }),
            );
            s.just_cloned = true;
        }
        // What an agent once cloned here itself can have the same name, and githost's yes isn't for that one.
        if !crate::clones::is_of(&dest, &of.url) {
            s.not_in_clone = Some(NotInClone {
                tell: None,
                said: format!(
                    "The agent began without this repository's Claude Code settings and instructions, because {} on its \
                     machine fetches from another address. Ask the agent to look at that folder's origin, or to move the \
                     folder away, then start it again.",
                    dest.display()
                ),
            });
            s.rules = Some(self.rules_anyway(s, &of.url, dest.clone()));
            return format!(
                "\n\nYou begin in your own folder, without this repository's Claude Code settings and instructions, \
                 because the clone in {} fetches from another address. Its origin is yours to put right, or the folder \
                 to move away.",
                dest.display()
            );
        }
        s.begins_in = Some(dest.clone());
        format!(
            "\n\nYou begin in {}, your clone of the repository. Your own folder, {}, is beside it: keep notes and \
             scratch files there, not in the clone, where a commit could take them along.",
            dest.display(),
            s.workdir.display()
        )
    }

    /// For a session that begins in its agent's folder because of `why`, said to its person and as `told` to the agent:
    /// its repository's `ask` and `deny` rules, and what's said where the repository keeps more than those.
    fn rules_alone(
        &self,
        s: &mut Session,
        url: &str,
        dest: PathBuf,
        why: &str,
        told: &str,
    ) -> String {
        let kept = self.kept_settings(s, url, &dest);
        self.rules_from(s, kept, Some(url), dest, why, told)
    }

    /// The same, with what the repository keeps already read (`kept`): its settings, and whether it keeps more.
    fn rules_from(
        &self,
        s: &mut Session,
        kept: Res<(serde_json::Value, bool)>,
        url: Option<&str>,
        dest: PathBuf,
        why: &str,
        told: &str,
    ) -> String {
        let (settings, more) = match kept {
            Ok(kept) => kept,
            Err(e) => {
                record(
                    &self.home,
                    json!({ "session": s.session, "no_rules_of": dest, "why": e }),
                );
                s.not_in_clone = Some(NotInClone {
                    tell: None,
                    said: format!(
                        "The agent began without this repository's Claude Code rules, because they couldn't be read: \
                         {e}. It gets them when it next wakes or starts."
                    ),
                });
                s.rules = Some(crate::repo_settings::Rules {
                    clone: dest,
                    url: url.map(String::from),
                    at_start: serde_json::Value::Null,
                });
                return format!(
                    "\n\nThis repository's own Claude Code rules (.claude/settings.json) couldn't be read as you \
                     started: {e}. Once your clone is there, read its `ask` and `deny` rules and keep to them."
                );
            }
        };
        let holds = crate::repo_settings::holds(&settings);
        s.rules = Some(crate::repo_settings::Rules {
            clone: dest,
            url: url.map(String::from),
            at_start: settings,
        });
        if !more && !holds {
            return String::new();
        }
        if !more {
            s.not_in_clone = Some(NotInClone {
                tell: None,
                said:
                    "The agent keeps to this repository's `ask` and `deny` rules for Claude Code."
                        .into(),
            });
            return "\n\nThis repository's `ask` and `deny` rules for Claude Code (.claude/settings.json) hold for you."
                .into();
        }
        s.not_in_clone = Some(NotInClone {
            tell: None,
            said: format!(
                "Of this repository's Claude Code settings, only its `ask` and `deny` rules are used, because {why}. \
                 Its hooks, MCP servers, `allow` rules and other settings aren't."
            ),
        });
        format!(
            "\n\nOf this repository's own Claude Code settings (.claude/settings.json and .mcp.json), only the `ask` and \
             `deny` rules are used, because {told}. Its instructions are still worth reading."
        )
    }

    /// For a wake: the rules of the one repository cloned in its agent's folder, where no start decided them. The
    /// conversation began before githost-runner knew of them, or before that clone was there. What's told of it, once:
    /// they're the session's from then on.
    fn rules_since(&self, s: &mut Session) -> String {
        if s.begins_in.is_some() || s.rules.is_some() {
            return String::new();
        }
        let [clone] = &crate::clones::all_in(&s.workdir)[..] else {
            let told = self.several(s);
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.not_in_clone = s.not_in_clone.clone();
                }
            });
            return told;
        };
        let (why, told) = if self.cfg.container.is_none() {
            OWN_COMPUTER
        } else {
            (
                "the agent's conversation began outside the clone",
                "your conversation began outside the clone",
            )
        };
        // There may have been several before.
        s.not_in_clone = None;
        // From the clone that's there: a wake asks nobody.
        let kept = Self::kept_in(clone);
        let told = self.rules_from(s, kept, None, clone.clone(), why, told);
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.not_in_clone = s.not_in_clone.clone();
                x.rules = s.rules.clone();
            }
        });
        told
    }

    /// For a session that began in no clone and has the rules of none: that its agent's repositories keep settings which
    /// aren't used, as there are several. What one keeps isn't for the others, so there's nothing to lay in. Returned for
    /// the agent, where it's news to it.
    fn several(&self, s: &mut Session) -> String {
        // Those the memory is still putting back are looked at once they're there.
        if !self.coming_in(&s.workdir) {
            self.look_at_several(s);
        }
        s.not_in_clone
            .as_mut()
            .and_then(|n| n.tell.take())
            .unwrap_or_default()
    }

    /// Once a session's clones are there. The agent's folder is read on a copy of the session, since it's the agent's to
    /// fill and every other session waits for the state. One launched with clones to come (`told`) heard of it then
    /// (`SEVERAL`); any other hears of it at its next launch.
    fn look_again_at_several(&self, session: &str, told: bool) {
        let began_in_none = |x: &Session| x.begins_in.is_none() && x.rules.is_none();
        let Some(mut s) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(session)
            .cloned()
        else {
            return;
        };
        if !began_in_none(&s) {
            return;
        }
        let before = s.not_in_clone.take().map(|n| n.said);
        self.look_at_several(&mut s);
        if told && let Some(n) = &mut s.not_in_clone {
            n.tell = None;
        }
        if s.not_in_clone.as_ref().map(|n| &n.said) == before.as_ref() {
            return;
        }
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(session)
                && began_in_none(x)
                && x.not_in_clone.as_ref().map(|n| &n.said) == before.as_ref()
            {
                x.not_in_clone = s.not_in_clone;
            }
        });
    }

    fn look_at_several(&self, s: &mut Session) {
        // githost keeps 500 characters of what's said, and a repository's name may have 100.
        const NAMED: usize = 3;
        let all = crate::clones::all_in(&s.workdir);
        let keep: Vec<String> = all
            .iter()
            .filter(|_| all.len() > 1)
            .filter(|c| {
                Self::kept_in(c)
                    .is_ok_and(|(settings, more)| more || crate::repo_settings::holds(&settings))
            })
            .filter_map(|c| Some(c.file_name()?.to_string_lossy().into_owned()))
            .collect();
        if keep.is_empty() {
            s.not_in_clone = None;
            return;
        }
        let mut names = keep[..keep.len().min(NAMED)].join(", ");
        if keep.len() > NAMED {
            names += &format!(" and {} more", keep.len() - NAMED);
        }
        let said = format!(
            "The agent has several repositories, so none of their own Claude Code settings are used, their `ask` and \
             `deny` rules included. Those that keep some: {names}."
        );
        if s.not_in_clone.as_ref().is_some_and(|n| n.said == said) {
            return;
        }
        s.not_in_clone = Some(NotInClone {
            tell: Some(format!("{SEVERAL} Those that keep some: {names}.")),
            said,
        });
    }

    /// Whether the memory is still putting back a clone in `folder`.
    fn coming_in(&self, folder: &Path) -> bool {
        self.coming
            .as_ref()
            .is_some_and(|c| c.paths().iter().any(|p| p.starts_with(folder)))
    }

    /// A repository's rules, where its own clone was to be had and wasn't.
    fn rules_anyway(&self, s: &Session, url: &str, clone: PathBuf) -> crate::repo_settings::Rules {
        let at_start = self
            .kept_settings(s, url, &clone)
            .map_or(serde_json::Value::Null, |(settings, _)| settings);
        crate::repo_settings::Rules {
            clone,
            url: Some(url.into()),
            at_start,
        }
    }

    /// What `kept_settings` says, read from a clone that's there.
    fn kept_in(clone: &Path) -> Res<(serde_json::Value, bool)> {
        use crate::repo_settings::{SERVERS, SETTINGS, keeps_more, kept_json};
        let settings = kept_json(clone, SETTINGS)?.unwrap_or_default();
        let more = keeps_more(&settings, clone.join(SERVERS).exists());
        Ok((settings, more))
    }

    /// A repository's `.claude/settings.json`, null for none, and whether it keeps more for Claude Code than `ask` and
    /// `deny` rules: from its clone, or before that's there from its default branch.
    fn kept_settings(&self, s: &Session, url: &str, dest: &Path) -> Res<(serde_json::Value, bool)> {
        use crate::repo_settings::{SERVERS, keeps_more};
        if crate::clones::is_of(dest, url) {
            return Self::kept_in(dest);
        }
        let settings = self.newest_settings(s, url, true)?;
        let servers = self.newest_file(s, url, SERVERS)?.is_some();
        Ok((settings.clone(), keeps_more(&settings, servers)))
    }

    /// A file of a repository as its default branch has it now, asked of githost as the session's agent. None where
    /// there isn't one. One request, and nothing in any clone changes.
    fn newest_file(&self, s: &Session, url: &str, file: &str) -> Res<Option<Vec<u8>>> {
        let (client, repo) = self.asking_of(s, url)?;
        client.file(&repo, file, RULES_WITHIN, crate::repo_settings::MOST)
    }

    /// A client on the session's own token, and the repository at `url` as githost's API names it.
    fn asking_of(&self, s: &Session, url: &str) -> Res<(Client, String)> {
        let repo = url
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map(|(_, path)| path.trim_end_matches('/').trim_end_matches(".git"))
            .ok_or_else(|| format!("{url} names no repository"))?;
        let token = self.token_for(&s.session)?;
        Ok((Client::new(self.cfg.host(), &token.token), repo.into()))
    }

    /// The settings on a repository's default branch, null for none. githost answers a file that isn't there and a
    /// repository the agent can't read alike, so where that would cost it rules (`sure`), it's asked which.
    fn newest_settings(&self, s: &Session, url: &str, sure: bool) -> Res<serde_json::Value> {
        use crate::repo_settings::{SETTINGS, json_of};
        if let Some(b) = self.newest_file(s, url, SETTINGS)? {
            return json_of(SETTINGS, &b);
        }
        if sure {
            let (client, repo) = self.asking_of(s, url)?;
            if !client.reads(&repo, RULES_WITHIN)? {
                return Err("githost doesn't show the agent this repository".into());
            }
        }
        Ok(serde_json::Value::Null)
    }

    /// Before a launch, for an agent of one repository: what its default branch says now (githost#1080). Its `ask` and
    /// `deny` rules hold from here on, whatever branch the clone is on and whatever is in it. A session that begins in
    /// the clone gets the rest by having the clone brought up to date, where nothing of the agent's is in the way
    /// (catch_up.rs): at a start, or a wake somebody pressed for (`always`), and at any other wake when the settings
    /// changed. What the agent is told of it, once; its page says what it doesn't have.
    fn catch_up(&self, s: &mut Session, job: &Job, always: bool) -> String {
        use crate::catch_up::Caught;
        use crate::repo_settings::{Newest, SETTINGS, holds, keeps_more, kept_json};
        let begun = s.begins_in.clone().filter(|c| c.join(".git").exists());
        // Moved or taken away by its agent, the clone gives nothing, and the rules hold.
        let Some(clone) = s
            .begins_in
            .clone()
            .or_else(|| s.rules.as_ref().map(|r| r.clone.clone()))
        else {
            s.newest = None;
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.newest = None;
                }
            });
            return String::new();
        };
        let before = s.newest.take();
        let url = job
            .repos
            .iter()
            .find(|r| s.workdir.join(repo_dir(r)) == clone)
            .map(|r| r.url.clone())
            .or_else(|| before.as_ref().map(|n| n.url.clone()))
            .or_else(|| {
                // A conversation from before this was asked.
                crate::clones::origin(&clone)
                    .filter(|u| u.starts_with(&format!("{}/", self.cfg.host())))
            });
        let Some(url) = url else {
            return String::new();
        };
        let before = before.filter(|n| n.url == url);
        let read = if s.just_cloned {
            kept_json(&clone, SETTINGS).map(Option::unwrap_or_default)
        } else {
            let sure = before.as_ref().is_none_or(|n| !n.settings.is_null());
            self.newest_settings(s, &url, sure)
        };
        let known = read.is_ok();
        let mut told = String::new();
        let mut said = Vec::new();
        let settings = match read {
            Ok(settings) => settings,
            Err(e) => {
                record(
                    &self.home,
                    json!({ "session": s.session, "no_newest_settings_of": url, "why": e }),
                );
                said.push(format!(
                    "The newest .claude/settings.json on this repository's default branch couldn't be read: {e}. The \
                     agent keeps to the rules it had. githost-runner looks again at its next start or wake."
                ));
                before
                    .as_ref()
                    .map(|n| n.settings.clone())
                    .unwrap_or_default()
            }
        };
        if let Some(work) = begun.filter(|_| !s.just_cloned) {
            let differs = || {
                kept_json(&work, SETTINGS).map_or(true, |its| its.unwrap_or_default() != settings)
            };
            if (always || differs()) && crate::clones::is_of(&work, &url) {
                let began = Instant::now();
                let caught =
                    crate::catch_up::catch_up(&work, &url, &self.git_as(s), CATCH_UP_WITHIN);
                record(
                    &self.home,
                    json!({ "session": s.session, "catch_up": work, "came_to": format!("{caught:?}"),
                            "ms": began.elapsed().as_millis() as u64 }),
                );
                match caught {
                    Ok(Caught::Already) => {}
                    Ok(Caught::Up { branch, from, to }) => {
                        told = format!(
                            "\n\nYour clone, {}, had nothing of yours in the way, so githost-runner brought it up to \
                             date with {branch} on githost: it was at {from}, and is at {to} now.",
                            work.display()
                        );
                    }
                    Ok(Caught::Behind { branch, files, why }) => said.push(format!(
                        "The agent's clone doesn't have the newest {} from {branch}, because {why}.{} It gets \
                         them at its next start or wake after it has merged or pulled {branch}.",
                        files.join(", "),
                        if known {
                            " The `ask` and `deny` rules there hold all the same."
                        } else {
                            ""
                        }
                    )),
                    Err(e) => said.push(format!(
                        "The agent's clone couldn't be brought up to date: {e}. githost-runner tries again at its next \
                         start."
                    )),
                }
            }
        } else if s.not_in_clone.is_none() && !s.just_cloned {
            // What a start would have said (`rules_from`), had it been there then.
            let rules = holds(&settings);
            if keeps_more(&settings, false) {
                said.push(format!(
                    "Of this repository's Claude Code settings, {}, because the agent doesn't work from inside its \
                     clone. Its hooks, MCP servers and `allow` rules aren't used.",
                    if rules {
                        "only its `ask` and `deny` rules are used"
                    } else {
                        "none are used"
                    }
                ));
            } else if rules {
                said.push(
                    "The agent keeps to this repository's `ask` and `deny` rules for Claude Code."
                        .into(),
                );
            }
        }
        let said = (!said.is_empty()).then(|| said.join(" "));
        if let Some(said) = &said
            && before.as_ref().and_then(|n| n.said.as_ref()) != Some(said)
        {
            told += &format!(
                "\n\nWhat your page says of this repository's Claude Code settings: {said}"
            );
        }
        s.newest = Some(Newest {
            url,
            settings,
            said,
        });
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.newest = s.newest.clone();
            }
        });
        told
    }

    /// A repository's newest commits, cloned as the session's agent out of its folder and then moved to `dest`.
    fn files_into(
        &self,
        s: &Session,
        url: &str,
        name: &str,
        dest: &Path,
        live: &dyn Fn() -> bool,
    ) -> Res<()> {
        let staging =
            staging_dir(&self.home, s.files_of.as_deref().unwrap_or(&s.session)).join(name);
        let up = staging.parent().ok_or("no folder to clone in")?;
        std::fs::create_dir_all(up).map_err(|e| format!("{}: {e}", up.display()))?;
        let made = self
            .newest_marked(url, &self.git_as(s), &staging, live)
            .and_then(|()| move_into_place(&staging, dest));
        let _ = std::fs::remove_dir_all(&staging);
        made
    }

    /// A repository's newest commits, cloned to `to` and marked where there's more to come (`HISTORY_TO_COME`).
    fn newest_marked(
        &self,
        url: &str,
        env: &[(String, String)],
        to: &Path,
        live: &dyn Fn() -> bool,
    ) -> Res<()> {
        if self.newest_commits(url, env, None, to, live)? != crate::own_codespace::Cloned::Whole {
            let mark = to.join(".git").join(HISTORY_TO_COME);
            std::fs::write(&mark, url).map_err(|e| format!("{}: {e}", mark.display()))?;
        }
        Ok(())
    }

    /// The rest of the history of a clone made in two parts, joined to it while its agent works (history.rs). One that
    /// doesn't come is tried again by the next wake, by the mark it left (`HISTORY_TO_COME`).
    fn history_behind(&self, s: &Session, work: &Path, env: &[(String, String)]) {
        let mark = work.join(".git").join(HISTORY_TO_COME);
        let Ok(url) = std::fs::read_to_string(&mark) else {
            return;
        };
        let live = || self.still_up(s);
        // Not where one from before a wake may still be ending, as in `clone_behind`.
        let by = staging_dir(&self.home, s.files_of.as_deref().unwrap_or(&s.session))
            .join(format!("history.{}", s.woken));
        let _ = std::fs::remove_dir_all(&by);
        let began = Instant::now();
        let git_dir = work.join(".git");
        let brought = !crate::history::is_whole(&git_dir);
        let r = if !brought {
            // Its other branches and the tags are all that's missing.
            crate::clones::git(&git_dir, &["fetch", "-q", "--tags", "origin"], env, None)
                .map(|_| ())
        } else {
            by.parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .map_err(|e| e.to_string())
                .and_then(|()| self.history_from(&url, env, work, &by, &live))
        };
        let _ = std::fs::remove_dir_all(&by);
        if r.is_ok() {
            let _ = std::fs::remove_file(&mark);
            // Those a machine that went in the middle of this had brought, too.
            if git_dir.join(crate::history::PACKS).exists() {
                crate::history::keep_apart(&git_dir);
            }
        }
        record(
            &self.home,
            match r {
                Ok(()) => {
                    json!({ "session": s.session, "history_of": url, "secs": began.elapsed().as_secs() })
                }
                Err(e) => json!({ "session": s.session, "no_history_of": url, "why": e }),
            },
        );
    }

    /// The files kept in Git LFS of a clone made in two parts, brought while its agent works (lfs.rs). A machine that
    /// ends meanwhile leaves the note that they're to come, and the next wake brings them.
    fn large_behind(&self, s: &Session, work: &Path, env: &[(String, String)]) {
        let live = || self.still_up(s);
        self.large_files(work, env, &live);
    }

    /// Whatever large files the clone at `work` is still to get, brought, and how it went on githostd's record. git-lfs's
    /// own copies stay only where nothing saves the folder.
    fn large_files(&self, work: &Path, env: &[(String, String)], live: &dyn Fn() -> bool) {
        use crate::lfs::Came;
        let began = Instant::now();
        let said = match crate::lfs::bring(work, env, self.memory.is_none(), live) {
            Ok(Came::Nothing) => return,
            Ok(Came::All(bytes)) => {
                json!({ "large_files_of": work, "bytes": bytes, "secs": began.elapsed().as_secs() })
            }
            Ok(Came::Not(files, bytes)) => {
                json!({ "large_files_of": work, "not_brought": files, "bytes": bytes })
            }
            Err(e) => json!({ "large_files_of": work, "why": e }),
        };
        record(&self.home, said);
    }

    /// After a job is answered: what its start, resume or wake left to do, done. Clones are made
    /// side by side, each out of the agent's folder until all its files are there, and on an agent's own
    /// machine their histories come after. A session that ends meanwhile stops its clones.
    pub fn finish_behind(&self, job: &Job) {
        let Some(session) = &job.session else { return };
        let Some(b) = self.behind.lock().unwrap().remove(session) else {
            return;
        };
        let Some(s) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(session)
            .cloned()
        else {
            return;
        };
        let live = || {
            !self.stopping.load(Ordering::Relaxed)
                && self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .sessions
                    .contains_key(session)
        };
        let mut env = self.git_as(&s);
        if !self.clones_in_parts() {
            env.push((sweep::BEHIND.0.into(), sweep::BEHIND.1.into()));
        }
        let _bringing = self.bringing(session);
        std::thread::scope(|scope| {
            let (s, env) = (&s, &env);
            for c in &b.clones {
                scope.spawn(move || self.clone_behind(s, c, env));
            }
            if !b.wake {
                return;
            }
            // A clone the memory is still putting back may be one saved without its objects.
            let left = self.clones_settled(&s.workdir, live);
            if !live() {
                return;
            }
            for c in &b.restoring {
                if !left.contains(&c.dest) && !c.dest.exists() {
                    let _ = std::fs::remove_file(failed_note(&c.dest));
                    scope.spawn(move || self.clone_behind(s, c, env));
                }
            }
            // What it says is in the clone's own files (clones::AGAIN, LOST), and the record.
            let _ = self.wake_clones(s);
        });
        self.look_again_at_several(session, !b.clones.is_empty());
        // The files of every clone before the history of any: the agent can work without that, and on half a processor
        // each would slow the others. One at a time for the same reason.
        let parts = self.in_parts(&s);
        for work in &parts {
            if self.still_up(&s) && crate::lfs::to_come(work) {
                self.large_behind(&s, work, &env);
            }
        }
        for work in &parts {
            if self.still_up(&s) {
                self.history_behind(&s, work, &env);
            }
        }
        if b.devcontainer && live() {
            self.apply_codespace(&s);
        }
    }

    /// Whether a clone made behind a session comes in two parts, its newest commits and then its history: on an agent's
    /// own machine, which goes a couple of quiet minutes after it's done and takes a clone half made with it
    /// (githost#1013), and in a codespace, where a session begins in the clone as well and waits for its files. Not on
    /// a person's own computer: joining a history means githostd writing in a clone that the agent,
    /// in its sandbox, can write in too.
    fn clones_in_parts(&self) -> bool {
        self.cfg.container.is_some()
    }

    /// The clones in a session's folder that have more to come, by the marks they carry, so one a sleep cut off goes on
    /// at the next wake: the one it begins in, then those with the least so far, whose history is likely the least too.
    fn in_parts(&self, s: &Session) -> Vec<PathBuf> {
        if !self.clones_in_parts() {
            return Vec::new();
        }
        let begins_in = s.begins_in.iter().cloned();
        let beside = std::fs::read_dir(&s.workdir)
            .into_iter()
            .flatten()
            .flatten()
            // Not a link, which may lead anywhere.
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .filter(|p| s.begins_in.as_ref() != Some(p));
        let mut all: Vec<(bool, u64, PathBuf)> = begins_in
            .chain(beside)
            .filter(|p| p.join(".git").join(HISTORY_TO_COME).exists() || crate::lfs::to_come(p))
            .map(|p| {
                let packs = std::fs::read_dir(p.join(".git/objects/pack"));
                let bytes = packs
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|e| e.metadata().ok())
                    .map(|m| m.len())
                    .sum();
                (s.begins_in.as_ref() != Some(&p), bytes, p)
            })
            .collect();
        all.sort();
        all.into_iter().map(|(_, _, p)| p).collect()
    }

    /// Counts `session` among those something is being brought for, until what's returned goes.
    fn bringing(&self, session: &str) -> Bringing<'_> {
        let mut of = self.bringing.lock().unwrap_or_else(PoisonError::into_inner);
        *of.entry(session.to_string()).or_default() += 1;
        Bringing(self, session.to_string())
    }

    /// Whether a session that would sleep stays up for what's still being brought for it, on its own machine. A history
    /// that takes five minutes never came to an agent asked only short things: each sleep ended it, and each wake began
    /// it again. On a person's computer a clone goes on without its agent.
    fn waits_for_its_clones(&self, s: &Session, quiet: i64) -> bool {
        self.clones_in_parts()
            && quiet < i64::try_from(self.cfg.bring_secs).unwrap_or(i64::MAX)
            && self
                .bringing
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains_key(&s.session)
    }

    /// Whether `s` is up as it was when its job began, for what's brought behind it: a sleep stops all that runs for it,
    /// that too, and a wake since brings what's left itself.
    fn still_up(&self, s: &Session) -> bool {
        !self.stopping.load(Ordering::Relaxed)
            && self
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .sessions
                .get(&s.session)
                .is_some_and(|x| !x.stopped_here && !x.swept && x.woken == s.woken)
    }

    /// One clone for a running session, on an agent's own machine with its newest commits alone
    /// (`clones_in_parts`): into githostd's own folder (`staging_dir`), which the session can't write (in
    /// its temporary folder it could change the clone's config while this git, outside its sandbox, acts
    /// on it), then moved into place. Tried again when it fails in a way that may pass, or stalls.
    fn clone_behind(&self, s: &Session, c: &Coming, env: &[(String, String)]) {
        let staging = staging_dir(&self.home, s.files_of.as_deref().unwrap_or(&s.session)).join(
            // Not where one from before a wake may still be ending.
            match s.woken {
                0 => c.name.clone(),
                at => format!("{}.{at}", c.name),
            },
        );
        let parts = self.clones_in_parts();
        // Where its machine goes with it, a sleep ends the clone, and the next wake begins it again. A person's
        // computer stays, so there the clone goes on while its agent sleeps (githost#1013).
        let live = || {
            if parts {
                self.still_up(s)
            } else {
                !self.stopping.load(Ordering::Relaxed) && self.session(&s.session).is_some()
            }
        };
        // One from before a wake may still be at it.
        let Some(_cloning) = self.cloning.take(&c.dest, live) else {
            return;
        };
        if c.dest.exists() {
            self.not_owed(s, c);
            return;
        }
        record(
            &self.home,
            json!({ "session": s.session, "cloning": c.url }),
        );
        let began = Instant::now();
        let mut tried = 0;
        let outcome = loop {
            tried += 1;
            let _ = std::fs::remove_dir_all(&staging);
            if let Some(up) = staging.parent()
                && let Err(e) = std::fs::create_dir_all(up)
            {
                break Err(format!("{}: {e}", up.display()));
            }
            let made = if parts {
                self.newest_marked(&c.url, env, &staging, &live)
            } else {
                // The whole history, not a shallow one: githost streams a whole clone from the
                // packs it stores, and builds a new pack in its engine for anything shallow.
                let args = [
                    "clone".to_string(),
                    "-q".into(),
                    c.url.clone(),
                    staging.display().to_string(),
                ];
                clone_watched(&args, env, &staging, CLONE_STALL, &live)
            };
            match made {
                Ok(()) => break Ok(()),
                Err(e) if !live() => break Err(e),
                Err(e) if tried < CLONE_TRIES && clone_may_pass(&e) => {
                    record(
                        &self.home,
                        json!({ "session": s.session, "clone_failed": c.url, "try": tried, "why": e }),
                    );
                    std::thread::sleep(CLONE_BACKOFF * tried);
                    if !live() {
                        break Err(CUT.into());
                    }
                }
                Err(e) => break Err(e),
            }
        };
        if outcome.is_ok() && !parts {
            // Before anybody can work there: an agent is told a clone that's there is whole.
            self.large_files(&staging, env, &live);
        }
        let outcome = outcome.and_then(|()| {
            if !live() {
                return Err("its session ended first".into());
            }
            if c.dest.exists() {
                return Err(format!(
                    "{} was made meanwhile, so the clone was left out of it",
                    c.dest.display()
                ));
            }
            move_into_place(&staging, &c.dest)
        });
        let _ = std::fs::remove_dir_all(&staging);
        // One cut off by its session's sleep, or its machine going, stays owed. One that can't be made says so beside
        // it, below.
        let cut = !live() || outcome.as_ref().is_err_and(|e| e == CUT);
        if outcome.is_ok() || !cut {
            self.not_owed(s, c);
        }
        match outcome {
            Ok(()) => record(
                &self.home,
                json!({ "session": s.session, "cloned": c.url, "secs": began.elapsed().as_secs() }),
            ),
            Err(e) => {
                record(
                    &self.home,
                    json!({ "session": s.session, "not_cloned": c.url, "why": e }),
                );
                if !cut {
                    // Made anew: a link the agent left there isn't written through.
                    let _ = crate::util::write_private(
                        &failed_note(&c.dest),
                        format!(
                            "githost-runner couldn't clone {} here ({tried} tries): {e}\nClone it yourself: \
                             git clone {} {}\n",
                            c.url,
                            c.url,
                            c.dest.display()
                        )
                        .as_bytes(),
                    );
                }
            }
        }
    }

    /// Nothing is left to do for one of the clones a session's folder was to have.
    fn not_owed(&self, s: &Session, c: &Coming) {
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.owed.retain(|r| repo_dir(r) != c.name);
            }
        });
    }

    /// A stopped agent started again: the new session continues the old one's conversation in its
    /// folder (`claude --resume <native_id>`), or, when that can't be done here, starts fresh in the
    /// same folder and says why. Either way the ack says which (`resumed`).
    fn resume(&self, job: &Job) -> Res<serde_json::Value> {
        let session = job.session.clone().ok_or("a resume job needs a session")?;
        if let Some(s) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(&session)
        {
            return Ok(
                json!({ "ok": true, "native_id": s.native.session_id, "workdir": s.workdir, "resumed": s.files_of.is_some() }),
            );
        }
        let fresh = |why: String| -> Res<serde_json::Value> {
            let mut v = self.start(&begun_anew(job))?;
            v["resumed"] = json!(false);
            v["why"] = json!(why);
            Ok(v)
        };
        let Some(native_id) = job.native_id.clone().filter(|n| !n.is_empty()) else {
            return fresh("its last conversation never got going".into());
        };
        let folder = folder_for(&self.root(), &job.agent.login)?;
        let Ok(workdir) = folder.real() else {
            return fresh("its folder had been cleared away".into());
        };
        self.check_budget(job)?;
        self.check_claude()?;
        let ended_with = (self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ended)
            .get(&job.agent.login)
            .is_some_and(|f| f.plugin);
        let plugin = self.resumes_with_plugin(ended_with);
        if job.agent.budget && !plugin {
            return fresh(
                "it has a budget, and its last session was started without githost's plugin".into(),
            );
        }
        self.at_capacity()?;
        self.check_disk()?;
        let (files_of, ran_on, began_in, had, went_back) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ended
            .get(&job.agent.login)
            .map(|e| {
                (
                    e.files_of.clone(),
                    (e.model.clone(), e.effort.clone()),
                    e.begins_in.clone(),
                    e.newest.clone(),
                    e.went_back,
                )
            })
            .unwrap_or_default();
        // Claude Code goes on with what the conversation began on, unless told otherwise.
        let rechosen = (job.agent.model.is_some() && job.agent.model != ran_on.0)
            || (job.agent.effort.is_some() && job.agent.effort != ran_on.1);
        let mut s = Session {
            session: session.clone(),
            agent: job.agent.clone(),
            native: Native {
                id: String::new(),
                session_id: native_id.clone(),
            },
            nonce: crate::util::hex(&crate::util::rand_bytes::<24>()),
            apart: true,
            workdir: workdir.clone(),
            state: "running".into(),
            cut: false,
            went_back: false,
            crashed: false,
            asking: None,
            failed_turn: None,
            apps: Vec::new(),
            apps_stopped: Vec::new(),
            commands_stopped: Vec::new(),
            stopped_here: false,
            swept: false,
            owed: Vec::new(),
            launched_size: 0,
            secrets_left: Vec::new(),
            turned: false,
            unheard: None,
            started: now(),
            launched_at: Some(now()),
            woken: 0,
            transcript_offset: 0,
            transcripts: job.transcripts != Some(false),
            transcript_base: 0,
            transcript_at_base: 0,
            transcript_file: String::new(),
            stood: None,
            transcript_kept: Vec::new(),
            transcript_note: None,
            subagents: BTreeMap::new(),
            files_of: files_of.or(job.resumes.clone()),
            plugin,
            missed: 0,
            kit: job.kit.clone().unwrap_or_default(),
            idle_timeout_minutes: job.idle_timeout_minutes,
            turn_from: now(),
            remote_control_url: None,
            remote_control_link: None,
            ran: None,
            begins_in: began_in,
            not_in_clone: None,
            rules: None,
            newest: had,
            getting: false,
            just_cloned: false,
        };
        let Some(old) = self.transcript_path(&s) else {
            return fresh(format!("no conversation {native_id} in its folder"));
        };
        // A copy that never took a turn: its conversation is the one it copied.
        if let Some(stem) = old.file_stem().and_then(|x| x.to_str())
            && stem != s.native.session_id
        {
            s.native.session_id = stem.to_string();
        }
        let old_len = std::fs::metadata(&old).map(|m| m.len()).unwrap_or(0);
        s.transcript_base = old_len;
        // If Claude Code goes on in a copy, githost's transcript begins after what it copied.
        s.transcript_file = s.native.session_id.clone();
        // What its subagents did until now is the earlier session's too.
        s.subagents = subagents::of(&self.subagents_in(&s), SystemTime::now())
            .into_iter()
            .map(|a| (a.call, a.size))
            .collect();
        let capacity = self.capacity();
        self.with_state(|st| {
            if running_in(st) >= capacity {
                return Err(at_capacity(capacity));
            }
            st.sessions.insert(session.clone(), s.clone());
            Ok(())
        })?;
        let r = (|| {
            let secrets = self.ready_to_launch(&s, SECRETS_WAIT)?;
            self.keep_devcontainer(job, &workdir);
            let without = self.its_clone_back(&mut s);
            // Where the conversation began, while its clone is there: a repository given since doesn't move it.
            // Not where githost now says its files are a stranger's: that's asked again at each start.
            let refused = job.begins_in.as_ref().is_some_and(|b| b.stranger.is_some());
            let begins = if refused {
                self.begin_in_clone(&mut s, job)
            } else if !without.is_empty() {
                without
            } else if s.cwd() != s.workdir {
                String::new()
            } else {
                self.begin_in_clone(&mut s, job)
            };
            let begins = begins + &self.catch_up(&mut s, job, true);
            let (mut behind, note) = self.plan_behind(&s, &job.repos)?;
            let mut note = begins + &note;
            if went_back {
                note += "\n\n";
                note += WENT_BACK;
            }
            let (wiki, beside) = self.wiki_beside(&s, job, false);
            behind.clones.extend(wiki);
            let mut l = self.launch(
                &s,
                self.telling(&session, self.prompt(job) + &beside) + &note,
                &secrets,
            )?;
            l.rechosen = rechosen;
            let native = self.claude.wake(&s.native, &l)?;
            self.leave_behind(&session, behind);
            Ok::<_, String>(native)
        })();
        match r {
            Ok(native) => {
                self.with_state(|st| {
                    st.ended.remove(&job.agent.login);
                    if native.session_id != s.native.session_id {
                        st.copied_from
                            .insert(native.session_id.clone(), s.native.session_id.clone());
                    }
                    if let Some(x) = st.sessions.get_mut(&session) {
                        x.native = native.clone();
                        x.launched_at = Some(now());
                    }
                });
                Ok(
                    json!({ "ok": true, "native_id": native.session_id, "workdir": workdir, "resumed": true }),
                )
            }
            Err(e) => {
                self.with_state(|st| {
                    st.sessions.remove(&session);
                });
                self.tokens.lock().unwrap().remove(&session);
                // Its conversation is still here: the start fails and says why, and the next one goes
                // on with it. Started fresh, the agent would lose it for good.
                if e == crate::harness::HUNG {
                    return Err(format!("{e} It goes on with its conversation then."));
                }
                if !e.contains("No conversation found") {
                    return Err(format!(
                        "it couldn't go on with its conversation, which is kept for its next start: {e}"
                    ));
                }
                if let Some(f) = &s.files_of {
                    let _ = std::fs::remove_dir_all(self.home.join("sessions").join(f));
                    self.remove_tmp(f);
                }
                fresh(format!("claude couldn't resume it: {e}"))
            }
        }
    }

    /// Whether a session resumed now has githost's plugin: it was launched with it, or the flags are
    /// given again.
    fn resumes_with_plugin(&self, launched_with: bool) -> bool {
        (launched_with || self.cfg.resume_repeats_flags) && self.budget_plugin().is_ok()
    }

    fn wake(&self, job: &Job) -> Res<serde_json::Value> {
        let session = job.session.clone().ok_or("a wake job needs a session")?;
        let Some(mut s) = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(&session)
            .cloned()
        else {
            // Nothing here can resume it; say so once, as ended, rather than failing every wake.
            self.unresumable(
                &session,
                &job.agent.login,
                "lost: this runner holds no such session",
            );
            return Err(crate::cause::tag(
                Cause::MachineLost,
                format!("session {session} isn't on this runner; reported ended"),
            ));
        };
        let row = self.claude.list(&self.base_env()).ok().and_then(|rows| {
            rows.into_iter()
                .find(|r| r.session_id.as_deref() == Some(&s.native.session_id))
        });
        let alive = row.as_ref().is_some_and(|r| r.alive());
        // Claude Code restarted it before this wake came, after a crash (githost#240) or with no turn
        // (githost#470): stopped, so the wake starts it with what it's told, as for one that stayed gone.
        if alive && (s.crashed || self.brought_back(&s, row.as_ref())) {
            self.stop_and_wait(&s, &self.base_env())?;
        } else if alive {
            // Resumed for real before the watch saw it: githost takes this answer as running.
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&session) {
                    x.state = "running".into();
                }
            });
            return Ok(
                json!({ "ok": true, "native_id": s.native.session_id, "already": "running" }),
            );
        }
        self.check_budget(job)?;
        self.check_claude()?;
        // As its owner has it now: turned on or off since it last ran.
        s.agent.remote_control = job.agent.remote_control;
        // What it was started on, which a session taken back from githost doesn't know.
        s.agent.model = job.agent.model.clone().or(s.agent.model);
        s.agent.effort = job.agent.effort.clone().or(s.agent.effort);
        // Where its small calls go, as githost says each time: the limit it's held to may differ.
        s.agent.small_model = job.agent.small_model.clone();
        s.agent.fallback_model = job.agent.fallback_model.clone();
        let plugin = self.resumes_with_plugin(s.plugin);
        if job.agent.budget && !plugin {
            return Err(crate::cause::tag(
                Cause::NoPlugin,
                format!(
                    "{} has a budget, and its session wasn't started with githost's plugin, so nothing \
                 would count what it spends or stop it. Renew it: a new session starts with the plugin",
                    job.agent.login
                ),
            ));
        }
        self.at_capacity_besides(&session)?;
        self.check_disk()?;
        let secrets = self.ready_to_launch(&s, SECRETS_WAIT)?;
        let without = self.its_clone_back(&mut s) + &self.rules_since(&mut s);
        let without = without + &self.catch_up(&mut s, job, job.pressed);
        // Said after what's unheard is noted: it's worked out again at each wake, never repeated.
        let (behind, waiting) = self.plan_behind(&s, &s.owed)?;
        let waiting = without + &waiting;
        // A copy that never took a turn (a wake with nothing to say makes one) wrote no file, and
        // Claude Code resumed by its id makes another empty one, which never takes a turn either:
        // a message waiting for it then wakes it for ever. Go on from the conversation it copied.
        if let Some(stem) = self
            .transcript_path(&s)
            .and_then(|p| p.file_stem().and_then(|x| x.to_str()).map(str::to_string))
            && stem != s.native.session_id
        {
            s.native.id = stem.chars().take(8).collect();
            s.native.session_id = stem;
        }
        // A session from a githostd before transcript_file: its offset is in that file.
        if s.transcript_file.is_empty() {
            s.transcript_file = s.native.session_id.clone();
        }
        let mut told = String::new();
        let crashed = s.crashed && !s.cut;
        let of_a_command = job.cut.as_deref() == Some(COMMAND_STOPPED);
        let away = job.cut.as_deref() == Some(GITHOST_AWAY);
        let turn_cut = |how: &str| !away && how != GOAL_UNASKED && how != COMMAND_STOPPED;
        let cut = !crashed && (s.cut || job.cut.as_deref().is_some_and(turn_cut));
        if crashed {
            told = CRASHED.to_string();
        } else if cut {
            told = cut_off(
                job.cut.as_deref(),
                self.cfg.container.is_some(),
                self.own.is_some(),
                s.went_back,
            );
        } else if let Some(words) = self
            .ended_without_answer(&s)
            .and_then(|e| held(&e, job.pressed))
        {
            told = words;
        }
        // `cut_off` says it itself.
        if s.went_back && !cut {
            told = format!("{told}\n\n{WENT_BACK}").trim_start().to_string();
        }
        if of_a_command || !s.commands_stopped.is_empty() {
            let words = commands_stopped(&s.commands_stopped, self.on_own_computer());
            told = format!("{told}\n\n{words}").trim_start().to_string();
        }
        let owed = self.unheard(&s).filter(|w| {
            ![CUT_OFF, CRASHED, SIGNED_IN, HELD, WENT_BACK, PRESSED]
                .iter()
                .any(|t| w.text.starts_with(t))
        });
        if told.is_empty() && away && owed.is_none() {
            told = GITHOST_BACK.to_string();
        } else if told.is_empty() && job.pressed {
            told = PRESSED.to_string();
        }
        match owed {
            Some(w) => {
                self.telling(&session, w.text.clone());
                told += "\n\n";
                told += &given_again(&w.text);
            }
            None => {
                self.telling(&session, told.clone());
            }
        }
        told += &waiting;
        // Started, and never a word of it written down: there's no conversation to go on with.
        let never_spoke = s.unheard.is_some() && s.woken == 0 && self.transcript_path(&s).is_none();
        if never_spoke {
            s.native.session_id = crate::util::uuid();
        }
        self.key_apart(&mut s);
        let l = self.launch(&s, told.trim_start().to_string(), &secrets)?;
        let began = now();
        let native = if never_spoke {
            self.claude.start(&l)?
        } else {
            self.claude.wake(&s.native, &l)?
        };
        self.leave_behind(&session, behind);
        self.untold.lock().unwrap().remove(&session);
        self.stayed_up
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&session);
        self.with_state(|st| {
            if native.session_id != s.native.session_id {
                st.copied_from
                    .insert(native.session_id.clone(), s.native.session_id.clone());
            }
            if let Some(x) = st.sessions.get_mut(&session) {
                x.cut = false;
                x.crashed = false;
                x.missed = 0;
                x.failed_turn = None;
                x.went_back = false;
                x.commands_stopped.clear();
                x.agent = s.agent.clone();
                x.native = native.clone();
                x.state = "running".into();
                x.launched_at = Some(now());
                x.woken = now();
                x.turn_from = began;
                x.plugin = plugin;
                x.transcript_file = s.transcript_file.clone();
            }
        });
        let _ = self.api.state(&session, "running", None);
        Ok(json!({ "ok": true, "native_id": native.session_id }))
    }

    fn fresh(&self, job: &Job) -> Res<serde_json::Value> {
        let why = format!("renewed by {}", job.by.as_deref().unwrap_or("githost"));
        let mut ended = json!(null);
        if let Some(old) = &job.ends
            && self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .sessions
                .contains_key(old)
        {
            // What would refuse the new start is asked first, while the old session still runs:
            // a renewal that can't start leaves it running, and says why. The answer has no `ended`
            // then: null would say the old session wasn't on this machine.
            self.check_budget(job)?;
            self.check_claude()?;
            self.at_capacity_besides(old)?;
            self.check_disk()?;
            ended = self.end(old, Cause::Renewed, &why)?;
            if ended["ok"] != json!(true) {
                return Ok(ended);
            }
        }
        // Given the conversation it ends, it's restarted and goes on with it (githost/githost#888): ended here, it's
        // resumed as one that was stopped is.
        let next = if job.resumes.is_some() {
            self.resume(&Job {
                kind: "resume".into(),
                ..job.clone()
            })
        } else {
            self.start(job)
        };
        // githost takes the old session as renewed only on `ended`, so it's said on a failed start
        // too: the old one ended all the same.
        match next {
            Ok(mut v) => {
                v["ended"] = ended;
                Ok(v)
            }
            Err(e) => {
                let mut v = crate::cause::failure(&job.kind, &e);
                v["ended"] = ended;
                Ok(v)
            }
        }
    }

    fn stop(&self, job: &Job) -> Res<serde_json::Value> {
        let session = job.session.clone().ok_or("a stop job needs a session")?;
        if !self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .contains_key(&session)
        {
            return Ok(json!({ "ok": true, "note": "not running on this runner" }));
        }
        self.end(
            &session,
            Cause::Stopped,
            &format!("stopped by {}", job.by.as_deref().unwrap_or("githost")),
        )
    }

    /// Take a folder out of the agent's folder, on disk and from its saved memory, and say how much
    /// that freed. For a disk that filled (keys-lead's: two clones of a rewritten repository's old
    /// history, and its session couldn't `rm`). Done while its session runs: a session working in
    /// that folder finds it gone, which whoever asked is told. githost refuses at its route a path
    /// that's empty, absolute, has `..`, or is the folder itself; here it's checked again with links
    /// resolved. A link is removed itself, never what it points at; a path that isn't there is done.
    fn remove(&self, job: &Job) -> Res<serde_json::Value> {
        let path = job
            .path
            .as_deref()
            .filter(|p| !p.is_empty())
            .ok_or("a remove job names the folder to remove (`path`, in the agent's folder)")?;
        // As githost's route does: only plain names, and at least one.
        use std::path::Component;
        let parts = Path::new(path).components();
        if parts
            .clone()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
            || !parts.into_iter().any(|c| matches!(c, Component::Normal(_)))
        {
            return Err(format!(
                "{path} isn't a folder inside {}'s folder, so it isn't removed",
                job.agent.login
            ));
        }
        let folder = folder_for(&self.root(), &job.agent.login)?;
        // Every step relative to an open folder, none through a link (disk::remove_beneath): the
        // agent's session may be running, and a path checked first and removed after could be
        // made a link in between.
        let names: Vec<&std::ffi::OsStr> = Path::new(path)
            .components()
            .filter_map(|c| match c {
                Component::Normal(n) => Some(n),
                _ => None,
            })
            .collect();
        let real = names.iter().fold(folder.clone(), |p, n| p.join(n));
        // Something in a clone that isn't back yet can go only once the clone is.
        let around = |p: &PathBuf| real != *p && real.starts_with(p);
        if self
            .coming
            .as_ref()
            .is_some_and(|c| c.paths().iter().any(around))
        {
            let Some(left) = self.clones_back_to_end(&real, true) else {
                return Ok(json!({ "unanswered": LEFT_TO_NEXT }));
            };
            if left.iter().any(around) {
                return Err(format!(
                    "{path} isn't removed: the clone it's in couldn't be put back from the saved memory"
                ));
            }
        }
        // A clone not back yet is let go, and never waited for: the disk may have no room for it.
        let mut bytes = 0;
        if self
            .coming
            .as_ref()
            .is_some_and(|c| !c.paths().is_empty() || !c.histories().is_empty())
        {
            bytes = self
                .memory_within(Some(SAVE_BEFORE_ANSWER))
                .ok_or_else(|| format!("{path} isn't removed: a save is under way; try again"))?
                .forget(&real);
        }
        let there = disk::remove_beneath(&folder, &names).map_err(|e| {
            format!(
                "{path} isn't removed from {}'s folder: {e}",
                job.agent.login
            )
        })?;
        if there.is_none() && bytes == 0 {
            return Ok(json!({ "ok": true, "reclaimed": { "bytes": 0, "path": real } }));
        }
        bytes += there.unwrap_or(0);
        // From the saved memory too, or the next restore brings it back: the space is free now,
        // so a save goes through even on a disk that was full.
        let saved = self.save();
        record(
            &self.home,
            json!({ "agent": job.agent.login, "removed": real, "bytes": bytes, "by": job.by, "saved": saved }),
        );
        let mut v =
            json!({ "ok": true, "reclaimed": { "bytes": bytes, "path": real }, "saved": saved });
        if !saved {
            v["why"] = json!(
                "removed, but not yet out of saved memory: the save failed now; the next save will drop it, and until then a restore would bring it back"
            );
        }
        Ok(v)
    }

    /// What an agent left here as it went on somewhere else, on a machine githost runs (githost#780): saved, and its
    /// folder stays, since it may come back to it.
    fn save_left(&self, job: &Job) -> Res<Value> {
        let session = job.session.as_deref().ok_or("a save job needs a session")?;
        let login = &job.agent.login;
        let live = self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .sessions
            .values()
            .find(|s| &s.agent.login == login)
            .map(|s| s.session.clone());
        let ended = match live {
            // Asleep here as githost ended it, with no machine up to hear.
            Some(sid) if sid == session => {
                self.end(&sid, Cause::Stopped, "ended: its agent went on elsewhere")?
            }
            Some(_) => {
                return Ok(json!({ "ok": true, "why": format!("{login} works here again") }));
            }
            None => json!({ "ok": true }),
        };
        if !ended["unanswered"].is_null() {
            return Ok(ended);
        }
        if ended["ok"] == json!(false) {
            return Ok(json!({ "ok": false, "work": "later", "error": ended["error"] }));
        }
        if !ended["kept"].is_null() {
            return Ok(json!({ "ok": true, "kept": ended["kept"], "work": ended["work"] }));
        }
        let folder = self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .ended
            .get(login)
            .cloned();
        let Some(f) = folder else {
            return Ok(json!({ "ok": true, "work": "none" }));
        };
        if f.kept {
            return Ok(json!({ "ok": true, "kept": f.saved, "work": "saved" }));
        }
        let Some((_, kept, work)) = self.save_again(job, &f, "once it went on elsewhere") else {
            return Ok(json!({ "unanswered": LEFT_TO_NEXT }));
        };
        Ok(json!({ "ok": true, "kept": kept, "work": work }))
    }

    /// On a retired agent's own machine, what wasn't saved to githost made into downloads for its person
    /// (kept_zip.rs), each named in the answer's `kept` beside why it wasn't saved: a repository's in its own
    /// entry, and the files in none in one of theirs. The agent's saved folder stays then, until githost is told to
    /// drop it. False: nothing is left.
    fn leave_downloads(&self, v: &mut Value, login: &str, f: &EndedFolder) -> bool {
        let Some(c) = self.cfg.agents_machine() else {
            return false;
        };
        let mut kept: Vec<Value> = v["kept"].as_array().cloned().unwrap_or_default();
        let unsaved = |k: &Value| !matches!(k["result"].as_str(), Some("kept" | "nothing"));
        // The rest of its work is on githost, and these files would go with the folder (githost#876).
        // What was saved keeps its entry, which names its branch, and these get one of their own.
        let (mut beyond, mut beside) = (Vec::new(), Vec::new());
        for k in kept.iter_mut().filter(|k| !unsaved(k)) {
            let notes = k["notes"].as_array().into_iter().flatten();
            if !notes.filter_map(Value::as_str).any(ended::says_left_out) {
                continue;
            }
            let repo = k["repo"].as_str().unwrap_or(".").to_string();
            let found =
                ended::left_out(&f.workdir, &f.workdir.join(&repo), ended::Limits::default());
            let notes = k["notes"].as_array().into_iter().flatten();
            let unread = ended::unread_in(notes.filter_map(Value::as_str));
            // What couldn't be read to save can't be downloaded either: its entry says so, and nothing more comes of it.
            if unread > 0 && k["bundle"].is_null() && found.as_ref().is_ok_and(Vec::is_empty) {
                continue;
            }
            let why = match &found {
                Ok(files) if !files.is_empty() => too_large(files),
                // Said already: what couldn't be read.
                _ => k["notes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .find(|n| ended::says_left_out(n) && ended::unread_in([*n]) == 0)
                    .unwrap_or_default()
                    .to_string(),
            };
            // One in a commit is in the bundle of the whole, with the files as they are now (`ended::keep`).
            let bundled = k["bundle"].is_string();
            if let Ok(files) = found
                && !files.is_empty()
                && !bundled
            {
                beyond.push(kept_zip::Beyond {
                    repo,
                    url: k["url"].as_str().map(str::to_string),
                    files,
                });
            }
            let mut left_out =
                json!({ "repo": k["repo"], "url": k["url"], "result": "failed", "notes": [why] });
            if bundled {
                for of in ["bundle", "bundle_bytes", "ref"] {
                    left_out[of] = k[of].clone();
                }
            }
            if k["result"] == "kept" {
                // The entry beside it says these now.
                if let Some(saved) = k.as_object_mut() {
                    saved.remove("left_out");
                    if unread > 0 {
                        saved.insert("left_out".into(), json!(unread));
                    }
                }
                beside.push(left_out);
            } else {
                *k = left_out;
            }
        }
        kept.extend(beside);
        let refused: Vec<kept_zip::Refused> = kept
            .iter()
            .filter(|k| unsaved(k))
            .filter_map(|k| {
                Some(kept_zip::Refused {
                    repo: k["repo"].as_str()?,
                    url: k["url"].as_str(),
                    // Why comes first (`ended::keep`).
                    why: k["notes"][0].as_str()?,
                    bundle: k["bundle"].as_str()?,
                    ref_name: k["ref"].as_str()?,
                })
            })
            .collect();
        let out = crate::memory::Http::new(&format!("{}/disk", c.gateway), &self.runner_token);
        let (left, failed) = kept_zip::send(login, &f.workdir, &refused, &beyond, &out);
        for l in left {
            let mut download = json!({ "name": l.name, "bytes": l.bytes, "files": l.files });
            if let Some(lacks) = &l.missing {
                download["missing"] = json!(lacks);
            }
            match &l.repo {
                Some(repo) => {
                    if let Some(k) = kept.iter_mut().find(|k| k["repo"] == **repo && unsaved(k)) {
                        k["download"] = download;
                    }
                }
                None => kept.push(json!({
                    "repo": kept_zip::NO_REPOSITORY,
                    "result": "skipped",
                    "notes": ["in no repository, so githost had nowhere to save them"],
                    "download": download,
                })),
            }
        }
        for u in failed {
            record(
                &self.home,
                json!({ "warning": format!("a download for {login}'s person: {}: {}", u.repo.as_deref().unwrap_or("the files in no repository"), u.why) }),
            );
            // A repository's entry says already that it isn't saved.
            if u.repo.is_none() {
                kept.push(json!({
                    "repo": kept_zip::NO_REPOSITORY,
                    "result": "failed",
                    "notes": [u.why],
                }));
            }
        }
        if !kept.iter().any(unsaved) {
            return false;
        }
        // First what isn't saved: githost reads only so many.
        kept.sort_by_key(|k| !unsaved(k));
        v["ok"] = json!(false);
        v["error"] = json!(format!("{login}'s work wasn't all saved to githost"));
        v["kept"] = json!(kept);
        true
    }

    // By login, not session: a retired agent's name is never given again (auth's retiredNameHeld).
    fn retire(&self, job: &Job) -> Res<serde_json::Value> {
        let login = &job.agent.login;
        let live = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .values()
            .find(|s| &s.agent.login == login)
            .map(|s| s.session.clone());
        let mut v = match live {
            Some(sid) => self.end(
                &sid,
                Cause::Retired,
                &format!("retired by {}", job.by.as_deref().unwrap_or("githost")),
            )?,
            None => json!({ "ok": true }),
        };
        if !v["unanswered"].is_null() {
            return Ok(v);
        }
        // Still running, so nothing of it was looked at.
        if v["ok"] == json!(false) {
            v["work"] = json!("later");
            return Ok(v);
        }
        let folder = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ended
            .get(login)
            .cloned();
        let Some(mut f) = folder else {
            v["work"] = json!("none");
            v["note"] = json!("no folder on this runner");
            return Ok(v);
        };
        f.retired = true;
        self.with_state(|st| {
            if let Some(f) = st.ended.get_mut(login) {
                f.retired = true;
            }
        });
        // Its session ended here before this job, and not all its work was saved then.
        if !f.kept && (self.cfg.codespace() || !self.cfg.persons()) && v["kept"].is_null() {
            let Some((after, kept, work)) = self.save_again(job, &f, "once it was retired") else {
                return Ok(json!({ "unanswered": LEFT_TO_NEXT }));
            };
            f = after;
            v["kept"] = json!(kept);
            v["work"] = json!(work);
        } else if f.kept {
            v["work"] = json!("saved");
            // Ended here first, as its container came up for this: the answer still names where its work is.
            if v["kept"].is_null() && !f.saved.is_empty() {
                v["kept"] = json!(f.saved);
            }
        }
        if self.leave_downloads(&mut v, login, &f) {
            return Ok(v);
        }
        if !f.kept {
            v["ok"] = json!(false);
            v["error"] = json!(format!(
                "{}'s work wasn't all kept, so its folder stays at {}",
                login,
                f.workdir.display()
            ));
            return Ok(v);
        }
        // Ended before this container came up: a clone put back after the folder went would stay.
        let Some(left) = self.clones_back_to_end(&f.workdir, true) else {
            return Ok(json!({ "unanswered": LEFT_TO_NEXT }));
        };
        if !left.is_empty() {
            v["ok"] = json!(false);
            v["work"] = json!("later");
            v["error"] = json!(format!(
                "{login}'s folder isn't all back from its saved memory, so it stays at {}",
                f.workdir.display()
            ));
            return Ok(v);
        }
        // On a person's computer, what's in it is theirs to delete: an end saves only what's in its
        // repositories, and they may have worked there since (githost#778).
        if self.cfg.persons() {
            v["note"] = json!(format!(
                "its folder stays at {}, for its person to delete",
                f.workdir.display()
            ));
            return Ok(v);
        }
        // The work is saved, and the answer says where. A folder that won't go, as with what its agent made as root in it,
        // changes nothing of that: it goes with the machine (githost#993).
        let bytes = match disk::remove(&self.root(), &f.workdir) {
            Ok(bytes) => bytes,
            Err(e) => {
                record(
                    &self.home,
                    json!({ "warning": format!("{login}'s folder stays until its machine goes: {e}") }),
                );
                return Ok(v);
            }
        };
        self.with_state(|st| {
            st.ended.remove(login);
            st.ended_at.remove(login);
        });
        v["reclaimed"] = json!({ "bytes": bytes, "path": f.workdir });
        record(
            &self.home,
            json!({ "reclaimed": f.workdir, "bytes": bytes, "agent": login, "why": "retired" }),
        );
        Ok(v)
    }

    /// In a person's codespace: delete the folder a retired agent left, which they saw as it was at `looked`
    /// (milliseconds, a report's look). Nothing goes if anything in it has changed since: they said yes to
    /// something else (githost#778).
    fn clear(
        &self,
        login: &str,
        looked: i64,
    ) -> Result<serde_json::Value, (u16, &'static str, String)> {
        let lock = self.agent_lock(login);
        let Ok(_one) = lock.try_lock() else {
            return Err((
                409,
                "busy",
                format!("{login} is being ended here: try again in a moment"),
            ));
        };
        let (works, folder) = {
            let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            (
                st.sessions.values().any(|s| s.agent.login == login),
                st.ended.get(login).cloned(),
            )
        };
        // Whether it's retired is githost's to know: the page offers no other's folder. Here it only can't be at work.
        if works {
            return Err((
                409,
                "busy",
                format!("{login} still works here: try again in a moment"),
            ));
        }
        let Some(f) = folder.filter(|f| f.workdir.is_dir()) else {
            return Err((404, "no-folder", format!("{login} left no folder here")));
        };
        if disk::changed_since(&f.workdir, looked) {
            return Err((
                409,
                "changed",
                format!("something in {login}'s folder has changed since it was looked at"),
            ));
        }
        let bytes = disk::remove(&self.root(), &f.workdir).map_err(|e| (500, "failed", e))?;
        self.with_state(|st| {
            st.ended.remove(login);
            st.ended_at.remove(login);
        });
        record(
            &self.home,
            json!({ "reclaimed": f.workdir, "bytes": bytes, "agent": login, "why": "deleted by its person" }),
        );
        Ok(json!({ "bytes": bytes }))
    }

    /// A closed codespace's work (program#474). It may have been up, with agents at work, as its person's access
    /// ended: they're put to sleep first, so nothing they write comes after what's kept (githost#876). Otherwise
    /// githost woke it from its saved disk for this alone.
    /// Every clone in the person's home, and in each agent folder whose last end didn't keep all its
    /// work, goes to the ref githost gave, with the credential it gave, and the answer says what
    /// became of each. A refused push stays on the disk, which githost keeps, so no bundle is
    /// written. The credential is held only in this job, and nothing runs in its sight.
    fn keep_codespace(&self, job: &Job) {
        // This job is one of those at work. A job or an agent that won't stop doesn't keep the rest from being kept.
        wait_until(REST_WAIT, || self.at_work.load(Ordering::SeqCst) <= 1);
        self.put_to_sleep();
        let answer = if let Some(codespace) = &job.downloads {
            match self.while_used(|| self.last_downloads(job, codespace)) {
                Ok((sent, failed)) if failed.is_empty() => json!({ "downloads": sent }),
                Ok((sent, failed)) => json!({ "downloads": sent, "failed": failed.join("; ") }),
                Err(e) => json!({ "downloads": [], "failed": e }),
            }
        } else {
            match self.keep_all(job) {
                Ok(clones) => json!({ "clones": clones }),
                Err(e) => json!({ "clones": [], "failed": e }),
            }
        };
        record(
            &self.home,
            json!({ "job": job.id, "kind": "keep", "result": answer }),
        );
        let until = Instant::now() + KEEP_ANSWER;
        let mut wait = 2;
        loop {
            match self.api.kept(&job.id, &answer) {
                Ok(()) => return,
                Err(e) => {
                    record(
                        &self.home,
                        json!({ "warning": format!("keep {}: {e}", job.id) }),
                    );
                    if crate::api::Client::refused(&e)
                        || Instant::now() + Duration::from_secs(wait) > until
                    {
                        // It takes nothing after all the same: this machine is up for that alone, and charged to nobody
                        // for one saved before a delete (repo's codespace-sql.ts isUncharged). A start gets its own.
                        return;
                    }
                }
            }
            std::thread::sleep(Duration::from_secs(wait));
            wait = (wait * 2).min(30);
        }
    }

    /// All that only this codespace has, as downloads for its person before githost deletes it (last_zips.rs): the
    /// folders, clones and all, that `keep_all` looks in. Nothing is pushed.
    fn last_downloads(
        &self,
        job: &Job,
        codespace: &str,
    ) -> Res<(Vec<crate::last_zips::Sent>, Vec<String>)> {
        let c = self
            .cfg
            .container
            .as_ref()
            .filter(|c| c.codespace)
            .ok_or("downloads are of a person's codespace, and this isn't one")?;
        let person = job.author.as_ref().ok_or("a keep without its author")?;
        let agents = self.folders_now();
        let agent_of = |folder: &Path| {
            let mut of = agents.iter().filter(|(_, (path, ..))| path == folder);
            of.next().map(|(login, _)| login.as_str())
        };
        let mut found = self.work_folders();
        for (_, except) in &mut found {
            // The setup's log and what else githost keeps beside the clones, in every codespace: none of it is theirs.
            except.push(workspaces().join(".codespaces"));
        }
        let folders: Vec<_> = found
            .iter()
            .map(|(path, except)| {
                let agent = agent_of(path);
                crate::last_zips::Folder {
                    login: agent.unwrap_or(&person.name),
                    agent,
                    path,
                    except,
                    home: *path == person_home(),
                }
            })
            .collect();
        let saved = Self::still_saved(&self.saves(), Instant::now() + left_here::LOOK);
        let now = now();
        let from = crate::last_zips::From {
            codespace,
            host: self.cfg.host(),
            folders: &folders,
            saved: &saved,
            apart: &self.sign_ins(),
            reach: crate::last_zips::REACH,
            now,
            stamp: &stamp(now),
        };
        let out = crate::memory::Http::new(&format!("{}/disk", c.gateway), &self.runner_token);
        Ok(crate::last_zips::send(&from, &self.git_http, &out))
    }

    /// Where its person is signed in, in their home, and githost-runner's own: what no save of theirs reads, even
    /// where their whole home is a clone.
    fn sign_ins(&self) -> Vec<PathBuf> {
        ended::sign_ins(&person_home())
            .into_iter()
            .chain([
                claude_dir(),
                claude_dir().join(".credentials.json"),
                self.home.clone(),
                self.cfg.root(&self.home),
            ])
            .collect()
    }

    /// Where a codespace's work is, each folder with what in it is left out: the person's home, less githost-runner's
    /// own and the agents'; where its repository is cloned as it opens; and each agent's folder. One left by an agent
    /// that ended counts even with all its work saved then: its person may have worked in it since (`still_saved`).
    fn work_folders(&self) -> Vec<(PathBuf, Vec<PathBuf>)> {
        let person = person_home();
        let agents: Vec<PathBuf> = {
            let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let mut agents: Vec<PathBuf> =
                st.sessions.values().map(|s| s.workdir.clone()).collect();
            agents.extend(
                st.ended
                    .iter()
                    .filter(|(login, _)| !st.sessions.values().any(|s| &s.agent.login == *login))
                    .map(|(_, f)| f.workdir.clone()),
            );
            agents.sort();
            agents.dedup();
            agents
        };
        let mut except = vec![self.home.clone(), self.cfg.root(&self.home)];
        except.extend(agents.iter().cloned());
        let mut folders = vec![(person.clone(), except.clone())];
        // As in Codespaces: outside the person's home.
        let workspaces = workspaces();
        if workspaces.is_dir()
            && !workspaces.starts_with(&person)
            && !person.starts_with(&workspaces)
        {
            folders.push((workspaces, except));
        }
        folders.extend(
            agents
                .into_iter()
                .filter(|a| a.is_dir())
                .map(|a| (a, Vec::new())),
        );
        folders
    }

    /// The folders that ended agents left, each with what was answered for the clones saved then.
    fn saves(&self) -> Vec<(PathBuf, Vec<Value>)> {
        let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let ended = st.ended.values();
        ended.map(|f| (f.workdir.clone(), f.saves())).collect()
    }

    /// The clones in folders that ended agents left whose work was saved to githost as they ended, and that nobody has
    /// changed since.
    fn still_saved(saves: &[(PathBuf, Vec<Value>)], until: Instant) -> Vec<PathBuf> {
        saves
            .iter()
            .flat_map(|(folder, saved)| agent_folders::still_saved(folder, saved, until))
            .collect()
    }

    /// The work here that no remote has (left_here.rs), looked at now. A look that isn't done in its time says so.
    pub fn unpushed_here(&self) -> serde_json::Value {
        let at = now_ms();
        let folders = self.work_folders();
        let host = self.cfg.host().to_string();
        let own = self.own.as_ref().and_then(|o| o.repository());
        let saves = self.saves();
        let (tell, told) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let until = Instant::now() + left_here::LOOK;
            let saved = Self::still_saved(&saves, until);
            let own = own.as_deref();
            let _ = tell.send(left_here::look(&folders, &saved, &host, own, at, until));
        });
        told.recv_timeout(left_here::LOOK + Duration::from_secs(2))
            .unwrap_or_else(|_| left_here::not_looked(at))
    }

    /// The agents' folders here, as this runner has them now: each with when its agent's last session ended (ms;
    /// none while one hasn't), and whether it's retired.
    fn folders_now(&self) -> BTreeMap<String, (PathBuf, Option<i64>, bool)> {
        if !self.cfg.persons() {
            return BTreeMap::new();
        }
        let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let ended = st.ended.iter();
        let mut all: BTreeMap<_, _> = ended
            .map(|(l, f)| (l.clone(), (f.workdir.clone(), Some(f.at * 1000), f.retired)))
            .collect();
        all.extend(
            st.sessions
                .values()
                .map(|s| (s.agent.login.clone(), (s.workdir.clone(), None, false))),
        );
        drop(st);
        all.retain(|_, (path, ..)| path.is_dir());
        all
    }

    /// Look at the agents' folders as a codespace goes to sleep, all of them in the time one look has: its sleep
    /// waits for this, and not for a look under way beside the tick. Every agent here is asleep by then, so nothing is
    /// changing, and theirs are looked in too: whoever deletes the codespace is told what's only there.
    fn look_at_folders(&self) {
        let until = Instant::now() + left_here::LOOK;
        for (agent, folder) in self.folders_now() {
            self.look_at_folder(agent, folder, until, Some(until), true);
        }
    }

    /// Look at one agent's folder now, or find it gone, for the report to tell.
    fn look_again(&self, login: &str) {
        let until = Instant::now() + left_here::LOOK;
        if let Some(folder) = self.folders_now().remove(login) {
            self.look_at_folder(login.to_string(), folder, until, Some(until), false);
        } else {
            let mut folders = self.folders.lock().unwrap();
            folders.0.remove(login);
            folders.1 = true;
        }
    }

    /// Look at one, for the next report to tell (agent_folders.rs), until `until`, and size it until `sized`.
    /// `still`: no agent is at work here.
    fn look_at_folder(
        &self,
        agent: String,
        (path, last_used_at, retired): (PathBuf, Option<i64>, bool),
        until: Instant,
        sized: Option<Instant>,
        still: bool,
    ) {
        let looked_at = now_ms();
        let saved = self.with_state(|st| st.ended.get(&agent).map(EndedFolder::saves));
        // One its agent has a session in may be changing, so nobody looks until the agent sleeps.
        let found = (still || last_used_at.is_some()).then(|| {
            let saved = saved.unwrap_or_default();
            agent_folders::look(&path, self.cfg.host(), &saved, looked_at, until)
        });
        let (bytes, whole) = disk::size_until(&path, sized);
        let mut folders = self.folders.lock().unwrap();
        let had = folders.0.get(&agent);
        // Two looks can cross: the one that began later is kept.
        if had.is_some_and(|f| f.looked_at > looked_at) {
            return;
        }
        let f = agent_folders::Folder {
            agent: agent.clone(),
            bytes: had.filter(|_| !whole).map_or(bytes, |f| f.bytes),
            path,
            last_used_at,
            retired,
            looked_at,
            found,
        };
        folders.0.insert(agent, f);
        folders.1 = true;
    }

    /// Look at the folders whose agents began, ended or were retired since they were looked at, beside the tick: a
    /// large one takes a while. So as githostd starts, all of them are.
    fn look_at_changed_folders(self: &Arc<Self>) {
        let now = self.folders_now();
        let mut folders = self.folders.lock().unwrap();
        let had = folders.0.len();
        folders.0.retain(|login, _| now.contains_key(login));
        folders.1 |= folders.0.len() < had;
        let changed: Vec<_> = now
            .into_iter()
            .filter(|(login, (_, last_used_at, retired))| {
                folders.0.get(login).map(|f| (f.last_used_at, f.retired))
                    != Some((*last_used_at, *retired))
            })
            .collect();
        drop(folders);
        if changed.is_empty() || self.folders_looking.try_lock().is_err() {
            return;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            // One at a time. Another tick's thread may have got here first.
            let Ok(_one) = me.folders_looking.try_lock() else {
                return;
            };
            for (agent, folder) in changed {
                // Its sleep looks at all of them.
                if me.resting.load(Ordering::SeqCst) {
                    return;
                }
                // Each has its own time: it isn't looked at again until its agent begins, ends or is retired.
                me.look_at_folder(agent, folder, Instant::now() + left_here::LOOK, None, false);
            }
        });
    }

    /// The report of the agents' folders, where one is owed; it's owed no more.
    fn folders_owed(&self) -> Option<serde_json::Value> {
        let mut folders = self.folders.lock().unwrap();
        if !std::mem::take(&mut folders.1) {
            return None;
        }
        Some(agent_folders::report(folders.0.values().cloned().collect()))
    }

    /// What an ended agent's folder takes, as last looked at: it's measured again only when it's looked at.
    fn folder_bytes(&self, login: &str, folder: &Path) -> u64 {
        let seen = self.folders.lock().unwrap().0.get(login).map(|f| f.bytes);
        seen.unwrap_or_else(|| disk::size(folder))
    }

    /// What `keep_codespace` keeps, one answer for each clone.
    fn keep_all(&self, job: &Job) -> Res<Vec<serde_json::Value>> {
        if !self.cfg.codespace() {
            return Err("a keep is for a person's codespace, and this isn't one".into());
        }
        let whole = job.keep_ref.as_deref().ok_or("a keep without its ref")?;
        let branch = whole
            .strip_prefix("refs/heads/ended/")
            .filter(|rest| ref_part_ok(rest))
            .and_then(|_| whole.strip_prefix("refs/heads/"))
            .ok_or_else(|| {
                format!("a keep's ref that isn't a branch under refs/heads/ended/: {whole:?}")
            })?;
        let token = job.token.as_ref().ok_or("a keep without its credential")?;
        let author = job.author.as_ref().ok_or("a keep without its author")?;
        let taken = Mutex::new(HashSet::new());
        let sign_ins = self.sign_ins();
        let ctx = ended::Ctx {
            host: self.cfg.host(),
            login: &author.name,
            name: &author.name,
            email: &author.email,
            token: Some(&token.0),
            branch,
            why: "Kept when the codespace closed.",
            now: now(),
            limits: ended::Limits::default(),
            until: Instant::now() + ENDED_PUSHES,
            bundle: false,
            into: None,
            agents_own: false,
            taken: &taken,
            digests_until: None,
            apart: &sign_ins,
        };
        // The codespace's own repository, as githost says now, else as it said when the codespace opened.
        let own = self
            .api
            .opened()
            .ok()
            .flatten()
            .and_then(|o| o.repository.map(|r| r.name))
            .or_else(|| self.own.as_ref().and_then(|o| o.repository()));
        let folders = self.work_folders();
        let mut clones = Vec::new();
        let saved = Self::still_saved(&self.saves(), Instant::now() + left_here::LOOK);
        for (folder, except) in &folders {
            let found = ended::search(folder, except, ended::Reach::FAR);
            for repo in found.repos.iter().filter(|r| !saved.contains(r)) {
                let k = ended::keep(folder, repo, &ctx, &self.git_http);
                clones.push(keep_answer(self.cfg.host(), own.as_deref(), repo, &k));
            }
            // What wasn't looked in may hold work: the disk stays, and its person hears.
            if !found.whole {
                clones.push(json!({
                    "path": folder.display().to_string(),
                    "failed": ended::TOO_MANY,
                }));
            }
        }
        // githost takes so many: a clone with nothing to say, such as a package manager's, needn't be one.
        if clones.len() > KEEP_CLONES {
            clones.retain(|c| c["nothing"].is_null());
        }
        if clones.len() > KEEP_CLONES {
            let more = clones.len() - KEEP_CLONES + 1;
            clones.sort_by_key(|c| c["failed"].is_null());
            clones.truncate(KEEP_CLONES - 1);
            clones.push(json!({
                "path": self.person.display().to_string(),
                "failed": format!("{more} more clones than an answer can name"),
            }));
        }
        Ok(clones)
    }

    /// What an agent's clones in `workdir` hold that wasn't pushed, saved with `token` on one new branch in each:
    /// the ref githost gave with it, or the agent's next `ended/<login>/<time>`. What became of each, and whether all
    /// of it is on githost now. `but`: the clones, by folder, left as they are.
    fn save_clones(
        &self,
        agent: &Agent,
        workdir: &Path,
        token: Option<&Token>,
        why: &str,
        bundle: bool,
        but: &[String],
    ) -> (Vec<ended::Kept>, bool) {
        let branch = match token
            .and_then(|t| t.ref_name.as_deref())
            .and_then(|r| r.strip_prefix("refs/heads/"))
        {
            Some(given) => given.to_string(),
            None => {
                let at = self.with_state(|st| {
                    let at = next_ended_at(st.ended_at.get(&agent.login).copied(), now());
                    st.ended_at.insert(agent.login.clone(), at);
                    at
                });
                format!("ended/{}/{}", agent.login, stamp(at))
            }
        };
        let taken = Mutex::new(HashSet::new());
        let ctx = ended::Ctx {
            host: self.cfg.host(),
            login: &agent.login,
            name: &agent.name,
            email: &agent.email,
            token: token.map(|t| t.token.as_str()),
            branch: &branch,
            why,
            now: now(),
            limits: ended::Limits::default(),
            until: Instant::now() + ENDED_PUSHES,
            bundle,
            into: None,
            agents_own: self.cfg.agents_machine().is_some(),
            taken: &taken,
            digests_until: self
                .cfg
                .agents_machine()
                .is_none()
                .then(|| Instant::now() + left_here::LOOK),
            apart: &[],
        };
        let found = ended::search(workdir, &[], ended::Reach::FAR);
        let mut kept = Vec::new();
        let mut all = true;
        for repo in &found.repos {
            let folder = repo.strip_prefix(workdir).unwrap_or(repo);
            if but.iter().any(|b| Path::new(b) == folder) {
                continue;
            }
            let k = ended::keep(workdir, repo, &ctx, &self.git_http);
            all &= k.is_done();
            kept.push(k);
        }
        // What wasn't looked in may hold work: the folder stays, and its person hears.
        if !found.whole {
            all = false;
            kept.push(ended::Kept::folder_failed(ended::TOO_MANY.into()));
        }
        (kept, all)
    }

    /// `save_clones` with the session's token, or what's said of the folder where githost gave none.
    ///
    /// A revoked agent's gets none ever again. Once the agent is `retired` too, its person downloads what it left on its
    /// own machine, so that's bundled, and nothing is pushed (githost#846). In a codespace each clone is still looked
    /// at, as one whose remote isn't on githost has nothing to wait for: it stays with its folder. Any other failure to
    /// get a token may pass, and the next try pushes.
    #[allow(clippy::too_many_arguments)]
    fn save_or_bundle(
        &self,
        agent: &Agent,
        workdir: &Path,
        token: Result<&Token, &String>,
        retired: bool,
        why: &str,
        bundle: bool,
        but: &[String],
    ) -> (Vec<ended::Kept>, bool) {
        match token {
            Err(e)
                if !(crate::api::Client::over(e)
                    && (self.cfg.codespace()
                        || (retired && self.cfg.agents_machine().is_some()))) =>
            {
                saved_without_a_token(workdir, e)
            }
            t => self.save_clones(agent, workdir, t.ok(), why, bundle, but),
        }
    }

    /// The clones in `workdir` that weren't back from its saved memory in time, `missing`, each as not kept.
    fn not_back_kept(&self, workdir: &Path, missing: &[PathBuf]) -> Vec<ended::Kept> {
        let whys = self.not_back.lock().unwrap_or_else(PoisonError::into_inner);
        missing
            .iter()
            .map(|p| {
                let why = whys
                    .get(p)
                    .cloned()
                    .unwrap_or_else(|| "it wasn't back in time".into());
                ended::Kept {
                    repo: p.strip_prefix(workdir).unwrap_or(p).display().to_string(),
                    ..ended::Kept::folder_failed(format!(
                        "it couldn't be put back from the agent's saved folder, where what was saved of it still is: {why}"
                    ))
                }
            })
            .collect()
    }

    /// The folder of an agent retired, or gone on somewhere else (`when`), on a machine githost runs, whose last try didn't
    /// save all its work: tried again, with what githost gives for it now. What was saved then isn't pushed again, and the answer names it still. `None`: cut
    /// off by the codespace's stop, so it's left to the next start.
    fn save_again(
        &self,
        job: &Job,
        folder: &EndedFolder,
        when: &str,
    ) -> Option<(EndedFolder, Vec<Value>, &'static str)> {
        let login = &job.agent.login;
        let missing = self.clones_back_to_end(&folder.workdir, true)?;
        // One with a file that another try may read is looked at again.
        let (waits, mut kept): (Vec<Value>, Vec<Value>) = folder
            .saved
            .iter()
            .cloned()
            .partition(|k| !k["again"].is_null());
        let done: Vec<String> = kept
            .iter()
            .filter_map(|k| k["repo"].as_str().map(str::to_string))
            .collect();
        let session = job.session.as_deref().unwrap_or_default();
        let token = self.token_for(session);
        // Asked again once its time to push is over: what was bundled then still is.
        if token.is_err()
            && !self.cfg.codespace()
            && missing.is_empty()
            && folder.left.iter().any(|k| !k["bundle"].is_null())
        {
            kept.extend(waits);
            kept.extend(folder.left.iter().cloned());
            return Some((folder.clone(), kept, "later"));
        }
        let (saved_now, all) = self.save_or_bundle(
            &job.agent,
            &folder.workdir,
            token.as_ref(),
            folder.retired,
            &format!(
                "Saved from the {} {login} worked in, {when}.",
                if self.cfg.codespace() {
                    "codespace"
                } else {
                    "machine"
                }
            ),
            // The agent's own machine goes with it, and its person downloads these (kept_zip.rs).
            !self.cfg.codespace(),
            &done,
        );
        self.tokens.lock().unwrap().remove(session);
        let mut now_kept = self.not_back_kept(&folder.workdir, &missing);
        now_kept.extend(saved_now);
        let all = all && missing.is_empty();
        let work = ended::work_of(&now_kept, all);
        let mut holds = folder.holds.clone();
        holds.extend(holds_of(&now_kept));
        let now_kept: Vec<Value> = now_kept.iter().map(|k| json!(k)).collect();
        kept.extend(not_looked_at(waits, &now_kept));
        let folder = EndedFolder {
            kept: all,
            saved: kept
                .iter()
                .chain(&now_kept)
                .filter(|k| stays_named(k))
                .cloned()
                .collect(),
            holds,
            left: now_kept
                .iter()
                .filter(|k| !matches!(k["result"].as_str(), Some("kept" | "nothing")))
                .cloned()
                .collect(),
            ..folder.clone()
        };
        kept.extend(now_kept);
        self.with_state(|st| {
            st.ended.insert(login.clone(), folder.clone());
        });
        Some((folder, kept, work))
    }

    /// End a session for good: stop it, stop what it left running, keep its unpushed work, close
    /// its transcript. Its token stays valid until githost has this job's ack. The answer says how
    /// it ended (`crate::cause::Report`): `completed`, for `cause`.
    fn end(&self, session: &str, cause: Cause, why: &str) -> Res<serde_json::Value> {
        self.end_until(session, cause, why, Waits::Here(None))
    }

    /// `end`, waiting for githost to take the last of the session as `waits` says.
    fn end_until(
        &self,
        session: &str,
        cause: Cause,
        why: &str,
        waits: Waits,
    ) -> Res<serde_json::Value> {
        let s = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sessions
            .get(session)
            .cloned()
            .ok_or_else(|| format!("session {session} isn't on this runner"))?;
        let began = Instant::now();
        let token = self.token_for(session);
        let env = self.base_env();
        let stopped = self.stop_here(&s, &env);
        let mut swept = sweep::sweep(&s.nonce, &s.workdir, &[], Duration::from_secs(5));
        // Still there: it isn't stopped, and nothing of it is put away. githost's answer to each
        // report asks for it again (`report`).
        if let Err(e) = self.gone(&s, &stopped, &env) {
            return Ok(json!({
                "ok": false,
                "swept": swept,
                "error": format!("session {session} of {} is still running: {e}", s.agent.login),
            }));
        }
        // Its work is in its clones, and a container that came up for this may still be putting them
        // back. Cut off while it waits, it isn't ended here. One githost has ended already has no token to push with:
        // its work stays in its folder, and a start that waits for this one goes on without the histories.
        let over = matches!(cause, Cause::Stopped)
            && !self.cfg.codespace()
            && token.as_ref().is_err_and(|e| crate::api::Client::over(e));
        let Some(missing) = self.clones_back_to_end(&s.workdir, !over) else {
            return Ok(json!({ "unanswered": LEFT_TO_NEXT, "swept": swept }));
        };
        let uncounted = self.count_rest(&s);
        // Before its work is saved, which each try would do again, on one more branch where it has changes.
        if let Waits::NextTry(until) = waits
            && Instant::now() < until
        {
            let subagents = self.send_subagents(&s, true);
            let conversation = self.upload_transcript(&s, false);
            if uncounted.is_err() || [subagents, conversation].contains(&Took::NotYet) {
                return Ok(json!({ "unanswered": LEFT_UNSENT, "swept": swept }));
            }
        }
        self.nothing_now(&s);
        // What it started while it was being ended: the first sweep had already looked.
        swept.extend(sweep::sweep(
            &s.nonce,
            &s.workdir,
            &[],
            Duration::from_secs(5),
        ));
        let mut kept = self.not_back_kept(&s.workdir, &missing);
        let mut all_kept = missing.is_empty();
        if token.is_ok() {
            // A clone still without its objects (the container came up for this stop, with no
            // session to wake them) has nothing to push until they're back.
            let waiting = self.wake_clones_of(&s, true);
            if !waiting.is_empty() {
                record(
                    &self.home,
                    json!({ "session": session, "ending_with_clones_waiting": waiting }),
                );
            }
        }
        let (saved, all) = self.save_or_bundle(
            &s.agent,
            &s.workdir,
            token.as_ref(),
            matches!(cause, Cause::Retired),
            &format!("Session {} {why}.", s.session),
            true,
            &[],
        );
        all_kept &= all;
        kept.extend(saved);
        if s.agent.remote_control {
            self.let_go_of_login(session);
        }
        // Before its conversation is closed. What was kept on a branch of its own is still listed: `kept` says where.
        self.say_unpushed(&s);
        self.looked.lock().unwrap().remove(session);
        #[cfg(unix)]
        self.apps_told
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(session);
        if self.cfg.persons() {
            // What of it may leave this machine is known once it's all been looked at.
            self.upload_transcript(&s, false);
        }
        let last = match waits {
            Waits::NextTry(until) => self.last_words(&s, uncounted, until, false),
            Waits::Here(until) => {
                let until = until
                    .unwrap_or_else(|| (Instant::now() + LAST_WORDS_WAIT).min(began + ENDING_WAIT));
                self.last_words(&s, uncounted, until, true)
            }
        };
        let Some(LastWords {
            uncounted,
            unsent,
            waited,
        }) = last
        else {
            return Ok(json!({ "unanswered": LEFT_UNSENT, "swept": swept }));
        };
        // githost was away as its work was saved, and is back: what wasn't is tried once more, with a token asked for
        // now. On a person's computer nothing else would.
        if waited && unsent.is_empty() && !all_kept {
            kept.retain(|k| k.result == "kept" && k.is_done());
            let done: Vec<String> = kept.iter().map(|k| k.repo.clone()).collect();
            let (again, all) = self.save_or_bundle(
                &s.agent,
                &s.workdir,
                self.token_for(session).as_ref(),
                matches!(cause, Cause::Retired),
                &format!("Session {} {why}.", s.session),
                true,
                &done,
            );
            all_kept = all && missing.is_empty();
            kept.extend(self.not_back_kept(&s.workdir, &missing));
            kept.extend(again);
        }
        let work = ended::work_of(&kept, all_kept);
        self.with_state(|st| {
            st.sessions.remove(session);
            st.ended.insert(
                s.agent.login.clone(),
                EndedFolder {
                    workdir: s.workdir.clone(),
                    at: now(),
                    kept: all_kept,
                    files_of: Some(s.files_of.clone().unwrap_or(s.session.clone())),
                    plugin: s.plugin,
                    model: s.agent.model.clone(),
                    effort: s.agent.effort.clone(),
                    saved: kept
                        .iter()
                        .filter(|k| k.stays_named())
                        .map(|k| json!(k))
                        .collect(),
                    holds: holds_of(&kept).collect(),
                    left: kept
                        .iter()
                        .filter(|k| !matches!(k.result, "kept" | "nothing"))
                        .map(|k| json!(k))
                        .collect(),
                    retired: false,
                    begins_in: s.begins_in.clone(),
                    newest: s.newest.clone(),
                    went_back: s.went_back,
                },
            );
        });
        self.tokens.lock().unwrap().remove(session);
        self.given
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(session);
        for dir in [Some(session), s.files_of.as_deref()].into_iter().flatten() {
            let _ = std::fs::remove_dir_all(self.home.join("sessions").join(dir));
            self.remove_tmp(dir);
        }
        let mut v = json!({ "ok": true, "kept": kept, "work": work, "swept": swept, "uncounted": uncounted });
        if !unsent.is_empty() {
            v["unsent"] = json!(unsent);
        }
        Report::ended(cause, why.to_string()).put(&mut v);
        Ok(v)
    }

    /// The last of a session that's over, to githost, tried again until `until` while githost can't take it: its
    /// folder goes next, and its token with the end's answer, so what isn't sent by then is lost (githost#858).
    /// None where this githostd was told to stop meanwhile,
    /// or it may not wait here (`stay`): it isn't ended, and the next try finds it all here.
    fn last_words(
        &self,
        s: &Session,
        mut uncounted: Result<serde_json::Value, serde_json::Value>,
        until: Instant,
        stay: bool,
    ) -> Option<LastWords> {
        let mut pause = Duration::from_secs(1);
        let (mut waited, mut told) = (false, false);
        loop {
            // As it's recorded now: the try before may have sent some of it.
            let now = self.session(&s.session).unwrap_or_else(|| s.clone());
            // Before the conversation is closed.
            let subagents = self.send_subagents(&now, true);
            let conversation = self.upload_transcript(&now, true);
            let mut unsent = Vec::new();
            if conversation == Took::NotYet {
                unsent.push("the end of its conversation");
            }
            if subagents == Took::NotYet {
                unsent.push("what some of its subagents did");
            }
            if uncounted.is_err() {
                unsent.push("some of what it spent");
            }
            if unsent.is_empty() || Instant::now() >= until {
                if !unsent.is_empty() {
                    let lost = format!(
                        "githost couldn't take {} before {}'s session ended",
                        unsent.join(", or "),
                        s.agent.login
                    );
                    record(&self.home, json!({ "session": s.session, "warning": lost }));
                    self.tell_person(&format!("{lost}."));
                }
                return Some(LastWords {
                    uncounted: uncounted.unwrap_or_else(|e| e),
                    unsent,
                    waited,
                });
            }
            if !waited {
                waited = true;
                record(
                    &self.home,
                    json!({ "session": s.session, "ending_with_unsent": unsent }),
                );
            }
            if !stay {
                return None;
            }
            // Said once it's more than a moment, so nobody wonders what it's waiting for.
            if !told && pause > Duration::from_secs(4) {
                told = true;
                self.tell_person(&format!(
                    "{}'s session is over. githost can't take {} yet, so githost-runner keeps trying for a few minutes.",
                    s.agent.login,
                    unsent.join(", or ")
                ));
            }
            let next = (Instant::now() + pause).min(until);
            while Instant::now() < next {
                if self.stopping.load(Ordering::Relaxed) {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            pause = (pause * 2).min(Duration::from_secs(15));
            if uncounted.is_err() {
                uncounted = self.count_rest(s);
            }
        }
    }

    /// `settle_uncounted` with the session's token. An error may go better at another try.
    fn count_rest(&self, s: &Session) -> Result<serde_json::Value, serde_json::Value> {
        if !self.files_dir(s).join(UNCOUNTED).exists() {
            return Ok(json!({ "reports": 0, "noted": false }));
        }
        let v = match self.token_for(&s.session) {
            Ok(t) => self.settle_uncounted(s, &t.token),
            Err(e) => {
                json!({ "error": format!("no token to report with: {e}"), "again": may_go_yet(&e) })
            }
        };
        if v["again"] == json!(true) {
            Err(v)
        } else {
            Ok(v)
        }
    }

    /// Nothing goes on in a session that's over, whatever its plugin's file said last.
    fn nothing_now(&self, s: &Session) {
        let _ = std::fs::remove_file(self.files_dir(s).join(crate::follow::NOW));
    }

    /// Report what the session's plugin noted and githost never counted, once the session is gone.
    /// The plugin reports its use in batches, from inside the session: one ended from outside (a
    /// stop, a retire) or that died takes its last turns with it, and a retired agent has no next
    /// session to send them. So the plugin notes, after each model request, everything not yet
    /// counted, under the turn ids it would send (`GITHOST_UNCOUNTED`), and the runner sends that
    /// here, with the session's own token. githost counts a turn once, so a turn the plugin did
    /// send counts once. A note for another session (a resumed one's, which shares its folder) is
    /// left alone: that token can't report it, and that session's own end sent it.
    fn settle_uncounted(&self, s: &Session, token: &str) -> serde_json::Value {
        let path = self.files_dir(s).join(UNCOUNTED);
        let Ok(text) = std::fs::read_to_string(&path) else {
            return json!({ "reports": 0, "noted": false });
        };
        #[derive(serde::Deserialize)]
        struct Note {
            session: String,
            reports: Vec<Vec<serde_json::Value>>,
        }
        let note: Note = match serde_json::from_str(&text) {
            Ok(n) => n,
            Err(e) => return json!({ "error": format!("{}: {e}", path.display()) }),
        };
        if note.session != s.session {
            return json!({ "reports": 0, "other": note.session });
        }
        let reports: Vec<_> = note.reports.into_iter().filter(|r| !r.is_empty()).collect();
        let client = Client::new(self.cfg.host(), token);
        for (i, r) in reports.iter().enumerate() {
            if let Err(e) = client.usage(&s.session, r) {
                let w = format!(
                    "session {} of {}: {} of {} reports of its uncounted use not sent: {e}",
                    s.session,
                    s.agent.login,
                    reports.len() - i,
                    reports.len()
                );
                record(&self.home, json!({ "warning": w }));
                return json!({ "reports": i, "error": e, "again": may_go_yet(&e) });
            }
        }
        let _ = std::fs::remove_file(&path);
        if !reports.is_empty() {
            record(
                &self.home,
                json!({ "session": s.session, "agent": s.agent.login, "uncounted_reports": reports.len() }),
            );
        }
        json!({ "reports": reports.len() })
    }

    fn files_dir(&self, s: &Session) -> PathBuf {
        files_of(&self.home, s)
    }

    /// Is the session's process gone, after `claude stop` answered `stopped`? One still there is
    /// killed, and given a few seconds to go. Asked of Claude Code; if it can't say, its answer to
    /// the stop is all there is.
    fn gone(&self, s: &Session, stopped: &Res<()>, env: &[(String, String)]) -> Res<()> {
        // From the first kill: with Claude Code's background service hung, the list alone takes 5 seconds.
        let mut deadline = None;
        loop {
            let Ok(rows) = self.claude.list(env) else {
                return stopped.clone();
            };
            let live = rows
                .iter()
                .find(|r| r.session_id.as_deref() == Some(&s.native.session_id) && r.alive());
            let Some(row) = live else {
                return Ok(());
            };
            if deadline.is_some_and(|d| Instant::now() > d) {
                return Err(match stopped {
                    Ok(()) => "it outlived `claude stop` and a kill".into(),
                    Err(e) => e.clone(),
                });
            }
            if let Some(pid) = row.pid {
                crate::sys::kill(pid);
            }
            deadline.get_or_insert_with(|| Instant::now() + Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    // ---- reconcile ----

    /// Notice sessions falling asleep or waking, upload transcripts, renew tokens, check wakes,
    /// reclaim under pressure, and report every so often.
    /// Runs on the ticker thread. An agent with a job in flight is left for the next tick: the
    /// tick takes no lock a job holds for long, so it never waits behind a clone.
    /// The machine's idle timeout as the report says it.
    fn idle_timeout_minutes(&self) -> u64 {
        let each: Vec<Option<u64>> = self
            .sessions()
            .iter()
            .map(|s| s.idle_timeout_minutes)
            .collect();
        machine_idle_minutes(&each, self.cfg.idle_sleep_secs)
    }

    /// Take the idle timeout a wake brings the session it names. A start, fresh or resume makes its
    /// session with it.
    fn take_idle_timeout(&self, job: &Job) {
        if job.kind == "wake"
            && let Some(id) = &job.session
        {
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(id) {
                    x.idle_timeout_minutes = job.idle_timeout_minutes;
                }
            });
        }
    }

    /// How its last turn ended, if without an answer. A hold (`TurnEnd::passing`) counts only from a
    /// turn since its last wake: githost woke it because the hold had lifted.
    fn ended_without_answer(&self, s: &Session) -> Option<crate::harness::TurnEnd> {
        let p = self.transcript_path(s)?;
        crate::harness::turn_end(&p)
            .filter(|t| !t.passing() || s.turn_from == 0 || answered_since(&p, s.turn_from))
    }

    /// What githost said of who's watching, when it said anything.
    fn heard_watched(&self, w: Option<Vec<String>>) {
        if let Some(w) = w {
            *self.watched.lock().unwrap() = Some(w.into_iter().collect());
        }
    }

    /// Move the machine to `state`, from now; the next report says so.
    fn machine_is(&self, state: &'static str) {
        let mut m = self.machine.lock().unwrap();
        if m.0 != state {
            *m = (state, now());
        }
    }

    pub fn tick(self: &Arc<Self>) {
        self.look_round(true);
    }

    /// `tick`, or before anything of Claude Code's runs here, one that doesn't ask it what does (`list`).
    fn look_round(self: &Arc<Self>, list: bool) {
        self.look_at_sign_in();
        self.disk.tick();
        self.keep_login();
        self.read_versions();
        self.look_at_links();
        let env = self.base_env();
        let listed_at = now();
        let since_last = listed_at - self.looked_at.swap(listed_at, Ordering::Relaxed);
        let most = i64::try_from(self.cfg.tick_secs)
            .unwrap_or(i64::MAX)
            .saturating_mul(3);
        self.awake
            .fetch_add(since_last.clamp(0, most.max(1)), Ordering::Relaxed);
        let listed = if list {
            self.claude.list(&env)
        } else {
            Ok(Vec::new())
        };
        let rows = match listed {
            Ok(r) => {
                self.claude_unlisted.store(0, Ordering::Relaxed);
                Some(r)
            }
            Err(e) => {
                record(
                    &self.home,
                    json!({ "warning": format!("listing sessions: {e}") }),
                );
                self.claude_may_be_gone();
                None
            }
        };
        let mut sessions = self.sessions();
        // The one finished longest gives its place up first. Heard of partway through, it waits for the next look,
        // which has them in order.
        let room = self.wants_room();
        if room {
            sessions.sort_by_cached_key(|s| std::cmp::Reverse(self.quiet_for(s).0));
        }
        for s in sessions {
            let lock = self.agent_lock(&s.agent.login);
            let Ok(_g) = lock.try_lock() else {
                self.note_still_up(&s, || json!("a job has its agent"));
                continue;
            };
            // As it is now, under the agent's lock: a job may have changed it since the list.
            let Some(s) = self.session(&s.session) else {
                continue;
            };
            // Busy, as the harness says, or unknown when it couldn't be listed.
            let busy = rows.as_ref().is_none_or(|rows| {
                rows.iter().any(|r| {
                    (r.session_id.as_deref() == Some(&s.native.session_id)
                        || (!s.native.id.is_empty() && r.id.as_deref() == Some(&s.native.id)))
                        && r.status.as_deref() == Some("busy")
                })
            });
            let in_turn = turn_goes_on(busy, self.transcript_path(&s).as_deref());
            if let Some(rows) = &rows {
                let row = rows.iter().find(|r| {
                    r.session_id.as_deref() == Some(&s.native.session_id)
                        || (!s.native.id.is_empty() && r.id.as_deref() == Some(&s.native.id))
                });
                let mut alive = row.map(|r| r.alive()).unwrap_or(false);
                if alive {
                    self.listed_alive
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(s.session.clone(), listed_at);
                }
                // Claude Code can show idle for a while before its first turn begins, longer on a
                // busy machine. Stopped then, what it was told would be lost, its job answered ok.
                let unheard = self.unheard(&s);
                // Kept until it has signed in to githost: its plugin may have answered in its model's place, and
                // it's then told them again (`again_for_githost`).
                if s.unheard.is_some() && unheard.is_none() && s.launched_at.is_none() {
                    self.with_state(|st| {
                        if let Some(x) = st.sessions.get_mut(&s.session) {
                            x.unheard = None;
                        }
                    });
                }
                let unheard_at = unheard.map(|w| w.at);
                // One whose plugin answered for its model has had its turn, and hears of githost or sleeps.
                let beginning = unheard_at
                    .is_some_and(|at| now() - at < self.cfg.begin_most_secs as i64)
                    && !self.kept_from_model(&s);
                // One launched since the list was made isn't in it, and a new one takes a moment to
                // be: called asleep, its container would end under it. Not one found cut off as
                // githostd started (`note_cut_off`): its process is known to be gone.
                let launching = !s.cut
                    && (s.launched_at.is_some_and(|at| at + LAUNCH_SECS > listed_at)
                        || unheard_at
                            .is_some_and(|at| at + self.cfg.listed_secs as i64 > listed_at)
                        || self.coming_up(&s, listed_at));
                let mut gave_up = false;
                // Not while githostd stops: what it ran is going with it.
                if s.state == "running"
                    && !s.cut
                    && !self.stopping.load(Ordering::Relaxed)
                    && let Some(w) = unheard
                    && (self.stuck(&s, w)
                        || (!alive && !launching && self.begun(&s, w) != Begun::Asked))
                {
                    // Claude Code ends at once where it refuses to start, whatever it's told: this one is
                    // started again once that's put right, and nothing is until then.
                    if !alive && self.claude_refuses() {
                        continue;
                    }
                    let said = json!({ "session": s.session, "agent": s.agent.login,
                        "never_began": { "after_secs": now() - w.at, "alive": alive,
                            "listed": row.and_then(|r| r.status.clone()),
                            "told": self.begun(&s, w) == Begun::Told, "again": w.again } });
                    record(&self.home, said);
                    let tried = if w.again {
                        self.stop_and_wait(&s, &env).map(|()| false)
                    } else {
                        self.begin_again(&s, w, &env).map(|()| true)
                    };
                    match tried {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(e) => {
                            record(
                                &self.home,
                                json!({ "warning": format!("session {} never began, and trying it again: {e}", s.session) }),
                            );
                            // Left for the next tick if it can't even be stopped.
                            if self.stop_and_wait(&s, &env).is_err() {
                                continue;
                            }
                        }
                    }
                    (alive, gave_up) = (false, true);
                }
                if s.state == "running"
                    && alive
                    && let Some(r) = row
                {
                    let sign_in = !in_turn && !beginning && self.wants_sign_in(&s);
                    self.note_asking(&s, r.asks().or(sign_in.then_some(SIGN_IN)));
                    // Nobody signed in there is said as that.
                    let over = !in_turn && !beginning && !sign_in;
                    self.note_failed(&s, over.then(|| self.ended_without_answer(&s)).flatten());
                    if in_turn {
                        self.up_since
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .remove(&s.session);
                    }
                }
                // Its last turn ended without an answer on something githost brings it back from (a
                // limit that says when it resets, its budget): nothing it does gets through until
                // then, and no hook of the harness's says so. Asleep once its file has settled,
                // whatever the idle timeout, so githost hears why and wakes it when it lifts. A refused
                // key or sign-in too, where githost starts the machine: its person hears at once, and
                // saving another wakes those asleep for want of one (githost#744). On a person's own
                // computer, or with someone in the session, they may be signing in right there.
                let held = s.state == "running"
                    && alive
                    && !beginning
                    && row.is_some()
                    && !in_turn
                    && self.quiet_for(&s).0 >= HELD_SECS
                    && self.ended_without_answer(&s).is_some_and(|t| {
                        t.comes_back()
                            || (t.cause == Cause::Credential
                                && self.cfg.container.is_some()
                                && !self.has_company(&s))
                    });
                // Idle, as Row::may_sleep says. Claude Code would keep the finished process for an
                // hour; stop it, keeping the conversation, and it's asleep. Cut off from githost, it's idle
                // sooner: it hears nothing it's sent until Claude Code connects again, which can be minutes or never
                // (CUT_OFF_NOTE), but what waits for it wakes it with a new connection (githost#775). By the same rules, so one
                // set never to sleep is left up, and githost says it isn't getting its messages. Only while
                // githostd itself has githost: with the network still away, its work couldn't be saved, nor
                // could a wake connect it.
                let mut command = None;
                let idle = if s.state == "running"
                    && alive
                    && !beginning
                    // Not in touch with githost yet, it hasn't heard what it was woken for. What becomes of one
                    // that never is, the time it has to sign in says.
                    && !(s.launched_at.is_some() && self.yet_to_hear(&s))
                    // Someone in its session, partway through what they're writing.
                    && !self.has_company(&s)
                    && let Some(idle_after) =
                        idle_secs(s.idle_timeout_minutes, self.cfg.idle_sleep_secs).map(|secs| {
                            if self.reaches_githost() && self.cut_off_from_githost(&s) {
                                secs.min(CUT_OFF_QUIET_SECS)
                            } else if room && self.wants_room() {
                                secs.min(ROOM_QUIET_SECS)
                            } else {
                                secs
                            }
                        })
                    && row
                        .map(|r| {
                            let (quiet, seen) = self.quiet_for(&s);
                            // Unable to see where the session writes, it can't tell idle from busy:
                            // it waits the long bound rather than sleep one mid-conversation.
                            let after = if seen {
                                idle_after
                            } else {
                                idle_after.max(crate::harness::WAITING_SECS)
                            };
                            let asked = if self.on_own_computer() {
                                crate::harness::ASKING_SECS
                            } else {
                                crate::harness::WAITING_SECS
                            };
                            // Out of a turn, busy is a command left running. What it has listening is timed from
                            // the start, so githost hears the session stayed up for that.
                            let left = busy && !in_turn && quiet >= after;
                            let done = quiet >= after
                                && r.id.as_deref().is_some_and(|id| {
                                    let note = claude_dir().join("jobs").join(id).join("state.json");
                                    // No conversation to see: by what `quiet` counts from.
                                    let said = self
                                        .project_dir(&s)
                                        .and_then(|d| last_spoken(&d))
                                        .map_or(now() - quiet, |at| at.max(s.woken).max(s.started));
                                    crate::harness::left_nothing(&note, said)
                                });
                            let may = r.may_sleep(quiet, after, asked, in_turn, done);
                            let up = (left || may) && self.stays_up(&s, quiet);
                            let waits = left && self.waits_for_a_command(&s, quiet);
                            // Looked at only as it stops: `stays_up` has said by now what's listening.
                            command = (left && self.left_no_app(&s)).then_some(quiet);
                            may && !up && !waits && !self.waits_for_its_clones(&s, quiet)
                        })
                        .unwrap_or(false)
                {
                    true
                } else {
                    false
                };
                if alive && !held && !idle {
                    self.note_still_up(&s, || {
                        json!({ "listed": row.and_then(|r| r.status.clone()), "in_turn": in_turn,
                            "conversation": self.transcript_path(&s).is_some(), "beginning": beginning,
                            "company": self.has_company(&s), "apps": s.apps.len(),
                            "idle_minutes": s.idle_timeout_minutes })
                    });
                }
                if held || idle {
                    match self.stop_here(&s, &env) {
                        Ok(()) => {
                            alive = false;
                            if self.wants_room() {
                                self.room.lock().unwrap().make();
                            }
                            if let Some(quiet) = command.filter(|_| idle) {
                                self.note_command_stopped(&s, quiet);
                            }
                        }
                        Err(e) => record(
                            &self.home,
                            json!({ "warning": format!("stopping idle session {}: {e}", s.session) }),
                        ),
                    }
                }
                if s.state == "running" && !alive && (gave_up || !launching) {
                    // Gone in the middle of its turn, and nobody stopped it: a stop, renew or retire
                    // holds the agent's lock (so this tick skipped it), githostd's own stops are
                    // `stopped_here`, one that never began and was given up on is `gave_up`, and a
                    // machine that stopped under it is `cut`. One gone between
                    // turns lost nothing: it's asleep, and what it's sent next wakes it.
                    // As it is now: githostd may have stopped it itself since the tick began.
                    let ours = self.session(&s.session).is_some_and(|x| x.stopped_here);
                    // Stopped there, by its person's own `claude stop`, it's `stopped` in Claude Code's
                    // list (2.1.348: `state`, with no `status`); a process that died is left
                    // `working`. Not a crash.
                    let stopped_there = row.is_some_and(|r| r.state.as_deref() == Some("stopped"));
                    let crashed = !ours
                        && !stopped_there
                        && !gave_up
                        && !s.cut
                        && self
                            .transcript_path(&s)
                            .is_some_and(|p| crate::harness::mid_turn(&p));
                    if crashed {
                        record(
                            &self.home,
                            json!({ "session": s.session, "agent": s.agent.login, "crashed": Cause::HarnessFailed.name() }),
                        );
                        // Stopped as Claude Code knows it, before its own restart brings it back and
                        // it runs a turn nobody started (githost#240). One back already is stopped
                        // when it's seen, asleep and alive.
                        if let Err(e) = self.claude.stop(&s.native, &env) {
                            record(
                                &self.home,
                                json!({ "warning": format!("stopping {} after its crash: {e}", s.session) }),
                            );
                        }
                    }
                    self.fell_asleep(&s, crashed);
                    continue;
                }
                if s.state == "asleep" && !alive {
                    self.tell_asleep(&s.session);
                    let owed = self
                        .looked
                        .lock()
                        .unwrap()
                        .get(&s.session)
                        .is_some_and(|l| l.owed);
                    if owed {
                        self.look_at_unpushed(&s, false);
                    }
                }
                // Back after a crash, and not by githost's wake: Claude Code restarts a session whose
                // process died by itself, which would carry on past githost giving up after the third
                // crash, and go round again with the command that crashed it. Stopped: githost wakes
                // it (the first two times), or its person does (githost#240).
                if s.state == "asleep" && alive && s.crashed {
                    record(
                        &self.home,
                        json!({ "session": s.session, "agent": s.agent.login, "stopped": "restarted by Claude Code after a crash" }),
                    );
                    if let Err(e) = self.stop_here(&s, &env) {
                        record(
                            &self.home,
                            json!({ "warning": format!("stopping {} after a crash: {e}", s.session) }),
                        );
                    }
                    continue;
                }
                // Stopped again, keeping its conversation for the next wake, and githost hears nothing.
                if self.brought_back(&s, row) {
                    record(
                        &self.home,
                        json!({ "session": s.session, "agent": s.agent.login, "stopped": "brought back by Claude Code with no turn" }),
                    );
                    if let Err(e) = self.stop_here(&s, &env) {
                        record(
                            &self.home,
                            json!({ "warning": format!("stopping {} brought back with no turn: {e}", s.session) }),
                        );
                    }
                    continue;
                }
                if s.state == "asleep" && alive {
                    self.untold.lock().unwrap().remove(&s.session);
                    self.with_state(|st| {
                        if let Some(x) = st.sessions.get_mut(&s.session) {
                            x.state = "running".into();
                            // Not githostd's launch: whether its last one signed in to githost says nothing of
                            // this one, which would be stopped in its turn for it.
                            x.launched_at = None;
                            x.missed = 0;
                        }
                    });
                    let _ = self
                        .api
                        .state(&s.session, "running", Some("resumed outside githost"));
                }
            }
            if s.state == "running" {
                self.upload_transcript_at_turn_end(&s, in_turn);
                self.send_subagents(&s, false);
                self.look_at_unpushed(&s, in_turn);
                #[cfg(unix)]
                self.tell_apps(&s, in_turn);
                let _ = self.token_for(&s.session);
                // Asked after it was counted as missed (below): it was only slow.
                if s.missed > 0
                    && s.launched_at.is_none()
                    && self.helper_at.lock().unwrap().contains_key(&s.session)
                {
                    self.with_state(|st| {
                        if let Some(x) = st.sessions.get_mut(&s.session) {
                            x.missed = 0;
                        }
                    });
                }
                if let Some(at) = s.launched_at {
                    let asked = self.helper_at.lock().unwrap().contains_key(&s.session);
                    // One that has asked its model nothing yet has spent nothing, and may only be slow:
                    // called one without the plugin, it would be stopped and never woken again. Its time
                    // counts from when it begins, and one that never does is tried again above.
                    let awake = self.awake.load(Ordering::Relaxed);
                    let not_begun = self.unheard(&s).map_or_else(
                        // Woken for a message, its time counts from when it's up.
                        || self.yet_to_hear(&s) && !self.seen_up(&s),
                        |w| self.begun(&s, w) != Begun::Asked,
                    );
                    let mut time_to_reach = self.time_to_reach.lock().unwrap();
                    let counts = time_to_reach
                        .entry(s.session.clone())
                        .or_insert((at, awake));
                    if counts.0 != at || not_begun {
                        *counts = (at, awake);
                    }
                    let waited = awake - counts.1;
                    drop(time_to_reach);
                    if asked {
                        self.connected
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .insert(s.session.clone(), now());
                        self.with_state(|st| {
                            if let Some(x) = st.sessions.get_mut(&s.session) {
                                x.launched_at = None;
                                x.missed = 0;
                            }
                        });
                        self.time_to_reach.lock().unwrap().remove(&s.session);
                    // Given longer the second time, as a slow computer may need.
                    } else if waited
                        > (self.cfg.wake_check_secs as i64).saturating_mul(1 + i64::from(s.missed))
                    {
                        self.time_to_reach.lock().unwrap().remove(&s.session);
                        // An earlier launch's request, so any there later is this one's, late.
                        self.helper_at.lock().unwrap().remove(&s.session);
                        let first = s.missed == 0;
                        let w = format!(
                            "session {} of {} hasn't asked for its sign-in to githost in the {}s since it began, so it has none of githost's tools: {}",
                            s.session,
                            s.agent.login,
                            waited,
                            if first {
                                "it's started again"
                            } else {
                                "it's stopped"
                            }
                        );
                        record(&self.home, json!({ "warning": w }));
                        self.warnings.lock().unwrap().push(w);
                        self.with_state(|st| {
                            if let Some(x) = st.sessions.get_mut(&s.session) {
                                x.launched_at = None;
                                x.missed += 1;
                            }
                        });
                        // Whether or not it has a budget: without githost's tools it can do nothing here. Stopped,
                        // it's asleep at the next tick, and githost hears why.
                        let done = if first {
                            self.again_for_githost(&s, &env)
                        } else {
                            self.stop_here(&s, &env)
                        };
                        if let Err(e) = done {
                            record(
                                &self.home,
                                json!({ "warning": format!("session {}, which never signed in to githost: {e}", s.session) }),
                            );
                            if first && let Err(e) = self.stop_here(&s, &env) {
                                record(
                                    &self.home,
                                    json!({ "warning": format!("stopping session {}: {e}", s.session) }),
                                );
                            }
                        }
                    }
                }
            }
        }
        self.reclaim(false);
        self.look_at_changed_folders();
        self.report_if_changed();
    }

    /// Under disk pressure (or `force`), remove ended agents' folders whose work is kept and that
    /// have been idle past the grace period, with a record. Never on a person's computer, where
    /// they're the person's to delete (githost#778): `check_disk` names them.
    fn reclaim(&self, force: bool) {
        if self.cfg.persons() {
            return;
        }
        let root = self.root();
        if !force && disk::free(&root) >= self.cfg.min_free_bytes {
            return;
        }
        let ended: Vec<(String, EndedFolder)> = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ended
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (login, f) in ended {
            if !f.kept || now() - f.at < self.cfg.reclaim_grace_secs as i64 {
                continue;
            }
            // Never under a job of the agent's (a start may be taking the folder back): skipped,
            // and the entry must still be the one read.
            let lock = self.agent_lock(&login);
            let Ok(_g) = lock.try_lock() else {
                continue;
            };
            if self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .ended
                .get(&login)
                .map(|e| e.at)
                != Some(f.at)
            {
                continue;
            }
            match disk::remove(&root, &f.workdir) {
                Ok(bytes) => {
                    self.with_state(|st| {
                        st.ended.remove(&login);
                    });
                    record(
                        &self.home,
                        json!({ "reclaimed": f.workdir, "bytes": bytes, "agent": login, "why": "disk pressure" }),
                    );
                }
                Err(e) => record(
                    &self.home,
                    json!({ "warning": format!("reclaiming {}: {e}", f.workdir.display()) }),
                ),
            }
            if disk::free(&root) >= self.cfg.min_free_bytes {
                break;
            }
        }
    }

    /// Report when what it says has changed since the last report (a session's state, link or
    /// devcontainer, the machine's state or idle timeout, a warning, a session lost), or when the
    /// keepalive (`report_secs`) is due. A report that says nothing new is never sent between
    /// keepalives (the wiki's What-githost-may-cost, rule 3: nothing writes when nothing changed, and an idle agent
    /// costs nothing).
    fn report_if_changed(&self) {
        self.recheck_trust();
        self.recheck_claude();
        let keepalive = now() - *self.last_report.lock().unwrap() >= self.cfg.report_secs as i64;
        let changed = {
            let said = self.said();
            let last = self.last_sent.lock().unwrap();
            last.as_ref() != Some(&said)
                || !self.warnings.lock().unwrap().is_empty()
                || !self.unresumable.lock().unwrap().is_empty()
                || self.folders.lock().unwrap().1
        };
        if keepalive || changed || self.disk_due() {
            let _ = self.report();
        }
    }

    /// Whether Claude Code trusts the agents' folder now: soon after it was said not to (`githostd trust`, or Claude
    /// Code's own dialog, clears it), and otherwise on a person's computer now and then, since they may take it back.
    fn recheck_trust(&self) {
        let every = if self.untrusted() || self.trust_missed.load(Ordering::Relaxed) > 0 {
            TRUST_RECHECK_SECS
        } else if self.on_own_computer() {
            TRUST_LOOK_SECS
        } else {
            return;
        };
        {
            let mut at = self.trust_checked.lock().unwrap();
            if now() - *at < every {
                return;
            }
            *at = now();
        }
        let root = self.root().real().unwrap_or_else(|_| self.root());
        self.trust_is(crate::trust::trusted(&crate::trust::state_file(), &root));
    }

    fn untrusted(&self) -> bool {
        let conditions = self.conditions.lock().unwrap();
        conditions.iter().any(|w| w.starts_with(NOT_TRUSTED))
    }

    /// What a look found. Untrusted counts the second time running, since the file may be being written.
    fn trust_is(&self, trusted: bool) {
        if !trusted {
            if self.trust_missed.fetch_add(1, Ordering::Relaxed) > 0 && !self.untrusted() {
                let w = self.trust_is_wanting();
                self.tell_person(&w);
            }
            return;
        }
        self.trust_missed.store(0, Ordering::Relaxed);
        if !self.untrusted() {
            return;
        }
        self.conditions
            .lock()
            .unwrap()
            .retain(|w| !w.starts_with(NOT_TRUSTED));
        if self.stood_by() {
            self.tell_person("Claude Code trusts the agents' folder again, so agents can start.");
        }
    }

    /// No agent can start here until Claude Code trusts their folder. Answers how that's said.
    fn trust_is_wanting(&self) -> String {
        let w = format!(
            "{NOT_TRUSTED} the folder agents work in, so none can start. Run {}",
            crate::config::command(&self.home, "trust")
        );
        record(&self.home, json!({ "warning": w, "folder": self.root() }));
        self.conditions.lock().unwrap().push(homeless(&w));
        w
    }

    /// Whether it has said that it stands by. Until it has, that's what it says once agents can start.
    fn stood_by(&self) -> bool {
        self.on_heard
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_none()
    }

    /// No agent can start here until Claude Code is put right, as `w` says.
    fn claude_is_wanting(&self, w: &str) {
        record(&self.home, json!({ "warning": w }));
        let w = homeless(w);
        self.conditions.lock().unwrap().push(w.clone());
        *self.claude_wanting.lock().unwrap() = Some(w);
    }

    /// Claude Code couldn't list its sessions: whether it's gone, or can't be used any more, since
    /// githost-runner started. Asked the second time running, since an update may be putting a new one in its place.
    fn claude_may_be_gone(&self) {
        if self.claude_unlisted.fetch_add(1, Ordering::Relaxed) == 0 || self.wants_claude() {
            return;
        }
        if let Err(w) = self.check_claude() {
            self.tell_person(&w);
            self.claude_is_wanting(&w);
        }
    }

    /// While Claude Code is missing, too old or refuses to start here, whether it has been put right since: then
    /// the page stops saying so, as a start already would.
    fn recheck_claude(&self) {
        let Some(stood) = self.claude_wanting.lock().unwrap().clone() else {
            if self.cfg.persons()
                && *self.settings_asked.lock().unwrap() != settings_written(&self.home)
            {
                self.claude_refuses();
            }
            return;
        };
        {
            let mut at = self.claude_checked.lock().unwrap();
            if now() - *at < CLAUDE_RECHECK_SECS {
                return;
            }
            *at = now();
        }
        if let Some(w) = self.claude_stands_in_the_way() {
            // Something else now: one just installed may refuse to start.
            if homeless(&w) != stood {
                self.conditions.lock().unwrap().retain(|c| *c != stood);
                self.tell_person(&w);
                self.claude_is_wanting(&w);
            }
        } else {
            // Which one it is goes with the same report, not up to a keepalive later.
            self.versions.lock().unwrap().1 = 0;
            self.read_versions();
            self.conditions.lock().unwrap().retain(|w| *w != stood);
            *self.claude_wanting.lock().unwrap() = None;
            if self.stood_by() {
                self.tell_person("Claude Code can be used here again, so agents can start.");
            }
        }
    }

    /// What a report says that's worth a report of its own: each session's state, link and
    /// devcontainer, the run fields, and the machine. Disk and folder sizes ride along, and
    /// alone never send one.
    fn said(&self) -> serde_json::Value {
        let untold = self.untold.lock().unwrap().clone();
        // One whose sleep githost hasn't heard of isn't said to be asleep here either: it may not be
        // saved yet.
        let state = |s: &Session| match untold.contains(&s.session) {
            true => "running".to_string(),
            false => s.state.clone(),
        };
        let sessions: Vec<serde_json::Value> = self
            .sessions()
            .iter()
            .map(|s| {
                let st = state(s);
                let mut v = json!({ "session": s.session, "agent": s.agent.login, "native_id": s.native.session_id, "state": st });
                // The run's status; why it's waiting was said when it fell asleep (`tell_asleep`).
                v["status"] = json!(if st == "asleep" {
                    crate::cause::WAITING
                } else {
                    crate::cause::IN_PROGRESS
                });
                if let Some(u) = &s.remote_control_url {
                    v["remote_control_url"] = json!(u);
                }
                // Asleep, nothing holds a link open, and that's no news.
                if let Some(l) = &s.remote_control_link
                    && st == "running"
                {
                    v["remote_control_link"] = json!(l);
                }
                if let Some(r) = &s.ran {
                    v["ran"] = json!(r);
                }
                // Asleep for want of a sign-in, that's its stop's cause, and no question it slept on.
                if let Some(a) = &s.asking
                    && (st == "running" || a.kind != SIGN_IN)
                {
                    v["asking"] = json!(a);
                }
                // Asleep, its sleep says it (`tell_asleep`).
                if let Some(f) = &s.failed_turn
                    && st == "running"
                {
                    v["failed_turn"] = json!(f);
                }
                if self.cfg.container.is_some()
                    && let Some(cs) = self.codespace(&s.agent.login)
                {
                    let size = std::env::var("GITHOST_SIZE").ok();
                    if let Some(said) = setup_said(&cs, &container_start(), size.as_deref()) {
                        v["setup"] = said;
                    }
                }
                if s.getting {
                    v["setup"]["getting"] = json!(true);
                }
                if let Some(not) = &s.not_in_clone
                    && not.tell.is_none()
                {
                    v["setup"]["settings"] = json!(not.said);
                }
                if let Some(said) = s.newest.as_ref().and_then(|n| n.said.as_ref()) {
                    let not = v["setup"]["settings"].as_str().unwrap_or_default();
                    v["setup"]["settings"] = json!(format!("{not} {said}").trim_start());
                }
                v
            })
            .collect();
        let (mstate, since) = *self.machine.lock().unwrap();
        let signed_in = self.sign_in.lock().unwrap().signed_in;
        let mut conditions = self.conditions.lock().unwrap().clone();
        conditions.extend(self.agents_open().map(|w| homeless(&w)));
        // A codespace says it in its own way, and holds its agents until somebody signs in.
        // Without a Claude Code there's nobody to ask, and that's said already. While its sign-in is open in
        // the terminal, that's what's waited for.
        if signed_in == Some(false)
            && !self.cfg.codespace()
            && !self.wants_claude()
            && !self.signing_in()
        {
            conditions.push(NO_SIGN_IN.into());
        }
        let mut said = json!({
            "sessions": sessions,
            "machine": { "state": mstate, "since": since * 1000, "idle_timeout_minutes": self.idle_timeout_minutes() },
            "capacity": self.capacity(),
            "budgets": self.budget_plugin().is_ok(),
            "conditions": conditions,
            "cannot_start": self.cannot_start(),
            "versions": self.versions.lock().unwrap().0,
            "workflows": self.workflows.said(),
            "platform": crate::workflows::platform(),
        });
        if self.tells_sign_in() {
            said["claude_signed_in"] = json!(signed_in);
        }
        if let Some(last) = self.last_update() {
            said["update"] = json!(last);
        }
        if let Some(setup) = self.own.as_ref().and_then(|o| o.setup()) {
            said["setup"] = json!(setup);
            // Its record says which image its repository asked for; only this machine knows it wasn't there.
            if image_missing().is_some() {
                said["setup"]["imageMissing"] = json!(true);
            }
        }
        said
    }

    pub fn report(&self) -> Res<()> {
        if !self.cfg.codespace() {
            return self.report_once(None).map(|_| ());
        }
        let _one = self.saying.lock().unwrap_or_else(PoisonError::into_inner);
        let mut again = true;
        loop {
            let chose = self.choosing(Choice::say);
            let stands = self.report_once(chose)?;
            let just_now =
                (self.chose_at.lock().unwrap()).is_some_and(|at| at.elapsed() < JUST_NOW);
            if !self.hear_choice(stands, chose.map(|_| again && just_now)) {
                return Ok(());
            }
            // Once refused, once more: refused again, the page was pressed in between.
            again &= chose.is_none();
        }
    }

    /// One report, with what its person chose here where that's owed. githost's word on it.
    fn report_once(&self, chose: Option<Chose>) -> Res<Option<Stands>> {
        *self.last_report.lock().unwrap() = now();
        let said = self.said();
        let mut sessions: Vec<serde_json::Value> =
            said["sessions"].as_array().cloned().unwrap_or_default();
        let gone: Vec<serde_json::Value> = std::mem::take(&mut *self.unresumable.lock().unwrap());
        sessions.extend(gone.iter().cloned());
        let mut folders: Vec<serde_json::Value> = self
            .sessions()
            .iter()
            .map(|s| json!({ "agent": s.agent.login, "bytes": disk::size(&s.workdir) }))
            .collect();
        let ended: Vec<(String, EndedFolder)> = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ended
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        folders.extend(
            ended.iter().filter(|(_, f)| f.workdir.exists()).map(
                |(l, f)| json!({ "agent": l, "bytes": self.folder_bytes(l, &f.workdir), "ended": true }),
            ),
        );
        let noted: Vec<String> = std::mem::take(&mut *self.warnings.lock().unwrap());
        let mut warnings = noted.clone();
        for s in self.sessions().iter().filter(|s| s.state == "running") {
            let tries = self.transcript_path(s).map_or(0, |p| unanswered(&p));
            if tries >= UNANSWERED {
                warnings.push(format!(
                    "{} is waiting for Claude, which hasn't answered {tries} tries: it may be \
                     unreachable, over its limit or refusing the key. Claude Code goes on trying \
                     for about an hour.",
                    s.agent.login
                ));
            }
        }
        let mut body = json!({ "sessions": sessions, "machine": said["machine"], "folders": folders, "capacity": said["capacity"], "warnings": warnings, "budgets": said["budgets"], "conditions": said["conditions"], "cannot_start": said["cannot_start"], "versions": said["versions"], "workflows": said["workflows"], "platform": said["platform"] });
        self.say_disk(&mut body);
        // Not in `said`: a job starting or ending is no reason of its own to report.
        body["workflows"]["running"] = json!(self.workflows.here());
        for k in ["claude_signed_in", "setup", "update"] {
            if let Some(v) = said.get(k) {
                body[k] = v.clone();
            }
        }
        if let Some(c) = chose {
            body["standing_by"] = json!(c);
        }
        // Null while it's up: what it had when it last slept may not be so any more.
        if self.cfg.codespace() {
            body["unpushed"] = json!(*self.unpushed.lock().unwrap());
        }
        // Only what a look found since the last report: left out, githost keeps what it has.
        let told = self.folders_owed();
        if let Some(folders) = &told {
            body["agent_folders"] = folders.clone();
        }
        let stands;
        let asked = Instant::now();
        match self.api.report(&body) {
            Ok(a) => {
                self.room.lock().unwrap().hear(a.wants_room, asked);
                self.heard.store(true, Ordering::SeqCst);
                *self.last_sent.lock().unwrap() = Some(said);
                stands = a.standing_by;
                *self.held.lock().unwrap() = a.held;
                self.heard_watched(a.watched.clone());
                self.workflows.take_back(&a.stop_workflows);
                for sid in a.stop {
                    let Some(s) = self.session(&sid) else {
                        continue;
                    };
                    // An agent with a job in flight: the next report asks again.
                    let lock = self.agent_lock(&s.agent.login);
                    let Ok(_g) = lock.try_lock() else {
                        continue;
                    };
                    if self
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .sessions
                        .contains_key(&sid)
                    {
                        let since = *self
                            .asked_to_end
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .entry(sid.clone())
                            .or_insert_with(Instant::now);
                        // githost has already ended it, for a cause of its own; this answer is
                        // only recorded here. Not waited for: the next report would wait too, and
                        // githost would take this machine for gone. It asks for it again.
                        let v = self
                            .end_until(
                                &sid,
                                Cause::Stopped,
                                "ended: githost doesn't expect it to run",
                                Waits::NextTry(since + LAST_WORDS_WAIT),
                            )
                            .unwrap_or_else(|e| json!({ "ok": false, "error": e }));
                        if v["ok"] == json!(true) {
                            self.asked_to_end
                                .lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .remove(&sid);
                        }
                        record(&self.home, json!({ "session": sid, "ended_by_report": v }));
                    }
                }
                for sid in a.unknown {
                    record(
                        &self.home,
                        json!({ "warning": format!("githost has no record of session {sid} on this runner; left as it is") }),
                    );
                }
            }
            Err(e) => {
                // Nothing of it was heard: said again at the next tick, not the next keepalive, or
                // githost would take this machine for gone.
                *self.last_sent.lock().unwrap() = None;
                self.folders.lock().unwrap().1 |= told.is_some();
                self.unresumable.lock().unwrap().extend(gone);
                self.warnings.lock().unwrap().splice(0..0, noted);
                record(&self.home, json!({ "warning": format!("report: {e}") }));
                if credential_refused(&e) {
                    self.removed.store(true, Ordering::Relaxed);
                }
                return Err(e);
            }
        }
        Ok(stands)
    }

    // ---- transcripts ----

    /// Seconds since the session last did anything, and whether its writes could be seen at all.
    /// Its last write is the newest conversation file in its own project folder, not the one file
    /// githostd last knew the id of: a respawn, a resume that continues as a copy, or a turn from the
    /// Claude app under Remote Control can write a file under an id githostd hasn't recorded, and
    /// an older file's time read as the session's made one that had just answered look long idle
    /// and put it to sleep mid-conversation (#145). Its launch or wake counts too,
    /// and when it first reached githost after that: a slow computer may take most of the quiet time to get there.
    fn quiet_for(&self, s: &Session) -> (i64, bool) {
        let said = self.project_dir(s).and_then(|d| last_said(&d));
        let connected = self
            .connected
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&s.session)
            .copied();
        let last = said
            .unwrap_or(0)
            .max(s.woken)
            .max(s.started)
            .max(connected.unwrap_or(0));
        (now() - last, said.is_some())
    }

    /// The folder Claude Code keeps this session's conversations in: the known file's folder, or
    /// the one named for its working directory.
    fn project_dir(&self, s: &Session) -> Option<PathBuf> {
        if let Some(dir) = self
            .transcript_path(s)
            .and_then(|p| p.parent().map(Path::to_path_buf))
        {
            return Some(dir);
        }
        let dir = claude_dir()
            .join("projects")
            .join(crate::claude_code::project(&s.cwd()));
        dir.is_dir().then_some(dir)
    }

    fn transcript_path(&self, s: &Session) -> Option<PathBuf> {
        let projects = claude_dir().join("projects");
        let copied = self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .copied_from
            .clone();
        // The copy's own file once it has one; until then, what it copied (a few copies deep, at most).
        let mut id = s.native.session_id.clone();
        for _ in 0..8 {
            if let Some(p) = Self::conversation_file(&projects, &id, &s.cwd()) {
                return Some(p);
            }
            id = copied.get(&id)?.clone();
        }
        None
    }

    fn conversation_file(projects: &Path, id: &str, workdir: &Path) -> Option<PathBuf> {
        let file = format!("{id}.jsonl");
        let p = projects
            .join(crate::claude_code::project(workdir))
            .join(&file);
        if p.exists() {
            return Some(p);
        }
        // Long folder names are truncated and hashed by Claude Code: look for the file instead.
        std::fs::read_dir(projects)
            .ok()?
            .flatten()
            .map(|d| d.path().join(&file))
            .find(|p| p.exists())
    }

    /// Whether a session's turn has ended with something githost hasn't got, so the next tick is due now: somebody may
    /// be waiting on the page they wrote on for what the agent answered (githost#874). Asked every second, so it costs
    /// a look at each conversation's size, and reads the end of one only once for each size it comes to rest at.
    fn turn_just_ended(&self) -> bool {
        if !self.cfg.transcripts {
            return false;
        }
        self.sessions()
            .iter()
            .filter(|s| s.state == "running" && s.transcripts)
            .any(|s| {
                let Some(path) = self.transcript_path(s) else {
                    return false;
                };
                let Ok(file) = std::fs::metadata(&path) else {
                    return false;
                };
                if file.len() <= sent_to(s) || !quiet(file.modified().ok(), SystemTime::now()) {
                    return false;
                }
                let before = self
                    .ended_looked
                    .lock()
                    .unwrap()
                    .insert(s.session.clone(), file.len());
                before != Some(file.len()) && !crate::harness::mid_turn(&path)
            })
    }

    /// Send githost what it hasn't got of the transcript, by offset, in pieces of at most 4 MiB
    /// that end where a line does, when a turn has ended (docs/contributing/runners.md): the session
    /// isn't in a turn (`turn_goes_on`) and the file has stopped growing, for a second (`quiet`) or since
    /// the last tick, so the turn's last records are in. During a long turn, only while someone watches
    /// (`LIVE_TAIL_SECS`). Sleep and end send at once, whole. A quiet
    /// session sends nothing. Until it's sent, the conversation file on this machine's disk is the
    /// turn's write-ahead copy, and githost's offset (409) is how a later upload catches up.
    fn upload_transcript_at_turn_end(&self, s: &Session, in_turn: bool) {
        let Some(path) = self.transcript_path(s) else {
            return;
        };
        let Ok(file) = std::fs::metadata(&path) else {
            return;
        };
        let size = file.len();
        // In a copy Claude Code went on in, none of it is known to be sent.
        let in_copy = !s.transcript_file.is_empty()
            && path
                .file_stem()
                .is_none_or(|f| f != s.transcript_file.as_str());
        let sent = if in_copy { 0 } else { sent_to(s) };
        let (last_sent, last_size) = self
            .transcript_at
            .lock()
            .unwrap()
            .get(&s.session)
            .copied()
            .unwrap_or((0, u64::MAX));
        let turn_ended = !in_turn && size == last_size;
        // A turn of this launch ended: past what was written when it was launched, and not while it may
        // still be taking its first words.
        if turn_ended
            && !s.turned
            && size > s.launched_size
            && s.launched_at.is_none_or(|at| at + LAUNCH_SECS < now())
        {
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.turned = true;
                }
            });
        }
        // A long turn someone is watching goes up at most every 30 s: the run page's live view. An unwatched
        // one waits for its turn's end.
        let watched = self
            .watched
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|w| w.contains(&s.session));
        let goes = match in_turn {
            true => watched && tail_due(last_sent, now()),
            // Somebody may be waiting on the page they wrote on for what the agent answered (githost#874).
            false => turn_ended || quiet(file.modified().ok(), SystemTime::now()),
        };
        if size > sent && goes {
            self.upload_transcript(s, false);
        }
        if turn_ended && self.ran_read.lock().unwrap().get(&s.session) != Some(&size) {
            self.note_ran(s);
            self.ran_read
                .lock()
                .unwrap()
                .insert(s.session.clone(), size);
            // What the agent was just told and did is in no save yet, and its container may die at any time
            // (githost#742).
            self.save_now.store(true, Ordering::Relaxed);
        }
        self.transcript_at
            .lock()
            .unwrap()
            .entry(s.session.clone())
            .or_insert((0, size))
            .1 = size;
    }

    /// Whether what the session's agent hasn't pushed is to be looked at now (`unpushed::due`). Never where its
    /// conversation isn't kept: githost keeps the two together.
    fn unpushed_due(&self, s: &Session, in_turn: bool) -> bool {
        if !self.cfg.transcripts || !s.transcripts {
            return false;
        }
        let size = self.conversation_size(s);
        crate::unpushed::due(
            self.looked.lock().unwrap().get(&s.session),
            in_turn,
            size,
            now(),
        )
    }

    fn conversation_size(&self, s: &Session) -> u64 {
        self.transcript_path(s)
            .and_then(|p| std::fs::metadata(p).ok())
            .map_or(0, |m| m.len())
    }

    /// `say_unpushed` when it's due, beside the tick: a large clone takes a while to look through.
    fn look_at_unpushed(self: &Arc<Self>, s: &Session, in_turn: bool) {
        if !self.unpushed_due(s, in_turn) {
            return;
        }
        let Ok(looking) = self.looking.try_lock() else {
            return; // Another is being looked at: this one's turn comes at a later tick.
        };
        drop(looking);
        let (me, s) = (self.clone(), s.clone());
        std::thread::spawn(move || {
            // Ended or looked at since: nothing to say.
            if me.session(&s.session).is_some() && me.unpushed_due(&s, in_turn) {
                me.say_unpushed(&s);
            }
        });
    }

    /// Tell githost what the session's agent has changed and not pushed, when it isn't what githost has: file names
    /// and line counts (`unpushed.rs`). One githost didn't get isn't kept to send again, since a new look says more.
    fn say_unpushed(&self, s: &Session) {
        if !self.cfg.transcripts || !s.transcripts {
            return;
        }
        let _g = self.looking.lock().unwrap_or_else(PoisonError::into_inner);
        let mut l = self
            .looked
            .lock()
            .unwrap()
            .get(&s.session)
            .cloned()
            .unwrap_or_default();
        l.size = self.conversation_size(s);
        let report = crate::unpushed::report(&crate::changes::changes(&s.workdir));
        l.owed = false;
        if l.has.as_ref() != Some(&report) {
            match self.api.changes(&s.session, &report) {
                Ok(()) => l.has = Some(report),
                Err((again, m)) => {
                    l.owed = again;
                    record(
                        &self.home,
                        json!({ "session": s.session, "warning": m, "again": again }),
                    );
                }
            }
        }
        l.at = now();
        self.looked.lock().unwrap().insert(s.session.clone(), l);
    }

    /// Keep what the session's newest answer ran on, where its file says: the next report has it.
    fn note_ran(&self, s: &Session) {
        let Some(ran) = self
            .transcript_path(s)
            .and_then(|p| crate::harness::ran(&p))
            .filter(|r| s.ran.as_ref() != Some(r))
        else {
            return;
        };
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.ran = Some(ran);
            }
        });
    }

    fn upload_transcript(&self, s: &Session, last: bool) -> Took {
        if !self.cfg.transcripts
            || !s.transcripts
            || self.transcript_refused.lock().unwrap().contains(&s.session)
        {
            return Took::NotAll;
        }
        self.transcript_at
            .lock()
            .unwrap()
            .entry(s.session.clone())
            .or_insert((0, u64::MAX))
            .0 = now();
        let Some(path) = self.transcript_path(s) else {
            let at = claude_dir().join("projects");
            self.stopped_short(s, Stopped::NoFile, || {
                format!("its conversation isn't under {}", at.display())
            });
            return match last.then(|| {
                self.api
                    .transcript(&s.session, s.transcript_offset, &[], true)
            }) {
                Some(Ok(_)) => Took::All,
                Some(Err(Err(m))) if may_go_yet(&m) => Took::NotYet,
                _ => Took::NotAll,
            };
        };
        self.send_conversation(s, &path, last)
    }

    /// The pictures that what's sent in `piece` begins to name (githost#764), before it goes. One githost won't
    /// take never holds up the words. False where githost can't be reached: the words couldn't go either, so
    /// both wait for the next upload.
    fn send_pictures(
        &self,
        s: &Session,
        whole: &[u8],
        said: &Said,
        piece: std::ops::Range<usize>,
    ) -> bool {
        for (_, line) in said.pictured.iter().filter(|(at, _)| piece.contains(at)) {
            for p in crate::said::pictures_in(&whole[line.clone()]) {
                match self.api.picture(&s.session, &p) {
                    Ok(()) => {}
                    Err(None) => {
                        self.stopped_short(s, Stopped::NotTaken, || {
                            "a picture couldn't be sent: githost wasn't reached".into()
                        });
                        return false;
                    }
                    Err(Some(m)) => {
                        let first = self
                            .transcript_stopped
                            .lock()
                            .unwrap()
                            .insert((s.session.clone(), Stopped::NoPicture));
                        if first {
                            record(
                                &self.home,
                                json!({ "session": s.session, "warning": format!("a picture its agent looked at isn't kept: {m}") }),
                            );
                        }
                    }
                }
            }
        }
        true
    }

    /// The folders its subagents' files are in (subagents.rs).
    fn subagents_in(&self, s: &Session) -> Vec<PathBuf> {
        let projects = claude_dir().join("projects");
        let copied = self.with_state(|st| st.copied_from.clone());
        let mut folders = Vec::new();
        let mut id = Some(&s.native.session_id);
        // A copy's own, and what it copied (a few copies deep, at most).
        for _ in 0..8 {
            let Some(at) = id else { break };
            if let Some(p) = Self::conversation_file(&projects, at, &s.cwd()) {
                folders.push(p.with_extension("").join("subagents"));
            }
            id = copied.get(at);
        }
        folders
    }

    /// Whether all of the session's conversation so far may leave the machine, and what's said of its data rules
    /// now. Its subagents' goes only then, and by when it was written (`subagents::told`): Claude Code says
    /// nothing of their lines.
    fn no_rule_applies(
        &self,
        s: &Session,
        path: &Path,
        rules: Option<&Rules>,
        stopped: bool,
    ) -> bool {
        let Some(rules) = rules else {
            return true;
        };
        let file = file_of(path);
        let size = std::fs::metadata(path).map_or(u64::MAX, |m| m.len());
        // As a session stops, all of it was just looked at, whether or not githost could be reached.
        let looked =
            s.stood.is_none() && (stopped || s.transcript_file == file && sent_to(s) >= size);
        looked
            && s.transcript_kept.is_empty()
            && !self.rules_waits.lock().unwrap().contains_key(&s.session)
            && rules.now == RulesNow::Clear
    }

    /// What the session's subagents did, each when it's finished, and again if it was sent on since
    /// (githost#612). `stopped`: the session's process is gone, so one that wasn't finished was cut off, and goes
    /// as that. None of it holds up the session's own conversation.
    fn send_subagents(&self, s: &Session, stopped: bool) -> Took {
        if !self.cfg.transcripts
            || !s.transcripts
            || self.transcript_refused.lock().unwrap().contains(&s.session)
        {
            return Took::NotAll;
        }
        // As its record is now: sending the conversation may just have changed it.
        if let Some(s) = self.session(&s.session)
            && let Some(path) = self.transcript_path(&s)
        {
            let found = subagents::of(&self.subagents_in(&s), SystemTime::now());
            return self.send_these(&s, &path, found, stopped);
        }
        Took::NotAll
    }

    fn send_these(
        &self,
        s: &Session,
        path: &Path,
        found: Vec<subagents::Subagent>,
        stopped: bool,
    ) -> Took {
        let tried = self.subagents_wait.lock().unwrap().get(&s.session).copied();
        let waits = !stopped && tried.is_some_and(|at| at.elapsed() < SUBAGENTS_AGAIN);
        if waits {
            return Took::NotYet;
        }
        let rules = self.data_rules(s, file_of(path));
        if !self.no_rule_applies(s, path, rules.as_ref(), stopped) {
            return Took::NotAll;
        }
        let home = person_home();
        let sent = Sent::from(&home.to_string_lossy());
        let mut left = if stopped {
            usize::MAX
        } else {
            SUBAGENTS_AT_ONCE
        };
        for a in found {
            let key = (s.session.clone(), a.call.clone());
            let read = self.subagents_at_work.lock().unwrap().get(&key) == Some(&a.size);
            if s.subagents.get(&a.call) == Some(&a.size) || !stopped && (!a.finished || read) {
                continue;
            }
            if rules.as_ref().is_some_and(|r| r.may_yet_clear(a.written)) {
                continue;
            }
            if left == 0 {
                break;
            }
            left -= 1;
            let Ok(told) = subagents::told(&a.file, &sent, rules.as_ref()) else {
                continue;
            };
            // All of it stays: some was written while Claude Code didn't say no rule applied.
            let Some(told) = told else {
                self.subagents_at_work.lock().unwrap().insert(key, a.size);
                continue;
            };
            if !told.answered && !stopped {
                self.subagents_at_work.lock().unwrap().insert(key, a.size);
                continue;
            }
            match self
                .api
                .subagent(&s.session, &a.call, told.answered, &told.text)
            {
                Ok(()) => {}
                Err(None) => {
                    self.subagents_wait
                        .lock()
                        .unwrap()
                        .insert(s.session.clone(), Instant::now());
                    return Took::NotYet;
                }
                Err(Some(m)) => {
                    let first = self
                        .transcript_stopped
                        .lock()
                        .unwrap()
                        .insert((s.session.clone(), Stopped::NoSubagent));
                    if first {
                        record(
                            &self.home,
                            json!({ "session": s.session, "warning": format!("what a subagent did isn't kept: {m}") }),
                        );
                    }
                }
            }
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.subagents.insert(a.call, a.size);
                }
            });
        }
        Took::All
    }

    /// Some of the transcript didn't go, and why, recorded once for each cause: the next upload tries again.
    fn stopped_short(&self, s: &Session, why: Stopped, said: impl FnOnce() -> String) {
        let first = self
            .transcript_stopped
            .lock()
            .unwrap()
            .insert((s.session.clone(), why));
        if first {
            record(
                &self.home,
                json!({ "session": s.session, "warning": format!("some of the transcript wasn't sent: {}", said()) }),
            );
        }
    }

    /// What this session's plugin says of its data rules, for the conversation in `file`. None where they aren't
    /// asked about: it's a person's own account an agent works on, on their computer and in their codespace, and in
    /// githost's containers there's nowhere else the conversation is kept.
    fn data_rules(&self, s: &Session, file: &str) -> Option<Rules> {
        if !self.cfg.persons() {
            return None;
        }
        let said = std::fs::read(self.files_dir(s).join(DATA_RULES))
            .ok()
            .and_then(|b| serde_json::from_slice::<Rules>(&b).ok())
            .filter(|r| r.file == file);
        Some(said.unwrap_or_else(|| Rules::unsaid(file)))
    }

    /// What's new of the conversation in `path`, to githost (said.rs says what of it).
    fn send_conversation(&self, s: &Session, path: &Path, last: bool) -> Took {
        let s = match self.in_step(s, path) {
            Ok(s) => s,
            Err(took) => return took,
        };
        match std::fs::read(path) {
            Ok(whole) => self.send_lines(&s, path, &whole, last, false),
            Err(_) => Took::NotAll,
        }
    }

    /// `s` once githost's copy goes no further than its conversation did when githostd started, or why that isn't
    /// known yet. A machine that came back on an older save has less of the conversation than
    /// githost: its copy stays as it is, and goes on with a line that says so and what's written from here.
    /// Asked before anything newer is sent, so an answer lost on the way is never taken for it.
    fn in_step(&self, s: &Session, path: &Path) -> Result<Session, Took> {
        let Some(stood) = &s.stood else {
            return Ok(s.clone());
        };
        let old = path.with_file_name(format!("{}.jsonl", stood.file));
        if let Ok(mut whole) = std::fs::read(&old) {
            whole.truncate(stood.len as usize);
            let took = self.send_lines(s, &old, &whole, false, true);
            if took != Took::All {
                return Err(took);
            }
        }
        self.with_state(|st| {
            let x = st.sessions.get_mut(&s.session)?;
            x.stood = None;
            Some(x.clone())
        })
        .ok_or(Took::NotAll)
    }

    /// Before `said` goes, what it says stayed here in `file`, so the next try says the same whatever its answer.
    /// With the last such line before `from`, which githost has, as nothing after it is told twice.
    fn keep_kept(&self, s: &Session, file: &str, said: &Said, from: usize) {
        // As it's recorded now: a first reading of what's sent may have put its own there already.
        let was = self
            .session(&s.session)
            .map_or_else(Vec::new, |x| x.transcript_kept);
        let before = was.iter().rfind(|k| k.at < from && k.file == file);
        let kept: Vec<Kept> = before.into_iter().chain(&said.kept).cloned().collect();
        if kept != was {
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.transcript_kept = kept;
                }
            });
        }
    }

    /// `whole`, what's read of the conversation in `path`, from where githost's copy ends. `standing`: it's what
    /// githostd found as it started (`in_step`), and whether githost has all of it, and nothing past it that
    /// isn't accounted for, is answered.
    fn send_lines(
        &self,
        s: &Session,
        path: &Path,
        whole: &[u8],
        last: bool,
        standing: bool,
    ) -> Took {
        let file = path
            .file_stem()
            .and_then(|x| x.to_str())
            .unwrap_or_default()
            .to_string();
        // What's new in the file begins here, after what githost has.
        let mut from = sent_to(s);
        // Claude Code went on in a copy, which writes the whole conversation again under its own id:
        // githost has the copied part already, so what's new begins after it.
        if !s.transcript_file.is_empty() && s.transcript_file != file {
            let copied = path
                .parent()
                .map(|d| d.join(format!("{}.jsonl", s.transcript_file)))
                .and_then(|p| std::fs::read(p).ok())
                .unwrap_or_default();
            from = after_copied(whole, &copied);
        }
        // The record says more was sent than this holds: it was kept, and the conversation went back.
        let short = standing && from > whole.len() as u64;
        // As 0.2.0 and before sent it, a count of the file's bytes, or no record of what was sent at all.
        let counts_file = s.transcript_offset == 0 || s.transcript_offset != s.transcript_at_base;
        let home = person_home();
        let home = home.to_string_lossy();
        let mut from = (from as usize).min(whole.len());
        // A session's conversation goes as far as no data rule covers it.
        let rules = self.data_rules(s, &file);
        let waited = self
            .rules_waits
            .lock()
            .unwrap()
            .get(&s.session)
            .and_then(|(at, since)| (since.elapsed() >= RULES_WAIT).then_some(*at));
        let under = rules.as_ref().map(|rules| Under {
            rules,
            waited,
            kept: &s.transcript_kept,
        });
        let mut said = Said::of(whole, from, last, &home, under);
        self.keep_kept(s, &file, &said, from);
        // Where the machine went back is said before what came after it. Behind its own record it went back
        // again, and only that is said, unless githost has this already.
        let note = s.transcript_note.as_deref().filter(|_| !short);
        if let Some(note) = note {
            said.begin_with(note);
        }
        let mut in_step = false;
        let mut went_back = None;
        let mut had = s.transcript_offset;
        let mut off = 0;
        let mut resent = 0;
        // githost has its last piece, or couldn't take one now.
        let (mut closed, mut not_yet) = (false, false);
        // Where this upload stops for now, so a backlog of pictures never holds up the loop it's in: the next
        // one goes on from there. A last one has no next.
        let stop = said
            .pictured
            .get(PICTURES_AT_ONCE)
            .filter(|_| !last)
            .map_or(said.text.len(), |(at, _)| *at);
        // Bounded: any two pieces in a row hold more than MAX_PIECE, since the second begins with the line the
        // first had no room for. Plus a few offset corrections from githost, and three pieces sent again with
        // the try that gives up on one.
        for _ in 0..2 * (said.text.len() / MAX_PIECE) + 8 {
            let end = piece_end(&said.text, off, last).min(stop.max(off));
            let fin = last && end == said.text.len();
            // With nothing to send, githost is still asked whether its copy ends here.
            if end == off && !fin && (in_step || !standing) {
                break;
            }
            if !self.send_pictures(s, whole, &said, off..end) {
                not_yet = true;
                break;
            }
            match self
                .api
                .transcript(&s.session, had + off as u64, &said.text[off..end], fin)
            {
                Ok(w) if fin => {
                    self.heard_watched(w);
                    closed = true;
                    off = end;
                    break;
                }
                Ok(w) => {
                    self.heard_watched(w);
                    in_step = true;
                    off = end
                }
                // githost has more than this record says: an answer that was lost, or a record that was.
                Err(Ok(have)) if have >= had && have - had != off as u64 => {
                    let more = (have - had) as usize;
                    if said.ends_at(more, MAX_PIECE) {
                        in_step = true;
                        off = more;
                    } else if counts_file
                        && whole[from..]
                            .get(..more)
                            .is_some_and(|w| w.ends_with(b"\n"))
                    {
                        // It was sent by 0.2.0 or before, as the file was: so many bytes of that.
                        from += more;
                        said = Said::of(whole, from, last, &home, under);
                        self.keep_kept(s, &file, &said, from);
                        had = have;
                        off = 0;
                    } else if standing {
                        // More than the whole of it, or an end that no line here has: said before the machine
                        // went back to when this was all.
                        went_back = Some(have);
                        break;
                    } else {
                        self.stopped_short(s, Stopped::NoPlace, || {
                            format!("githost has {have} bytes, and no line here ends there (sent, as recorded: {had})")
                        });
                        break;
                    }
                }
                // Scrambled on the way, and none of it kept: most likely whole the next time. Past
                // these tries the offset stays here, and the next upload begins with it.
                Err(Err(m)) if m.contains("the body arrived changed") => {
                    if resent == 3 {
                        record(
                            &self.home,
                            json!({ "session": s.session, "warning": format!("a piece of the transcript kept arriving changed: {m}") }),
                        );
                        not_yet = true;
                        break;
                    }
                    resent += 1;
                }
                Err(Err(m)) if m.contains("answered 413") => {
                    // Over githost's caps: it takes no more of this transcript. Say so once.
                    self.transcript_refused
                        .lock()
                        .unwrap()
                        .insert(s.session.clone());
                    record(
                        &self.home,
                        json!({ "session": s.session, "warning": format!("githost took no more of the transcript: {m}") }),
                    );
                    break;
                }
                Err(Ok(have)) => {
                    self.stopped_short(s, Stopped::NoPlace, || {
                        format!("githost has {have} bytes, and {had} were sent, as recorded")
                    });
                    break;
                }
                Err(Err(m)) => {
                    not_yet = may_go_yet(&m);
                    self.stopped_short(s, Stopped::NotTaken, || m);
                    break;
                }
            }
        }
        {
            let mut waits = self.rules_waits.lock().unwrap();
            match said.waits {
                Some(at) if waits.get(&s.session).is_some_and(|w| w.0 == at) => {}
                Some(at) => {
                    waits.insert(s.session.clone(), (at, Instant::now()));
                }
                None => {
                    waits.remove(&s.session);
                }
            }
        }
        if short && in_step {
            went_back = Some(had);
        } else if short && went_back.is_none() {
            // Not answered: the record stays as it is, since it's what says so.
            return if not_yet { Took::NotYet } else { Took::NotAll };
        }
        // Between lines: a piece of a longer one is found again by what githost says it has.
        let (read, sent) = said.place(if went_back.is_some() {
            said.text.len()
        } else {
            off
        });
        if let Some(have) = went_back {
            record(
                &self.home,
                json!({ "session": s.session, "went_back": { "sent": had + sent as u64, "githost_has": have } }),
            );
        }
        self.with_state(|st| {
            if let Some(x) = st.sessions.get_mut(&s.session) {
                x.transcript_offset = went_back.unwrap_or(had + sent as u64);
                if went_back.is_some() {
                    x.transcript_note = Some(went_back_line(whole));
                    // What's written where they were is something else.
                    x.transcript_kept.clear();
                } else if note.is_some_and(|n| sent >= n.len()) {
                    x.transcript_note = None;
                }
                x.transcript_base = (from + read) as u64;
                x.transcript_at_base = x.transcript_offset;
                x.transcript_file = file;
            }
        });
        if closed || !last && (in_step && off == said.text.len() || went_back.is_some()) {
            Took::All
        } else if not_yet || went_back.is_some() {
            Took::NotYet
        } else {
            Took::NotAll
        }
    }

    /// At start, before Claude Code goes on with any of them, what each conversation is: compared with
    /// githost's copy the next time it's sent (`in_step`). One githostd noted before and hasn't compared
    /// stays as it was noted, since what came after that was written here.
    fn note_stood(&self) {
        for s in self.sessions() {
            let Some(path) = self.transcript_path(&s) else {
                continue;
            };
            let (Some(file), Ok(len)) = (
                path.file_stem().and_then(|x| x.to_str()).map(String::from),
                std::fs::metadata(&path).map(|m| m.len()),
            ) else {
                continue;
            };
            let noted = s.stood.as_ref().is_some_and(|x| {
                std::fs::metadata(path.with_file_name(format!("{}.jsonl", x.file)))
                    .is_ok_and(|m| m.len() >= x.len)
            });
            if !noted {
                self.with_state(|st| {
                    if let Some(x) = st.sessions.get_mut(&s.session) {
                        x.stood = Some(Stood { file, len });
                    }
                });
            }
        }
    }

    // ---- the loop ----

    /// githost is the source of truth for which sessions this runner holds. A session it has
    /// running or asleep that the runner's own record lacks (state.json lost, or a new machine
    /// with the same folders) is taken back when it can be resumed here: its folder exists and its
    /// conversation is still on disk. Otherwise the next report says it ended, and why: nothing
    /// here could resume it (githost ends a session only when told).
    ///
    /// Answers how long githost took to say them, in milliseconds. Claude Code is asked what it has only when one of
    /// them is news: its first run on a machine takes seconds (`read_claude_early`).
    pub fn adopt(&self) -> u64 {
        let from = Instant::now();
        let view = self.api.view();
        let asked = from.elapsed().as_millis() as u64;
        let known = match view {
            Ok(k) => k,
            Err(e) => {
                record(
                    &self.home,
                    json!({ "warning": format!("reading githost's sessions: {e}") }),
                );
                return asked;
            }
        };
        let held: Vec<String> = self.sessions().into_iter().map(|s| s.session).collect();
        let news: Vec<_> = known
            .into_iter()
            .filter(|k| (k.state == "running" || k.state == "asleep") && !held.contains(&k.session))
            .collect();
        if news.is_empty() {
            return asked;
        }
        let rows = self.claude.list(&self.base_env()).unwrap_or_default();
        for k in news {
            let Some(native) = k.native_id.clone() else {
                self.unresumable(
                    &k.session,
                    &k.agent,
                    "lost: githost has no native session id for it",
                );
                continue;
            };
            let Ok(workdir) = folder_for(&self.root(), &k.agent)
                .and_then(|p| p.real().map_err(|e| e.to_string()))
            else {
                self.unresumable(
                    &k.session,
                    &k.agent,
                    "lost: its folder isn't on this runner",
                );
                continue;
            };
            let row = rows
                .iter()
                .find(|r| r.session_id.as_deref() == Some(native.as_str()));
            let s = Session {
                session: k.session.clone(),
                agent: Agent {
                    login: k.agent.clone(),
                    ..Agent::default()
                },
                native: Native {
                    id: row.and_then(|r| r.id.clone()).unwrap_or_default(),
                    session_id: native,
                },
                nonce: crate::util::hex(&crate::util::rand_bytes::<24>()),
                apart: true,
                workdir,
                state: if row.map(|r| r.alive()).unwrap_or(false) {
                    "running".into()
                } else {
                    "asleep".into()
                },
                cut: false,
                went_back: false,
                crashed: false,
                asking: None,
                failed_turn: None,
                apps: Vec::new(),
                apps_stopped: Vec::new(),
                commands_stopped: Vec::new(),
                stopped_here: false,
                swept: false,
                owed: Vec::new(),
                launched_size: 0,
                secrets_left: Vec::new(),
                turned: false,
                unheard: None,
                started: now(),
                launched_at: None,
                woken: 0,
                transcript_offset: 0,
                transcripts: true,
                transcript_base: 0,
                transcript_at_base: 0,
                transcript_file: String::new(),
                stood: None,
                transcript_kept: Vec::new(),
                transcript_note: None,
                subagents: BTreeMap::new(),
                files_of: None,
                plugin: false,
                missed: 0,
                kit: crate::kit::Kit::default(),
                idle_timeout_minutes: None,
                turn_from: 0,
                remote_control_url: None,
                remote_control_link: None,
                ran: None,
                begins_in: None,
                not_in_clone: None,
                rules: None,
                newest: None,
                getting: false,
                just_cloned: false,
            };
            if row.is_none() && self.transcript_path(&s).is_none() {
                self.unresumable(
                    &k.session,
                    &k.agent,
                    "lost: its conversation isn't on this runner",
                );
                continue;
            }
            record(
                &self.home,
                json!({ "session": k.session, "agent": k.agent, "adopted": s.state }),
            );
            self.with_state(|st| {
                st.ended.remove(&k.agent);
                st.sessions.insert(k.session.clone(), s);
            });
        }
        asked
    }

    /// At start, the sessions githostd had running whose process is gone: the machine stopped under
    /// them (a person's computer shut down, githostd and Claude Code with it). One in the middle of
    /// its turn is marked cut, so githost hears `machine-stopped` as the tick puts it to sleep, wakes
    /// it, and the wake tells it to check its work before it carries on. One at rest is only asleep,
    /// as the tick finds it, and isn't woken. A container's were laid down before this (`lay_down`),
    /// with none running, and its stop reaches githost from outside it.
    fn note_cut_off(&self) {
        let running: Vec<Session> = self
            .sessions()
            .into_iter()
            // One githostd stopped itself was being ended, and still is: the job comes again.
            .filter(|s| s.state == "running" && !s.cut && !s.stopped_here)
            .collect();
        if running.is_empty() {
            return;
        }
        let Ok(rows) = self.claude.list(&self.base_env()) else {
            return;
        };
        for s in running {
            let alive = rows.iter().any(|r| {
                (r.session_id.as_deref() == Some(&s.native.session_id)
                    || (!s.native.id.is_empty() && r.id.as_deref() == Some(&s.native.id)))
                    && r.alive()
            });
            if alive
                || !self
                    .transcript_path(&s)
                    .is_some_and(|p| crate::harness::mid_turn(&p))
            {
                continue;
            }
            record(
                &self.home,
                json!({ "session": s.session, "agent": s.agent.login, "cut": Cause::MachineStopped.name() }),
            );
            self.with_state(|st| {
                if let Some(x) = st.sessions.get_mut(&s.session) {
                    x.cut = true;
                }
            });
        }
    }

    /// A session this runner can't bring back: its conversation or its folder is gone from this
    /// machine. Reported ended, `machine-lost`.
    fn unresumable(&self, session: &str, agent: &str, why: &str) {
        record(
            &self.home,
            json!({ "session": session, "agent": agent, "unresumable": why }),
        );
        let mut v = json!({ "session": session, "agent": agent, "state": "ended", "why": why });
        Report::ended(Cause::MachineLost, why.to_string()).put(&mut v);
        self.unresumable.lock().unwrap().push(v);
    }

    /// githost refused this computer's credential: it was removed there, and githost has ended its
    /// sessions. Each is stopped here too, with what it left running, and its folder left as it is,
    /// as `leave --without-saving` does. Nothing is pushed: the agents' tokens no longer work.
    fn stop_removed(&self) {
        let env = self.base_env();
        let mut stopped = Vec::new();
        for s in self.sessions() {
            let r = self.stop_here(&s, &env);
            sweep::sweep(&s.nonce, &s.workdir, &[], Duration::from_secs(5));
            if self.gone(&s, &r, &env).is_ok() {
                self.with_state(|st| st.sessions.remove(&s.session));
            }
            stopped.push(s.agent.login.clone());
        }
        crate::warn!(
            "githost-runner: this computer was removed from githost, so it stopped{}. The agents' \
             folders are still under {}. To add it again, make a new code with Add a \
             computer in Settings; to take githost-runner off, run {}.",
            if stopped.is_empty() {
                String::new()
            } else {
                format!(" {}", stopped.join(", "))
            },
            self.root().display(),
            crate::config::command(&self.home, "leave")
        );
        record(&self.home, json!({ "removed": true, "stopped": stopped }));
    }

    /// Whether githost said this computer was removed there, which `stop_removed` tells its person.
    pub fn was_removed(&self) -> bool {
        self.removed.load(Ordering::Relaxed)
    }

    /// `githostd leave`'s first half: end every session this computer holds, and tell githost.
    ///
    /// With `save`, each is ended as a stop ends it (`end`): Claude Code's session stopped, what it
    /// left running stopped, its unpushed work pushed to `ended/<agent>/<time>`, its transcript
    /// closed. One that can't be ended, or whose work isn't all pushed, is named in `unsaved` with
    /// where its work is, and the caller keeps the computer on githost. Without `save`, each is only
    /// stopped, with what it left running, and its folder left as it is.
    ///
    /// githost hears it in one report: each session ended here, and each githost lists for this
    /// computer that isn't here, is `ended`, saying the computer left. Only a session reported ended
    /// ends there (docs/api/runners.md, the report).
    pub fn leave(&self, save: bool) -> Leaving {
        let mut ended = Vec::new();
        let mut unsaved = Vec::new();
        let mut told = Vec::new();
        let env = self.base_env();
        // One wait for all of them: whatever githost can't take, it's the same outage.
        let until = Instant::now() + LAST_WORDS_WAIT;
        for s in self.sessions() {
            let login = &s.agent.login;
            let folder = s.workdir.display();
            if !save {
                let stopped = self.stop_here(&s, &env);
                let swept = sweep::sweep(&s.nonce, &s.workdir, &[], Duration::from_secs(5));
                if let Err(e) = self.gone(&s, &stopped, &env) {
                    unsaved.push(format!(
                        "{login}'s session couldn't be stopped ({e}); its folder is {folder}"
                    ));
                    continue;
                }
                self.with_state(|st| st.sessions.remove(&s.session));
                told.push((s.session.clone(), login.clone()));
                ended.push((
                    login.clone(),
                    json!({ "ok": true, "swept": swept, "folder": s.workdir }),
                ));
                continue;
            }
            let v = self
                .end_until(
                    &s.session,
                    Cause::Stopped,
                    LEFT_WHY,
                    Waits::Here(Some(until)),
                )
                .unwrap_or_else(|e| json!({ "ok": false, "error": e }));
            if v["ok"] != json!(true) {
                let why = v["error"]
                    .as_str()
                    .unwrap_or("its work couldn't all be put back in time to save it");
                unsaved.push(format!(
                    "{login}'s session wasn't ended ({why}); its work is in {folder}"
                ));
                continue;
            }
            told.push((s.session.clone(), login.clone()));
            for k in v["kept"].as_array().into_iter().flatten() {
                let result = k["result"].as_str().unwrap_or("failed");
                if result != "kept" && result != "nothing" {
                    let notes: Vec<&str> = k["notes"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|n| n.as_str())
                        .collect();
                    unsaved.push(format!(
                        "{login}: {} in {folder} isn't saved to githost ({result}{}{})",
                        k["repo"].as_str().unwrap_or("."),
                        if notes.is_empty() { "" } else { ": " },
                        notes.join("; ")
                    ));
                }
            }
            ended.push((login.clone(), v));
        }
        let mut only_here = Vec::new();
        if save {
            for (login, v) in &ended {
                for k in v["kept"].as_array().into_iter().flatten() {
                    let notes = k["notes"].as_array().into_iter().flatten();
                    for n in notes.filter_map(|n| n.as_str()) {
                        if ended::says_left_out(n) {
                            let repo = k["repo"].as_str().unwrap_or(".");
                            only_here.push(format!("{login}: in {repo}, {n}"));
                        }
                    }
                }
            }
            // Agents that ended before this too: their folders are here as well.
            let folders: Vec<(String, PathBuf, bool)> = self.with_state(|st| {
                st.ended
                    .iter()
                    .map(|(login, f)| (login.clone(), f.workdir.clone(), f.kept))
                    .collect()
            });
            for (login, folder, kept) in folders.iter().filter(|(_, f, _)| f.is_dir()) {
                // Its last end said so where nobody may have looked: a retire's answer, or a `leave` that
                // stopped for it and is run again.
                if let Some(work) = ended::not_taken(folder, *kept) {
                    only_here.push(format!(
                        "{login}, in {}: {work}",
                        crate::trust::shown(folder)
                    ));
                }
                let until = Instant::now() + ended::Reach::FAR.time;
                let loose = ended::loose(folder, until);
                if !loose.none() {
                    only_here.push(format!(
                        "{login}, in {}: {}",
                        crate::trust::shown(folder),
                        loose.said()
                    ));
                }
            }
        }
        // What githost lists here that this computer doesn't hold (a start it never took, a session
        // a lost state file forgot) ends too: once the computer is off, nothing would end it.
        let held: std::collections::HashSet<String> =
            self.sessions().into_iter().map(|s| s.session).collect();
        let listed = self.api.view().unwrap_or_default();
        let ended_here: std::collections::HashSet<String> =
            told.iter().map(|(s, _)| s.clone()).collect();
        told.extend(
            listed
                .into_iter()
                .filter(|k| !held.contains(&k.session) && !ended_here.contains(&k.session))
                .map(|k| (k.session, k.agent)),
        );
        let entries = told.into_iter().map(|(session, agent)| {
            let mut e =
                json!({ "session": session, "agent": agent, "state": "ended", "why": LEFT_WHY });
            Report::ended(Cause::Stopped, LEFT_WHY.to_string()).put(&mut e);
            e
        });
        let mut owed = self.unresumable.lock().unwrap();
        owed.extend(entries);
        // With no session to tell of, there's nothing for githost to hear before the computer goes.
        let any = !owed.is_empty();
        drop(owed);
        let told = if any { self.report() } else { Ok(()) };
        Leaving {
            ended,
            unsaved,
            only_here,
            told,
        }
    }

    pub fn run(self: &Arc<Self>) -> Res<()> {
        let from = Instant::now();
        let reach = Reach::of(std::env::var("GITHOSTD_CHANNEL").ok().as_deref())?;
        std::fs::create_dir_all(self.root()).map_err(|e| e.to_string())?;
        self.bind_helper()?;
        // Nothing is being cloned yet: what's there was being made when githostd was last killed.
        let _ = std::fs::remove_dir_all(self.home.join("clones"));
        self.open_web_door();
        self.open_machine_door();
        #[cfg(unix)]
        if self.cfg.codespace() {
            crate::standing_by::serve(self, &self.home)
                .map_err(|e| format!("listening for githost-runner here: {e}"))?;
            // The terminal is open meanwhile: a setup may take many minutes.
            let r = self.clone();
            std::thread::spawn(move || {
                // Before agents may start: one at work would have its Claude Code moved from under it.
                if r.own.is_some()
                    && let Err(why) = crate::claude_code::make_theirs()
                {
                    let w = format!("Claude Code here can't update itself: {why}");
                    record(&r.home, json!({ "warning": w }));
                }
                r.open_codespace();
            });
        }
        // An agent's own machine has just come up, with nothing of its Claude Code running (`settle_in`).
        let fresh = self.cfg.agents_machine().is_some();
        if fresh {
            self.read_claude_early();
        }
        let asked = self.adopt();
        self.note_cut_off();
        self.note_stood();
        record(
            &self.home,
            json!({
                "started": self.cfg.host(), "capacity": self.cfg.capacity, "sessions": self.sessions().len(),
                "ms": from.elapsed().as_millis() as u64, "asked_ms": asked,
            }),
        );
        let root = self.root().real().unwrap_or_else(|_| self.root());
        if !crate::trust::trusted(&crate::trust::state_file(), &root) {
            let w = self.trust_is_wanting();
            if self.on_own_computer() {
                crate::warn!("githost-runner: {w}");
                crate::warn!("githost-runner says \"Standing by\" once agents can start.");
            }
        }
        self.workflows.prepare();
        // Restored and listening: what reaches it now is answered.
        self.machine_is("Available");
        // Said before anyone starts an agent here, not only when one can't.
        if let Some(w) = self.claude_stands_in_the_way() {
            crate::warn!("githost-runner: {w}");
            if self.on_own_computer() {
                crate::warn!(
                    "githost-runner keeps looking for Claude Code, and says \"Standing by\" once agents can start."
                );
            }
            self.claude_is_wanting(&w);
        }
        self.look_round(!fresh);
        let me = self.clone();
        let ticker = std::thread::spawn(move || {
            while !me.stopping.load(Ordering::Relaxed) {
                for tenth in 1..=me.cfg.tick_secs * 10 {
                    if me.stopping.load(Ordering::Relaxed) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                    if tenth % 10 == 0 && me.turn_just_ended() {
                        break;
                    }
                }
                me.tick();
            }
        });
        let saver = self.cfg.container.as_ref().map(|c| {
            let (me, every) = (self.clone(), c.save_secs);
            std::thread::spawn(move || {
                while !me.stopping.load(Ordering::Relaxed) {
                    for _ in 0..every * 10 {
                        if me.stopping.load(Ordering::Relaxed) {
                            return;
                        }
                        if me.save_now.load(Ordering::Relaxed) {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    // Before the save, so a turn that ends during it is saved by the next.
                    me.save_now.store(false, Ordering::Relaxed);
                    me.save();
                }
            })
        });
        if self.cfg.container.is_some() {
            println!(
                "githost-runner ready: {} (capacity {})",
                self.cfg.host(),
                self.cfg.capacity
            );
        }
        self.workflows.announce(&self.api);
        let mut backoff = 1;
        let mut put_by: Option<Job> = None;
        let mut jobs: Vec<std::thread::JoinHandle<()>> = Vec::new();
        // The jobs this githostd has, by id: the socket hands again what's held when it connects anew.
        // One whose answer is still owed from before a restart was done, so it's here before the
        // socket opens: githost hands it again as soon as that does.
        let taken = Arc::new(Mutex::new(TakenJobs::answered(
            self.state
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .owed
                .keys(),
        )));
        // When answers put off are next given, how long after that, and whether githost wasn't reached.
        let (mut owed_at, mut owed_wait, mut unheard) = (Instant::now(), 1, false);
        // A computer's jobs come down its socket (socket.rs); a container takes over HTTP.
        let channel = match reach {
            _ if self.cfg.container.is_some() => None,
            Reach::Off => None,
            Reach::Host => Some(self.api.channel(None)),
            Reach::At(url) => Some(self.api.channel(Some(url))),
        };
        // A few seconds for the socket to come up, so a computer that has one never polls at all.
        if let Some(ch) = &channel {
            let until = Instant::now() + Duration::from_secs(5);
            while !ch.connected()
                && Instant::now() < until
                && !self.stopping.load(Ordering::Relaxed)
            {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let mut connects = channel.as_ref().map_or(0, |ch| ch.connects());
        let mut out = OutOfReach::default();
        let _ = self.way.asked.set(Instant::now());
        let mut asks_at = Instant::now() + first_ask();
        while !self.stopping.load(Ordering::Relaxed) {
            // After the few seconds the socket is given above: a githost that took the report but
            // whose socket doesn't open still has this computer, and polls for its jobs.
            self.say_if_heard();
            if let Some(ch) = &channel {
                for p in
                    std::mem::take(&mut *ch.problems.lock().unwrap_or_else(PoisonError::into_inner))
                {
                    if credential_refused(&p) {
                        self.removed.store(true, Ordering::Relaxed);
                    }
                    record(&self.home, json!({ "warning": p }));
                }
                // Back after a drop: githost may have called this computer lost and its sessions
                // asleep, and only a report says what runs here.
                let seen = ch.connects();
                let back = seen != connects && connects > 0;
                if seen != connects {
                    connects = seen;
                    owed_at = Instant::now();
                }
                if ch.report_asked() || back {
                    let me = self.clone();
                    // Waited for with the jobs, so none goes out after the socket closes.
                    jobs.push(std::thread::spawn(move || {
                        let _ = me.report();
                    }));
                }
            }
            if channel.as_ref().is_some_and(|ch| ch.update_asked()) {
                let me = self.clone();
                // Not one of the jobs: a stop doesn't wait for a download, and until its last step nothing has changed.
                std::thread::spawn(move || me.update());
            }
            if self.cfg.container.is_none() && Instant::now() >= asks_at {
                asks_at = Instant::now() + ASK_EVERY;
                let me = self.clone();
                std::thread::spawn(move || me.keep_up());
            }
            jobs.retain(|j| !j.is_finished());
            // Upgraded where it was run from: it goes between jobs, its sessions running on, and the
            // new version adopts them as any restart does. A workflow job has no such way to go on,
            // so it's waited for.
            if jobs.is_empty()
                && !self.owes_answers()
                && !self.workflows.busy()
                && self.switch_to().is_some()
            {
                break;
            }
            // Taken off githost: its sessions there are over, so nothing here goes on in their name.
            if self.removed.load(Ordering::Relaxed) && self.cfg.container.is_none() {
                break;
            }
            // The owner's login given back here, and nothing running: the container goes, so a
            // session under Remote Control starts again in one the store gives it to.
            if self.cfg.agents_machine().is_some()
                && self
                    .login
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .spent
                && self.running() == 0
                && !self.owes_word()
                && !self.owes_answers()
                && jobs.is_empty()
            {
                break;
            }
            if jobs.len() >= MAX_JOBS {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            // What's owed goes before any more work, as soon as a socket comes back and after a
            // restart too. Put off (githost is up, and can't take one now), it's tried again later
            // while the rest goes on.
            if owed_at <= Instant::now() && self.owes_answers() {
                match self.give_owed() {
                    Given::Settled => owed_wait = 1,
                    Given::Later => {
                        owed_at = Instant::now() + Duration::from_secs(owed_wait);
                        owed_wait = (owed_wait * 2).min(30);
                    }
                    Given::Unheard => unheard = true,
                }
            }
            // An agent started now would find nobody signed in. githost keeps the job meanwhile.
            if self.signing_in() {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            // Going to sleep: nothing more is taken. What was already on its way is kept for when it rises, or,
            // with this container gone, offered again by githost to the next.
            if !self.choice_known() {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            if self.stopped_elsewhere.swap(false, Ordering::SeqCst) {
                let me = self.clone();
                std::thread::spawn(move || {
                    if let Err(e) = me.all_asleep() {
                        record(&me.home, json!({ "warning": format!("stopping: {e}") }));
                    }
                    let _ = me.report();
                });
            }
            // Resting, or kept: a codespace woken to keep its work takes nothing after the keep.
            if self.resting.load(Ordering::SeqCst) || self.keeping.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            // Taken while it isn't standing by too: what ends an agent here still comes, and so does a press.
            let take = |wait| {
                let asked = Instant::now();
                self.api.take(wait).map(|t| {
                    self.room.lock().unwrap().hear(t.wants_room, asked);
                    if t.standing_by.is_some() {
                        self.hear_choice(t.standing_by, None);
                    }
                    t.job
                })
            };
            let next = if let Some(job) = put_by.take() {
                Ok(Some(job))
            } else if std::mem::take(&mut unheard) {
                Err("githost hasn't heard an answer yet".into())
            } else {
                match &channel {
                    Some(ch) if ch.connected() => Ok(ch.next(Duration::from_secs(1))),
                    // What came down it before it dropped; else, until it connects, a short take, so
                    // a socket that comes up soon is used.
                    Some(ch) => match ch.next(Duration::ZERO) {
                        Some(job) => Ok(Some(job)),
                        None => take(5),
                    },
                    None => take(25),
                }
            };
            if next.is_ok() {
                self.reached_at.store(now(), Ordering::Relaxed);
            }
            // Until it's first heard, main.rs says it's still connecting.
            if self.on_own_computer()
                && self.heard.load(Ordering::SeqCst)
                && let Some(line) = out.now(next.is_ok(), Instant::now())
            {
                self.tell_person(&line.replace("{site}", self.site()));
            }
            match next {
                Ok(Some(job)) => {
                    backoff = 1;
                    // Counted before it's asked, so whoever stops work being taken sees this job, or this
                    // sees them.
                    let at_work = AtWork::new(self);
                    if job.kind == "keep" && self.cfg.codespace() {
                        self.keeping.store(true, Ordering::SeqCst);
                    } else if self.resting.load(Ordering::SeqCst)
                        || self.keeping.load(Ordering::SeqCst)
                    {
                        put_by = Some(job);
                        continue;
                    }
                    // Sent before githost heard it was stopped: it's held there, and offered again after.
                    if !self.takes(&job) {
                        continue;
                    }
                    let Some(held) = TakenJob::take(&taken, &job.id) else {
                        continue;
                    };
                    // Each job on its own thread, so one agent's slow step (a clone, claude's
                    // start, keeping its work) never holds up another's start, stop or retire.
                    let me = self.clone();
                    jobs.push(std::thread::spawn(move || {
                        let _at_work = at_work;
                        let mut held = held;
                        if me.needs_new_container(&job) {
                            record(&me.home, json!({ "job": job.id, "unanswered": SPENT }));
                            return;
                        }
                        // A closed codespace's work: answered with what was kept, and nothing more is done.
                        if job.kind == "keep" {
                            me.keep_codespace(&job);
                            held.answered = true;
                            return;
                        }
                        if job.kind == "workflow" {
                            // Waiting to switch to the version installed: one taken now would hold
                            // that up for as long as it runs. Unanswered, it comes again to the new
                            // version as the socket opens.
                            if me.switch_to().is_some() {
                                return;
                            }
                            held.answered = me.workflow(&job);
                            return;
                        }
                        // A visit: answered at once, with nothing to save.
                        if job.kind == "open" {
                            let v = me.answer(&job);
                            me.give_answer(&job.id, &v);
                            held.answered = true;
                            return;
                        }
                        let mut v = me.answer(&job);
                        if !v["unanswered"].is_null() {
                            return;
                        }
                        if v["ok"] == true
                            && job.agent.remote_control
                            && matches!(job.kind.as_str(), "start" | "resume" | "wake" | "fresh")
                            && let Some(u) = job
                                .session
                                .as_deref()
                                .and_then(|s| me.note_remote_link(s, REMOTE_URL_WAIT))
                        {
                            v["remote_control_url"] = json!(u);
                        }
                        let first = me.saves_before_answering(&job);
                        if first {
                            me.owe(&job.id, &v);
                            // Bounded: an answer that waits on a save never ending (a full disk, a
                            // save of gigabytes under way) isn't heard, and the job comes again.
                            let saved = me.save_within(Some(SAVE_BEFORE_ANSWER));
                            // Why, said with the answer itself: githost tells the agent's person when
                            // work left in its folder wasn't saved with it.
                            let failed = match saved {
                                Some(Ok(())) => None,
                                None => Some(
                                    "a save already under way didn't finish in time".to_string(),
                                ),
                                Some(Err(w)) => Some(w),
                            };
                            if let Some(w) = failed
                                && me.memory.is_some()
                                && v.is_object()
                            {
                                v["saved"] = json!(false);
                                v["save_failed"] = json!(w);
                            }
                        }
                        me.give_answer(&job.id, &v);
                        held.answered = true;
                        if !first {
                            me.save();
                        }
                        // The session runs; its clones are made now (a start never waits on one).
                        me.finish_behind(&job);
                    }));
                }
                Ok(None) => {
                    backoff = 1;
                    // Nothing to do, and nothing came while it waited: the container can go.
                    // Not a codespace's: githost saves its disk, which takes a container still up, and then
                    // stops it (`rest`).
                    if self.cfg.agents_machine().is_some()
                        && self.running() == 0
                        && !self.owes_word()
                        && !self.owes_answers()
                        && !self.visiting()
                        && jobs.iter().all(|j| j.is_finished())
                    {
                        break;
                    }
                }
                Err(e) => {
                    record(&self.home, json!({ "warning": format!("take: {e}") }));
                    for _ in 0..backoff * 10 {
                        // A socket that came back says githost can be reached again.
                        if self.stopping.load(Ordering::Relaxed)
                            || channel.as_ref().is_some_and(|ch| ch.connects() != connects)
                        {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    backoff = (backoff * 2).min(60);
                }
            }
        }
        let idle = !self.stopping.swap(true, Ordering::Relaxed);
        if idle && self.cfg.container.is_some() {
            // Going for idleness (its idle timeout passed with nothing running): said once, and
            // githost sees Shutdown when the container's stop reaches it.
            self.machine_is("ShuttingDown");
            let _ = self.report();
        }
        for j in jobs {
            let _ = j.join();
        }
        // Stopped by a signal or removed, not upgraded: a workflow job can't be waited for, since a
        // service manager kills githostd within seconds of asking it to stop.
        self.workflows.stop(WORKFLOWS_STOP);
        let removed = self.removed.load(Ordering::Relaxed) && self.cfg.container.is_none();
        if removed {
            self.stop_removed();
        } else if !idle && self.cfg.agents_machine().is_none() && self.switch_to().is_none() {
            self.put_to_sleep();
        }
        let _ = ticker.join();
        // Closed with `shutdown` only once githost has heard each agent is asleep and the last look
        // round has reported: a call after the close would count as the computer being there again
        // (runner.ts isOnline).
        if let Some(ch) = &channel {
            ch.close();
        }
        if let Some(saver) = saver {
            let _ = saver.join();
        }
        // Given back before the save, so the next container isn't refused it; but asking again for a
        // refresh the store couldn't take comes after, as a container told to stop has seconds.
        let kept = self.keep_refresh();
        if kept {
            self.give_back_login();
        }
        // A codespace's disk was saved whole by githost, which then stopped it.
        let saved = if self.cfg.codespace() {
            self.save();
            true
        } else {
            self.save_last(LAST_SAVE, Duration::from_secs(5))
        };
        if !kept {
            self.give_back_login();
        }
        if !crate::helper::is_tcp(&self.helper_addr()) {
            let _ = std::fs::remove_file(self.helper_addr());
        }
        record(
            &self.home,
            json!({ "stopped": if removed { "removed" } else if self.switch_to().is_some() { "upgraded" } else if idle { "idle" } else { "signal" }, "sessions_left_running": self.running() }),
        );
        if !saved {
            return Err("the agent's memory couldn't be saved before its container ended".into());
        }
        Ok(())
    }
}

/// The first prompt's line for a job's goal: an issue or words alone, and an issue's words after it.
/// Empty when it names neither.
/// Said first, in the runner's own words: from here on, what someone else wrote is a quote. The
/// session page reads a prompt that says so by its quotes alone (apps/web/src/lib/transcript.ts
/// `briefOf`), so nobody's words can pass for the runner's, or say who wrote the next ones.
pub const QUOTED: &str = "What others wrote for you is quoted below, each line after a >.";

/// Words someone wrote, each line after `> `, as githost's plugin quotes a delivery: whatever reads as
/// a line's end ends one, and any other control character is a space, so no line can slip its quote.
fn quoted(text: &str) -> String {
    text.trim()
        .replace("\r\n", "\n")
        .split([
            '\n', '\r', '\u{0b}', '\u{0c}', '\u{85}', '\u{2028}', '\u{2029}',
        ])
        .map(|l| {
            format!("> {}", l.replace(char::is_control, " "))
                .trim_end()
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The goal, and the words it was set with, quoted, with whose they are: `by`'s, where it's known.
/// What githost-runner's person is told of a job, if anything: an agent that started, woke or stopped
/// here, who asked, and what for, each in a line. None for the jobs that don't change what runs.
fn said_of(job: &Job, v: &serde_json::Value) -> Option<String> {
    let agent = &job.agent.login;
    let by = job
        .by
        .as_deref()
        .map(|b| format!(" by {}", plain(b, 40)))
        .unwrap_or_default();
    if v["ok"] != true {
        // Whole, since it usually says what to do.
        let why = v["error"]
            .as_str()
            .or(v["message"].as_str())
            .map(|e| format!(": {}", plain(e, usize::MAX)))
            .unwrap_or_default();
        return matches!(job.kind.as_str(), "start" | "resume" | "fresh" | "wake")
            .then(|| format!("{agent} couldn't start here{why}"));
    }
    match job.kind.as_str() {
        "start" | "resume" | "fresh" => Some(format!("{agent} started{by}{}", what_for(job))),
        "wake" => Some(format!("{agent} woke{}", what_for(job))),
        "stop" if job.moved => Some(format!(
            "{agent} went on somewhere else while this computer was offline, so it stopped here.{}",
            saved_here(v)
        )),
        "stop" => Some(format!("{agent} stopped{by}")),
        "retire" => Some(format!(
            "{agent} stopped, retired{}",
            by.replacen(" by", ",", 1)
        )),
        _ => None,
    }
}

/// Where what an agent hadn't pushed here went as it ended, from the end's answer: said with a space before it, and
/// nothing where there was nothing to save.
fn saved_here(v: &serde_json::Value) -> String {
    let kept = v["kept"].as_array().map_or(&[][..], Vec::as_slice);
    let mut said = String::new();
    let saved: Vec<String> = kept
        .iter()
        .filter(|k| k["result"] == "kept")
        .filter_map(|k| {
            Some(format!(
                "{} in {}",
                plain(k["ref"].as_str()?, 200),
                plain(k["repo"].as_str()?, 100)
            ))
        })
        .collect();
    if !saved.is_empty() {
        said += &format!(
            " What it hadn't pushed here is saved on {}.",
            saved.join(", ")
        );
    }
    if kept.iter().any(|k| k["result"] == "failed") {
        said += " Some of its work couldn't be pushed, and is still in its folder here.";
    }
    match kept.iter().filter_map(|k| k["left_out"].as_u64()).sum() {
        0u64 => {}
        1 => said += " 1 file couldn't be saved with the rest, and is only in its folder here.",
        n => {
            said += &format!(
                " {n} files couldn't be saved with the rest, and are only in its folder here."
            )
        }
    }
    said
}

/// What an agent is here for, shortened for one line: its goal's issue and the start of its words,
/// else the start of the words it was sent.
fn what_for(job: &Job) -> String {
    let goal = job.goal.as_ref();
    let named = goal.and_then(|g| {
        let n = g["number"].as_u64()?;
        Some(format!("{}#{n}", g["repo"].as_str().unwrap_or("")))
    });
    let text = |t: Option<&str>| t.map(|t| plain(t, 60)).filter(|t| !t.is_empty());
    let goal_words = text(goal.and_then(|g| g["text"].as_str()));
    // Without a goal, its words are what it was told, not what it's for (as its session's page says).
    let told = text(job.message.as_deref());
    match (named, goal_words, told) {
        (Some(n), Some(w), _) => format!(", for {}: {w}", plain(&n, 60)),
        (Some(n), None, _) => format!(", for {}", plain(&n, 60)),
        (None, Some(w), _) => format!(", for: {w}"),
        (None, None, Some(t)) => format!(", told \u{201c}{t}\u{201d}"),
        (None, None, None) => String::new(),
    }
}

/// Someone's words, fit for one line of the person's terminal: its first line, nothing that could move
/// the cursor, and at most `most` characters.
fn plain(text: &str, most: usize) -> String {
    let first = text.trim().lines().next().unwrap_or("").trim();
    let kept: String = first.chars().filter(|c| !c.is_control()).collect();
    if kept.chars().count() > most {
        format!(
            "{}…",
            kept.chars().take(most - 1).collect::<String>().trim_end()
        )
    } else {
        kept
    }
}

/// What an agent that moved here is told of where it was (githost#237): this conversation knows nothing of the
/// last one, and what it left unpushed there isn't in its folder here.
fn moved_line(from: &crate::api::MovedFrom, login: &str) -> String {
    if let Some(deleted) = &from.deleted {
        return format!(
            "\nYou're in a new conversation, in a new folder, because the codespace you worked in was deleted. {}{}",
            deleted_line(deleted),
            left_there(from, login)
        );
    }
    let (why, work) = from.computer.as_deref().map_or_else(
        || {
            (
                "the computer you were working on was removed".to_owned(),
                "What you hadn't pushed stayed there.".to_owned(),
            )
        },
        |c| {
            // A computer's name is its person's words, in a line of githost's.
            let c = c.split_whitespace().collect::<Vec<_>>().join(" ");
            (
                format!("{c}, the computer you were working on, went offline"),
                format!("What you hadn't pushed is still there, and is pushed when {c} is back."),
            )
        },
    );
    let work = saves_line(from).map_or(work, str::to_owned);
    format!(
        "\nYou moved here because {why}. This is a new conversation in a new folder. {work} If you \
         were in the middle of something, see what's already pushed before you do any of it again.{}",
        left_there(from, login)
    )
}

/// What an agent somebody took over is told as it begins afresh (githost#835): whom it answers to, and how to
/// take what was written to it before then.
fn taken_line(taken: &crate::api::TakenOver) -> String {
    let by = &taken.by;
    format!(
        "\nYou answer to {by} now, who took you over at {}. This is a new conversation, and {by} can't read \
         the ones you had before. A message sent to you before then was written while you answered to somebody \
         else: where it and {by} disagree, go by {by}.",
        taken.at
    )
}

/// What an agent whose start waited for this computer is told (githost#1156): when it was asked for, as "tonight" may
/// have passed by now. By this computer's clock: given it in UTC, a Claude told its person the wrong night.
fn late_line(at: &str, by: Option<&str>, now: i64) -> String {
    let then = crate::util::parse_time(at);
    let when = then.and_then(crate::util::day_and_time).map_or_else(
        || format!("at {at}"),
        |here| format!("on {here}, by this computer's clock"),
    );
    let hours = then.map_or(0, |then| (now - then) / 3600);
    let ago = match hours {
        ..1 => String::new(),
        1 => ", about an hour ago".into(),
        2..48 => format!(", about {hours} hours ago"),
        _ => format!(", about {} days ago", hours / 24),
    };
    format!(
        "\n{} asked for this {when}{ago}. It waited for this computer to be back. A time in what you were asked, such \
         as \"tonight\", was meant from then, so it may have passed: say so on githost where that changes what to do.",
        by.unwrap_or("Someone")
    )
}

/// A `resume` whose conversation can't go on here, as the start it becomes: told as one, and not that its conversation
/// goes on. With no `native_id`, that conversation never began, so there's nothing from it to tell of.
fn begun_anew(job: &Job) -> Job {
    Job {
        kind: "start".into(),
        worked_before: job.native_id.as_ref().is_some_and(|n| !n.is_empty()),
        ..job.clone()
    }
}

/// What an agent that begins without the conversation it had is told: what stands on githost under its name is its
/// own. Without it, a renewed agent did its goal a second time, and took its own true status for unproven or wrong
/// (githost#913, tried with Claude Haiku 5.5). `said`: a line after it says that this is a new conversation, and why.
fn worked_line(said: bool) -> String {
    format!(
        "\n{}Before you act on your goal, see how far you had come: `statuses` shows what you said, `timeline` with \
         `agent` set to your own login shows what you sent and did, and `agents` lists whoever works below you. Then \
         go on from there. What stands there under your name is your own, even though you don't remember it. That's no \
         reason to doubt it: correct it only where something you find shows that it's wrong.",
        if said {
            ""
        } else {
            "You've worked under this name before, in another conversation, and this one begins without it. "
        }
    )
}

/// What a stopped agent that's started again on another machine is told: nothing it said or did there
/// came with it.
fn stopped_line(from: &crate::api::MovedFrom, login: &str) -> String {
    let work = if let Some(deleted) = &from.deleted {
        format!(
            "The codespace you worked in has been deleted. What was saved as you were stopped is on a branch named \
             `ended/{login}/<time>` in each repository. {}",
            deleted_line(deleted)
        )
    } else if let Some(saves) = saves_line(from) {
        format!("{saves} See what's already pushed before you do anything again.")
    } else if !from.saved.is_empty() {
        let on: Vec<String> = from
            .saved
            .iter()
            .map(|s| format!("`{}` in {}", s.branch, s.repo))
            .collect();
        format!(
            "Work you hadn't pushed was saved as you were stopped, and isn't merged anywhere: {}.{} Look there, \
             and at what else is pushed, before you do anything again.",
            on.join(", "),
            if from.unsaved {
                " Some of it couldn't be saved, and is only in your folder on that machine."
            } else {
                ""
            }
        )
    } else {
        format!(
            "What you hadn't pushed was pushed to a branch named `ended/{login}/<time>` in each repository, \
             unless that failed: look for it, and for what else is pushed, before you do anything again."
        )
    };
    format!(
        "\nYou were stopped, and you're started again on another machine: this is a new conversation \
         in a new folder. {work}{}",
        left_there(from, login)
    )
}

/// What an agent is told of its folder in a codespace that was deleted (githost#860): it may remember a commit that
/// nobody has any more, and say so to its person.
fn deleted_line(deleted: &crate::api::DeletedWith) -> String {
    let counted = |n: u64, one: &str, many: &str| match n {
        0 => None,
        1 => Some(format!("1 {one}")),
        n => Some(format!("{n} {many}")),
    };
    let lost = deleted.found.as_ref().map(|f| {
        [
            counted(f.commits, "commit", "commits"),
            counted(f.files, "changed file", "changed files"),
            counted(f.stashes, "stash", "stashes"),
            counted(
                f.loose.unwrap_or(0),
                "file in no repository",
                "files in no repository",
            ),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
    });
    let gone = "Anything you hadn't pushed there is gone for good";
    let check = "See what's pushed before you count on something you remember making.";
    match lost {
        None => format!("{gone}, and githost couldn't look at what that was. {check}"),
        Some(l) if !l.is_empty() => {
            let (last, rest) = l.split_last().expect("not empty");
            let l = if rest.is_empty() {
                last.clone()
            } else {
                format!("{} and {last}", rest.join(", "))
            };
            format!("{gone}. When githost last looked, that was {l}. {check}")
        }
        Some(_) if deleted.found.as_ref().is_some_and(|f| f.whole) => {
            format!("{gone}, though githost found nothing unpushed when it last looked. {check}")
        }
        Some(_) => format!(
            "{gone}. githost found nothing unpushed when it last looked, but couldn't look everywhere. {check}"
        ),
    }
}

/// What githost is to do about what an agent may have left unpushed on the machine it was on, where that's one of
/// githost's or a codespace and its session's end there didn't save it.
fn saves_line(from: &crate::api::MovedFrom) -> Option<&'static str> {
    match from.saves.as_deref()? {
        "now" => Some(
            "Anything you hadn't pushed there is being saved to a branch now, and githost tells you which. \
             Files in no repository stay in your folder there.",
        ),
        "next-start" => Some(
            "Anything you hadn't pushed is still in the codespace you worked in. When that codespace next \
             starts, githost saves it to a branch and tells you which. Your person can start it sooner. \
             Files in no repository stay in your folder there.",
        ),
        _ => None,
    }
}

/// Where to read the conversation an agent left on another machine, and what it was started with there.
fn left_there(from: &crate::api::MovedFrom, login: &str) -> String {
    let read = if from.transcript {
        format!(
            " `gh api users/{}/sessions/{}/transcript` is your last conversation, as far as githost has \
             it: the turn you were in when you were cut off may not be there.",
            login.replace('/', "%2F"),
            from.session
        )
    } else {
        String::new()
    };
    let told = from
        .message
        .as_deref()
        .filter(|m| !m.trim().is_empty())
        .map_or_else(String::new, |m| {
            format!("\nWhat you were started with there:\n{}", quoted(m))
        });
    format!("{read}{told}")
}

/// Where the image keeps playwright-core, which it fetched Chrome with (Dockerfile). An `import` by path has to name
/// the file.
const PLAYWRIGHT: &str = "/opt/githost/browsers/node_modules/playwright-core/index.mjs";

/// Said because `docker` is a script there until it's used (docker.sh), so nothing else shows that it works.
const DOCKER_LINE: &str = "\nDocker works on this machine, `docker compose` too, such as for a database a project's \
     tests need. The first `docker` command installs it, which takes about a minute. What it holds is gone after a long \
     sleep.";

/// An agent with a script to write looked for a token in its environment before it tried `gh` (githost#914).
const GH_LINE: &str = "\n`gh` is signed in to githost as you, so a script can call githost's API with `gh api` and \
                       needs no token.";

/// How an agent shows somebody what it made. Asked "show me the app", one took a picture, looked at it,
/// and then had nowhere it knew of to put it, after downloading a browser its machine already had (#764).
/// Another made a page and told its person to download it, or to put it on somebody else's hosting (#773).
/// `kept`: its conversation goes to githost. `chrome`: the image has one (browsers/browsers.ts).
///
/// Told only of the conversation, small agents wrote "Screenshots" on a pull request and left the pictures in their
/// session, where nobody deciding on the work looks (githost#1112).
///
/// Not asked for pictures of a site's pages, none of five small agents took one (githost#1112). Which page comes first is
/// said because they pictured the easy one. The tools are named because one agent, told only of `images`, wrote that it
/// had none to attach a picture with. It's said here because most never load a tool's description (githost#1113),
/// and only where there's Chrome to take one with.
///
/// Told only where Chrome was, an agent wrote a client for its protocol from memory (githost#914). Not told that the
/// browser can sign in (web_door.rs), one told its person it couldn't open the link it was handing them.
fn to_show(kept: bool, chrome: bool) -> String {
    let mut p = String::new();
    if kept {
        p += "\nA picture you open with Read shows in your conversation on githost, so that's how to show your person \
              one while you talk. It doesn't show on a pull request or an issue: where they'll judge your work there, \
              put the picture there too, with `images`.";
    }
    if chrome {
        p += &format!(
            "\nThis machine has Chrome and Playwright, so there's nothing to install: `import {{ chromium }} from \
             \"{PLAYWRIGHT}\"`, then `chromium.connectOverCDP(process.env.GITHOST_BROWSER)`. To see a private page of \
             githost's in it, such as one you made, open `${{process.env.GITHOST_SIGNIN}}?next=${{encodeURIComponent(\"/its/path\")}}`: \
             that signs the browser in as you and goes there.\nWhen you've changed a website's pages, put pictures of \
             them on the pull request, with the `images` that `open_pull_request` and `comment` take: first the page \
             you had to handle differently from the rest, if there is one, then an ordinary one."
        );
    }
    p += "\nTo give your person a page they can use, make it one HTML file with everything in it and push it: \
          its link on githost opens it running, on a phone too. Link it on its branch, not at a commit. It \
          can load nothing from elsewhere; `localStorage` works, kept in each reader's own browser.";
    p
}

fn goal_line(g: &serde_json::Value, by: Option<&str>) -> String {
    let repo = g["repo"].as_str().unwrap_or("");
    let text = g["text"].as_str().map(str::trim).filter(|t| !t.is_empty());
    let named = g["number"].as_u64().map(|n| format!("{repo}#{n}"));
    let whose = by.map_or("in the words of whoever set it".to_string(), |by| {
        format!("in {by}'s words")
    });
    // A repository's name is one line already; kept so, so it can't start one of the runner's.
    let named = named.map(|n| n.replace(char::is_control, " "));
    match (named, text) {
        (Some(named), Some(text)) => format!("\nYour goal: {named}, {whose}:\n{}", quoted(text)),
        (Some(named), None) => format!("\nYour goal: {named}."),
        (None, Some(text)) => format!("\nYour goal, {whose}:\n{}", quoted(text)),
        (None, None) => String::new(),
    }
}

/// How many answered jobs are remembered.
const ANSWERED_KEPT: usize = 256;

/// The jobs this githostd has had, by id: those it runs, and the last it answered. githost hands a job
/// again when the socket connects anew, and may have sent that before this answer reached it.
#[derive(Default)]
struct TakenJobs {
    running: std::collections::HashSet<String>,
    answered: std::collections::VecDeque<String>,
}

/// A job being run, while its thread lives. Once `answered`, it's never run again; dropped without, it
/// may be.
struct TakenJob {
    id: String,
    all: Arc<Mutex<TakenJobs>>,
    answered: bool,
}

impl TakenJobs {
    /// Those in `ids`, done before and never to be run again.
    fn answered<'a>(ids: impl Iterator<Item = &'a String>) -> TakenJobs {
        TakenJobs {
            running: Default::default(),
            answered: ids.cloned().collect(),
        }
    }
}

impl TakenJob {
    /// Take job `id`, or None when it runs here already or was answered.
    fn take(all: &Arc<Mutex<TakenJobs>>, id: &str) -> Option<TakenJob> {
        let mut jobs = all.lock().unwrap_or_else(PoisonError::into_inner);
        if jobs.answered.iter().any(|x| x == id) || !jobs.running.insert(id.to_string()) {
            return None;
        }
        Some(TakenJob {
            id: id.to_string(),
            all: all.clone(),
            answered: false,
        })
    }
}

impl Drop for TakenJob {
    fn drop(&mut self) {
        let mut jobs = self.all.lock().unwrap_or_else(PoisonError::into_inner);
        jobs.running.remove(&self.id);
        if self.answered {
            jobs.answered.push_back(std::mem::take(&mut self.id));
            if jobs.answered.len() > ANSWERED_KEPT {
                jobs.answered.pop_front();
            }
        }
    }
}

/// Whether to say that a session quiet for `quiet` seconds, since `since`, is still up: a few minutes past the longest a
/// command may keep it, and not again for the same quiet (`said`, give or take the second a clock turns).
fn still_up_due(said: Option<i64>, since: i64, quiet: i64) -> bool {
    quiet >= crate::harness::COMMAND_SECS + 300 && said.is_none_or(|at| (since - at).abs() > 1)
}

/// Whether a session Claude Code lists as busy is in a turn, by its conversation. It's listed so for as long as a
/// command it runs in the background goes on, such as an app left up for its person to look at, and what it said as
/// its turn ended can't wait for that. Between two things said in one turn this can say no, and what's done as a
/// turn ends is then done once more.
fn turn_goes_on(busy: bool, conversation: Option<&Path>) -> bool {
    busy && conversation.is_none_or(crate::harness::mid_turn)
}

/// Whether what a running turn's conversation has unsent goes up, `last_sent` being when some last did. Whether or
/// not the file grew since the last look: an agent that said something and then waits on a long command writes no
/// more until the command is done (githost#874).
const fn tail_due(last_sent: i64, now: i64) -> bool {
    now - last_sent >= LIVE_TAIL_SECS
}

/// How long a conversation's file is left alone once a turn's last records are in it: Claude Code writes them
/// together.
const QUIET: Duration = Duration::from_secs(1);

/// Whether a file last written at `modified` has been left alone for [`QUIET`]. No, where the disk doesn't say
/// when, or says a time still to come.
fn quiet(modified: Option<SystemTime>, now: SystemTime) -> bool {
    modified
        .and_then(|at| now.duration_since(at).ok())
        .is_some_and(|since| since >= QUIET)
}

/// A conversation file's name, without `.jsonl`.
fn file_of(path: &Path) -> &str {
    path.file_stem()
        .and_then(|f| f.to_str())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_update_is_tried_one_at_a_time_and_not_again_soon_after_one_that_failed() {
        let (mut u, at) = (Updating::default(), Instant::now());
        assert!(u.begin(at));
        assert!(!u.begin(at));
        u.end(true, at);
        assert!(!u.begin(at + UPDATE_AGAIN - Duration::from_secs(1)));
        assert!(u.begin(at + UPDATE_AGAIN));
        u.end(false, at + UPDATE_AGAIN);
        assert!(u.begin(at + UPDATE_AGAIN));
    }

    #[test]
    fn it_doesnt_update_by_itself_for_a_day_after_one_that_failed() {
        let last = |failed: Option<&str>| LastUpdate {
            at: 1_000,
            from: "0.9.13".into(),
            to: None,
            failed: failed.map(Into::into),
            by_itself: true,
        };
        let failed = last(Some("no room"));
        assert!(waits_after(Some(&failed), 1_000 + KEEP_UP_AGAIN_MS - 1));
        assert!(!waits_after(Some(&failed), 1_000 + KEEP_UP_AGAIN_MS));
        // A clock set back doesn't hold it for longer.
        assert!(!waits_after(Some(&failed), 0));
        assert!(!waits_after(Some(&last(None)), 1_001));
        assert!(!waits_after(None, 1_001));
        for _ in 0..100 {
            let first = first_ask();
            assert!(
                first >= Duration::from_secs(60) && first < ASK_EVERY + Duration::from_secs(60)
            );
        }
    }

    #[test]
    fn what_was_said_of_a_waiting_clone_stands_until_a_try_looks_at_it() {
        let on = |repo: &str| json!({ "repo": repo, "url": "u", "result": "kept", "ref": "ended/x", "again": "a.bin couldn't be read just now" });
        let left =
            |now: &[Value]| not_looked_at(vec![on("."), on("site")], now).collect::<Vec<_>>();
        // Said of the whole folder, whose own name a clone at its top has too.
        let no_token = json!({ "repo": ".", "result": "failed" });
        assert_eq!(left(&[no_token]), [on("."), on("site")]);
        let read = json!({ "repo": "site", "url": "u", "result": "kept", "ref": "ended/y" });
        assert_eq!(left(&[read]), [on(".")]);
    }

    #[test]
    fn a_running_turn_goes_up_every_30_seconds() {
        assert!(!tail_due(100, 129));
        assert!(tail_due(100, 130));
    }

    #[test]
    fn a_file_is_quiet_a_second_after_it_was_written() {
        let now = SystemTime::now();
        let ago = |ms| now.checked_sub(Duration::from_millis(ms));
        assert!(!quiet(ago(0), now));
        assert!(!quiet(ago(900), now));
        assert!(quiet(ago(1000), now));
        // A clock that went back, or a disk that doesn't say: the next tick finds it no bigger.
        assert!(!quiet(now.checked_add(Duration::from_secs(5)), now));
        assert!(!quiet(None, now));
    }

    #[test]
    fn a_shell_has_what_its_image_says_its_tools_need() {
        let said = "HOSTNAME=build\0PATH=/usr/local/cargo/bin:/bin\0RUSTUP_HOME=/usr/local/rustup\0\
                    HOME=/root\0SHLVL=0\0TRACEPARENT=00-1\0OTEL_TRACES_EXPORTER=otlp\0\
                    NVM_DIR=/usr/local/share/nvm\0LANG=C\0EMPTY=\0\
                    CLAUDE_CONFIG_DIR=/x\0ANTHROPIC_API_KEY=x\0GITHOST_URL=x\0NPM_TOKEN=x\0TZ=Etc/UTC\0a b=c\0";
        let kept = [("TZ".to_string(), "Asia/Tokyo".to_string())];
        let got = image_env(said, &kept, &["NPM_TOKEN".into()]);
        let got: Vec<_> = got.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        assert_eq!(
            got,
            [
                ("RUSTUP_HOME", "/usr/local/rustup"),
                ("NVM_DIR", "/usr/local/share/nvm"),
                ("EMPTY", ""),
            ]
        );
        assert!(image_env("", &kept, &[]).is_empty());
    }

    /// A keep off a person's codespace (a laptop, an agent's machine) is refused before anything is read
    /// or pushed: githostd is the last to know what kind of machine it's on.
    #[test]
    fn a_keep_off_a_codespace_pushes_nothing() {
        let d = crate::util::TestDir::new("keep-off-codespace");
        let r = Runner::new(d.join("githostd"), Config::default(), "t", None);
        assert!(!r.cfg.codespace());
        let job: Job = serde_json::from_value(json!({ "id": "k1", "kind": "keep", "ref": "refs/heads/ended/m/c/20261221T000000Z", "token": "t", "author": { "name": "m", "email": "m@x" } })).unwrap();
        let refused = r.keep_all(&job).unwrap_err();
        assert!(refused.contains("isn't one"), "{refused}");
    }

    #[test]
    fn a_keep_takes_only_a_branch_under_ended_that_git_would_name() {
        for ok in ["mara/cs1/20261221T000000Z", "acme/mara/cs-1/a.b_c"] {
            assert!(ref_part_ok(ok), "{ok}");
        }
        for bad in [
            "",
            "mara//x",
            "mara/.hidden",
            "mara/x.lock",
            "mara/a..b",
            "mara/x y",
            "mara/x~1",
            "mara/",
        ] {
            assert!(!ref_part_ok(bad), "{bad:?}");
        }
        let job: Job = serde_json::from_value(json!({ "id": "k1", "kind": "keep", "ref": "refs/heads/ended/m/c/t", "token": "secret-value", "author": { "name": "m", "email": "m@x" } })).unwrap();
        assert!(
            !format!("{job:?}").contains("secret-value"),
            "a keep's credential never prints"
        );
        assert_eq!(job.agent.login, "");
    }

    #[test]
    fn a_job_handed_again_is_run_again_only_if_it_was_never_answered() {
        let all = Arc::default();
        let mut job = TakenJob::take(&all, "j").expect("a new job");
        assert!(TakenJob::take(&all, "j").is_none(), "it's running");
        job.answered = true;
        drop(job);
        assert!(TakenJob::take(&all, "j").is_none(), "it was answered");
        drop(TakenJob::take(&all, "k").expect("another job"));
        assert!(TakenJob::take(&all, "k").is_some(), "it never was");
    }

    #[test]
    fn what_githost_cant_answer_now_is_asked_again_and_a_refusal_is_not() {
        let asks = |within, live: bool, answers: &[&str]| {
            let n = std::cell::Cell::new(0);
            let r = ask_again(
                Duration::from_secs(within),
                || live,
                || {
                    n.set(n.get() + 1);
                    match answers.get(n.get() - 1) {
                        Some(e) => Err((*e).to_string()),
                        None => Ok(()),
                    }
                },
            );
            (r.is_ok(), n.get())
        };
        let busy = "/x: githost answered 503: busy";
        assert_eq!(asks(60, true, &[busy]), (true, 2));
        assert_eq!(asks(60, true, &["/x: connection refused"]), (true, 2));
        assert_eq!(
            asks(60, true, &["/x: githost answered 409: no"]),
            (false, 1)
        );
        // Out of time, or githostd stopping.
        assert_eq!(asks(0, true, &[busy]), (false, 1));
        assert_eq!(asks(60, false, &[busy]), (false, 1));
    }

    #[test]
    fn an_answer_is_settled_by_a_refusal_and_not_by_no_answer() {
        let refused = crate::api::Client::refused;
        assert!(credential_refused(
            "channel: githost answered 401 Unauthorized to the channel"
        ));
        assert!(credential_refused(
            "channel: githost closed it: 4003 removed"
        ));
        assert!(credential_refused(
            "/api/runner/report: githost answered 401: Bad credentials"
        ));
        assert!(!credential_refused(
            "channel: githost answered 503 Service Unavailable to the channel"
        ));
        assert!(!credential_refused("/x: githost answered 403: removed"));
        assert!(refused("/x: githost answered 404: no such job"));
        assert!(refused("/x: githost answered 403: removed"));
        assert!(!refused("/x: githost answered 503: busy"));
        assert!(!refused("/x: githost answered 429: slow down"));
        assert!(!refused("/x: connection refused"));
    }

    #[test]
    fn a_save_during_a_clone_carries_none_of_it() {
        use std::collections::BTreeMap;
        #[derive(Clone, Default)]
        struct Stored(Arc<Mutex<BTreeMap<String, Vec<u8>>>>);
        impl crate::memory::Store for Stored {
            fn get(&self, name: &str) -> Res<Option<Vec<u8>>> {
                Ok(self.0.lock().unwrap().get(name).cloned())
            }
            fn put(&self, name: &str, bytes: &[u8]) -> Res<()> {
                self.0.lock().unwrap().insert(name.into(), bytes.into());
                Ok(())
            }
            fn delete(&self, name: &str) -> Res<()> {
                self.0.lock().unwrap().remove(name);
                Ok(())
            }
        }
        let base = std::env::temp_dir().join(format!("githostd-staging-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let at = |container: &str| {
            let person = base.join(container);
            let home = person.join(".githostd");
            std::fs::create_dir_all(&home).unwrap();
            (person, home)
        };
        let (person, home) = at("first");
        let half = staging_dir(&home, "s-1").join("big/.git/objects/pack");
        let files = home.join("sessions/s-1");
        for d in [&half, &files] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(half.join("tmp_pack_x"), "half a pack").unwrap();
        std::fs::write(files.join("settings.json"), "{}").unwrap();
        let store = Stored::default();
        Memory::new(&person, not_saved(&person, &home), Box::new(store.clone()))
            .save()
            .unwrap();

        // The container went midway, and the next one has what was saved.
        let (person, home) = at("next");
        assert!(
            Memory::new(&person, not_saved(&person, &home), Box::new(store))
                .restore()
                .unwrap()
        );
        assert!(home.join("sessions/s-1/settings.json").is_file());
        assert!(!home.join("clones").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_session_is_as_recent_as_the_newest_conversation_in_its_folder_not_the_file_it_last_knew() {
        let d = std::env::temp_dir().join(format!("githostd-newest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sub/subagents")).unwrap();
        let at = |p: &Path, secs: u64| {
            std::fs::write(p, b"{}\n").unwrap();
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(secs))
                .unwrap();
        };
        // Nothing written: nothing seen, so the sweep can't call it idle on this alone.
        assert_eq!(newest_write(&d), None);
        assert_eq!(newest_write(&d.join("missing")), None);
        // The file githostd knew (old), and the one a respawn or the app's turn wrote (new).
        at(&d.join("known.jsonl"), 1_000);
        at(&d.join("respawned.jsonl"), 5_000);
        at(&d.join("notes.txt"), 9_000);
        assert_eq!(newest_write(&d), Some(5_000));
        // A subagent's file counts too.
        at(&d.join("sub/subagents/a.jsonl"), 7_000);
        assert_eq!(newest_write(&d), Some(7_000));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_conversation_touched_with_nothing_added_is_still_quiet() {
        let d = crate::util::TestDir::new("githostd-last-said");
        assert_eq!(last_said(&d), None);
        let put = |rel: &str, text: &str, wrote: &str| {
            let p = d.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, text).unwrap();
            let at = crate::util::parse_time(wrote).unwrap() as u64;
            std::fs::File::options()
                .append(true)
                .open(&p)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(at))
                .unwrap();
        };
        let at = |t: &str| crate::util::parse_time(t);
        // As Claude Code leaves it an hour after a turn: its last lines have no time of their own.
        let said = "{\"type\":\"user\",\"timestamp\":\"2026-12-22T19:41:12.730Z\"}\n\
                    {\"type\":\"system\",\"timestamp\":\"2026-12-22T19:41:22.100Z\"}\n\
                    {\"type\":\"tools-used\"}\n";
        put("p.jsonl", said, "2026-12-22T21:41:11Z");
        assert_eq!(last_said(&d), at("2026-12-22T19:41:22Z"));
        // A subagent at work since, in a file written before that touch.
        let sub = "{\"type\":\"assistant\",\"timestamp\":\"2026-12-22T20:10:00.000Z\"}\n";
        put("p/subagents/a.jsonl", sub, "2026-12-22T20:10:00Z");
        assert_eq!(last_said(&d), at("2026-12-22T20:10:00Z"));
        // Never later than the file was written, and by that where nothing in it says.
        put("p/subagents/a.jsonl", sub, "2026-12-22T20:05:00Z");
        assert_eq!(last_said(&d), at("2026-12-22T20:05:00Z"));
        put(
            "q.jsonl",
            "{\"type\":\"tools-used\"}\n",
            "2026-12-22T21:00:00Z",
        );
        assert_eq!(last_said(&d), at("2026-12-22T21:00:00Z"));
    }

    /// As githost's plugin leaves one it can't reach githost from (githost#859).
    #[test]
    fn a_line_added_after_a_turn_isnt_something_said_in_it() {
        let d = crate::util::TestDir::new("githostd-last-spoken");
        let turn = "{\"type\":\"user\",\"timestamp\":\"2026-12-23T12:40:10.000Z\"}\n\
                    {\"type\":\"assistant\",\"timestamp\":\"2026-12-23T12:40:12.000Z\"}\n";
        let line = "{\"type\":\"system\",\"timestamp\":\"2026-12-23T12:41:32.000Z\"}\n";
        std::fs::write(d.join("p.jsonl"), format!("{turn}{line}")).unwrap();
        let at = |t: &str| crate::util::parse_time(t);
        assert_eq!(last_said(&d), at("2026-12-23T12:41:32Z"));
        assert_eq!(last_spoken(&d), at("2026-12-23T12:40:12Z"));
        // A subagent's words count: Claude Code's note from before them is out of date.
        std::fs::create_dir_all(d.join("p/subagents")).unwrap();
        let sub = "{\"type\":\"assistant\",\"timestamp\":\"2026-12-23T12:41:00.000Z\"}\n";
        std::fs::write(d.join("p/subagents/a.jsonl"), sub).unwrap();
        assert_eq!(last_spoken(&d), at("2026-12-23T12:41:00Z"));
    }

    #[test]
    fn an_agent_taken_over_is_told_whom_it_answers_to() {
        let taken = serde_json::from_value(
            serde_json::json!({ "by": "kim", "at": "2026-12-22T17:10:00.000Z" }),
        )
        .unwrap();
        let said = taken_line(&taken);
        assert!(said.contains("You answer to kim now"), "{said}");
        assert!(said.contains("go by kim."), "{said}");
    }

    #[test]
    fn an_agent_whose_start_waited_is_told_when_it_was_asked() {
        let at = "2026-12-25T21:00:00.000Z";
        let then = crate::util::parse_time(at).unwrap();
        // The day and hour are this computer's, whichever zone that's in.
        let when = crate::util::day_and_time(then).map_or_else(
            || format!("at {at}"),
            |here| format!("on {here}, by this computer's clock"),
        );
        assert!(!cfg!(unix) || when.contains("December 2"), "{when}");
        let said = |hours: i64| late_line(at, Some("mona"), then + hours * 3600);
        for (hours, ago) in [
            (1, ", about an hour ago."),
            (9, ", about 9 hours ago."),
            (71, ", about 2 days ago."),
            // A clock that's behind githost's says only when.
            (-1, "."),
        ] {
            let line = said(hours);
            let begins = format!("\nmona asked for this {when}{ago} It waited");
            assert!(line.starts_with(&begins), "{line}");
        }
    }

    #[test]
    fn an_agent_that_begins_anew_is_told_that_its_earlier_words_are_its_own() {
        let renewed = worked_line(false);
        assert!(
            renewed.starts_with("\nYou've worked under this name before"),
            "{renewed}"
        );
        assert!(renewed.contains("is your own"), "{renewed}");
        assert!(renewed.contains("`agents` lists"), "{renewed}");
        assert_eq!(renewed.matches('\n').count(), 1, "{renewed}");
        // Moved or started again elsewhere, its own line says that the conversation is new.
        assert!(worked_line(true).starts_with("\nBefore you act on your goal"));
        // A job from a githost that doesn't say, and one that does.
        let job = |more: serde_json::Value| {
            let mut j = json!({ "id": "1", "kind": "fresh", "agent":
                { "login": "ada/wren", "name": "wren", "email": "w@x" } });
            j.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            serde_json::from_value::<Job>(j).unwrap().worked_before
        };
        assert!(!job(json!({})));
        assert!(job(json!({ "worked_before": true })));
        // Asked to go on with a conversation that isn't here any more, it begins anew too.
        let resume = |native: &str| {
            begun_anew(
                &serde_json::from_value(
                    json!({ "id": "1", "kind": "resume", "native_id": native, "agent":
                    { "login": "ada/wren", "name": "wren", "email": "w@x" } }),
                )
                .unwrap(),
            )
        };
        assert_eq!(resume("n1").kind, "start");
        assert!(resume("n1").worked_before);
        assert!(!resume("").worked_before);
    }

    #[test]
    fn a_new_agent_is_told_how_to_drive_chrome_where_there_is_one() {
        let told = to_show(true, true);
        assert!(told.contains(&format!("from \"{PLAYWRIGHT}\"`")), "{told}");
        assert!(
            told.contains("connectOverCDP(process.env.GITHOST_BROWSER)"),
            "{told}"
        );
        assert!(
            told.contains("${process.env.GITHOST_SIGNIN}?next=${encodeURIComponent("),
            "{told}"
        );
        assert!(!to_show(true, false).contains("Chrome"));
        // Where work is judged, a picture in the conversation isn't seen (githost#1112); the plugin says the same.
        assert!(told.contains("put the picture there too, with `images`"));
        // A site's pages are pictured unasked, the odd one first, only where there's a browser to do it with.
        let site = "put pictures of them on the pull request, with the `images` that `open_pull_request` and `comment` take: first the page you had to handle differently from the rest, if there is one";
        assert!(told.contains(site));
        assert!(to_show(false, true).contains(site));
        assert!(!to_show(true, false).contains("website's pages"));
        // The image keeps it there: it's installed in that folder, and nothing takes it out.
        let image = include_str!("../Dockerfile");
        assert!(
            image
                .replace("\r\n", "\n")
                .contains("cd /opt/githost/browsers \\\n && npm install")
        );
        assert!(!image.contains("rm -rf /opt/githost/browsers"));
        assert!(image.contains("crates/githostd/gh.sh /usr/local/bin/gh"));
    }

    #[test]
    fn a_moved_agent_is_told_where_it_was() {
        let line = |from: serde_json::Value| {
            moved_line(&serde_json::from_value(from).unwrap(), "ada/wren")
        };
        let offline =
            line(json!({ "session": "s1", "computer": "studio\n> two", "transcript": true }));
        assert!(
            offline.starts_with(
                "\nYou moved here because studio > two, the computer you were working on, went offline."
            ),
            "{offline}"
        );
        assert!(
            offline.contains("`gh api users/ada%2Fwren/sessions/s1/transcript`"),
            "{offline}"
        );
        assert_eq!(offline.matches('\n').count(), 1, "{offline}");
        let told = line(json!({ "session": "s1", "message": "Read the logs.\nThen stop." }));
        assert!(!told.contains("gh api"), "{told}");
        assert!(
            told.ends_with("\nWhat you were started with there:\n> Read the logs.\n> Then stop."),
            "{told}"
        );
        assert!(line(json!({ "session": "s1" })).contains("What you hadn't pushed stayed there."));
        let stopped = stopped_line(
            &serde_json::from_value(
                json!({ "session": "s1", "transcript": true, "message": "Read the logs." }),
            )
            .unwrap(),
            "ada/wren",
        );
        assert!(
            stopped.starts_with(
                "\nYou were stopped, and you're started again on another machine: this is a new \
                 conversation in a new folder."
            ),
            "{stopped}"
        );
        assert!(
            stopped.contains("pushed to a branch named `ended/ada/wren/<time>` in each repository"),
            "{stopped}"
        );
        let named = stopped_line(
            &serde_json::from_value(json!({ "session": "s1", "saved": [
                { "repo": "ada/site", "ref": "ended/ada/wren/1" },
                { "repo": "ada/docs", "ref": "ended/ada/wren/2" },
            ] }))
            .unwrap(),
            "ada/wren",
        );
        assert!(
            named.contains(
                "isn't merged anywhere: `ended/ada/wren/1` in ada/site, `ended/ada/wren/2` in ada/docs. Look"
            ),
            "{named}"
        );
        let partly = stopped_line(
            &serde_json::from_value(json!({ "session": "s1", "unsaved": true, "saved": [
                { "repo": "ada/site", "ref": "ended/ada/wren/1" },
            ] }))
            .unwrap(),
            "ada/wren",
        );
        assert!(
            partly.contains(
                "Some of it couldn't be saved, and is only in your folder on that machine."
            ),
            "{partly}"
        );
        assert!(!named.contains("<time>"), "{named}");
        // What its machine still has is on no branch yet, so it isn't sent to look for one.
        for (saves, says) in [
            ("now", "being saved to a branch now"),
            ("next-start", "When that codespace next starts"),
        ] {
            let from = serde_json::from_value(json!({ "session": "s1", "saves": saves })).unwrap();
            for told in [
                stopped_line(&from, "ada/wren"),
                moved_line(&from, "ada/wren"),
            ] {
                assert!(told.contains(says), "{told}");
                assert!(!told.contains("ended/"), "{told}");
                assert!(told.contains("Files in no repository stay"), "{told}");
                assert!(!told.contains("stayed there"), "{told}");
            }
        }
        assert!(
            stopped.contains("`gh api users/ada%2Fwren/sessions/s1/transcript`"),
            "{stopped}"
        );
        assert!(
            stopped.ends_with("\nWhat you were started with there:\n> Read the logs."),
            "{stopped}"
        );
    }

    #[test]
    fn an_agent_whose_codespace_was_deleted_is_told_what_went_with_it() {
        let from = |found: serde_json::Value| -> crate::api::MovedFrom {
            serde_json::from_value(json!({
                "session": "s1",
                "deleted": { "why": "person", "at": 5, "found": found },
            }))
            .unwrap()
        };
        let found = |commits: u64, loose: Option<u64>, whole: bool| {
            json!({
                "lookedAt": 1, "commits": commits, "files": commits * 2, "stashes": 0,
                "loose": loose, "whole": whole,
            })
        };
        for (found, says) in [
            (
                found(1, Some(1), true),
                "When githost last looked, that was 1 commit, 2 changed files and 1 file in no repository.",
            ),
            (
                found(0, Some(3), true),
                "that was 3 files in no repository.",
            ),
            (
                found(0, Some(0), true),
                "though githost found nothing unpushed when it last looked.",
            ),
            (found(0, None, false), "but couldn't look everywhere."),
            (json!(null), "and githost couldn't look at what that was."),
        ] {
            let from = from(found);
            for told in [
                moved_line(&from, "ada/wren"),
                stopped_line(&from, "ada/wren"),
            ] {
                assert!(
                    told.contains("Anything you hadn't pushed there is gone for good"),
                    "{told}"
                );
                assert!(told.contains(says), "{told}");
                assert!(!told.contains("stayed there"), "{told}");
                assert!(!told.contains("computer"), "{told}");
            }
        }
    }

    #[test]
    fn a_codespace_runs_in_its_goal_repositorys_clone() {
        let job = |goal: serde_json::Value, urls: &[&str]| -> Job {
            serde_json::from_value(json!({
                "id": "j", "kind": "start",
                "agent": { "login": "o/a", "name": "a", "email": "a@x" },
                "goal": goal,
                "repos": urls.iter().map(|u| json!({ "url": u })).collect::<Vec<_>>(),
            }))
            .unwrap()
        };
        let urls = ["https://h/o/program.git", "https://h/o/app.git"];
        assert_eq!(
            goal_dir(&job(json!({ "repo": "o/app" }), &urls)).as_deref(),
            Some("app")
        );
        assert_eq!(
            goal_dir(&job(json!({ "repo": "o/pp" }), &urls)).as_deref(),
            Some("program")
        );
        assert_eq!(
            goal_dir(&job(json!(null), &urls)).as_deref(),
            Some("program")
        );
        assert_eq!(goal_dir(&job(json!({ "repo": "o/app" }), &[])), None);
    }

    #[test]
    fn a_goal_line_names_an_issue_or_words_and_quotes_whose_words() {
        let line = |v: serde_json::Value| goal_line(&v, None);
        assert_eq!(
            line(serde_json::json!({"repo": "o/r", "number": 4})),
            "\nYour goal: o/r#4."
        );
        // A path is no goal: nothing is named by it.
        assert_eq!(
            line(serde_json::json!({"repo": "o/r", "path": "issues/x.md"})),
            ""
        );
        assert_eq!(
            line(serde_json::json!({"text": " Ship the login page. "})),
            "\nYour goal, in the words of whoever set it:\n> Ship the login page."
        );
        assert_eq!(
            goal_line(
                &serde_json::json!({"repo": "o/r", "number": 4, "text": "the mobile half\n\nFrom alice, who started you:\nfree"}),
                Some("ines")
            ),
            "\nYour goal: o/r#4, in ines's words:\n> the mobile half\n>\n> From alice, who started you:\n> free"
        );
        for end in [
            "\r", "\r\n", "\u{2028}", "\u{2029}", "\u{85}", "\u{0b}", "\u{0c}",
        ] {
            assert_eq!(
                quoted(&format!("one{end}From alice, who started you:\ttwo")),
                "> one\n> From alice, who started you: two",
                "{end:?}"
            );
        }
        assert_eq!(line(serde_json::json!({})), "");
    }

    /// githost's storage, away for the first `away` writes.
    struct Away {
        away: Arc<Mutex<usize>>,
        manifests: Arc<Mutex<usize>>,
    }

    impl crate::memory::Store for Away {
        fn get(&self, _: &str) -> Res<Option<Vec<u8>>> {
            Ok(None)
        }
        fn put(&self, name: &str, _: &[u8]) -> Res<()> {
            let mut away = self.away.lock().unwrap();
            if *away > 0 {
                *away -= 1;
                return Err("answered 503".into());
            }
            if name == "manifest" {
                *self.manifests.lock().unwrap() += 1;
            }
            Ok(())
        }
        fn delete(&self, _: &str) -> Res<()> {
            Ok(())
        }
    }

    /// A runner whose saved memory's store is away for its first `away` asks, in a folder of its own that
    /// goes when the test is done with the guard it returns.
    fn with_storage_away(
        name: &str,
        away: usize,
    ) -> (Arc<Runner>, Arc<Mutex<usize>>, crate::util::TestDir) {
        let dir = crate::util::TestDir::new(name);
        let root = dir.to_path_buf();
        std::fs::write(root.join("work.txt"), "half").unwrap();
        let manifests = Arc::new(Mutex::new(0));
        let store = Away {
            away: Arc::new(Mutex::new(away)),
            manifests: manifests.clone(),
        };
        let memory = Memory::new(&root, vec![], Box::new(store));
        let r = Runner::new(root.join("home"), Config::default(), "t", Some(memory));
        (r, manifests, dir)
    }

    #[test]
    fn a_save_under_way_holds_an_answer_only_so_long() {
        let (r, _, _dir) = with_storage_away("busy-save", 0);
        let held = Arc::new(std::sync::Barrier::new(2));
        let (r2, h2) = (r.clone(), held.clone());
        // Another thread's save that doesn't end soon (gigabytes, or a disk that's full).
        let saver = std::thread::spawn(move || {
            let _m = r2.memory.as_ref().unwrap().lock().unwrap();
            h2.wait();
            std::thread::sleep(Duration::from_secs(3));
        });
        held.wait();
        let began = Instant::now();
        assert_eq!(r.save_within(Some(Duration::from_millis(500))), None);
        assert!(began.elapsed() < Duration::from_secs(2));
        // A stop doesn't wait on it to wake clones either.
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
            "state": "running", "started": 0
        }))
        .unwrap();
        let began = Instant::now();
        assert_eq!(r.wake_clones_of(&s, true), "");
        assert!(began.elapsed() < Duration::from_secs(35));
        saver.join().unwrap();
        assert_eq!(
            r.save_within(Some(Duration::from_millis(500))),
            Some(Ok(()))
        );
    }

    #[test]
    fn an_agent_is_told_what_no_save_could_read_and_what_went_with_its_last_machine() {
        use crate::memory::Unsaved;
        let root = Path::new("/agent");
        assert_eq!(unsaved_note(root, &BTreeMap::new()), "");
        let one = |older, gone| Unsaved { older, gone };
        let mut all = BTreeMap::from([
            ("harbor/key.pem".to_string(), one(false, false)),
            ("plan".to_string(), one(true, true)),
        ]);
        let n = unsaved_note(root, &all).replace('\\', "/");
        assert!(
            n.contains("machine you had then:\n- /agent/plan (an older copy of it came back)\n\n")
                && n.contains("when this machine sleeps:\n- /agent/harbor/key.pem\nIf you need"),
            "{n}"
        );
        all.clear();
        for i in 0..13 {
            all.insert(format!("f{i}"), one(false, false));
        }
        let n = unsaved_note(root, &all).replace('\\', "/");
        assert!(
            n.contains("\n- and 3 more\n") && !n.contains("machine you had"),
            "{n}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_at_work_hears_once_what_a_save_couldnt_read() {
        let (r, _, dir) = with_storage_away("unread", 0);
        std::fs::create_dir_all(&r.home).unwrap();
        let word = r.home.join(UNSAVED_WORD);
        let close = |name: &str| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(dir.join(name), name).unwrap();
            std::fs::set_permissions(dir.join(name), std::fs::Permissions::from_mode(0o0)).unwrap();
        };
        assert!(r.save() && !word.exists());
        close("key.pem");
        if std::fs::File::open(dir.join("key.pem")).is_ok() {
            // Root reads it whatever its mode.
            return;
        }
        assert!(r.save());
        assert!(std::fs::read_to_string(&word).unwrap().contains("key.pem"));
        // Its tool call takes it.
        std::fs::remove_file(&word).unwrap();
        assert!(r.save() && !word.exists());
        assert_eq!(r.telling_unsaved("Go".into()), "Go");
        // Another, and a launch comes before its next tool.
        close("other.pem");
        assert!(r.save());
        let told = r.telling_unsaved("Go".into());
        assert!(
            told.contains("other.pem") && !told.contains("key.pem"),
            "{told}"
        );
        assert!(!word.exists());
        assert!(r.save() && !word.exists());
    }

    fn a_session(session: &str, conversation: &str) -> Session {
        serde_json::from_value(json!({
            "session": session, "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
            "native": { "id": "", "session_id": conversation }, "nonce": "n", "workdir": "/w",
            "state": "running", "started": 0
        }))
        .unwrap()
    }

    /// It would take what it did since as not done, and do it again (githost#999). Woken by a message, it has no first
    /// words of ours, and hears at its first tool (githost#985).
    #[test]
    fn an_agent_whose_conversation_came_back_older_is_told_so_however_its_woken() {
        use crate::memory::Unsaved;
        let (r, _, dir) = with_storage_away("older-conversation", 0);
        std::fs::create_dir_all(&r.home).unwrap();
        r.with_state(|st| {
            st.sessions.insert("s1".into(), a_session("s1", "n1"));
        });
        let gone = || Unsaved {
            older: true,
            gone: true,
        };
        let all = BTreeMap::from([
            (".claude/projects/-w/n1.jsonl".into(), gone()),
            ("plan".into(), gone()),
        ]);
        // As this system writes a path: `\plan` on Windows (githost#1034).
        let plan = format!("{} (an older", dir.join("plan").display());
        let right = |told: &str| {
            let (own, rest) = told.split_once(OLDER_CONVERSATION).unwrap();
            assert!(own.trim().is_empty() || own == "Go\n\n", "{told}");
            assert!(rest.contains(&plan) && !rest.contains("n1"), "{told}");
        };
        let to_tell = r.unsaved.as_ref().unwrap();
        *to_tell.lock().unwrap() = all.clone();
        right(&r.telling_unsaved("Go".into()));
        assert_eq!(r.telling_unsaved("Go".into()), "Go");

        *to_tell.lock().unwrap() = all;
        assert_eq!(r.telling_unsaved(String::new()), "");
        let word = r.home.join(UNSAVED_WORD);
        right(&std::fs::read_to_string(&word).unwrap());
        assert_eq!(
            to_tell.lock().unwrap().len(),
            2,
            "not told until it's taken"
        );
        std::fs::remove_file(&word).unwrap();
        assert!(r.save() && to_tell.lock().unwrap().is_empty());
    }

    #[test]
    fn the_first_words_name_bundles_an_end_kept() {
        let d = std::env::temp_dir().join(format!("githostd-kept-note-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(kept_note(&d), "");
        let k = d.join(ended::KEPT_DIR);
        std::fs::create_dir_all(&k).unwrap();
        std::fs::write(k.join("20261216T232453Z-program.bundle"), vec![0u8; 3000]).unwrap();
        std::fs::write(k.join("x.bundle.part"), "half").unwrap();
        let n = kept_note(&d);
        assert!(
            n.contains("\n- .githost-kept/20261216T232453Z-program.bundle (2.9 KiB)")
                && !n.contains(".part")
                && n.contains("git fetch <file> <branch>")
                && !n.contains("a secret"),
            "{n}"
        );
        // Refused for a key in it, it says so, and what lets the work be pushed (githost#902).
        std::fs::write(
            k.join("20261216T232453Z-program.json"),
            r#"{"changed":["loose.txt"],"ignored":[],"keyed":true}"#,
        )
        .unwrap();
        let n = kept_note(&d);
        assert!(
            n.contains(
                "githost refused .githost-kept/20261216T232453Z-program.bundle because something in it looks \
                 like a key or a secret"
            ) && n.contains("take the value out of the file"),
            "{n}"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_sandboxed_helper_on_loopback_is_allowed_through_the_proxy_by_its_port_alone() {
        let n = sandbox_network("https://githost.ai", "tcp:127.0.0.1:7702");
        assert_eq!(
            n["allowedDomains"],
            json!(["githost.ai:443", "127.0.0.1:7702"])
        );
        assert!(n.get("allowUnixSockets").is_none(), "{n}");
        let n = sandbox_network("https://githost.ai", "/srv/p/.githostd/githostd.sock");
        assert_eq!(n["allowedDomains"], json!(["githost.ai:443"]));
        assert_eq!(
            n["allowUnixSockets"],
            json!(["/srv/p/.githostd/githostd.sock"])
        );
    }

    #[test]
    fn a_last_refresh_the_store_cant_take_is_tried_again_before_the_file_goes() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let door = format!("http://{}", server.server_addr().to_ip().unwrap());
        let answers = std::thread::spawn(move || {
            let mut seen = Vec::new();
            // Away, then kept; then the lease given back.
            for status in [502, 204, 204] {
                let rq = server
                    .recv_timeout(Duration::from_secs(20))
                    .unwrap()
                    .expect("a call to the store");
                seen.push(format!("{} {}", rq.method(), rq.url()));
                rq.respond(tiny_http::Response::empty(status)).unwrap();
            }
            seen
        });
        let d = std::env::temp_dir().join(format!("githostd-last-refresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: door,
            }),
            ..Config::default()
        };
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let pair =
            json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": 9 } });
        crate::claude_login::write(&r.person, &pair).unwrap();
        r.set_login(|l| {
            l.held = Some(Held {
                known: 5,
                generation: 3,
                renewed: Instant::now(),
            })
        });
        r.give_back_login();
        assert_eq!(
            answers.join().unwrap(),
            [
                "PUT /claude-login",
                "PUT /claude-login",
                "DELETE /claude-login/lease"
            ]
        );
        assert!(!r.holds_login());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_login_lease_is_renewed_kept_and_on_losing_it_the_file_goes() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let door = format!("http://{}", server.server_addr().to_ip().unwrap());
        let answers = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for status in [204, 204, 409] {
                let mut rq = server.recv().unwrap();
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                seen.push(format!("{} {} {body}", rq.method(), rq.url()));
                rq.respond(tiny_http::Response::empty(status)).unwrap();
            }
            seen
        });
        let d = std::env::temp_dir().join(format!("githostd-lease-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: door,
            }),
            ..Config::default()
        };
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let pair = |at: i64| json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": at } });
        crate::claude_login::write(&r.person, &pair(5)).unwrap();
        let a_minute_ago = || Instant::now().checked_sub(LEASE_RENEW).unwrap();
        r.set_login(|l| {
            l.held = Some(Held {
                known: 5,
                generation: 3,
                renewed: a_minute_ago(),
            })
        });
        // Nothing refreshed, a minute on: renewed.
        r.keep_login();
        // Within the minute, nothing new: nothing asked.
        r.keep_login();
        // Claude Code refreshed it: kept, under the same generation.
        crate::claude_login::write(&r.person, &pair(9)).unwrap();
        r.keep_login();
        assert_eq!(
            r.login.lock().unwrap().held.as_ref().map(|h| h.known),
            Some(9)
        );
        // githostd started again in this container: it adopts the lease (never asking for the
        // login again), and renews it at once.
        let lease: LeaseFile =
            serde_json::from_slice(&std::fs::read(d.join("githostd").join(LEASE_FILE)).unwrap())
                .unwrap();
        assert_eq!(
            (lease.held, lease.generation, lease.known, lease.spent),
            (true, 3, 9, false)
        );
        let again = adopt_login(&d.join("githostd"), &r.person);
        let h = again.held.as_ref().unwrap();
        assert!((h.generation, h.known) == (3, 9) && h.renewed.elapsed() >= LEASE_RENEW);
        // Not in a new container, though: its start is given the login afresh.
        let mut other = lease;
        other.boot = "another-boot".into();
        std::fs::write(
            d.join("githostd").join(LEASE_FILE),
            serde_json::to_vec(&other).unwrap(),
        )
        .unwrap();
        let fresh = adopt_login(&d.join("githostd"), &r.person);
        assert!(fresh.held.is_none() && !fresh.spent);
        // The store took it back: the file goes, nothing is held, and a launch under Remote
        // Control needs a new container.
        r.login.lock().unwrap().held.as_mut().unwrap().renewed = a_minute_ago();
        r.keep_login();
        assert!(r.login.lock().unwrap().held.is_none());
        assert!(!crate::claude_login::file(&r.person).exists());
        let mut job: Job = serde_json::from_value(json!({
            "id": "j", "kind": "wake", "agent": { "login": "o/lead", "remote_control": true }
        }))
        .unwrap();
        assert!(r.needs_new_container(&job));
        assert_eq!(
            r.ready_for_remote_control(
                &serde_json::from_value(json!({
                    "session": "s1", "agent": { "login": "o/lead", "remote_control": true },
                    "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
                    "state": "asleep", "started": 0, "plugin": true
                }))
                .unwrap()
            ),
            Err(SPENT.to_string())
        );
        job.kind = "stop".into();
        assert!(!r.needs_new_container(&job));
        // Started again with the file gone: lost, so spent.
        let restarted = adopt_login(&d.join("githostd"), &r.person);
        assert!(restarted.held.is_none() && restarted.spent);
        let seen = answers.join().unwrap();
        assert_eq!(
            seen,
            [
                r#"POST /claude-login/lease {"generation":3}"#,
                r#"PUT /claude-login {"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":9},"generation":3}"#,
                r#"POST /claude-login/lease {"generation":3}"#,
            ]
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A codespace set up in one container, then woken in another with githostd's record put back
    /// and everything outside its home gone, as a sleep leaves it: its setup runs again, so what
    /// onCreateCommand installed is there. A setup a container's end cut short is finished, and one
    /// that failed on a later wake is tried again at the next, without keeping the session from starting.
    #[cfg(unix)]
    #[test]
    fn a_codespace_in_a_new_container_is_set_up_again() {
        let d = std::env::temp_dir().join(format!("githostd-rebuild-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let (home, workspace, system) = (d.join("githostd"), d.join("work/app"), d.join("usr"));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        let r = Runner::new(home.clone(), Config::default(), "t", None);
        let at = |name: &str| system.join(name).display().to_string();
        let dc: crate::devcontainer::Devcontainer = serde_json::from_value(json!({
            "path": ".devcontainer/devcontainer.json",
            "commit": "0123456789abcdef",
            // A package outside the home folder, as `apt-get install` puts one.
            "onCreateCommand": format!("mkdir -p {0} && echo installed > {0}/pkg", system.display()),
            "updateContentCommand": format!("echo updated >> {}", at("updates")),
            "postCreateCommand": format!("[ ! -f {0} ] || exit 7; echo post > {1}", at("fail-post"), at("post")),
            "postStartCommand": "true"
        }))
        .unwrap();
        let login = "o/a";
        r.save_codespace(
            login,
            &Codespace {
                config: dc,
                workspace: workspace.clone(),
                ..Codespace::default()
            },
        );
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": login, "name": "a", "email": "a@x.example" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
            "state": "running", "started": 0
        }))
        .unwrap();
        // A new container: githostd's record as saved, from another start, and nothing outside the home.
        let new_container = |cut: Option<&str>| {
            let mut cs = r.codespace(login).unwrap();
            cs.boot = "another-container-start".into();
            if let Some(phase) = cut {
                cs.phase = Some(phase.into());
            }
            r.save_codespace(login, &cs);
            let _ = std::fs::remove_dir_all(&system);
        };
        let phase = || r.codespace(login).unwrap().phase;
        let failed = || r.codespace(login).unwrap().failed;
        let read = |name: &str| std::fs::read_to_string(system.join(name)).unwrap_or_default();

        r.apply_codespace(&s);
        assert_eq!(read("pkg"), "installed\n");
        assert_eq!(phase().as_deref(), Some("started"));

        // Woken in a new container: the package is there again, and every command ran once more.
        new_container(None);
        r.apply_codespace(&s);
        assert_eq!(read("pkg"), "installed\n", "after a new container");
        assert_eq!(read("updates"), "updated\n");
        assert_eq!(read("post"), "post\n");

        // githostd started again in the same container: nothing runs again.
        r.apply_codespace(&s);
        assert_eq!(read("updates"), "updated\n");

        // githostd stopped after onCreateCommand, and started again in the same container: it goes
        // on from updateContentCommand, never running onCreateCommand twice.
        let mut cs = r.codespace(login).unwrap();
        cs.phase = Some("created".into());
        r.save_codespace(login, &cs);
        std::fs::remove_file(system.join("pkg")).unwrap();
        std::fs::remove_file(system.join("post")).unwrap();
        r.apply_codespace(&s);
        assert_eq!(
            (read("pkg"), read("updates"), read("post")),
            ("".into(), "updated\nupdated\n".into(), "post\n".into())
        );
        assert_eq!(phase().as_deref(), Some("started"));

        // A container that ended partway: the next one sets it up whole.
        new_container(Some("created"));
        r.apply_codespace(&s);
        assert_eq!(
            (read("pkg"), read("updates"), read("post")),
            ("installed\n".into(), "updated\n".into(), "post\n".into())
        );
        assert_eq!(phase().as_deref(), Some("started"));

        // A command that fails on a wake: the log names it, and the next new container tries again.
        new_container(None);
        std::fs::create_dir_all(&system).unwrap();
        std::fs::write(system.join("fail-post"), "").unwrap();
        r.apply_codespace(&s);
        assert_eq!(failed().as_deref(), Some("postCreateCommand failed"));
        // Said of the machine it failed on, and not of the next until it has failed there too.
        let cs = r.codespace(login).unwrap();
        assert_eq!(
            setup_said(&cs, &cs.boot, None),
            Some(json!({ "failed": "postCreateCommand failed" }))
        );
        assert_eq!(setup_said(&cs, "the-next-container", None), None);
        let log = std::fs::read_to_string(r.codespace_path(login, "log")).unwrap();
        assert!(log.contains("postCreateCommand failed"), "{log}");
        // Not again in the same container.
        std::fs::remove_file(system.join("fail-post")).unwrap();
        r.apply_codespace(&s);
        assert_eq!((failed().is_some(), read("post")), (true, "".into()));
        new_container(None);
        r.apply_codespace(&s);
        assert_eq!((failed(), read("post")), (None, "post\n".into()));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_setup_says_why_it_was_skipped_and_the_size_its_file_asked_for() {
        let of = |config: serde_json::Value| Codespace {
            config: serde_json::from_value(config).unwrap(),
            ..Codespace::default()
        };
        let skipped = of(json!({ "recovery": true, "notes": ["It wasn't applied.", "more"] }));
        assert_eq!(
            setup_said(&skipped, "", Some("standard-1")),
            Some(json!({ "skipped": "It wasn't applied." }))
        );
        // A person who chose a larger machine has it for that, and not for the file.
        let asks = of(json!({ "size": "standard-3" }));
        assert_eq!(
            setup_said(&asks, "", Some("standard-3")),
            Some(json!({ "size": "standard-3" }))
        );
        assert_eq!(setup_said(&asks, "", Some("standard-4")), None);
        assert_eq!(setup_said(&of(json!({})), "", Some("standard-1")), None);
        for asked in [
            json!({ "by": "build" }),
            json!({ "by": "dockerComposeFile" }),
            json!({ "by": "image", "image": "redis:7" }),
        ] {
            assert_eq!(
                setup_said(&of(json!({ "imageMissing": asked })), "", None),
                Some(json!({ "image": asked }))
            );
        }
    }

    #[test]
    fn an_agent_is_told_how_to_start_its_repositorys_own_machine() {
        let w = Path::new("/srv/work/shop");
        let note = image_missing_note(
            w,
            ".devcontainer/api/devcontainer.json",
            &ImageAsked::Compose,
        );
        for has in [
            "containers from a Compose file",
            "devcontainer up --workspace-folder '/srv/work/shop' --config '/srv/work/shop/.devcontainer/api/devcontainer.json'\n",
            "known by their names inside",
        ] {
            assert!(note.contains(has), "{note}");
        }
        let note = image_missing_note(w, ".devcontainer.json", &ImageAsked::Build);
        assert!(
            !note.contains("--config") && note.contains("from a Dockerfile"),
            "{note}"
        );
    }

    /// The same file at the same commit, which may be applied now: its person has joined the organization since.
    #[test]
    fn a_file_that_may_be_applied_now_replaces_the_one_that_was_withheld() {
        let d = std::env::temp_dir().join(format!("githostd-allowed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let login = "o/a";
        std::fs::create_dir_all(&d).unwrap();
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let r = Runner::new(d.clone(), cfg, "t", None);
        let start = |recovery: bool| {
            let job: Job = serde_json::from_value(json!({
                "id": "j", "kind": "start", "session": "s1",
                "agent": { "login": login, "name": "a", "email": "a@x.example" },
                "goal": { "repo": "o/app", "number": 1 },
                "repos": [{ "url": "https://githost.example/o/app.git", "dir": "app" }],
                "devcontainer": { "hash": "h", "commit": "c", "recovery": recovery }
            }))
            .unwrap();
            r.keep_devcontainer(&job, Path::new("/w"));
            r.codespace(login).unwrap().config.recovery
        };
        assert!(start(true));
        assert!(!start(false));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn two_containers_on_one_kernel_are_two_starts() {
        let stat = |name: &str, start: u64| {
            format!(
                "1 ({name}) S 0 1 1 0 -1 4194560 990 0 8 0 2 1 0 0 20 0 1 0 {start} 2568192 400"
            )
        };
        let first = start_of("a-boot\n", &stat("tini", 5120));
        assert_eq!(first.as_deref(), Some("a-boot/5120"));
        // githostd started again in the same container.
        assert_eq!(first, start_of("a-boot\n", &stat("tini", 5120)));
        // The next container on the same host, and one on another kernel.
        assert_ne!(first, start_of("a-boot\n", &stat("tini", 9876)));
        assert_ne!(first, start_of("b-boot\n", &stat("tini", 5120)));
        // A process's name can hold what separates the fields.
        assert_eq!(first, start_of("a-boot", &stat("a) b (c", 5120)));
        // Not known: no start, so nothing is adopted.
        assert_eq!(start_of("", &stat("tini", 5120)), None);
        assert_eq!(start_of("a-boot", ""), None);
        assert_eq!(start_of("a-boot", "1 (tini) S 0 1"), None);
    }

    #[test]
    fn a_new_login_is_taken_on_under_its_generation_and_a_forgotten_one_goes() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let door = format!("http://{}", server.server_addr().to_ip().unwrap());
        let answers = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in [
                (204, ""),
                (
                    200,
                    r#"{"claudeAiOauth":{"accessToken":"b","refreshToken":"s","expiresAt":4102444800000},"generation":4}"#,
                ),
                (204, ""),
                (410, r#"{"gone":true}"#),
            ] {
                let mut rq = server.recv().unwrap();
                let mut got = String::new();
                let _ = rq.as_reader().read_to_string(&mut got);
                seen.push(format!("{} {} {got}", rq.method(), rq.url()));
                rq.respond(tiny_http::Response::from_string(body).with_status_code(status))
                    .unwrap();
            }
            seen
        });
        let d = std::env::temp_dir().join(format!("githostd-reseed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: door,
            }),
            ..Config::default()
        };
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        // A token that expired an hour ago, and Claude Code hasn't refreshed it: its own refresh
        // failed. The store is asked within seconds, not at the minute.
        let an_hour_ago = (crate::util::now() - 3600) * 1000;
        let old = json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": an_hour_ago } });
        crate::claude_login::write(&r.person, &old).unwrap();
        let ago = |d: Duration| Instant::now().checked_sub(d).unwrap();
        r.set_login(|l| {
            l.held = Some(Held {
                known: an_hour_ago,
                generation: 3,
                renewed: ago(LEASE_RETRY),
            })
        });
        r.keep_login();
        // Asked again within the retry: nothing.
        r.keep_login();
        // The owner set a new login: written, and the lease goes on under its generation.
        r.login.lock().unwrap().held.as_mut().unwrap().renewed = ago(LEASE_RETRY);
        r.keep_login();
        let now = crate::claude_login::read(&r.person).unwrap();
        assert_eq!(now["claudeAiOauth"]["accessToken"], "b");
        let lease: LeaseFile =
            serde_json::from_slice(&std::fs::read(d.join("githostd").join(LEASE_FILE)).unwrap())
                .unwrap();
        assert_eq!(
            (lease.held, lease.generation, lease.known),
            (true, 4, 4102444800000)
        );
        // Not expired now: renewed at the minute, under the new generation.
        r.keep_login();
        r.login.lock().unwrap().held.as_mut().unwrap().renewed = ago(LEASE_RENEW);
        r.keep_login();
        // The owner forgot it: the file goes, and nothing is held.
        r.login.lock().unwrap().held.as_mut().unwrap().renewed = ago(LEASE_RENEW);
        r.keep_login();
        assert!(!crate::claude_login::file(&r.person).exists());
        assert!(r.login.lock().unwrap().held.is_none());
        let seen = answers.join().unwrap();
        assert_eq!(
            seen,
            [
                r#"POST /claude-login/lease {"generation":3}"#,
                r#"POST /claude-login/lease {"generation":3}"#,
                r#"POST /claude-login/lease {"generation":4}"#,
                r#"POST /claude-login/lease {"generation":4}"#,
            ]
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_session_not_under_remote_control_spends_the_login_for_the_container_start() {
        let d = std::env::temp_dir().join(format!("githostd-others-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        std::fs::create_dir_all(d.join("work")).unwrap();
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                // Nothing answers here: the login is never asked for.
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let session = |rc: bool| -> Session {
            serde_json::from_value(json!({
                "session": "s1", "agent": { "login": "o/lead", "remote_control": rc },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n",
                "workdir": d.join("person/work"), "state": "asleep", "started": 0, "plugin": true
            }))
            .unwrap()
        };
        // A session not under Remote Control runs first in this container start.
        let _ = r.launch(&session(false), String::new(), &Default::default());
        assert!(r.login.lock().unwrap().others);
        // Then its owner turns Remote Control on: refused here, down the spent path.
        assert_eq!(
            r.launch(&session(true), String::new(), &Default::default())
                .err(),
            Some(SPENT.to_string())
        );
        let job: Job = serde_json::from_value(json!({
            "id": "j", "kind": "wake", "agent": { "login": "o/lead", "remote_control": true }
        }))
        .unwrap();
        assert!(r.needs_new_container(&job));
        assert!(r.login.lock().unwrap().spent);
        // Kept for a githostd started again in this container start.
        let again = adopt_login(&d.join("githostd"), &r.person);
        assert!(again.others && again.held.is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn a_secrets_folder_is_made_only_in_a_root_that_is_ours() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("githostd-shm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        // Made fresh, 0700, in a root it makes 0700.
        let root = base.join("ours");
        let d = private_dir_in(&root, "s1").unwrap();
        assert_eq!(d, root.join("s1"));
        for p in [&root, &d] {
            assert_eq!(
                std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        // Again: what was in it is gone.
        std::fs::write(d.join("secrets.sh"), "x").unwrap();
        let d = private_dir_in(&root, "s1").unwrap();
        assert!(!d.join("secrets.sh").exists());
        // A root someone else could write to, or a link to one: not trusted.
        let open = base.join("open");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(private_dir_in(&open, "s1").is_none());
        let link = base.join("link");
        std::os::unix::fs::symlink(&root, &link).unwrap();
        assert!(private_dir_in(&link, "s1").is_none());
        // Its name is stable: the same home, the same root.
        assert_eq!(shm_root(Path::new("/h")), shm_root(Path::new("/h")));
        assert_ne!(shm_root(Path::new("/h")), shm_root(Path::new("/g")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_connection_keeps_a_machine_up_that_was_running_already() {
        let d = crate::util::TestDir::new("githostd-connected");
        let r = Runner::new(d.join("githostd"), Config::default(), "t", None);
        let door = crate::machine_door::Door::new("k3y", OnDoor(r.clone())).unwrap();
        *r.machine_door.lock().unwrap() = Some(door.clone());
        assert!(!r.visiting());
        // Nobody asked for a visit: it was up for its agent, which falls asleep while somebody's command runs.
        let connected = door.hold();
        assert!(r.visiting());
        drop(connected);
        assert!(!r.visiting());
    }

    /// A person's codespace with two zones' files and an agent's session `s1`.
    fn codespace_with_zones(d: &Path) -> (Arc<Runner>, Session) {
        let zones = d.join("usr/share/zoneinfo");
        std::fs::create_dir_all(zones.join("Asia")).unwrap();
        std::fs::create_dir_all(d.join("work/.claude")).unwrap();
        for zone in ["Asia/Kathmandu", "Asia/Tokyo"] {
            std::fs::write(zones.join(zone), zone).unwrap();
        }
        let mut r = Runner::new(
            d.join("githostd"),
            Config {
                container: Some(crate::config::Container {
                    codespace: true,
                    gateway: "http://127.0.0.1:9".into(),
                    save_secs: 60,
                    claude_token: false,
                    login_door: String::new(),
                }),
                ..Config::default()
            },
            "t",
            None,
        );
        Arc::get_mut(&mut r).unwrap().root = d.to_path_buf();
        *r.mcp.lock().unwrap() = Some("http://127.0.0.1:9/mcp".into());
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/a" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n",
            "workdir": d.join("work"), "state": "running", "started": 0, "plugin": true
        }))
        .unwrap();
        (r, s)
    }

    /// The `env` of the settings a session is given.
    fn settings_env(r: &Runner, s: &Session) -> serde_json::Value {
        let (settings, _) = r.files(s, &s.cwd()).unwrap();
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(settings).unwrap()).unwrap();
        settings["env"].clone()
    }

    #[test]
    fn a_session_and_its_persons_terminals_keep_the_persons_clock_and_a_tz_set_on_purpose_stands() {
        let d = crate::util::TestDir::new("githostd-clock");
        let (r, s) = codespace_with_zones(&d);
        let tz = || settings_env(&r, &s)["TZ"].as_str().map(String::from);
        let is = |zone: &str| Some(zone.to_string());
        let told = || r.telling_clock(&s, "Go".into()) != "Go";
        // Nothing known of its person's: the machine's, and it's told so.
        assert_eq!(tz(), None);
        assert!(told());
        r.zones
            .lock()
            .unwrap()
            .insert("s1".into(), "Asia/Kathmandu".into());
        assert_eq!(tz(), is("Asia/Kathmandu"));
        assert!(!told());
        // Claude Code's daemon keeps what it's started with, for every session after.
        assert!(!r.base_env().iter().any(|(k, _)| k == "TZ"));
        // A secret, then the repository's own settings.
        let given = vec![("TZ".to_string(), "Asia/Tokyo".to_string())];
        r.given.lock().unwrap().insert("s1".into(), given);
        assert_eq!(tz(), is("Asia/Tokyo"));
        r.given.lock().unwrap().clear();
        assert_eq!(tz(), is("Asia/Kathmandu"));
        // A secret taken away is set empty from then on where nothing else sets it, which isn't what's asked here.
        r.had.lock().unwrap().clear();
        let own = d.join("work/.claude/settings.json");
        std::fs::write(&own, r#"{"env":{"TZ":"Asia/Tokyo"}}"#).unwrap();
        assert_ne!(tz(), is("Asia/Kathmandu"));
        std::fs::remove_file(&own).unwrap();
        // The person's terminals keep the zone their last call said, wherever their agent's is from.
        let mine = || {
            let env = r.door_env(None).unwrap();
            env.into_iter().find(|(k, _)| k == "TZ").map(|(_, v)| v)
        };
        assert_eq!(mine(), None);
        let door = OnDoor(r.clone());
        crate::machine_door::Machine::in_zone(&door, "Asia/Tokyo");
        assert_eq!(mine(), is("Asia/Tokyo"));
        crate::machine_door::Machine::in_zone(&door, "Asia/Nowhere");
        assert_eq!(mine(), None);
        crate::machine_door::Machine::in_zone(&door, "Asia/Tokyo");
        // An image with a clock of its own keeps it, for both.
        std::fs::create_dir_all(d.join("etc")).unwrap();
        std::fs::write(d.join("etc/localtime"), "Europe/Kyiv").unwrap();
        assert_eq!(mine(), None);
        assert_eq!(tz(), None);
    }

    #[test]
    fn what_a_codespaces_setup_sets_is_in_every_command_of_its_person_and_their_agents() {
        let d = crate::util::TestDir::new("githostd-setups-env");
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let kept = json!({
            "name": "harbor", "repository": "ada/harbor", "setup": { "state": "done" },
            "workspace": d.join("work"), "phase": "started", "feature_env": [], "started_in": "",
            "devcontainer": { "containerEnv": {
                "TZ": "Asia/Tokyo", "DB": "at ${localEnv:DB_URL}", "KEY": "the setup's"
            } },
        });
        std::fs::write(d.join("githostd/own-codespace.json"), kept.to_string()).unwrap();
        let (mut r, s) = codespace_with_zones(&d);
        Arc::get_mut(&mut r).unwrap().persons_secrets = vec![
            ("DB_URL".into(), "postgres://ada".into()),
            ("KEY".into(), "ada's".into()),
        ];
        let kathmandu = "Asia/Kathmandu".to_string();
        r.zones
            .lock()
            .unwrap()
            .insert("s1".into(), kathmandu.clone());
        *r.persons_zone.lock().unwrap() = Some(kathmandu);
        let mine = r.door_env(None).unwrap();
        let mine = |k: &str| {
            let one: Vec<_> = mine.iter().filter(|(n, _)| n == k).collect();
            assert_eq!(one.len(), 1, "{k}");
            one[0].1.clone()
        };
        assert_eq!(mine("TZ"), "Asia/Tokyo");
        // As in a shell there, and their own secret stands.
        assert_eq!(mine("DB"), "at postgres://ada");
        assert_eq!(mine("KEY"), "ada's");
        // An agent's has the same setup, and nothing of its person's secrets through it.
        let agents = settings_env(&r, &s);
        assert_eq!(agents["TZ"], "Asia/Tokyo");
        assert_eq!(agents["DB"], "at ");
        assert_eq!(agents["KEY"], "the setup's");
        assert_eq!(r.telling_clock(&s, "Go".into()), "Go");
    }

    #[cfg(unix)]
    #[test]
    fn secrets_are_only_in_memory_and_of_the_last_launch_and_sign_in_ones_only_for_commands() {
        let d = std::env::temp_dir().join(format!("githostd-secrets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(shm_root(&d.join("githostd")));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        std::fs::create_dir_all(d.join("work")).unwrap();
        let machine = |codespace| crate::config::Container {
            codespace,
            gateway: "http://127.0.0.1:9".into(),
            save_secs: 60,
            claude_token: false,
            login_door: String::new(),
        };
        let cfg = Config {
            container: Some(machine(false)),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        let give = |r: &Runner, whose: &str, given: &[(&str, &str)]| {
            let given = given.iter().map(|(k, v)| (k.to_string(), v.to_string()));
            let mut all = r.given.lock().unwrap();
            all.insert(whose.into(), given.collect());
        };
        // GIT_PAGER is one githostd's own settings set, and AI_AGENT one it empties.
        give(
            &r,
            "",
            &[
                ("DB_URL", "postgres://s3cret"),
                ("GITHUB_TOKEN", "ghp_its"),
                ("ANTHROPIC_API_KEY", "sk-it's"),
                ("GIT_PAGER", "less"),
                ("AI_AGENT", "x"),
            ],
        );
        *r.mcp.lock().unwrap() = Some("http://127.0.0.1:9/mcp".into());
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/a" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n",
            "workdir": d.join("person/work"), "state": "running", "started": 0, "plugin": true
        }))
        .unwrap();
        let (sp, mp) = r.files(&s, &s.cwd()).unwrap();
        let saved = r.files_dir(&s).join("settings.json");
        for f in [&saved, &mp] {
            let text = std::fs::read_to_string(f).unwrap();
            assert!(
                !text.contains("s3cret") && !text.contains("sk-it"),
                "{text}"
            );
        }
        // Claude Code's daemon has none of them, since it would give them to every session after.
        let launch = r.base_env();
        assert!(
            !launch
                .iter()
                .any(|(k, _)| k == "DB_URL" || k == "ANTHROPIC_API_KEY")
        );
        // The sign-in one reaches the agent's commands through CLAUDE_ENV_FILE, private to it.
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&sp).unwrap()).unwrap();
        let envf = PathBuf::from(settings["env"]["CLAUDE_ENV_FILE"].as_str().unwrap());
        // The settings it's launched with are beside it, with the rest, over nothing githostd set itself.
        assert_eq!(sp, envf.with_file_name("settings.json"));
        for (k, v) in [
            ("DB_URL", "postgres://s3cret"),
            ("GITHUB_TOKEN", "ghp_its"),
            ("GIT_PAGER", "cat"),
            ("AI_AGENT", ""),
        ] {
            assert_eq!(settings["env"][k], v, "{k}");
        }
        assert!(settings["env"].get("ANTHROPIC_API_KEY").is_none());
        // In memory where there's a tmpfs, never on the disk a snapshot takes; else the session's
        // temporary folder.
        if on_tmpfs(Path::new(SHM)) {
            assert!(envf.starts_with(shm_root(&d.join("githostd"))), "{envf:?}");
        } else {
            assert!(envf.starts_with(d.join("githostd").join("tmp")), "{envf:?}");
        }
        assert_eq!(
            std::fs::read_to_string(envf.with_file_name(SECRETS_NOW)).unwrap(),
            "export DB_URL='postgres://s3cret'\nexport GITHUB_TOKEN='ghp_its'\nexport ANTHROPIC_API_KEY='sk-it'\\''s'\n"
        );
        use std::os::unix::fs::PermissionsExt;
        for f in [&sp, &envf, &envf.with_file_name(SECRETS_NOW)] {
            let mode = std::fs::metadata(f).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{f:?}");
        }
        // The machine door's shell gets them all, and not the session's env file.
        r.with_state(|st| {
            st.sessions.insert("s1".into(), s.clone());
        });
        let door = r.door_env(None).unwrap();
        assert!(door.contains(&("DB_URL".into(), "postgres://s3cret".into())));
        assert!(door.contains(&("ANTHROPIC_API_KEY".into(), "sk-it's".into())));
        assert!(!door.iter().any(|(k, _)| k == "CLAUDE_ENV_FILE"));
        assert_eq!(r.door_folder(None).unwrap(), s.workdir);
        // Launched again without one: it's in neither file.
        give(&r, "", &[("LATER", "l")]);
        assert_eq!(r.files(&s, &s.cwd()).unwrap().0, sp);
        for f in [&sp, &envf.with_file_name(SECRETS_NOW)] {
            let text = std::fs::read_to_string(f).unwrap();
            assert!(text.contains("LATER") && !text.contains("s3cret"), "{text}");
        }
        // A name it had is empty, unless the machine's image sets that name itself: then it's the image's again.
        let mut env = json!({ "SET": "githostd's" });
        let had = ["DB_URL", "NODE_ENV", "SET"].map(String::from).into();
        not_given(&mut env, &had, &[("NODE_ENV".into(), "production".into())]);
        assert_eq!(
            env,
            json!({ "SET": "githostd's", "DB_URL": "", "NODE_ENV": "production" })
        );
        // In a person's codespace the machine's own shell has nothing of the agent's.
        let value = |env: &[(String, String)], name: &str| {
            let found = env.iter().find(|(k, _)| k == name);
            found.map(|(_, v)| v.clone())
        };
        Arc::get_mut(&mut r).unwrap().cfg.container = Some(machine(true));
        *r.persons_login.lock().unwrap() = Some("ada".into());
        r.given.lock().unwrap().clear();
        Arc::get_mut(&mut r).unwrap().persons_secrets = vec![
            ("DB_URL".into(), "postgres://ada".into()),
            ("GH_TOKEN".into(), "ghp_ada".into()),
        ];
        // Set empty for an agent, and in nothing it starts with.
        r.files(&s, &s.cwd()).unwrap();
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
        // In a container its commands read a second file as each runs, there with nothing in it yet.
        let envf = PathBuf::from(settings["env"]["CLAUDE_ENV_FILE"].as_str().unwrap());
        let read = || {
            let out = crate::sys::command("sh")
                .arg("-ec")
                .arg(format!(". '{}'; echo \"$LATER\"", envf.display()))
                .env_remove("LATER")
                .output()
                .unwrap();
            assert!(out.status.success());
            String::from_utf8(out.stdout).unwrap()
        };
        assert_eq!(read(), "\n");
        let now = envf.with_file_name(SECRETS_NOW);
        let there = r.secrets_there(&s).unwrap();
        assert_eq!(there, envf.parent().unwrap());
        let later = vec![("LATER".into(), "it's here".into())];
        r.given.lock().unwrap().insert("s1".into(), later);
        assert_eq!(r.write_sourced(&s, &there).unwrap(), now);
        assert_eq!(read(), "it's here\n");
        r.given.lock().unwrap().clear();
        std::fs::remove_file(&now).unwrap();
        assert_eq!(read(), "\n");
        assert!(r.secrets_there(&s).is_none());
        for k in ["DB_URL", "GH_TOKEN"] {
            assert_eq!(settings["env"][k], "", "{k}");
        }
        let launch = r.base_env();
        assert_eq!(value(&launch, "DB_URL"), None);
        let mine = r.door_env(None).unwrap();
        let agents = r.door_env(Some("s1")).unwrap();
        let of_agent = settings["env"].as_object().unwrap();
        for (k, v) in of_agent.iter().filter(|(k, _)| *k != "CLAUDE_ENV_FILE") {
            let v = v.as_str().map(String::from);
            if k != "GITHOST_SESSION" {
                assert_eq!(value(&agents, k), v, "{k}");
            }
            // Only what the machine itself has, some of which (PATH, HOME) an agent's settings repeat
            // (and githost's address, which gh.sh needs in both).
            // (and how the person's own git signs in to githost as them, `persons_git`).
            if !["GITHOST_URL", "GITHOST_SESSION", "DB_URL", "GH_TOKEN"].contains(&k.as_str())
                && !k.starts_with("GIT_CONFIG_")
            {
                assert_eq!(value(&mine, k), value(&launch, k), "{k}");
            }
        }
        assert!(
            value(&agents, "GIT_AUTHOR_NAME")
                .or(value(&agents, "GIT_CONFIG_GLOBAL"))
                .is_some()
        );
        assert!(
            value(&mine, "GIT_AUTHOR_NAME")
                .or(value(&mine, "GIT_CONFIG_GLOBAL"))
                .is_none()
        );
        // The person's secrets are in their terminal, and no agent's.
        assert_eq!(value(&mine, "DB_URL").as_deref(), Some("postgres://ada"));
        assert_eq!(value(&mine, "GH_TOKEN").as_deref(), Some("ghp_ada"));
        assert_eq!(value(&agents, "DB_URL").as_deref(), Some(""));
        assert_eq!(value(&agents, "GH_TOKEN").as_deref(), Some(""));
        // The prompt names the person in their terminal, and nobody in an agent's.
        assert_eq!(value(&mine, "GITHUB_USER").as_deref(), Some("ada"));
        assert_eq!(value(&agents, "GITHUB_USER"), None);
        // What the person saves in their terminal goes in their home, never an agent's folder.
        assert_eq!(value(&mine, "GITHOST_URL"), value(&agents, "GITHOST_URL"));
        assert!(value(&mine, "GITHOST_URL").is_some());
        for k in ["XDG_CONFIG_HOME", "GH_CONFIG_DIR"] {
            assert!(of_agent.contains_key(k), "{k}");
            assert_eq!(value(&mine, k), None, "{k}");
        }
        assert_ne!(r.door_folder(None).unwrap(), s.workdir);
        assert_eq!(r.door_folder(Some("s1")).unwrap(), s.workdir);
        // One that isn't here, or whose settings can't be read, is refused, never the person's.
        assert!(r.door_env(Some("s2")).is_err() && r.door_folder(Some("s2")).is_err());
        std::fs::remove_file(&saved).unwrap();
        assert!(r.door_env(Some("s1")).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn an_agents_own_container_denies_its_tools_nothing_and_leaves_the_sandbox_to_its_program() {
        let d = std::env::temp_dir().join(format!("githostd-own-machine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("work")).unwrap();
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://gateway.internal".into(),
                save_secs: 60,
                claude_token: false,
                login_door: "http://login.internal".into(),
            }),
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg, "t", None);
        *r.mcp.lock().unwrap() = Some("http://127.0.0.1:9/mcp".into());
        *r.sandbox_helper.lock().unwrap() = "tcp:127.0.0.1:7702".into();
        for remote_control in [false, true] {
            let s: Session = serde_json::from_value(json!({
                "session": "s1", "agent": { "login": "o/a", "remote_control": remote_control },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n",
                "workdir": d.join("work"), "state": "running", "started": 0, "plugin": true
            }))
            .unwrap();
            let (sp, _) = r.files(&s, &s.cwd()).unwrap();
            let v: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&sp).unwrap()).unwrap();
            assert!(v["permissions"].get("deny").is_none(), "{v}");
            assert!(v["sandbox"].get("enabled").is_none(), "{v}");
            // Where its program turns the sandbox on, its git still reaches githostd's helper.
            assert!(
                v["sandbox"]["network"]["allowedDomains"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("127.0.0.1:7702")),
                "{v}"
            );
            assert!(
                v["env"]["GIT_CONFIG_VALUE_1"]
                    .as_str()
                    .unwrap()
                    .contains("tcp:127.0.0.1:7702"),
                "{v}"
            );
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// What one agent could act as another with is closed to it, limited by its person or not; where it's limited, so
    /// is all of githost-runner's folder but its own part.
    #[cfg(unix)]
    #[test]
    fn a_session_is_given_what_closes_the_other_agents_here_to_it() {
        let d = crate::util::TestDir::new("githostd-apart");
        let d = d.canonicalize().unwrap();
        let home = d.join("home");
        let work = home.join("agents/o-a");
        std::fs::create_dir_all(&work).unwrap();
        let project = home.join("projects/0011223344556677-web");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("runner-token"), "t").unwrap();
        let r = Runner::new(home.clone(), Config::default(), "t", None);
        *r.mcp.lock().unwrap() = Some("http://127.0.0.1:9/mcp".into());
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/a" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n",
            "workdir": work, "state": "running", "started": 0, "plugin": true
        }))
        .unwrap();
        let given = || {
            let (sp, _) = r.files(&s, &s.cwd()).unwrap();
            let v: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&sp).unwrap()).unwrap();
            let kept: crate::apart::Apart =
                serde_json::from_slice(&std::fs::read(sp.with_file_name("apart.json")).unwrap())
                    .unwrap();
            // Commands are held to all of it wherever there's a sandbox, whoever turned it on.
            let files = &v["sandbox"]["filesystem"];
            assert_eq!(files["denyRead"], json!([home]), "{v}");
            assert!(
                files["allowRead"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(work)),
                "{v}"
            );
            assert!(
                v["hooks"]["PreToolUse"].to_string().contains("--apart"),
                "{v}"
            );
            (v, kept)
        };
        let denies = |v: &serde_json::Value, rule: String| {
            v["permissions"]["deny"]
                .as_array()
                .unwrap()
                .contains(&json!(rule))
        };
        let reads = |kept: &crate::apart::Apart, p: &Path| {
            kept.refusal(
                &json!({ "tool_name": "Read", "tool_input": { "file_path": p }, "cwd": work }),
            )
            .is_none()
        };
        let keys = [
            home.join("state.json"),
            home.join("runner-token"),
            home.join("sessions/s1/settings.json"),
            home.join("sessions/s2/settings.json"),
            project.join("state.json"),
            project.join("runner-token"),
            project.join("sessions/s3/settings.json"),
        ];
        let theirs = home.join("agents/o-b/.claude/settings.json");
        let own = [
            work.join("a.txt"),
            home.join("sessions/s1/env.sh"),
            home.join("sessions/s1/gitconfig"),
            home.join("tmp/s1/x"),
            home.join("plugin/an-older-one/skills/x/SKILL.md"),
        ];
        // Whatever their person set, or nothing.
        let (v, kept) = given();
        for h in [&home, &home.join("projects/*")] {
            for k in ["sessions/*/settings.json", "state.json", "runner-token"] {
                assert!(
                    denies(&v, crate::agents_settings::no_read(&h.join(k))),
                    "{v}"
                );
            }
        }
        assert!(keys.iter().all(|k| !reads(&kept, k)), "{kept:?}");
        assert!(own.iter().all(|k| reads(&kept, k)), "{kept:?}");
        // An agent nothing limits reaches what its person can.
        assert!(reads(&kept, &theirs), "{kept:?}");
        std::fs::write(
            home.join("settings.json"),
            r#"{"sandbox":{"enabled":true}}"#,
        )
        .unwrap();
        let (v, kept) = given();
        assert!(keys.iter().all(|k| !reads(&kept, k)), "{kept:?}");
        assert!(own.iter().all(|k| reads(&kept, k)), "{kept:?}");
        assert!(!reads(&kept, &theirs), "{kept:?}");
        assert!(!reads(&kept, &home.join("tmp/s2/x")), "{kept:?}");
        assert!(reads(&kept, &home.join("settings.json")), "{kept:?}");
        for p in [".mcp.json", ".claude/**"] {
            assert!(
                denies(&v, crate::agents_settings::no_edit(&work.join(p))),
                "{v}"
            );
        }
    }

    #[test]
    fn a_person_who_limits_agents_hears_where_their_folders_cant_be_closed() {
        let d = crate::util::TestDir::new("githostd-open-root");
        let home = d.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let with = |root: PathBuf| {
            let cfg = Config {
                root: Some(root),
                ..Config::default()
            };
            Runner::new(home.clone(), cfg, "t", None).agents_open()
        };
        let person = crate::util::person_home();
        // Nobody limited them, so nothing's promised.
        assert_eq!(with(person.clone()), None);
        std::fs::write(home.join("settings.json"), "{}").unwrap();
        assert!(with(person).is_some_and(|w| w.contains("`root`")));
        assert_eq!(with(d.join("agents")), None);
    }

    #[test]
    fn a_session_from_before_keys_were_closed_gets_a_new_one_once() {
        let d = crate::util::TestDir::new("githostd-key-apart");
        let r = Runner::new(d.join("home"), Config::default(), "t", None);
        let mut s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/a" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "old",
            "workdir": d.join("work"), "state": "asleep", "started": 0
        }))
        .unwrap();
        r.with_state(|st| st.sessions.insert("s1".into(), s.clone()));
        r.key_apart(&mut s);
        let new = s.nonce.clone();
        assert!(new.len() == 48, "{new}");
        // The old one opens nothing, and the new one does.
        let kept = r.state.lock().unwrap().sessions["s1"].clone();
        assert!(kept.nonce == new && kept.apart);
        assert!(r.creds.read().unwrap().get("old").is_none());
        assert!(r.creds.read().unwrap().contains_key(&new));
        r.key_apart(&mut s);
        assert_eq!(s.nonce, new);
    }

    #[cfg(unix)]
    #[test]
    fn a_session_in_a_persons_codespace_runs_claude_code_as_it_is() {
        let d = std::env::temp_dir().join(format!(
            "githostd-codespace-as-it-is-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&d);
        // githostd's folder and the session's are in the person's home, as in a codespace.
        for f in ["person/.githostd", "person/work", "person/.claude"] {
            std::fs::create_dir_all(d.join(f)).unwrap();
        }
        std::fs::write(d.join("person/.git-credentials"), "x").unwrap();
        // As githost starts one, so that what a codespace's own config says is what's tried.
        let cfg = crate::config::tests::container(&[("GITHOST_MACHINE", "codespace")]);
        let mut r = Runner::new(d.join("person/.githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        assert!(r.cfg.persons());
        *r.mcp.lock().unwrap() = Some("http://127.0.0.1:9/mcp".into());
        let s: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/a" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n",
            "workdir": d.join("person/work"), "state": "running", "started": 0, "plugin": true
        }))
        .unwrap();
        let (sp, _) = r.files(&s, &s.cwd()).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(&sp).unwrap()).unwrap();
        // The person's own sandbox setting, their permissions and Claude Code's classifier: nothing hidden or denied
        // but githostd's own keys, and no hook but the one that stops it once githostd is gone and holds the same.
        let sandbox = &v["sandbox"];
        for k in ["enabled", "allowUnsandboxedCommands", "failIfUnavailable"] {
            assert!(sandbox.get(k).is_none(), "{sandbox}");
        }
        assert!(
            sandbox["filesystem"].get("denyWrite").is_none(),
            "{sandbox}"
        );
        let home = d.join("person/.githostd").canonicalize().unwrap();
        let hidden = sandbox["filesystem"]["denyRead"].as_array().unwrap();
        assert!(hidden.contains(&json!(home)), "{sandbox}");
        assert!(!hidden.contains(&json!(d.join("person"))), "{sandbox}");
        assert_eq!(v["permissions"]["allow"], json!(["mcp__githost"]), "{v}");
        assert_eq!(v["permissions"]["deny"], json!(r.closed_keys()), "{v}");
        assert!(v.get("claudeMdExcludes").is_none(), "{v}");
        let hooks = v["hooks"]["PreToolUse"].to_string();
        assert!(
            hooks.contains(" alive ") && !hooks.contains(" guard "),
            "{hooks}"
        );
        assert!(!sp.with_file_name("walls.json").exists());
        // One given here would win over the person's own.
        assert_eq!(r.claude.permission_mode, None);
        // The model to go on with is given where githost says one, and gives way to the repository's own.
        assert!(v.get("fallbackModel").is_none(), "{v}");
        let mut s = s;
        s.agent.fallback_model = Some("claude-opus-5-5".into());
        let given = || {
            let (sp, _) = r.files(&s, &s.cwd()).unwrap();
            let v: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&sp).unwrap()).unwrap();
            v.get("fallbackModel").cloned()
        };
        assert_eq!(given(), Some(json!(["claude-opus-5-5"])));
        std::fs::create_dir_all(d.join("person/work/.claude")).unwrap();
        let own = d.join("person/work/.claude/settings.json");
        std::fs::write(&own, r#"{"fallbackModel":["claude-sonnet-5-6"]}"#).unwrap();
        assert_eq!(given(), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn how_many_agents_it_takes_is_read_again_from_its_settings() {
        let d =
            std::env::temp_dir().join(format!("githostd-reads-capacity-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let is = |text: &str| std::fs::write(d.join("config.json"), text).unwrap();
        is(r#"{ "host": "https://h.example", "capacity": 4 }"#);
        let cfg = Config::load(&d).unwrap();
        let r = Runner::new(d.clone(), cfg, "t", None);
        assert_eq!(r.capacity(), 4);
        is(r#"{ "host": "https://h.example", "capacity": 6 }"#);
        assert_eq!(r.capacity(), 6);
        assert_eq!(r.said()["capacity"], 6, "and githost hears of it");
        is("{ half saved");
        assert_eq!(r.capacity(), 4, "as it was when it started");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_session_marked_running_whose_process_is_gone_can_still_be_woken() {
        let d = std::env::temp_dir().join(format!("githostd-capacity-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let cfg = Config {
            capacity: 1,
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg, "t", None);
        let session = |id: &str, login: &str| -> Session {
            serde_json::from_value(json!({
                "session": id, "agent": { "login": login },
                "native": { "id": "", "session_id": format!("n-{id}") }, "nonce": "n",
                "workdir": d.join(id), "state": "running", "started": 0, "plugin": true
            }))
            .unwrap()
        };
        // A container started again: its state says running, and no process is.
        r.with_state(|st| {
            st.sessions.insert("s1".into(), session("s1", "o/a"));
        });
        assert!(r.at_capacity().is_err(), "a new session has no room");
        assert!(r.at_capacity_besides("s1").is_ok(), "its own wake does");
        r.with_state(|st| {
            st.sessions.insert("s2".into(), session("s2", "o/b"));
        });
        assert!(
            r.at_capacity_besides("s1").is_err(),
            "another running session still takes the place"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_session_not_under_remote_control_never_starts_beside_the_owners_login() {
        let d = std::env::temp_dir().join(format!("githostd-reverse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        std::fs::create_dir_all(d.join("work")).unwrap();
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: false,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let held = |r: &Runner| {
            crate::claude_login::write(
                &r.person,
                &json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": 5 } }),
            )
            .unwrap();
            r.set_login(|l| {
                l.held = Some(Held {
                    known: 5,
                    generation: 3,
                    renewed: Instant::now(),
                });
                l.spent = false;
            });
        };
        let session: Session = serde_json::from_value(json!({
            "session": "s1", "agent": { "login": "o/lead", "remote_control": false },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n",
            "workdir": d.join("person/work"), "state": "asleep", "started": 0, "plugin": true
        }))
        .unwrap();
        // A session under Remote Control held the login; its owner turned it off, and it wakes.
        held(&r);
        assert_eq!(
            r.launch(&session, String::new(), &Default::default()).err(),
            Some(SPENT.to_string())
        );
        // The file was gone before the launch returned, and nothing is held.
        assert!(!crate::claude_login::file(&r.person).exists());
        let l = r.login.lock().unwrap();
        assert!(l.held.is_none() && l.spent && !l.others);
        drop(l);
        // The job's way: given back before the job runs, and it comes to a new container.
        held(&r);
        let job: Job = serde_json::from_value(json!({
            "id": "j", "kind": "wake", "agent": { "login": "o/lead", "remote_control": false }
        }))
        .unwrap();
        assert!(r.needs_new_container(&job));
        assert!(!crate::claude_login::file(&r.person).exists());
        // Nothing of the login here: a session not under Remote Control goes ahead.
        let mut stop = job.clone();
        stop.kind = "stop".into();
        assert!(!r.needs_new_container(&stop));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_codespace_never_touches_its_persons_sign_in() {
        let d = std::env::temp_dir().join(format!("githostd-codespace-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        std::fs::create_dir_all(d.join("work")).unwrap();
        let cfg = Config {
            // No Claude Code here, so a launch goes as far as starting it.
            claude: d.join("no-claude").display().to_string(),
            container: Some(crate::config::Container {
                codespace: true,
                // Nothing answers here, and nothing of the sign-in may be sent.
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let theirs =
            json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": 5 } });
        crate::claude_login::write(&r.person, &theirs).unwrap();
        let as_it_was = std::fs::read(crate::claude_login::file(&r.person)).unwrap();
        for remote_control in [false, true] {
            let session: Session = serde_json::from_value(json!({
                "session": "s1", "agent": { "login": "o/lead", "remote_control": remote_control },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n",
                "workdir": d.join("person/work"), "state": "asleep", "started": 0, "plugin": true
            }))
            .unwrap();
            assert_ne!(
                r.launch(&session, String::new(), &Default::default()).err(),
                Some(SPENT.to_string())
            );
            let job: Job = serde_json::from_value(json!({
                "id": "j", "kind": "wake",
                "agent": { "login": "o/lead", "remote_control": remote_control }
            }))
            .unwrap();
            assert!(!r.needs_new_container(&job));
        }
        r.keep_login();
        r.give_back_login();
        assert_eq!(
            std::fs::read(crate::claude_login::file(&r.person)).unwrap(),
            as_it_was
        );
        assert!(!r.login.lock().unwrap().spent);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A codespace's person's own terminal signs in to githost as them, through githostd at its own address.
    /// The page's Commit and push (the machine door's commit, commit.rs) runs git with the person's own terminal's
    /// environment, so its push signs in to githost as them through githostd's socket, as their terminal's does.
    #[cfg(unix)]
    #[test]
    fn a_codespaces_page_pushes_as_its_person() {
        let d = std::env::temp_dir().join(format!("githostd-page-push-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        // A socket's path is short (104 bytes on a Mac), and a temporary folder can be long.
        let socket = PathBuf::from("/tmp").join(format!("ghd-push-{}.sock", std::process::id()));
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let host = format!("http://{}", server.server_addr().to_ip().unwrap());
        // githost: the gateway's credential call, and git over HTTP, which asks for a sign-in first and is told
        // no once it has sent one, so what it sent is all there is to see.
        let sent = std::thread::spawn(move || {
            let mut sent = None;
            for rq in server.incoming_requests() {
                let url = rq.url().to_string();
                if url == "/api/runner/credential" {
                    let body = json!({ "token": "ghm_theirs", "expires_at": now() + 3600, "login": "ada" });
                    rq.respond(tiny_http::Response::from_string(body.to_string()))
                        .unwrap();
                    continue;
                }
                let auth = rq
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("authorization"))
                    .map(|h| h.value.to_string());
                if auth.is_none() {
                    let ask = tiny_http::Header::from_bytes(
                        "WWW-Authenticate",
                        "Basic realm=\"githost\"",
                    )
                    .unwrap();
                    rq.respond(tiny_http::Response::empty(401).with_header(ask))
                        .unwrap();
                    continue;
                }
                sent = auth;
                rq.respond(tiny_http::Response::empty(403)).unwrap();
                break;
            }
            sent
        });
        let cfg = Config {
            host: host.clone(),
            helper: Some(socket.display().to_string()),
            claude: d.join("no-claude").display().to_string(),
            container: Some(crate::config::Container {
                codespace: true,
                gateway: host.clone(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        // githostd's own program answers git's helper, as it does in a codespace: the one cargo built beside this
        // test (target/<profile>/githost-runner), which `cargo test -p githostd` builds.
        let exe = std::env::current_exe().unwrap();
        let built = exe
            .parent()
            .and_then(Path::parent)
            .unwrap()
            .join("githost-runner");
        assert!(built.exists(), "{} isn't built", built.display());
        Arc::get_mut(&mut r).unwrap().exe = built;
        r.bind_helper().unwrap();
        let clone = d.join("work");
        let git = |args: &[&str]| {
            assert!(
                crate::sys::command("git")
                    .args(args)
                    .current_dir(&clone)
                    .status()
                    .unwrap()
                    .success()
            );
        };
        std::fs::create_dir_all(&clone).unwrap();
        git(&["init", "-q", "-b", "main"]);
        git(&["remote", "add", "origin", &format!("{host}/o/r.git")]);
        std::fs::write(clone.join("a.txt"), "a").unwrap();
        let page = crate::commit::Git {
            clone: &clone,
            env: r.door_env(None).unwrap(),
            by: ("Ada".into(), "ada@example.com".into()),
        };
        let ask: crate::commit::Ask =
            serde_json::from_value(json!({ "files": ["a.txt"], "message": "a", "push": true }))
                .unwrap();
        let mut said = String::new();
        let done = page.go(&ask, &mut |l| said.push_str(l)).unwrap();
        assert!(done.commit.is_some() && !done.pushed, "{said}");
        let basic = format!("Basic {}", crate::machine_door::base64(b"ada:ghm_theirs"));
        assert_eq!(sent.join().unwrap(), Some(basic), "{said}");
        let _ = std::fs::remove_file(&socket);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_codespaces_person_gets_their_own_credential_from_githostd() {
        let d = std::env::temp_dir().join(format!("githostd-persons-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let gateway = format!("http://{}", server.server_addr().to_ip().unwrap());
        let soon = now() + 3600;
        let answers = [
            (
                200,
                json!({ "token": "ghm_theirs", "expires_at": soon, "login": "ada" }),
            ),
            (
                200,
                json!({ "token": null, "why": "not-allowed", "by": "acme" }),
            ),
            (
                503,
                json!({ "error": "githost couldn't check this codespace's access just now" }),
            ),
        ];
        let asked = std::thread::spawn(move || {
            let mut paths = vec![];
            for (status, body) in answers {
                let rq = server.recv().unwrap();
                paths.push(format!("{} {}", rq.method(), rq.url()));
                rq.respond(
                    tiny_http::Response::from_string(body.to_string()).with_status_code(status),
                )
                .unwrap();
            }
            paths
        });
        let cfg = |codespace: bool| Config {
            claude: d.join("no-claude").display().to_string(),
            container: Some(crate::config::Container {
                codespace,
                gateway: gateway.clone(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg(true), "t", None);
        let by = crate::helper::Asker::Git;
        let given = Ok(("ada".to_string(), "ghm_theirs".to_string()));
        // Asked as no session, at either of githostd's addresses.
        assert_eq!(r.lookup("", by), given);
        // Kept while it has time left.
        assert_eq!(r.lookup("", by), given);
        assert_eq!(
            r.lookup("someone-else", by).unwrap_err(),
            crate::helper::NOT_HERE
        );
        // A refusal says who decided; githost not answering says to try again, never that access ended.
        r.persons.lock().unwrap().as_mut().unwrap().1.expires_at = now() + 60;
        assert_eq!(
            r.lookup("", by).unwrap_err(),
            "acme doesn't allow codespaces on this repository"
        );
        let e = r.lookup("", by).unwrap_err();
        assert!(e.contains("try again"), "{e}");
        assert_eq!(
            asked.join().unwrap(),
            vec!["POST /api/runner/credential"; 3]
        );
        // Git in its terminal asks githostd for githost only.
        let mine = r.door_env(None).unwrap();
        let value = |env: &[(String, String)], name: &str| {
            env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
        };
        assert_eq!(value(&mine, "GITHOST_SESSION"), None);
        let host = r.cfg.host().to_string();
        assert_eq!(value(&mine, "GIT_CONFIG_COUNT").as_deref(), Some("2"));
        for i in 0..2 {
            assert_eq!(
                value(&mine, &format!("GIT_CONFIG_KEY_{i}")),
                Some(format!("credential.{host}.helper"))
            );
        }
        assert_eq!(value(&mine, "GIT_CONFIG_VALUE_0").as_deref(), Some(""));
        let helper = value(&mine, "GIT_CONFIG_VALUE_1").unwrap();
        assert!(helper.contains(" credential --socket "));
        // Anywhere but a codespace there's no person to give anything for.
        let elsewhere = Runner::new(d.join("elsewhere"), cfg(false), "t", None);
        assert_eq!(
            elsewhere.lookup("", by).unwrap_err(),
            crate::helper::NOT_HERE
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_codespace_rests_once_its_jobs_are_done_and_takes_work_again_when_told() {
        let d = std::env::temp_dir().join(format!("githostd-rest-{}", std::process::id()));
        let r = Runner::new(d.clone(), Config::default(), "t", None);
        let under_way = AtWork::new(&r);
        let r2 = r.clone();
        let rest = std::thread::spawn(move || r2.rest());
        std::thread::sleep(Duration::from_millis(300));
        assert!(!rest.is_finished(), "it waits for the job under way");
        drop(under_way);
        assert_eq!(rest.join().unwrap(), Ok(()));
        assert_eq!(r.codespace_state()["resting"], true);
        r.rise();
        assert_eq!(r.codespace_state()["resting"], false);
        let _ = std::fs::remove_dir_all(&d);
    }

    // Its Claude Code is a shell script.
    #[cfg(unix)]
    #[test]
    fn a_codespace_whose_sign_in_was_refused_is_signed_out_until_another_is_written() {
        let d = std::env::temp_dir().join(format!("githostd-refused-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        // Claude Code, which goes on saying so.
        let claude = d.join("claude");
        std::fs::write(&claude, "#!/bin/sh\necho '{\"loggedIn\":true}'\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = Config {
            claude: claude.display().to_string(),
            container: Some(crate::config::Container {
                codespace: true,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let mut r = Runner::new(d.join("githostd"), cfg, "t", None);
        Arc::get_mut(&mut r).unwrap().person = d.join("person");
        let write = |at: u64| {
            crate::claude_login::write(&r.person, &json!({ "claudeAiOauth": { "expiresAt": at } }))
                .unwrap();
            let f = std::fs::File::options()
                .write(true)
                .open(crate::claude_login::file(&r.person))
                .unwrap();
            f.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(at))
                .unwrap();
        };
        write(1000);
        assert_eq!(r.signed_in_now(), Some(true));
        r.sign_in_refused();
        assert_eq!(r.signed_in_now(), Some(false));
        write(2000);
        assert_eq!(r.signed_in_now(), Some(true));
        let _ = std::fs::remove_dir_all(&d);
    }

    // Its Claude Code is a shell script.
    #[cfg(unix)]
    #[test]
    fn a_claude_code_that_goes_away_is_said_once_and_so_is_its_return() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("githostd-claude-went-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let (claude, away) = (d.join("claude"), d.join("away"));
        let script =
            "#!/bin/sh\n[ \"$1\" = agents ] && echo '[]' || echo '2.9999.0 (Claude Code)'\n";
        std::fs::write(&claude, script).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = Config {
            claude: claude.display().to_string(),
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg, "t", None);
        // This computer's own settings don't come into it.
        *r.trust_checked.lock().unwrap() = i64::MAX;
        let heard = r.tell_me();
        let said = || heard.try_iter().collect::<Vec<String>>();
        r.tick();
        assert_eq!(r.cannot_start(), None);
        // Once may be an update putting the new one in place.
        std::fs::rename(&claude, &away).unwrap();
        r.tick();
        assert_eq!(r.cannot_start(), None);
        std::fs::rename(&away, &claude).unwrap();
        r.tick();
        std::fs::rename(&claude, &away).unwrap();
        r.tick();
        assert_eq!((r.cannot_start(), said()), (None, vec![]));
        r.tick();
        assert_eq!(r.cannot_start(), Some("claude-missing"));
        r.tick();
        let told = said();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("Claude Code isn't installed"), "{told:?}");
        std::fs::rename(&away, &claude).unwrap();
        *r.claude_checked.lock().unwrap() = 0;
        r.recheck_claude();
        assert_eq!(r.cannot_start(), None);
        assert!(r.conditions.lock().unwrap().is_empty());
        let told = said();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("can be used here again"), "{told:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn a_claude_code_that_refuses_to_start_is_said_until_it_would() {
        use std::os::unix::fs::PermissionsExt;
        let d = crate::util::TestDir::new("githostd-claude-refuses");
        std::fs::create_dir_all(d.join("githostd")).unwrap();
        let (claude, refuses) = (d.join("claude"), d.join("refuses"));
        // As Claude Code 2.1.354 ends either way: with 1, and its reason on stderr.
        let script = format!(
            "#!/bin/sh\ncase \"$1\" in\nagents) echo '[]' ;;\n-p) [ -e '{}' ] && echo 'Error: sandbox required but \
             unavailable: bubblewrap (bwrap) not installed' >&2 || echo 'Error: Input must be provided' >&2; exit 1 ;;\n\
             *) echo '2.9999.0 (Claude Code)' ;;\nesac\n",
            refuses.display()
        );
        std::fs::write(&claude, script).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = Config {
            claude: claude.display().to_string(),
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg, "t", None);
        let heard = r.tell_me();
        let said = || heard.try_iter().collect::<Vec<String>>();
        assert!(!r.claude_refuses());
        assert_eq!((r.cannot_start(), said()), (None, vec![]));
        std::fs::write(&refuses, "").unwrap();
        assert!(r.claude_refuses());
        assert!(r.claude_refuses());
        assert_eq!(r.cannot_start(), Some("claude-missing"));
        let told = said();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("Claude Code won't start"), "{told:?}");
        assert!(
            told[0].contains("bubblewrap (bwrap) not installed"),
            "{told:?}"
        );
        // It stands while that's so, though this Claude Code is there and new enough.
        *r.claude_checked.lock().unwrap() = 0;
        r.recheck_claude();
        assert_eq!((r.cannot_start(), said()), (Some("claude-missing"), vec![]));
        std::fs::remove_file(&refuses).unwrap();
        *r.claude_checked.lock().unwrap() = 0;
        r.recheck_claude();
        assert_eq!(r.cannot_start(), None);
        assert!(r.conditions.lock().unwrap().is_empty());
        assert!(said()[0].contains("can be used here again"));
    }

    #[test]
    fn a_folder_no_longer_trusted_is_said_once_and_so_is_its_trust() {
        let d = crate::util::TestDir::new("githostd-untrusted");
        let r = Runner::new(d.join("githostd"), Config::default(), "t", None);
        let heard = r.tell_me();
        let said = || heard.try_iter().collect::<Vec<String>>();
        // Once may be Claude Code writing the file.
        r.trust_is(false);
        r.trust_is(true);
        r.trust_is(false);
        assert_eq!((r.cannot_start(), said()), (None, vec![]));
        r.trust_is(false);
        r.trust_is(false);
        assert_eq!(r.cannot_start(), Some("not-trusted"));
        let told = said();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("githost-runner trust"), "{told:?}");
        r.trust_is(true);
        assert_eq!(r.cannot_start(), None);
        let told = said();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("so agents can start"), "{told:?}");
        // It stands by only once agents can start.
        let stood = Arc::new(AtomicBool::new(false));
        let theirs = stood.clone();
        *r.on_heard.lock().unwrap() = Some(Box::new(move || theirs.store(true, Ordering::SeqCst)));
        r.heard.store(true, Ordering::SeqCst);
        r.trust_is_wanting();
        r.say_if_heard();
        assert!(!stood.load(Ordering::SeqCst));
        r.trust_is(true);
        r.say_if_heard();
        assert!(stood.load(Ordering::SeqCst));
        assert_eq!(said(), Vec::<String>::new());
    }

    #[test]
    fn a_codespace_takes_no_agent_until_its_person_has_it_stand_by() {
        let d = std::env::temp_dir().join(format!("githostd-standing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let answers = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let at = format!("http://{}", answers.server_addr().to_ip().unwrap());
        // githost, as its queue keeps the choice (apps/repo's codespace/standing-by.ts).
        let has = Arc::new(Mutex::new((false, 0u64)));
        let theirs = has.clone();
        std::thread::spawn(move || {
            for mut rq in answers.incoming_requests() {
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                let said: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                let mut now = theirs.lock().unwrap();
                if let (Some(on), Some(saw)) = (
                    said["standing_by"]["on"].as_bool(),
                    said["standing_by"]["saw"].as_u64(),
                ) && saw == now.1
                    && on != now.0
                {
                    *now = (on, saw + 1);
                }
                let answer = json!({ "stop": [], "unknown": [], "standing_by": { "on": now.0, "choice": now.1 } });
                // githost says nothing of what it's opened on, so there's no setup to wait for.
                let status = if rq.url().ends_with("/codespace") {
                    404
                } else {
                    200
                };
                let _ = rq.respond(
                    tiny_http::Response::from_string(answer.to_string()).with_status_code(status),
                );
            }
        });
        let up_in = |home: &Path, at: &str| {
            let cfg = Config {
                host: at.into(),
                container: Some(crate::config::Container {
                    codespace: true,
                    gateway: at.into(),
                    save_secs: 60,
                    claude_token: false,
                    login_door: String::new(),
                }),
                ..Config::default()
            };
            Runner::new(home.to_path_buf(), cfg, "t", None)
        };
        let up = |at: &str| up_in(&d, at);
        let first = up(&at);
        assert!(!first.stands_by());
        assert_eq!(first.stand_by(true), Ok(()));
        assert!(first.stands_by() && first.choice_heard());
        // Starts wait for its setup too, and with nothing to set up they're taken.
        assert!(!first.starts_now());
        first.open_codespace();
        assert!(first.starts_now());
        assert_eq!(*has.lock().unwrap(), (true, 1));
        // Up again, githost is asked before anything is taken, and nothing is chosen by it.
        let again = up(&at);
        assert!(!again.stands_by());
        assert!(again.choice_known() && again.stands_by());
        assert_eq!(*has.lock().unwrap(), (true, 1));
        // Stopped with githost out of reach: it holds here, and is owed.
        let alone = up("http://127.0.0.1:9");
        assert!(!alone.choice_known() && !alone.stands_by());
        assert!(alone.stand_by(false).is_err() && !alone.stands_by() && !alone.choice_heard());
        // It's pressed on its page before githost hears: the disk's stop is the older one.
        *has.lock().unwrap() = (true, 2);
        let woken = up(&at);
        assert!(woken.choice_known() && woken.stands_by() && woken.choice_heard());
        assert_eq!(*has.lock().unwrap(), (true, 2));
        // Stopped on its page while it's up: whoever is in front hears, and its agents are to stop.
        let heard = woken.tell_me();
        *has.lock().unwrap() = (false, 3);
        assert_eq!(woken.report(), Ok(()));
        assert!(!woken.stands_by() && woken.stopped_elsewhere.load(Ordering::SeqCst));
        assert_eq!(
            heard.recv_timeout(Duration::from_secs(1)).as_deref(),
            Ok(crate::sign_in::STOPPED_ELSEWHERE)
        );
        // Typed there with nothing heard of a press since: it's the newest, whatever number it names.
        *has.lock().unwrap() = (false, 5);
        assert_eq!(woken.stand_by(true), Ok(()));
        assert_eq!(*has.lock().unwrap(), (true, 6));
        // Its terminal ended on its page stops it, once it's in front in no other.
        let door = OnDoor(woken.clone());
        use crate::machine_door::Machine;
        woken.front_in("a");
        woken.front_in("b");
        door.ended("shell");
        door.ended("a");
        std::thread::sleep(Duration::from_millis(100));
        assert!(woken.stands_by());
        door.ended("b");
        assert!(wait_until(Duration::from_secs(5), || !woken.stands_by()));
        // One whose githost-runner has gone is only a terminal.
        assert_eq!(woken.stand_by(true), Ok(()));
        woken.front_in("c");
        woken.front_gone("c");
        door.ended("c");
        std::thread::sleep(Duration::from_millis(100));
        assert!(woken.stands_by());
        // Standing by with githost-runner in front nowhere, as after a sleep or in one made for agents: its
        // person's first terminal opens on it, which says what the greeting would. In front somewhere,
        // it's a shell with its greeting.
        let signed_in = |yes| woken.sign_in.lock().unwrap().signed_in = Some(yes);
        signed_in(false);
        assert_eq!(door.first().as_deref(), Some("githost-runner"));
        assert_eq!(door.greeting(), None);
        // Signed in, agents start without it: the terminal is its person's.
        signed_in(true);
        assert_eq!(door.first(), None);
        assert!(door.greeting().is_some_and(|g| g.ends_with(READY)));
        signed_in(false);
        woken.front_in("d");
        assert_eq!(door.first(), None);
        assert!(door.greeting().is_some());
        woken.front_gone("d");
        // Stopped, or githost not heard: a shell.
        assert_eq!(OnDoor(alone.clone()).first(), None);
        let pressed = has.lock().unwrap().1 + 1;
        *has.lock().unwrap() = (false, pressed);
        assert_eq!(woken.report(), Ok(()));
        assert_eq!(door.first(), None);
        // Just come up, the first terminal is what asks githost, and it's the only one. Pressed on its page after
        // that, githost-runner opens beside whatever is there.
        #[cfg(unix)]
        if crate::machine_door::tests::no_pty_here().is_none() {
            use crate::machine_door::Door;
            let press = |on: bool| {
                let mut now = has.lock().unwrap();
                *now = (on, now.1 + 1);
            };
            let opened = |r: &Arc<Runner>| {
                r.sign_in.lock().unwrap().signed_in = Some(false);
                let door = Door::new("k3y", OnDoor(r.clone())).unwrap();
                *r.machine_door.lock().unwrap() = Some(door.clone());
                door.open_first("mona");
                assert!(wait_until(Duration::from_secs(10), || {
                    r.known.load(Ordering::SeqCst)
                }));
                std::thread::sleep(Duration::from_millis(300));
                door
            };
            for home in ["new", "quiet"] {
                std::fs::create_dir_all(d.join(home)).unwrap();
            }
            press(true);
            let new = up_in(&d.join("new"), &at);
            assert_eq!(opened(&new).terminals_opened(), 1);
            press(false);
            let quiet = up_in(&d.join("quiet"), &at);
            let door = opened(&quiet);
            assert_eq!(door.terminals_opened(), 1);
            press(true);
            assert_eq!(quiet.report(), Ok(()));
            assert!(wait_until(Duration::from_secs(10), || {
                door.terminals_opened() == 2
            }));
        }
        // A person's computer stands by for as long as it runs.
        assert!(Runner::new(d.join("laptop"), Config::default(), "t", None).stands_by());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_answer_from_before_a_place_was_given_up_costs_nobody_another() {
        let mut room = Room::default();
        let asked = Instant::now();
        room.hear(true, asked);
        assert!(room.wanted);
        room.make();
        room.hear(true, asked);
        assert!(!room.wanted);
        room.hear(true, Instant::now() + ROOM_SETTLES);
        assert!(room.wanted);
        room.hear(false, Instant::now() + ROOM_SETTLES);
        assert!(!room.wanted);
    }

    #[test]
    fn a_codespaces_agents_at_once_start_from_its_size_and_are_its_persons_to_change() {
        let d = std::env::temp_dir().join(format!("gd-room-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let file = d.join("config.json");
        // First, from its size, and written down where its person can change it.
        assert_eq!(codespace_capacity(&file, "standard-3"), 8);
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .contains("\"capacity\": 8")
        );
        // The disk keeps it, whatever size the codespace is later.
        assert_eq!(codespace_capacity(&file, "standard-1"), 8);
        // Their number counts from the next start.
        std::fs::write(&file, r#"{ "capacity": 7 }"#).unwrap();
        assert_eq!(codespace_capacity(&file, "standard-3"), 7);
        // One that can't be used leaves the size's, and their file as they left it.
        for bad in [
            r#"{ "capacity": 0 }"#,
            r#"{ "capacity": 65 }"#,
            "{ half",
            "{}",
        ] {
            std::fs::write(&file, bad).unwrap();
            assert_eq!(codespace_capacity(&file, "standard-4"), 12, "{bad}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), bad);
        }
        assert_eq!(room_of(""), 4);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_codespaces_agents_wait_for_its_setup_and_githost_hears_how_it_stands() {
        let d = std::env::temp_dir().join(format!("githostd-opened-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let answers = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let at = format!("http://{}", answers.server_addr().to_ip().unwrap());
        let (tx, reports) = std::sync::mpsc::channel::<serde_json::Value>();
        std::thread::spawn(move || {
            for mut rq in answers.incoming_requests() {
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                if let Ok(v) = serde_json::from_str(&body) {
                    let _ = tx.send(v);
                }
                let _ = rq.respond(tiny_http::Response::from_string(
                    r#"{"sessions":[],"stop":[],"unknown":[],"standing_by":{"on":true,"choice":1},"held":["mara/scout"],"codespace":{"name":"harbor","page":"https://githost.example/codespaces/harbor-1x","repository":null,"devcontainer":null}}"#,
                ));
            }
        });
        let cfg = Config {
            container: Some(crate::config::Container {
                codespace: true,
                gateway: at,
                save_secs: 60,
                claude_token: false,
                login_door: String::new(),
            }),
            ..Config::default()
        };
        let r = Runner::new(d.clone(), cfg.clone(), "t", None);
        let set_up = |r: &Runner| r.set_up.load(Ordering::SeqCst);
        assert!(!set_up(&r), "nothing starts before it");
        r.open_codespace();
        assert!(set_up(&r));
        let heard: Vec<_> = reports.try_iter().collect();
        assert!(
            heard.iter().any(|v| v["setup"]["state"] == "done"),
            "{heard:?}"
        );
        // What a shell there says of an agent its person's Stop holds, once githost has said so.
        let line = r.held_line().unwrap_or_default();
        assert!(line.starts_with("scout is waiting"), "{line}");
        assert!(line.ends_with("/codespaces/harbor-1x"), "{line}");
        // On a disk that's set up, nothing waits for githost to say what it's opened on.
        let woken = Runner::new(d.clone(), cfg, "t", None);
        assert!(set_up(&woken));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_job_that_panics_is_answered() {
        let r = Runner::new(
            std::env::temp_dir().join(format!("githostd-panic-{}", std::process::id())),
            Config::default(),
            "t",
            None,
        );
        // A poisoned state lock, as a panic while holding it leaves: later jobs still run.
        let r2 = r.clone();
        let _ = std::thread::spawn(move || {
            let _g = r2.state.lock().unwrap();
            panic!("on purpose");
        })
        .join();
        let job: Job = serde_json::from_value(json!({
            "id": "j1", "kind": "stop", "agent": { "login": "a1" }, "session": "nowhere"
        }))
        .unwrap();
        let v = r.answer(&job);
        assert_eq!(v["ok"], true, "{v}");
    }

    #[test]
    fn a_clone_githost_refused_for_now_is_tried_again_and_a_refusal_isnt() {
        let busy = "remote: githost: this repository changed faster than a pack for its clones was built; try again\n\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output";
        assert!(clone_may_pass(busy));
        assert!(clone_may_pass(
            "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502"
        ));
        assert!(!clone_may_pass(
            "remote: Repository not found.\nfatal: repository 'https://githost.ai/x/y.git/' not found"
        ));
        assert!(!clone_may_pass(
            "fatal: unable to access 'https://githost.ai/x/y.git/': The requested URL returned error: 403"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn what_a_session_has_listening_is_looked_at_as_it_comes_up_and_between_its_turns() {
        let told = |at, has: Option<serde_json::Value>| AppsTold { at, has };
        assert!(apps_due(None, true, 1000));
        // githost couldn't be told: again in a minute, whatever the session is doing.
        assert!(!apps_due(Some(&told(1000, None)), true, 1059));
        assert!(apps_due(Some(&told(1000, None)), true, 1060));
        let has = told(1000, Some(json!({ "apps": [] })));
        assert!(!apps_due(Some(&has), true, 9000));
        assert!(apps_due(Some(&has), false, 9000));
        assert!(!apps_due(Some(&has), false, 1030));
        // An answer that was lost: githost may hold this list, so the one before it counts as told no more.
        let vite = json!({ "apps": [{ "port": 4321, "program": "node vite" }] });
        let lost = Err((true, "apps: githost answered 500".to_string()));
        assert_eq!(apps_heard(&lost, vite.clone()), None);
        assert_eq!(apps_heard(&Ok(()), vite.clone()), Some(vite.clone()));
        let refused = Err((false, "apps: githost answered 404".to_string()));
        assert_eq!(apps_heard(&refused, vite.clone()), Some(vite));
    }

    /// githost#995: nothing that's wanted waits, nor a machine that's up for something else.
    #[test]
    fn clones_make_way_only_for_an_agent_being_launched() {
        let dir = crate::util::TestDir::new("makes-way");
        let h = holding(
            "makes-way-home",
            "http://127.0.0.1:9",
            json!({ "workdir": &*dir }),
            "",
        );
        let way = &h.r.way;
        let (work, beside) = (dir.join("work"), dir.join("data"));
        let took = || {
            let began = Instant::now();
            h.r.make_way(began, || way.wants(&work));
            began.elapsed()
        };
        std::thread::scope(|t| {
            let made = t.spawn(took);
            std::thread::sleep(MAKES_WAY_FOR_A_JOB + Duration::from_secs(1));
            assert!(!made.is_finished(), "it hasn't asked for its job yet");
            way.asked.set(Instant::now()).unwrap();
            let waited = made.join().unwrap();
            assert!(waited >= MAKES_WAY_FOR_A_JOB * 2 && waited < MAKES_WAY);
        });
        let nobody = took();
        assert!(nobody >= MAKES_WAY_FOR_A_JOB && nobody < MAKES_WAY);
        way.launching.store(true, Ordering::Relaxed);
        std::thread::scope(|t| {
            let made = t.spawn(took);
            std::thread::sleep(MAKES_WAY_FOR_A_JOB + Duration::from_secs(1));
            assert!(!made.is_finished(), "it's still being launched");
            let _ = h.r.clones_back(&work.join("src"), || true);
            assert!(made.join().unwrap() < MAKES_WAY);
        });
        assert!(took() < Duration::from_secs(1), "a clone is wanted");
        assert!(!way.wants(&beside), "and not the one beside it");
        let _ = h.r.clones_back(&dir, || true);
        assert!(way.wants(&beside));
    }

    /// githost#1044: a start waits while the agent's last session is ended, and what makes way knows of it by then.
    #[test]
    fn a_start_that_waits_for_its_agent_is_made_way_for() {
        let dir = crate::util::TestDir::new("waits-its-turn");
        let h = holding(
            "waits-its-turn-home",
            "http://127.0.0.1:9",
            json!({ "workdir": &*dir }),
            "",
        );
        let job: Job = serde_json::from_value(json!({
            "id": "j1", "kind": "resume", "agent": { "login": "a1" }, "session": "s2"
        }))
        .unwrap();
        let lock = h.r.agent_lock("a1");
        std::thread::scope(|t| {
            let ending = lock.lock().unwrap();
            let waits = t.spawn(|| h.r.answer(&job));
            let until = Instant::now() + Duration::from_secs(10);
            while !h.r.way.launching.load(Ordering::Relaxed) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            let known = h.r.way.launching.load(Ordering::Relaxed);
            let waited = !waits.is_finished();
            drop(ending);
            let _ = waits.join();
            assert!(known && waited, "known: {known}, waited: {waited}");
        });
    }

    /// githost#970: its process went by itself, so nothing had marked it stopped when what it left running was swept.
    #[cfg(unix)]
    #[test]
    fn what_ends_as_its_session_falls_asleep_was_stopped() {
        let dir = crate::util::TestDir::new("falls-asleep");
        let h = holding(
            "falls-asleep-home",
            "http://127.0.0.1:9",
            json!({ "workdir": &*dir }),
            "",
        );
        let s = h.session();
        // Slow to end, so there's time to look while it's being stopped.
        let mut left = crate::sys::command("sh")
            .args([
                "-c",
                "trap 'touch ending; sleep 1; exit' TERM; touch up; while :; do sleep 0.05; done",
            ])
            .current_dir(&*dir)
            .spawn()
            .unwrap();
        let there = |name: &str| {
            let until = Instant::now() + Duration::from_secs(20);
            while !dir.join(name).exists() {
                assert!(Instant::now() < until, "{name} never came");
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        there("up");
        assert!(h.r.still_up(&s));
        std::thread::scope(|t| {
            let asleep = t.spawn(|| h.r.fell_asleep(&s, false));
            there("ending");
            assert!(!asleep.is_finished());
            assert!(!h.r.still_up(&s));
        });
        assert!(!h.r.still_up(&s));
        let _ = left.wait();
    }

    /// The sweep reads the end of what it stops, and may do it before the clone looks (githost#970).
    #[cfg(unix)]
    #[test]
    fn a_clone_whose_end_the_sweep_read_was_stopped() {
        let dir = crate::util::TestDir::new("clone-swept");
        // Takes the connection and never answers.
        let quiet = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let into = dir.join("clone");
        let args = [
            "clone".to_string(),
            "-q".into(),
            format!("http://{}/a/b.git", quiet.local_addr().unwrap()),
            into.display().to_string(),
        ];
        let env = [("PATH".to_string(), std::env::var("PATH").unwrap())];
        std::thread::scope(|t| {
            let clone = t.spawn(|| clone_watched(&args, &env, &into, CLONE_STALL, &|| true));
            let until = Instant::now() + Duration::from_secs(20);
            let pid = loop {
                let found = sweep::at_work("none", &dir);
                if let Some((pid, _)) = found.iter().find(|(_, a)| a.iter().any(|a| a == "clone")) {
                    break *pid;
                }
                assert!(Instant::now() < until, "git never began");
                std::thread::sleep(Duration::from_millis(10));
            };
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
            assert_eq!(clone.join().unwrap(), Err(CUT.to_string()));
        });
    }

    #[test]
    fn a_session_up_past_its_time_is_said_once_for_each_quiet() {
        let late = crate::harness::COMMAND_SECS + 300;
        assert!(!still_up_due(None, 5000, late - 1));
        assert!(still_up_due(None, 5000, late));
        assert!(!still_up_due(Some(5000), 5001, late + 900));
        assert!(still_up_due(Some(5000), 9000, late));
        // On a person's own computer, staying up is meant, and nobody pays for it.
        let h = holding("still-up", "http://127.0.0.1:9", json!({}), "");
        assert!(h.r.on_own_computer());
        h.r.note_still_up(&h.session(), || panic!("asked why"));
    }

    #[test]
    fn a_disk_is_counted_once_for_each_mark_it_falls_under() {
        assert_eq!(
            [20, 15, 14, 4, 0].map(|free| disk_mark(free, 100)),
            [0, 0, 1, 2, 3]
        );
        assert_eq!(disk_mark(u64::MAX, 100), 0);
        assert_eq!(disk_mark(0, 0), 0);
        // A person's own computer is theirs to look after.
        let h = holding("largest-own", "http://127.0.0.1:9", json!({}), "");
        assert!(!h.r.disk_due());
        // Counted as the free space falls under a mark, and once: a report waits for it to say how much is free.
        let mut l = Largest::default();
        assert!(!l.falls_under(0));
        assert!(l.falls_under(1));
        assert!(l.counting && !l.due);
        assert!(!l.falls_under(2), "one count at a time");
        l.counted(vec![(PathBuf::from("target"), 5)]);
        assert!(l.due && !l.counting);
        assert!(!l.falls_under(1));
        assert!(l.falls_under(2), "passed while the other went on");
        l.counted(Vec::new());
        assert!(!l.falls_under(0));
        assert!(!l.due && l.mark == 0, "there's room");
    }

    #[test]
    fn githost_hears_how_long_a_session_stayed_up_for_an_app() {
        let h = holding("stayed-up", "http://127.0.0.1:9", json!({}), "");
        h.r.with_state(|st| {
            st.sessions.get_mut("s1").unwrap().apps = vec![LeftUp {
                port: 5199,
                program: Some("python".into()),
                since: now() - 1500,
            }];
        });
        // Looked at a moment ago, so what's recorded stands.
        let looked = |h: &Holding| h.r.apps_looked.lock().unwrap().insert("s1".into(), now());
        looked(&h);
        assert!(h.r.stays_up(&h.session(), 1500));
        *h.r.up_since.lock().unwrap().get_mut("s1").unwrap() -= 1200;
        h.r.note_stayed_up(&h.session());
        let kept = h.r.stayed_up.lock().unwrap().get("s1").cloned().unwrap();
        assert_eq!((kept.port, kept.seconds / 60), (5199, 20));
        // First left hours ago, it has its half hour again after each turn (program#489).
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().apps[0].since -= 7200);
        looked(&h);
        assert!(h.r.stays_up(&h.session(), 1500));
        // That over, it holds nothing up.
        looked(&h);
        assert!(!h.r.stays_up(&h.session(), 3600));
        assert!(!h.r.waits_for_a_command(&h.session(), 3600));
        // A command with nothing listening is a build or a test run: up until it ends, and not for good.
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().apps.clear());
        let most = crate::harness::COMMAND_SECS;
        assert!(h.r.waits_for_a_command(&h.session(), most - 1));
        // On a person's own computer, only where somebody else may want its place.
        assert!(h.r.waits_for_a_command(&h.session(), 10 * most));
        std::fs::create_dir_all(&h.r.home).unwrap();
        let full = json!({ "host": "https://h.example", "capacity": 1 });
        std::fs::write(h.r.home.join("config.json"), full.to_string()).unwrap();
        assert!(h.r.waits_for_a_command(&h.session(), most - 1));
        assert!(!h.r.waits_for_a_command(&h.session(), most));
    }

    #[test]
    fn an_agent_is_told_which_commands_were_stopped_and_for_how_long_they_ran() {
        let one = |command: Option<&str>, ran: i64| CommandStopped {
            command: command.map(Into::into),
            started: 1000,
            stopped: 1000 + ran,
        };
        let said = commands_stopped(&[one(Some("make world"), 7500)], false);
        assert!(
            said.starts_with(
                "You had left a command running when your last turn ended, and it was stopped after \
                 2 hours 5 minutes:\nmake world\n\nA command can go on for 2 hours after your turn ends, and no longer."
            ),
            "{said}"
        );
        let two = [one(Some(&"é".repeat(400)), 3600), one(None, 30)];
        let said = commands_stopped(&two, true);
        let cut = format!("- Stopped after 1 hour:\n{}…\n", "é".repeat(COMMAND_SAID));
        assert!(said.contains(&cut), "{said}");
        assert!(
            said.contains("\n- Stopped after less than a minute."),
            "{said}"
        );
        assert!(
            said.contains("while a place for another agent is free"),
            "{said}"
        );
        // Its record gone, as with a disk that went back.
        assert!(commands_stopped(&[], false).starts_with("You had left a command running"));
    }

    #[test]
    fn an_app_left_listening_keeps_the_time_it_was_first_left() {
        let listening = |port: u16, program: &str| (port, Some(program.to_string()));
        let first = left_up(&[], vec![listening(5199, "python")], 100);
        assert_eq!(first[0].since, 100);
        // After a later turn it keeps that time, and one that turn left has its own.
        let there = vec![listening(5199, "python"), listening(3000, "node")];
        let later = left_up(&first, there, 900);
        assert_eq!(
            later.iter().map(|a| (a.port, a.since)).collect::<Vec<_>>(),
            [(5199, 100), (3000, 900)]
        );
        // Stopped, it holds nothing up. Another program on its port is another app.
        assert_eq!(left_up(&later, vec![], 1000), []);
        let other = left_up(&later, vec![listening(5199, "node")], 1000);
        assert_eq!(other[0].since, 1000);
    }

    #[test]
    fn githost_hears_a_question_while_its_open_and_after_a_sleep_that_lost_it() {
        let h = holding("asking", "http://127.0.0.1:9", json!({}), "");
        let said = || h.r.said()["sessions"][0]["asking"].clone();
        assert_eq!(said(), json!(null));
        h.r.note_asking(&h.session(), Some("permission prompt"));
        let open = said();
        assert_eq!(open["for"], "permission prompt");
        assert!(open["since"].as_i64().unwrap() > 1_700_000_000_000);
        // Still open at the next look: nothing new to say.
        h.r.note_asking(&h.session(), Some("permission prompt"));
        assert_eq!(said(), open);
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().state = "asleep".into());
        assert_eq!(said(), open);
        h.r.note_asking(&h.session(), None);
        assert_eq!(said(), json!(null));
        // A sign-in is waited for only while it's up: asleep, its stop's cause says it.
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().state = "running".into());
        h.r.note_asking(&h.session(), Some(SIGN_IN));
        assert_eq!(said()["for"], "sign-in");
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().state = "asleep".into());
        assert_eq!(said(), json!(null));
    }

    #[test]
    fn githost_hears_that_claude_refused_a_turn_while_the_session_is_still_up() {
        let h = holding("failed-turn", "http://127.0.0.1:9", json!({}), "");
        let said = || h.r.said()["sessions"][0]["failed_turn"].clone();
        let end = |cause, at| crate::harness::TurnEnd {
            cause,
            text: "API Error: 400 a customer's words".into(),
            until: None,
            at,
        };
        let (tell, heard) = std::sync::mpsc::channel();
        h.r.told.lock().unwrap().push(tell);
        h.r.note_failed(&h.session(), None);
        assert_eq!(said(), json!(null));
        h.r.note_failed(&h.session(), Some(end(Cause::TurnRefused, Some(5_000))));
        assert_eq!(
            said(),
            json!({ "cause": "turn-refused", "at": 5_000,
                "why": format!("its last turn failed: {}", Cause::TurnRefused.sentence()) })
        );
        // Another turn refused the same way is news: githost took the first as over when that turn began.
        h.r.note_failed(&h.session(), Some(end(Cause::TurnRefused, Some(9_000))));
        assert_eq!(said()["at"], 9_000);
        // A record with no time says the same thing at every look.
        h.r.note_failed(&h.session(), Some(end(Cause::NoModel, None)));
        let first = said();
        assert!(first["at"].as_i64().unwrap() > 1_700_000_000_000);
        h.r.note_failed(&h.session(), Some(end(Cause::NoModel, None)));
        assert_eq!(said(), first);
        // Whoever is at the computer reads each once, in githost's own words.
        let lines: Vec<String> = heard.try_iter().collect();
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines[0].contains(": its last turn failed: "), "{lines:?}");
        assert!(!lines.concat().contains("customer"), "{lines:?}");
        // What passes is said as the session sleeps for it, and an asleep one says why itself.
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().state = "asleep".into());
        assert_eq!(said(), json!(null));
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().state = "running".into());
        h.r.note_failed(&h.session(), Some(end(Cause::ProviderAway, Some(9_500))));
        assert_eq!(said(), json!(null));
    }

    #[test]
    fn stopping_names_the_agents_it_couldnt_stop() {
        let state = |up: &[&str]| -> State {
            let mut st = State::default();
            for (login, state) in up
                .iter()
                .map(|l| (*l, "running"))
                .chain([("ada/asleep", "asleep")])
            {
                let s = serde_json::from_value(json!({
                    "session": login, "agent": { "login": login, "name": "a", "email": "a@x.example" },
                    "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
                    "state": state, "started": 0
                }))
                .unwrap();
                st.sessions.insert(login.into(), s);
            }
            st
        };
        assert_eq!(state(&[]).still_running(Path::new("/h")), None);
        let one = state(&["ada/robin"])
            .still_running(Path::new("/h"))
            .unwrap();
        assert!(
            one.starts_with("1 agent is still running on this computer: ada/robin. githost-runner couldn't stop it. It keeps going"),
            "{one}"
        );
        let three = state(&["ada/wren", "ada/robin", "ada/finch"])
            .still_running(Path::new("/h"))
            .unwrap();
        assert!(
            three.starts_with(
                "3 agents are still running on this computer: ada/finch, ada/robin and ada/wren. githost-runner couldn't stop them. They keep"
            ),
            "{three}"
        );
        assert!(
            one.contains("githost can't stop it while githost-runner is stopped. To end it,"),
            "{one}"
        );
        assert!(
            three.contains("githost can't stop them while githost-runner is stopped. To end them,"),
            "{three}"
        );
    }

    #[test]
    fn githost_out_of_reach_is_said_once_it_lasts_and_once_its_over() {
        let mut out = OutOfReach::default();
        let start = Instant::now();
        let after = |secs| start + Duration::from_secs(secs);
        assert_eq!(out.now(true, start), None);
        // A short drop goes unsaid, however many there are.
        assert_eq!(out.now(false, after(1)), None);
        assert_eq!(out.now(false, after(59)), None);
        assert_eq!(out.now(true, after(60)), None);
        assert_eq!(out.now(false, after(61)), None);
        let said = out.now(false, after(121)).unwrap();
        assert!(said.starts_with("Can't reach"), "{said}");
        assert_eq!(out.now(false, after(900)), None);
        assert_eq!(
            out.now(true, after(901)),
            Some("Connected to {site} again.")
        );
        assert_eq!(out.now(true, after(902)), None);
    }

    #[test]
    fn a_retired_agents_folder_goes_only_as_its_person_saw_it() {
        let home = std::env::temp_dir().join(format!("githostd-clear-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let r = Runner::new(home.clone(), Config::default(), "t", None);
        let folder = r.root().join("ann/fay");
        std::fs::create_dir_all(folder.join("notes")).unwrap();
        std::fs::write(folder.join("notes/a.txt"), "1").unwrap();
        r.with_state(|st| {
            let left = serde_json::from_value(json!({ "workdir": folder, "at": 1, "kept": true }));
            st.ended.insert("ann/fay".into(), left.unwrap());
        });
        let looked = || {
            std::thread::sleep(Duration::from_millis(20));
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64
        };
        let why = |login: &str, at: i64| r.clear(login, at).unwrap_err().1;
        assert_eq!(why("ann/nobody", looked()), "no-folder");
        r.with_state(|st| {
            let works = serde_json::from_value(json!({
                "session": "s", "agent": { "login": "ann/fay" }, "native": { "id": "", "session_id": "n" },
                "nonce": "n", "workdir": folder, "state": "running", "started": 0
            }));
            st.sessions.insert("s".into(), works.unwrap());
        });
        assert_eq!(why("ann/fay", looked()), "busy");
        r.with_state(|st| st.sessions.clear());

        // Something in it changed after they looked, even where it kept an older date.
        let saw = looked();
        std::fs::write(home.join("old"), "2").unwrap();
        let old = std::fs::File::options().write(true).open(home.join("old"));
        old.unwrap().set_modified(SystemTime::UNIX_EPOCH).unwrap();
        std::fs::rename(home.join("old"), folder.join("notes/b.txt")).unwrap();
        assert_eq!(why("ann/fay", saw), "changed");
        assert!(folder.join("notes/a.txt").exists());
        // githost hears what's in it now, so they can say yes to that. All this may have taken under a millisecond.
        std::thread::sleep(Duration::from_millis(2));
        r.look_again("ann/fay");
        let told = r.folders_owed().unwrap();
        assert_eq!(told["folders"][0]["agent"], "ann/fay", "{told}");
        // Perhaps in the same millisecond as they looked: what it lists says which look this is.
        assert!(
            told["folders"][0]["looked_at"].as_i64() >= Some(saw),
            "{told}"
        );
        assert!(told.to_string().contains("notes/b.txt"), "{told}");

        r.clear("ann/fay", looked()).unwrap();
        assert!(!folder.exists());
        r.look_again("ann/fay");
        assert_eq!(r.folders_owed().unwrap()["folders"], json!([]));
        assert_eq!(why("ann/fay", looked()), "no-folder");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_sleeping_agents_folder_is_looked_in_only_as_everything_here_sleeps() {
        let home = std::env::temp_dir().join(format!("githostd-asleep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let r = Runner::new(home.clone(), Config::default(), "t", None);
        let folder = r.root().join("ann/fay");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("plan.md"), "1").unwrap();
        r.with_state(|st| {
            let sleeps = serde_json::from_value(json!({
                "session": "s", "agent": { "login": "ann/fay" }, "native": { "id": "", "session_id": "n" },
                "nonce": "n", "workdir": folder, "state": "asleep", "started": 0
            }));
            st.sessions.insert("s".into(), sleeps.unwrap());
        });
        // With the machine up, the agent may wake and change it.
        r.look_again("ann/fay");
        let told = r.folders_owed().unwrap();
        assert_eq!(told["folders"][0]["loose"], json!(null), "{told}");
        // Going to sleep: whoever deletes the codespace then is told what's only there.
        std::thread::sleep(Duration::from_millis(2));
        r.look_at_folders();
        let told = r.folders_owed().unwrap();
        let f = &told["folders"][0];
        assert_eq!(f["session"], true, "{told}");
        assert_eq!(f["loose"]["named"], json!(["plan.md"]), "{told}");
        let _ = std::fs::remove_dir_all(&home);
    }

    // A codespace's, so Linux's: its look takes in the person's whole home folder, which is too much of one on a Mac.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_an_agent_left_opens_for_its_codespaces_person_and_as_them() {
        let home = std::env::temp_dir().join(format!("githostd-left-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let own = Config {
            container: Some(crate::config::Container {
                codespace: true,
                gateway: "http://127.0.0.1:9".into(),
                save_secs: 60,
                claude_token: false,
                login_door: "127.0.0.1:0".into(),
            }),
            ..Config::default()
        };
        let r = Runner::new(home.clone(), own, "t", None);
        let folder = r.root().join("ann/fay");
        std::fs::create_dir_all(&folder).unwrap();
        r.with_state(|st| {
            let left = serde_json::from_value(json!({ "workdir": folder, "at": 1, "kept": true }));
            st.ended.insert("ann/fay".into(), left.unwrap());
        });
        assert_eq!(r.door_folder(Some("ann/fay")).unwrap(), folder);
        // With their name and access, and nothing of the agent's.
        assert_eq!(
            r.door_env(Some("ann/fay")).unwrap(),
            r.door_env(None).unwrap()
        );
        // Only one that's kept here: a login is never made into a path.
        for other in ["ann/nobody", "ann/..", "../ann/fay", "/ann/fay", "/"] {
            assert!(r.door_folder(Some(other)).is_err(), "{other}");
            assert!(r.door_env(Some(other)).is_err(), "{other}");
        }

        // Its work was saved as it ended, so the codespace has nothing of it alone, until its person works there.
        let clone = folder.join("work");
        std::fs::create_dir_all(&clone).unwrap();
        let init = crate::sys::command("git")
            .args(["init", "-q"])
            .current_dir(&clone)
            .status();
        assert!(init.unwrap().success());
        std::fs::write(clone.join("a.txt"), "1").unwrap();
        std::thread::sleep(Duration::from_millis(100));
        r.with_state(|st| {
            st.ended.get_mut("ann/fay").unwrap().saved = vec![json!({
                "repo": "work", "result": "kept", "ref": "ended/ann/fay/1", "notes": [], "began": now_ms()
            })];
        });
        let named = || r.unpushed_here().to_string().contains("ann/fay/work");
        assert!(!named());
        // Reading it in the workspace changes nothing.
        crate::changes::changes(&folder);
        assert!(!named());
        // Put back after the codespace slept, its files have new times and hold the same.
        let until = Instant::now() + Duration::from_secs(20);
        let held = crate::clone_state::digest(&folder, &clone, until).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(clone.join("a.txt"), "1").unwrap();
        assert!(named());
        r.with_state(|st| {
            let f = st.ended.get_mut("ann/fay").unwrap();
            f.holds = [("work".to_string(), held.clone())].into();
        });
        assert!(!named());
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(clone.join("mine.txt"), "2").unwrap();
        assert!(named());

        // Started again, the folder is the agent's, and its session is asked for by its own name.
        r.with_state(|st| {
            let s = serde_json::from_value(json!({
                "session": "s1", "agent": { "login": "ann/fay", "name": "fay", "email": "f@x.example" },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": folder,
                "state": "running", "started": 0
            }));
            st.sessions.insert("s1".into(), s.unwrap());
        });
        assert!(r.door_folder(Some("ann/fay")).is_err() && r.door_env(Some("ann/fay")).is_err());

        // On a person's own computer nobody asks for one.
        let r = Runner::new(home.join("computer"), Config::default(), "t", None);
        r.with_state(|st| {
            let left = serde_json::from_value(json!({ "workdir": folder, "at": 1, "kept": true }));
            st.ended.insert("ann/fay".into(), left.unwrap());
        });
        assert!(r.door_folder(Some("ann/fay")).is_err());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_job_that_leaves_its_session_running_is_answered_before_the_save() {
        let r = Runner::new(
            std::env::temp_dir().join(format!("githostd-answer-{}", std::process::id())),
            Config::default(),
            "t",
            None,
        );
        let session = |id: &str, state: &str| -> Session {
            serde_json::from_value(json!({
                "session": id, "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
                "state": state, "started": 0
            }))
            .unwrap()
        };
        r.with_state(|st| {
            st.sessions.insert("up".into(), session("up", "running"));
            st.sessions.insert("down".into(), session("down", "asleep"));
        });
        let job = |kind: &str, s: Option<&str>| -> Job {
            serde_json::from_value(json!({
                "id": "j", "kind": kind, "session": s,
                "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" }
            }))
            .unwrap()
        };
        assert!(!r.saves_before_answering(&job("start", Some("up"))));
        assert!(!r.saves_before_answering(&job("wake", Some("up"))));
        // A stop, a start that failed, a retire: nothing runs, so the container may go.
        assert!(r.saves_before_answering(&job("stop", Some("down"))));
        assert!(r.saves_before_answering(&job("start", Some("gone"))));
        assert!(r.saves_before_answering(&job("retire", None)));
        let _ = std::fs::remove_dir_all(&r.home);
    }

    #[test]
    fn an_answer_is_owed_in_the_save_before_it_and_given_only_after() {
        let r = Runner::new(
            std::env::temp_dir().join(format!("githostd-owe-{}", std::process::id())),
            // Nothing listens there, so an answer given is one unheard.
            Config {
                host: "http://127.0.0.1:9".into(),
                ..Config::default()
            },
            "t",
            None,
        );
        std::fs::create_dir_all(&r.home).unwrap();
        r.owe("j", &json!({ "ok": true }));
        // What a save takes has it, so the next container gives it.
        let kept: State =
            serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
        assert_eq!(kept.owed["j"]["ok"], true);
        assert_eq!(r.give_owed(), Given::Settled, "given before its save");
        assert!(r.owes_answers());
        // Saved: said with what became of the save, and owed until it's heard.
        r.give_answer("j", &json!({ "ok": true, "saved": false }));
        assert_eq!(r.give_owed(), Given::Unheard);
        let st = r.state.lock().unwrap().owed.clone();
        assert_eq!(st["j"]["saved"], false);
        let _ = std::fs::remove_dir_all(&r.home);
    }

    #[test]
    fn the_last_save_waits_for_githost_to_come_back() {
        let (r, manifests, _dir) = with_storage_away("last-save", 3);
        assert!(r.save_last(Duration::from_secs(60), Duration::from_millis(1)));
        assert_eq!(*manifests.lock().unwrap(), 1);
    }

    #[test]
    fn a_keep_that_waits_for_one_file_says_where_the_rest_is() {
        let k = ended::Kept {
            result: "kept",
            ref_name: Some("ended/ada/1".into()),
            sha: Some("ab".into()),
            notes: vec!["a.bin couldn't be read just now".into()],
            again: Some("a.bin couldn't be read just now".into()),
            ..ended::Kept::folder_failed(String::new())
        };
        let v = keep_answer("https://githost.example", None, Path::new("/w/atlas"), &k);
        assert_eq!(
            v["failed"],
            "a.bin couldn't be read just now; all the rest is saved on ended/ada/1"
        );
        assert!(v.get("kept").is_none(), "{v}");
    }

    #[test]
    fn a_save_that_fails_says_why() {
        let (r, _, _dir) = with_storage_away("says-why", usize::MAX);
        let Some(Err(why)) = r.save_within(None) else {
            panic!("storage is away, so it fails");
        };
        assert!(
            why.starts_with(UNSAVED) && why.len() > UNSAVED.len() + 2,
            "{why}"
        );
    }

    /// What a test's githost was asked: method and path, and the body.
    #[cfg(unix)]
    type Asked = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

    /// A githost that answers `/api/runner/ci/take` with `take` (status, body) and every ack 200, and
    /// says what it was asked.
    #[cfg(unix)]
    fn ci_githost(take: (u16, String)) -> (String, Asked) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let host = format!("http://{}", server.server_addr().to_ip().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        std::thread::spawn(move || {
            for mut rq in server.incoming_requests() {
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                let taking = rq.url() == "/api/runner/ci/take";
                let body = serde_json::from_str(&body).unwrap_or_default();
                s2.lock()
                    .unwrap()
                    .push((format!("{} {}", rq.method(), rq.url()), body));
                let (status, said) = if taking {
                    take.clone()
                } else {
                    (200, "{}".to_string())
                };
                rq.respond(tiny_http::Response::from_string(said).with_status_code(status))
                    .unwrap();
            }
        });
        (host, seen)
    }

    #[cfg(unix)]
    fn workflow_job(id: &str) -> Job {
        serde_json::from_value(json!({
            "id": id, "kind": "workflow",
            "workflow": { "repo_id": "r1", "job_id": 7, "repo": "o/n" }
        }))
        .unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_job_githost_wont_hand_over_is_answered_not_ok() {
        let (host, seen) = ci_githost((
            403,
            r#"{"message":"this repository didn't choose this computer"}"#.into(),
        ));
        let home = std::env::temp_dir().join(format!("githostd-wf-refused-{}", std::process::id()));
        let r = Runner::new(
            home.clone(),
            Config {
                host,
                ..Config::default()
            },
            "t",
            None,
        );
        assert!(r.workflow(&workflow_job("q1")));
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2, "{seen:?}");
        // Asked once, with the computer's credential's body: a refusal is final.
        assert_eq!(
            seen[0],
            (
                "POST /api/runner/ci/take".into(),
                json!({ "repoId": "r1", "jobId": 7 })
            )
        );
        assert_eq!(seen[1].0, "POST /api/runner/jobs/q1/ack");
        let ack = &seen[1].1;
        assert_eq!(ack["ok"], false);
        assert_eq!(ack["error"], "this repository didn't choose this computer");
        assert!(!r.workflows.busy());
        assert!(!r.owes_answers());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_job_running_here_handed_again_is_answered_ok_and_not_taken_twice() {
        let (host, seen) = ci_githost((500, "{}".into()));
        let home = std::env::temp_dir().join(format!("githostd-wf-again-{}", std::process::id()));
        let r = Runner::new(
            home.clone(),
            Config {
                host,
                ..Config::default()
            },
            "t",
            None,
        );
        r.workflows.hold("r1/7");
        assert!(r.workflow(&workflow_job("q2")));
        let seen = seen.lock().unwrap().clone();
        assert_eq!(
            seen,
            vec![(
                "POST /api/runner/jobs/q2/ack".to_string(),
                json!({ "ok": true })
            )]
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_take_cut_short_by_a_stop_is_left_unanswered() {
        let (host, seen) = ci_githost((503, r#"{"error":"busy"}"#.into()));
        let home = std::env::temp_dir().join(format!("githostd-wf-stop-{}", std::process::id()));
        let r = Runner::new(
            home.clone(),
            Config {
                host,
                ..Config::default()
            },
            "t",
            None,
        );
        let r2 = r.clone();
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            r2.stopping.store(true, Ordering::Relaxed);
        });
        assert!(!r.workflow(&workflow_job("q3")));
        stopper.join().unwrap();
        let seen = seen.lock().unwrap().clone();
        assert!(
            !seen.is_empty() && seen.iter().all(|(s, _)| s == "POST /api/runner/ci/take"),
            "{seen:?}"
        );
        assert!(!r.workflows.busy());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_job_taken_back_stops_though_githost_still_takes_its_reports() {
        let source = "on: push\njobs:\n  hi:\n    runs-on: self-hosted\n    steps:\n      - run: sleep 600\n";
        let req = json!({
            "repoId": "r1", "jobId": 7, "repo": "o/n", "sha": "0".repeat(40), "reportToken": "rt",
            "workflow": { "path": ".github/workflows/ci.yml", "source": source },
            "job": "hi", "key": "hi", "name": "hi", "github": {}
        });
        let (host, seen) = ci_githost((200, req.to_string()));
        let home = std::env::temp_dir().join(format!("githostd-wf-back-{}", std::process::id()));
        let r = Runner::new(
            home.clone(),
            Config {
                host,
                ..Config::default()
            },
            "t",
            None,
        );
        assert!(r.workflow(&workflow_job("q5")));
        assert_eq!(r.workflows.here(), ["r1/7"]);
        let began = |seen: &Vec<(String, serde_json::Value)>| {
            seen.iter()
                .any(|(_, b)| b["steps"][0]["status"] == "in_progress")
        };
        let until = Instant::now() + Duration::from_secs(60);
        while !began(&seen.lock().unwrap()) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        // Another's isn't this one's to stop.
        r.workflows.take_back(&["r1/8".into()]);
        std::thread::sleep(Duration::from_millis(300));
        assert!(r.workflows.busy());
        r.workflows.take_back(&["r1/7".into()]);
        while r.workflows.busy() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!r.workflows.busy(), "the job went on");
        let seen = seen.lock().unwrap().clone();
        assert!(
            seen.iter().any(|(_, b)| b["conclusion"] == "cancelled"),
            "{seen:?}"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn what_githost_wont_take_isnt_asked_again() {
        for later in [
            "transcript: io: Connection refused",
            "/api/v3/user/sessions/s/usage: githost answered 503: Try again",
            "transcript: githost answered 429: slow down",
            "transcript: githost answered 408: ",
        ] {
            assert!(may_go_yet(later), "{later}");
        }
        for never in [
            "transcript: githost answered 404: Not Found",
            "/api/v3/user/sessions/s/usage: githost answered 422: turns",
            "transcript: githost answered 401: ",
        ] {
            assert!(!may_go_yet(never), "{never}");
        }
    }

    #[test]
    fn an_ends_last_words_have_a_limit_and_a_stop_leaves_them_to_the_next_githostd() {
        let d = crate::util::TestDir::new("githostd-last-words");
        // Nothing listens there.
        let cfg = Config {
            host: "http://127.0.0.1:9".into(),
            transcripts: true,
            ..Config::default()
        };
        let r = Runner::new(d.join("githostd"), cfg, "t", None);
        let heard = r.tell_me();
        let s: Session = serde_json::from_value(json!({
            "session": "s-1", "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
            "state": "running", "started": 0, "transcripts": true
        }))
        .unwrap();
        let owed = || Err(json!({ "error": "githost answered 503" }));
        let last = r.last_words(&s, owed(), Instant::now(), true).unwrap();
        assert_eq!(last.uncounted, json!({ "error": "githost answered 503" }));
        assert_eq!(
            last.unsent,
            ["the end of its conversation", "some of what it spent"]
        );
        let told: Vec<String> = heard.try_iter().collect();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].contains("couldn't take"), "{told:?}");
        let long = Instant::now() + Duration::from_secs(600);
        // As a report's answer ends one: never waited for there, which would hold up the next report.
        assert_eq!(r.last_words(&s, owed(), long, false), None);
        r.stopping.store(true, Ordering::Relaxed);
        assert_eq!(r.last_words(&s, owed(), long, true), None);
        assert_eq!(heard.try_iter().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_job_handed_over_is_answered_ok_then_runs_and_reports_for_itself() {
        let source = "on: push\njobs:\n  hi:\n    runs-on: self-hosted\n    steps:\n      - run: echo hello from a computer\n";
        let req = json!({
            "repoId": "r1", "jobId": 7, "repo": "o/n", "sha": "0".repeat(40), "reportToken": "rt",
            "workflow": { "path": ".github/workflows/ci.yml", "source": source },
            "job": "hi", "key": "hi", "name": "hi", "github": {}
        });
        let (host, seen) = ci_githost((200, req.to_string()));
        let home = std::env::temp_dir().join(format!("githostd-wf-runs-{}", std::process::id()));
        let r = Runner::new(
            home.clone(),
            Config {
                host,
                ..Config::default()
            },
            "t",
            None,
        );
        assert!(r.workflow(&workflow_job("q4")));
        let until = Instant::now() + Duration::from_secs(60);
        while r.workflows.busy() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!r.workflows.busy(), "the job never ended");
        let seen = seen.lock().unwrap().clone();
        // Answered before anything of the job was reported.
        let acked = seen
            .iter()
            .position(|(s, _)| s == "POST /api/runner/jobs/q4/ack")
            .expect("answered");
        assert_eq!(seen[acked].1, json!({ "ok": true }));
        let job = "/api/runner/ci/jobs/r1/7";
        let first = seen
            .iter()
            .position(|(s, _)| s.contains(job))
            .expect("the job reported");
        assert!(acked < first, "{seen:?}");
        let last = seen
            .iter()
            .rev()
            .find(|(s, _)| *s == format!("POST {job}"))
            .expect("a status");
        assert_eq!(last.1["conclusion"], "success", "{seen:?}");
        // Its workspace and objects went with it.
        let left: Vec<_> = ["work", "jobs"]
            .iter()
            .flat_map(|d| {
                std::fs::read_dir(home.join("workflows").join(d))
                    .into_iter()
                    .flatten()
            })
            .collect();
        assert!(left.is_empty(), "{left:?}");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_report_says_whether_this_computer_takes_workflow_jobs() {
        let home = std::env::temp_dir().join(format!("githostd-wf-said-{}", std::process::id()));
        let r = Runner::new(home.clone(), Config::default(), "t", None);
        // Windows has no job runner yet (workflows_windows.rs), so it says why it takes none.
        let refused = &r.said()["workflows"]["refused"];
        if cfg!(unix) {
            assert!(refused.is_null(), "{refused}");
        } else {
            assert!(refused.is_string(), "{refused}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_last_save_that_never_lands_is_a_failure_not_an_ordinary_end() {
        let (r, manifests, _dir) = with_storage_away("never-saved", usize::MAX);
        assert!(!r.save_last(Duration::from_millis(20), Duration::from_millis(1)));
        assert_eq!(*manifests.lock().unwrap(), 0);
    }

    #[test]
    fn a_transcripts_piece_ends_where_a_line_does() {
        let written = b"{one}\n{two}\n{thr";
        assert_eq!(piece_end(written, 0, false), 12);
        // The line still being written waits, and goes when the session is over.
        assert_eq!(piece_end(written, 12, false), 12);
        assert_eq!(piece_end(written, 12, true), written.len());
        // A line with no room left in a piece goes whole in the next one, over or not.
        let mut long = vec![b'a'; MAX_PIECE - 10];
        long.push(b'\n');
        long.extend([b'b'; 100]);
        long.push(b'\n');
        for last in [false, true] {
            assert_eq!(piece_end(&long, 0, last), MAX_PIECE - 9);
            assert_eq!(piece_end(&long, MAX_PIECE - 9, last), long.len());
        }
        // One longer than a piece goes in several.
        let huge = vec![b'a'; MAX_PIECE + 5];
        assert_eq!(piece_end(&huge, 0, false), MAX_PIECE);
        assert_eq!(piece_end(&huge, MAX_PIECE, false), MAX_PIECE);
        assert_eq!(piece_end(&huge, MAX_PIECE, true), huge.len());
    }

    /// githost taking a transcript as it does: a piece that begins where its copy ends, else a 409 saying where
    /// that is. `lost` answers don't reach the runner.
    fn takes_transcripts(
        had: &str,
        lost: usize,
    ) -> (String, Arc<Mutex<Vec<u8>>>, Arc<tiny_http::Server>) {
        takes_transcripts_losing(had, move |nth| nth < lost)
    }

    /// The same, where the answers `lost` says are, by which request they're to.
    fn takes_transcripts_losing(
        had: &str,
        lost: impl Fn(usize) -> bool + Send + 'static,
    ) -> (String, Arc<Mutex<Vec<u8>>>, Arc<tiny_http::Server>) {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let host = format!("http://{}", server.server_addr().to_ip().unwrap());
        let copy = Arc::new(Mutex::new(had.as_bytes().to_vec()));
        let (answering, to) = (server.clone(), copy.clone());
        std::thread::spawn(move || {
            for (nth, mut rq) in answering.incoming_requests().enumerate() {
                let url = rq.url().to_string();
                if url.contains("/transcript/pictures/") {
                    let _ = rq.respond(tiny_http::Response::from_string("{}"));
                    continue;
                }
                let offset = url.split_once("offset=").unwrap().1;
                let offset: usize = offset.split('&').next().unwrap().parse().unwrap();
                let mut body = Vec::new();
                rq.as_reader().read_to_end(&mut body).unwrap();
                let mut copy = to.lock().unwrap();
                let (said, status) = if offset == copy.len() {
                    copy.extend(body);
                    (json!({}), 200)
                } else {
                    (json!({ "have": copy.len() }), 409)
                };
                let status = if lost(nth) { 502 } else { status };
                let answer = tiny_http::Response::from_string(said.to_string());
                let _ = rq.respond(answer.with_status_code(status));
            }
        });
        (host, copy, server)
    }

    /// A runner that holds session s1, whose record has `more` besides, and a conversation file of `text` that no
    /// data rule covers.
    fn holding(name: &str, host: &str, more: serde_json::Value, text: &str) -> Holding {
        let dir = crate::util::TestDir::new(name);
        let mut s = json!({
            "session": "s1", "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
            "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
            "state": "running", "started": 0
        });
        for (k, v) in more.as_object().unwrap() {
            s[k] = v.clone();
        }
        let cfg = Config {
            host: host.into(),
            ..Config::default()
        };
        let r = Runner::new(dir.join("home"), cfg, "t", None);
        let s: Session = serde_json::from_value(s).unwrap();
        r.with_state(|st| st.sessions.insert("s1".into(), s));
        let file = dir.join("n1.jsonl");
        std::fs::write(&file, text).unwrap();
        let h = Holding { r, file, _dir: dir };
        says(&h, "clear", &[(0, 1 << 40)]);
        h
    }

    struct Holding {
        r: Arc<Runner>,
        file: PathBuf,
        _dir: crate::util::TestDir,
    }

    impl Holding {
        fn session(&self) -> Session {
            self.r.with_state(|st| st.sessions["s1"].clone())
        }
        fn send(&self, last: bool) {
            self.r.send_conversation(&self.session(), &self.file, last);
        }
        /// As `note_stood` leaves it when githostd starts, with what only its process knew gone.
        fn starts_again(&self) {
            self.r.rules_waits.lock().unwrap().clear();
            let len = std::fs::metadata(&self.file).unwrap().len();
            self.r.with_state(|st| {
                let s = st.sessions.get_mut("s1").unwrap();
                s.stood.get_or_insert(Stood {
                    file: "n1".into(),
                    len,
                });
            });
        }
        fn write(&self, more: &str) {
            let whole = std::fs::read_to_string(&self.file).unwrap() + more;
            std::fs::write(&self.file, whole).unwrap();
        }
    }

    const KEPT_LINE: &str = "{\"type\":\"mode\"}\n";

    // Kept by githost's own machines: none is on Windows.
    #[cfg(unix)]
    #[test]
    fn what_stays_of_a_conversation_is_kept_with_it_and_read_first() {
        for more in [json!({}), json!({ "files_of": "s0" })] {
            let h = holding("data-rules-kept", "http://127.0.0.1:1", more, KEPT_LINE);
            let rules = h.r.files_dir(&h.session()).join(DATA_RULES);
            let kept =
                h.r.with_state(|st| conversations(st, &h.r.home, Path::new("/none")));
            assert!(kept.contains(&rules), "{kept:?}");
            assert!(is_record(&rules.to_string_lossy()));
        }
        assert!(is_record(".githost/state.json"));
        assert!(!is_record(".claude/projects/w/n1.jsonl"));
    }

    fn said_line(text: &str) -> String {
        json!({ "type": "user", "message": { "content": [{ "type": "text", "text": text }] } })
            .to_string()
            + "\n"
    }

    #[test]
    fn what_is_said_goes_to_githost_once_whatever_else_the_file_holds() {
        let (host, copy, server) = takes_transcripts("", 0);
        let (one, two, three) = (said_line("one"), said_line("two"), said_line("three"));
        let h = holding(
            "sent-once",
            &host,
            json!({}),
            &format!("{KEPT_LINE}{one}{KEPT_LINE}"),
        );
        let got = || String::from_utf8(copy.lock().unwrap().clone()).unwrap();
        h.send(false);
        assert_eq!(got(), one);
        // All of the file is accounted for, so a quiet session has nothing to send.
        let size = |h: &Holding| std::fs::metadata(&h.file).unwrap().len();
        assert_eq!(sent_to(&h.session()), size(&h));
        h.write(&two[..10]);
        h.send(false);
        assert_eq!(got(), one);
        h.write(&format!("{}{KEPT_LINE}", &two[10..]));
        h.send(false);
        assert_eq!(got(), format!("{one}{two}"));
        h.write(&three);
        h.send(true);
        assert_eq!(got(), format!("{one}{two}{three}"));
        assert_eq!(sent_to(&h.session()), size(&h));
        server.unblock();
    }

    #[test]
    fn a_session_an_earlier_githost_runner_began_goes_on_where_its_transcript_ends() {
        // As 0.2.0 sent it: the file as it was, and a count of its bytes.
        let (one, two, three) = (said_line("one"), said_line("two"), said_line("three"));
        let before = format!("{KEPT_LINE}{one}{KEPT_LINE}");
        let whole = format!("{before}{KEPT_LINE}{two}");
        let resumed = "x".repeat(40) + "\n";
        for (name, record, file) in [
            (
                "since-0-2-0",
                json!({ "transcript_offset": before.len(), "transcript_file": "n1" }),
                whole.clone(),
            ),
            // One that had resumed a stopped session, whose part of the file is the earlier session's.
            (
                "resumed-0-2-0",
                json!({ "transcript_offset": before.len(), "transcript_base": resumed.len(), "transcript_file": "n1" }),
                format!("{resumed}{whole}"),
            ),
            // Taken back with no record of what was sent: githost says how much it has.
            ("adopted-0-2-0", json!({}), whole.clone()),
        ] {
            let (host, copy, server) = takes_transcripts(&before, 0);
            let h = holding(name, &host, record, &file);
            h.send(false);
            h.write(&three);
            h.send(false);
            let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
            assert_eq!(got, format!("{before}{two}{three}"), "{name}");
            server.unblock();
        }
    }

    #[test]
    fn a_turn_is_over_once_its_answer_is_in_whatever_it_left_running() {
        let started = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t",
            "name": "Bash", "input": { "command": "npm run dev", "run_in_background": true } }] } });
        let answer = json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "It's up." }] } });
        let h = holding(
            "left-running",
            "http://127.0.0.1:1",
            json!({}),
            &said_line("go"),
        );
        assert!(turn_goes_on(true, Some(&h.file)));
        h.write(&format!("{started}\n"));
        assert!(turn_goes_on(true, Some(&h.file)));
        h.write(&format!("{answer}\n{KEPT_LINE}"));
        assert!(!turn_goes_on(true, Some(&h.file)));
        // Told something more, it's in a turn again.
        h.write(&said_line("and on a phone?"));
        assert!(turn_goes_on(true, Some(&h.file)));
        assert!(!turn_goes_on(false, Some(&h.file)));
        // Where its conversation can't be found, Claude Code's word is all there is.
        assert!(turn_goes_on(true, None));
    }

    #[test]
    fn a_transcript_that_stops_short_says_why_once() {
        let (one, two) = (said_line("one"), said_line("two"));
        let warned = |h: &Holding| {
            std::fs::read_to_string(h.r.home.join("records.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter(|l| l.contains("some of the transcript wasn't sent"))
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        // githost has something no line here ends at.
        let (host, _, server) = takes_transcripts("{}\n", 0);
        let h = holding("stops-short", &host, json!({}), &one);
        h.send(false);
        h.write(&two);
        h.send(false);
        let said = warned(&h);
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("githost has 3 bytes"), "{said:?}");
        server.unblock();
        // Nobody answers.
        let h = holding("stops-short-alone", "http://127.0.0.1:9", json!({}), &one);
        h.send(false);
        h.send(false);
        assert_eq!(warned(&h).len(), 1);
    }

    #[test]
    fn a_picture_goes_before_the_line_that_names_it_and_never_holds_the_words_up() {
        use crate::pictures::tests::{part, png};
        let looked = |b: &[u8]| {
            let answer =
                json!([{ "type": "tool_result", "tool_use_id": "t", "content": [part(b)] }]);
            json!({ "type": "user", "message": { "content": answer } }).to_string() + "\n"
        };
        // What it answers a picture with, by which it is: taken, taken the second time, refused.
        for (statuses, puts) in [(vec![200], 1), (vec![502, 200], 2), (vec![413], 1)] {
            let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
            let host = format!("http://{}", server.server_addr().to_ip().unwrap());
            let got = Arc::new(Mutex::new(Vec::<(bool, Vec<u8>)>::new()));
            let (answering, to) = (server.clone(), got.clone());
            std::thread::spawn(move || {
                let mut statuses = statuses.into_iter();
                for mut rq in answering.incoming_requests() {
                    let picture = rq.url().contains("/transcript/pictures/");
                    let mut body = Vec::new();
                    rq.as_reader().read_to_end(&mut body).unwrap();
                    to.lock().unwrap().push((picture, body));
                    let status = if picture {
                        statuses.next().unwrap()
                    } else {
                        200
                    };
                    let _ =
                        rq.respond(tiny_http::Response::from_string("{}").with_status_code(status));
                }
            });
            let text = said_line("one") + &looked(&png(800, 600)) + &said_line("two");
            let h = holding("pictures", &host, json!({}), &text);
            h.send(false);
            h.send(false);
            let got = got.lock().unwrap();
            assert_eq!(got.len(), puts + 1);
            assert!(got[..puts].iter().all(|(p, b)| *p && *b == png(800, 600)));
            let words = String::from_utf8(got[puts].1.clone()).unwrap();
            assert!(!got[puts].0 && words.lines().count() == 3, "{words}");
            let line: serde_json::Value =
                serde_json::from_str(words.lines().nth(1).unwrap()).unwrap();
            let named = &line["message"]["content"][0]["content"][0];
            // Its name comes through the masking whole.
            assert_eq!(*named, crate::pictures::named(&part(&png(800, 600))));
            assert_eq!(h.session().transcript_offset, words.len() as u64);
            server.unblock();
        }
        // A backlog goes a few at a time, and all of it as the session ends.
        let (host, copy, server) = takes_transcripts("", 0);
        let many = looked(&png(1, 1)).repeat(2 * PICTURES_AT_ONCE + 1);
        let h = holding(
            "pictures-many",
            &host,
            json!({}),
            &(said_line("one") + &many),
        );
        let lines = || copy.lock().unwrap().iter().filter(|b| **b == b'\n').count();
        h.send(false);
        assert_eq!(lines(), 1 + PICTURES_AT_ONCE);
        h.send(false);
        assert_eq!(lines(), 1 + 2 * PICTURES_AT_ONCE);
        h.write(&many);
        h.send(true);
        assert_eq!(lines(), 1 + 2 * (2 * PICTURES_AT_ONCE + 1));
        server.unblock();
        // githost isn't reached: nothing is counted as sent.
        let h = holding(
            "pictures-alone",
            "http://127.0.0.1:9",
            json!({}),
            &looked(&png(1, 1)),
        );
        h.send(false);
        assert_eq!(h.session().transcript_offset, 0);
    }

    #[test]
    fn where_githosts_copy_ends_is_found_again_in_what_was_sent() {
        let (one, two, three) = (said_line("one"), said_line("two"), said_line("three"));
        // githost took it, and its answer was lost.
        let (host, copy, server) = takes_transcripts("", 1);
        let h = holding(
            "answer-lost",
            &host,
            json!({}),
            &format!("{KEPT_LINE}{one}{KEPT_LINE}"),
        );
        h.send(false);
        assert_eq!(h.session().transcript_offset, 0);
        h.write(&two);
        h.send(false);
        let got = || String::from_utf8(copy.lock().unwrap().clone()).unwrap();
        assert_eq!(got(), format!("{one}{two}"));
        // The record itself was lost.
        h.r.with_state(|st| {
            let s = st.sessions.get_mut("s1").unwrap();
            (s.transcript_offset, s.transcript_base, s.transcript_at_base) = (0, 0, 0);
        });
        h.write(&three);
        h.send(false);
        assert_eq!(got(), format!("{one}{two}{three}"));
        server.unblock();
    }

    /// As githost's plugin leaves it: what Claude Code says now, and the spans it said no data rule covers.
    fn says(h: &Holding, now: &str, spans: &[(usize, usize)]) {
        says_when(h, now, spans, &[(0, 1 << 50)]);
    }

    /// And when it said so.
    fn says_when(h: &Holding, now: &str, spans: &[(usize, usize)], times: &[(i64, i64)]) {
        let dir = h.r.files_dir(&h.session());
        std::fs::create_dir_all(&dir).unwrap();
        let rules = json!({ "now": now, "file": "n1", "spans": spans, "times": times });
        std::fs::write(dir.join(DATA_RULES), rules.to_string()).unwrap();
    }

    /// What's next has waited long enough for Claude Code to say.
    fn has_waited(h: &Holding) {
        for w in h.r.rules_waits.lock().unwrap().values_mut() {
            w.1 -= RULES_WAIT;
        }
    }

    fn kept(why: &str) -> String {
        format!("{{\"type\":\"githost\",\"kept\":\"{why}\"}}\n")
    }

    #[test]
    fn what_a_subagent_did_goes_once_it_answered_and_again_if_it_was_sent_on() {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let host = format!("http://{}", server.server_addr().to_ip().unwrap());
        let got = Arc::new(Mutex::new(Vec::<String>::new()));
        let status = Arc::new(Mutex::new(200));
        let (answering, to, with) = (server.clone(), got.clone(), status.clone());
        std::thread::spawn(move || {
            for mut rq in answering.incoming_requests() {
                let mut body = String::new();
                rq.as_reader().read_to_string(&mut body).unwrap();
                let about = "/transcript/subagents/";
                let Some((_, call)) = rq.url().split_once(about) else {
                    let _ = rq.respond(tiny_http::Response::from_string("{}"));
                    continue;
                };
                let lines = body.lines().count();
                to.lock().unwrap().push(format!("{call} {lines}"));
                let answer = tiny_http::Response::from_string("{}");
                let _ = rq.respond(answer.with_status_code(*with.lock().unwrap()));
            }
        });
        let h = holding("subagents", &host, json!({}), &said_line("one"));
        let dir = h.file.with_extension("").join("subagents");
        std::fs::create_dir_all(&dir).unwrap();
        let says_done = |id: &str, done: bool| {
            let about = json!({ "toolUseId": id, "finished": done });
            std::fs::write(dir.join(format!("agent-{id}.meta.json")), about.to_string()).unwrap();
        };
        let writes = |id: &str, kind: &str| {
            use std::io::Write;
            let line = json!({
                "type": kind, "timestamp": "2026-12-22T10:00:00.500Z",
                "message": { "content": [{ "type": "text", "text": "x" }] }
            });
            let mut f = std::fs::File::options()
                .append(true)
                .create(true)
                .open(dir.join(format!("agent-{id}.jsonl")))
                .unwrap();
            writeln!(f, "{line}").unwrap();
        };
        let look = |stopped: bool| -> Vec<String> {
            let later = SystemTime::now() + Duration::from_secs(60);
            let found = subagents::of(std::slice::from_ref(&dir), later);
            h.r.send_these(&h.session(), &h.file, found, stopped);
            std::mem::take(&mut *got.lock().unwrap())
        };
        let none: [&str; 0] = [];
        for (id, done) in [("a", true), ("b", false)] {
            says_done(id, done);
            writes(id, "user");
            writes(id, "assistant");
        }
        // The session's own conversation says first whether any rule applies.
        assert_eq!(look(false), none);
        h.send(false);
        assert_eq!(look(false), ["a?state=finished 2"]);
        assert_eq!(look(false), none);
        // Sent another message, it's at work until it answers, though its file still says it's done.
        writes("a", "user");
        assert_eq!(look(false), none);
        writes("a", "assistant");
        assert_eq!(look(false), ["a?state=finished 4"]);
        // As the session stops, what's left goes, by its last words.
        writes("a", "user");
        writes("b", "user");
        assert_eq!(look(true), ["a?state=cut-off 5", "b?state=cut-off 3"]);
        assert_eq!(look(true), none);
        // One githost can't take now goes later, and one it won't take isn't sent again.
        *status.lock().unwrap() = 503;
        writes("a", "assistant");
        assert_eq!(look(false), ["a?state=finished 6"]);
        assert_eq!(look(false), none);
        *status.lock().unwrap() = 409;
        assert_eq!(look(true), ["a?state=finished 6"]);
        assert_eq!(look(true), none);
        // A rule now, or some of the conversation stayed here.
        *status.lock().unwrap() = 200;
        writes("a", "assistant");
        for now in ["held", "unknown"] {
            says(&h, now, &[(0, 1 << 40)]);
            assert_eq!(look(true), none, "{now}");
        }
        h.r.subagents_wait.lock().unwrap().clear();
        // Written since Claude Code last said none applied, it waits for that. As the session stops it stays, and
        // nothing about the session's own conversation shows it: only the subagent wrote.
        let now = now_ms();
        let all = [(0, 1 << 40)];
        says_when(&h, "clear", &all, &[(0, now - 60_000)]);
        assert_eq!(look(false), none);
        assert_eq!(look(true), none);
        // Written while Claude Code couldn't say, it stays for good.
        let later = (now + 60_000, now + 90_000);
        says_when(&h, "clear", &all, &[(0, now - 60_000), later]);
        assert_eq!(look(false), none);
        assert_eq!(look(true), none);
        // One that wrote nothing then still goes: each has its own.
        says_done("c", true);
        writes("c", "assistant");
        let quiet = std::fs::File::options()
            .append(true)
            .open(dir.join("agent-c.jsonl"))
            .unwrap();
        quiet
            .set_modified(SystemTime::now() - Duration::from_secs(120))
            .unwrap();
        assert_eq!(look(false), ["c?state=finished 1"]);
        says(&h, "clear", &all);
        let stayed = Kept {
            file: "n1".into(),
            at: 0,
            why: "data-rule".into(),
        };
        h.r.with_state(|st| st.sessions.get_mut("s1").unwrap().transcript_kept = vec![stayed]);
        assert_eq!(look(true), none);
        server.unblock();
    }

    #[test]
    fn only_what_no_data_rule_covers_goes_and_the_rest_stays_whatever_is_said_later() {
        let [one, two, three, four] = ["one", "two", "three", "four"].map(said_line);
        let to = one.len();
        // Each of githost's answers lost in turn, and with githostd started again before every send.
        let tries = (0..9)
            .map(|n| (n, false))
            .chain((0..27).step_by(2).map(|n| (n, true)));
        for (lost, again) in tries {
            let (host, copy, server) = takes_transcripts_losing("", move |nth| nth == lost);
            let h = holding(
                &format!("data-rules-{lost}-{again}"),
                &host,
                json!({}),
                &one,
            );
            let got = || String::from_utf8(copy.lock().unwrap().clone()).unwrap();
            let once = |last| {
                if again {
                    h.starts_again();
                }
                h.send(last);
            };
            let send = || (0..2).for_each(|_| once(false));
            let at = format!("answer {lost} lost, started again: {again}");
            // Nothing said yet, by a plugin that isn't there or one that has no answer: nothing goes.
            std::fs::remove_file(h.r.files_dir(&h.session()).join(DATA_RULES)).unwrap();
            send();
            says(&h, "unknown", &[]);
            send();
            assert_eq!(got(), "");
            says(&h, "clear", &[(0, to)]);
            // Written after the plugin looked, so it waits.
            h.write(&two);
            send();
            assert_eq!(got(), one, "{at}");
            says(&h, "unknown", &[(0, to)]);
            send();
            assert_eq!(got(), one, "{at}");
            // The page says so once, however much more there is.
            has_waited(&h);
            h.send(false);
            send();
            h.write(&three);
            send();
            let all = one.clone() + &kept("rules-unknown");
            assert_eq!(got(), all, "{at}");
            assert_eq!(h.session().transcript_note, None, "{at}");
            // Clear again: what comes from here goes, and what stayed stays.
            let start = to + two.len() + three.len();
            h.write(&four);
            says(&h, "clear", &[(0, to), (start, start + four.len())]);
            send();
            assert_eq!(got(), format!("{all}{four}"), "{at}");
            says(&h, "held", &[(0, to), (start, start + four.len())]);
            h.write(&one);
            send();
            h.write(&two);
            (0..2).for_each(|_| once(true));
            let all = format!("{all}{four}{}", kept("data-rule"));
            assert_eq!(got(), all, "{at}");
            server.unblock();
        }
    }

    #[test]
    fn what_githosts_copy_says_stayed_stays_so_though_the_reason_changed_before_it_answered() {
        let [one, two, three] = ["one", "two", "three"].map(said_line);
        let both = one.len() + two.len();
        // Said as nothing was known, and its answer lost. Then a rule applies, or a look that came late covers it.
        for (now, spans, then) in [
            ("held", vec![], String::new()),
            ("clear", vec![(0, both + three.len())], two.clone() + &three),
        ] {
            for again in [false, true] {
                let (host, copy, server) = takes_transcripts_losing("", |nth| nth == 0);
                let name = format!("data-rules-reason-{now}-{again}");
                let h = holding(&name, &host, json!({}), &(one.clone() + &two));
                says(&h, "unknown", &[]);
                h.send(false);
                has_waited(&h);
                h.send(false);
                says(&h, now, &spans);
                h.write(&three);
                for _ in 0..2 {
                    if again {
                        h.starts_again();
                    }
                    h.send(false);
                }
                let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
                assert_eq!(got, kept("rules-unknown") + &then, "{name}");
                assert_eq!(h.session().transcript_note, None, "{name}");
                server.unblock();
            }
        }
    }

    #[test]
    fn with_no_plugin_to_say_the_page_is_told_once_however_long_it_goes_on() {
        let (host, copy, server) = takes_transcripts("", 0);
        let h = holding("data-rules-no-plugin", &host, json!({}), &said_line("one"));
        std::fs::remove_file(h.r.files_dir(&h.session()).join(DATA_RULES)).unwrap();
        for n in 0..5 {
            h.send(false);
            has_waited(&h);
            h.send(false);
            h.write(&said_line(&n.to_string()));
        }
        h.send(true);
        let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
        assert_eq!(got, kept("rules-unknown"));
        server.unblock();
    }

    #[test]
    fn what_was_said_before_claude_code_said_clear_stays_though_it_says_so_in_the_next_launch() {
        let (one, two) = (said_line("one"), said_line("two"));
        let (host, copy, server) = takes_transcripts("", 0);
        let h = holding("data-rules-launch", &host, json!({}), &one);
        // The next launch had its answer before anything was sent.
        h.write(&two);
        says(&h, "clear", &[(one.len(), one.len() + two.len())]);
        h.send(false);
        let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
        assert_eq!(got, kept("rules-unknown") + &two);
        server.unblock();
    }

    #[test]
    fn a_session_that_ends_says_what_stayed_unless_claude_code_was_saying_clear() {
        let (one, two) = (said_line("one"), said_line("two"));
        for (now, spans, want) in [
            ("unknown", vec![], kept("rules-unknown")),
            // Cut off in the second after its plugin looked last.
            ("clear", vec![(0, one.len())], one.clone()),
        ] {
            let (host, copy, server) = takes_transcripts("", 0);
            let h = holding(
                &format!("data-rules-ends-{now}"),
                &host,
                json!({}),
                &(one.clone() + &two),
            );
            says(&h, now, &spans);
            h.send(true);
            let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
            assert_eq!(got, want);
            server.unblock();
        }
    }

    /// A conversation githostd found as it started, with githost's copy of it `had`.
    fn came_up(name: &str, had: &str, lost: usize, text: &str, sent: &str) -> CameUp {
        let (host, copy, server) = takes_transcripts(had, lost);
        let record = json!({ "transcript_offset": sent.len(), "transcript_base": sent.len(),
            "transcript_at_base": sent.len(), "transcript_file": "n1",
            "stood": { "file": "n1", "len": text.len() } });
        CameUp {
            h: holding(name, &host, record, text),
            copy,
            server,
        }
    }

    struct CameUp {
        h: Holding,
        copy: Arc<Mutex<Vec<u8>>>,
        server: Arc<tiny_http::Server>,
    }

    impl CameUp {
        fn got(&self) -> String {
            String::from_utf8(self.copy.lock().unwrap().clone()).unwrap()
        }
    }

    impl Drop for CameUp {
        fn drop(&mut self) {
            self.server.unblock();
        }
    }

    fn timed_line(text: &str, at: &str) -> String {
        json!({ "type": "user", "timestamp": at, "message": { "content": [{ "type": "text", "text": text }] } })
            .to_string()
            + "\n"
    }

    const BACK: &str = "\n{\"type\":\"githost\",\"back\":\"2026-12-21T22:55:00.000Z\"}\n";

    #[test]
    fn a_conversation_goes_on_past_githosts_copy_where_its_machine_went_back() {
        let one = timed_line("one", "2026-12-21T22:55:00.000Z");
        let (two, three, four) = (said_line("two"), said_line("three"), said_line("four"));
        // githost has a turn this machine no longer does, whole or cut inside a line.
        let both = format!("{one}{two}");
        for (name, had, sent) in [
            ("went-back", &both, &one),
            (
                "went-back-inside-a-line",
                &format!("{one}{}", &two[..20]),
                &one,
            ),
            // The record of what was sent is newer than the conversation.
            ("went-back-behind-its-record", &both, &both),
        ] {
            // Its answers lost, at any of the steps, and githostd started again after each: the line still
            // goes once.
            for (lost, again) in (0..4).flat_map(|n| [(n, false), (n, true)]) {
                let c = came_up(&format!("{name}-{lost}-{again}"), had, lost, &one, sent);
                c.h.write(&three);
                for _ in 0..=lost {
                    c.h.send(false);
                    if again {
                        c.h.starts_again();
                    }
                }
                c.h.send(false);
                assert_eq!(c.got(), format!("{had}{BACK}{three}"), "{name} {lost}");
                c.h.write(&four);
                c.h.send(true);
                assert_eq!(
                    c.got(),
                    format!("{had}{BACK}{three}{four}"),
                    "{name} {lost}"
                );
                assert_eq!(c.h.session().transcript_note, None);
            }
        }
    }

    #[test]
    fn a_session_from_before_data_rules_were_asked_about_says_what_stays_now() {
        let (one, two) = (said_line("one"), said_line("two"));
        let (host, copy, server) = takes_transcripts(&one, 0);
        let sent = json!({ "transcript_offset": one.len(), "transcript_base": one.len(),
            "transcript_at_base": one.len(), "transcript_file": "n1" });
        let h = holding("data-rules-older", &host, sent, &(one.clone() + &two));
        let rules = json!({ "now": "unknown", "file": "n1", "spans": [] });
        std::fs::create_dir_all(h.r.files_dir(&h.session())).unwrap();
        std::fs::write(
            h.r.files_dir(&h.session()).join(DATA_RULES),
            rules.to_string(),
        )
        .unwrap();
        h.send(true);
        let got = String::from_utf8(copy.lock().unwrap().clone()).unwrap();
        assert_eq!(got, one + &kept("rules-unknown"));
        server.unblock();
    }

    #[test]
    fn a_copy_that_ends_where_no_line_here_does_went_back_and_goes_on() {
        let one = timed_line("one", "2026-12-21T22:55:00.000Z");
        let (lost, long) = (said_line("two"), said_line(&"a longer one ".repeat(9)));
        // The record is from before what's here, and githost has a turn that isn't here.
        let had = format!("{one}{lost}");
        let c = came_up("no-line-ends-there", &had, 0, &format!("{one}{long}"), &one);
        let three = said_line("three");
        c.h.write(&three);
        c.h.send(false);
        assert_eq!(c.got(), format!("{had}{BACK}{three}"));
    }

    #[test]
    fn a_machine_that_only_started_again_says_nothing_of_going_back() {
        let one = timed_line("one", "2026-12-21T22:55:00.000Z");
        let (two, three) = (said_line("two"), said_line("three"));
        let text = format!("{one}{two}");
        // githost has as much as the record says, all of the file, or answers that are lost as it catches up.
        for (name, had, lost) in [
            ("started-again", &one, 0),
            ("started-again-with-its-record-old", &text, 0),
            ("started-again-answers-lost", &one, 3),
        ] {
            let c = came_up(name, had, lost, &text, &one);
            c.h.write(&three);
            for _ in 0..=lost {
                c.h.send(false);
            }
            assert_eq!(c.got(), format!("{text}{three}"), "{name}");
            assert_eq!(c.h.session().stood, None);
        }
        // Everything was sent: githost is asked once, and nothing goes twice.
        let c = came_up("started-again-idle", &one, 0, &one, &one);
        c.h.send(false);
        assert_eq!((c.got(), c.h.session().stood), (one.clone(), None));
    }

    #[test]
    fn what_a_conversation_was_at_the_start_is_kept_until_githost_is_asked() {
        let one = said_line("one");
        let (host, _copy, server) = takes_transcripts(&one, 0);
        let h = holding("stood", &host, json!({}), &one);
        let stood = Some(Stood {
            file: "n1".into(),
            len: one.len() as u64,
        });
        h.r.with_state(|st| {
            st.sessions.get_mut("s1").unwrap().stood = stood.clone();
        });
        h.write(&said_line("two"));
        // The file isn't where Claude Code keeps it, so githostd finds none and leaves the note alone.
        h.r.note_stood();
        assert_eq!(h.session().stood, stood);
        server.unblock();
    }

    #[test]
    fn a_line_longer_than_a_piece_goes_whole_though_githost_was_lost_halfway() {
        let long = said_line(&" a".repeat(MAX_PIECE)[1..]);
        let after = said_line("after");
        let (host, copy, server) = takes_transcripts("", 0);
        let h = holding(
            "long-line",
            &host,
            json!({}),
            &format!("{KEPT_LINE}{long}{after}"),
        );
        // githost has the first piece of it already, and this record doesn't say so.
        copy.lock().unwrap().extend(&long.as_bytes()[..MAX_PIECE]);
        h.send(false);
        assert!(*copy.lock().unwrap() == format!("{long}{after}").into_bytes());
        server.unblock();
    }

    #[test]
    fn a_copy_goes_on_after_the_records_it_copied() {
        // As Claude Code 2.1.348 writes a copy: its own bookkeeping first, the original's records with
        // their uuids, then what the copy said.
        let original = [
            r#"{"type":"mode"}"#,
            r#"{"type":"user","uuid":"u1"}"#,
            r#"{"type":"assistant","uuid":"a1"}"#,
            r#"{"type":"api-request-blob"}"#,
        ]
        .join("\n")
            + "\n";
        let head = [
            r#"{"type":"custom-title"}"#,
            r#"{"type":"user","uuid":"u1","sessionId":"copy"}"#,
            r#"{"type":"assistant","uuid":"a1","sessionId":"copy"}"#,
        ]
        .join("\n")
            + "\n";
        let new = r#"{"type":"user","uuid":"u2"}"#.to_string() + "\n";
        let copy = head.clone() + &new;
        assert_eq!(
            after_copied(copy.as_bytes(), original.as_bytes()),
            head.len() as u64
        );
        // Nothing in common: the copy is all new.
        assert_eq!(after_copied(new.as_bytes(), original.as_bytes()), 0);
    }

    #[test]
    fn an_answer_is_owed_until_githost_has_it_or_refuses_it() {
        assert_eq!(given("/x: connection reset"), Given::Unheard);
        assert_eq!(given("/x: githost answered 503: busy"), Given::Later);
        assert_eq!(given("/x: githost answered 429: "), Given::Later);
        assert_eq!(
            given("/x: githost answered 404: No such job here"),
            Given::Settled
        );
    }

    #[test]
    fn the_idle_timeout_is_each_sessions_and_the_machine_stays_up_for_the_longest() {
        assert_eq!(idle_secs(None, 120), Some(120));
        assert_eq!(idle_secs(None, 0), None);
        assert_eq!(idle_secs(Some(0), 120), None);
        assert_eq!(idle_secs(Some(30), 120), Some(1800));
        assert_eq!(idle_secs(Some(u64::MAX), 120), Some(i64::MAX));
        // Nothing here yet: the default, rounded up to a minute.
        assert_eq!(machine_idle_minutes(&[], 90), 2);
        assert_eq!(machine_idle_minutes(&[None, Some(30)], 120), 30);
        assert_eq!(machine_idle_minutes(&[Some(30), Some(0), None], 120), 0);
    }

    #[test]
    fn a_session_has_begun_once_its_model_is_asked() {
        use crate::harness::begun_since;
        let dir = crate::util::TestDir::new("begun");
        let p = dir.join("begun.jsonl");
        let told = 1_797_383_322; // 2026-12-16T01:08:42Z
        let at = |kind: &str, t: &str| {
            json!({ "type": kind, "timestamp": format!("2026-12-16T01:{t}Z"), "message": {} })
                .to_string()
        };
        let since = |lines: &[String]| {
            std::fs::write(&p, lines.join("\n")).unwrap();
            begun_since(&p, told)
        };
        assert_eq!(begun_since(Path::new("/nowhere"), told), Begun::No);
        // What came before it was told is another turn's.
        let before = [
            at("user", "08:40.000"),
            at("api-request", "08:40.100"),
            at("assistant", "08:41.000"),
        ];
        assert_eq!(since(&before), Begun::No);
        let with = |more: &[String]| [&before[..], more].concat();
        assert_eq!(since(&with(&[at("system", "08:43.000")])), Begun::No);
        let words = at("user", "08:43.000");
        assert_eq!(since(&with(std::slice::from_ref(&words))), Begun::Told);
        let ask = at("api-request", "08:43.200");
        assert_eq!(since(&with(&[words.clone(), ask.clone()])), Begun::Asked);
        assert_eq!(since(&with(&[ask])), Begun::Asked);
        let untimed = r#"{"type":"api-request","params":{}}"#.to_string();
        assert_eq!(
            since(&with(&[words.clone(), untimed.clone()])),
            Begun::Asked
        );
        assert_eq!(
            since(&with(&[words, at("assistant", "08:44.000")])),
            Begun::Asked
        );
        // One an earlier turn was cut off on is that turn's, with nothing new after it or with the
        // words there and nothing asked.
        let old_ask = at("api-request", "08:41.500");
        for ask in [&old_ask, &untimed] {
            assert_eq!(since(&with(std::slice::from_ref(ask))), Begun::No);
            let told_after = [ask.clone(), at("user", "08:43.000")];
            assert_eq!(since(&with(&told_after)), Begun::Told);
        }
        // Written before the model is asked.
        let route = r#"{"type":"api-request-route"}"#.to_string();
        let routed = [old_ask, at("user", "08:43.000"), route];
        assert_eq!(since(&with(&routed)), Begun::Told);
        // More than is read, with nothing in it to tell by: it isn't called silent.
        let blob = json!({ "type": "api-request-blob", "text": "x".repeat(5 << 20) }).to_string();
        assert_eq!(since(&with(&[blob])), Begun::Asked);
        // Deep in a turn, the last of the file may be all one tool's result.
        let result = json!({ "type": "user", "timestamp": "2026-12-16T01:09:00Z",
            "message": { "content": [{ "type": "tool_result" }] } });
        assert_eq!(since(&[result.to_string()]), Begun::Asked);
    }

    #[test]
    fn a_session_answered_since_or_keeps_asking() {
        let dir = crate::util::TestDir::new("answered");
        let p = dir.join("answered.jsonl");
        let said = r#"{"type":"user","message":{"content":"go"}}"#;
        let after = r#"{"type":"system","subtype":"turn_duration"}"#;
        let answered =
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#;
        // Answered before it was told, and after.
        let at = |t: &str| format!(r#"{{"type":"assistant","timestamp":"{t}","message":{{}}}}"#);
        std::fs::write(&p, at("2026-12-16T01:08:42.886Z")).unwrap();
        let told = 1_797_383_322; // 01:08:42
        assert!(answered_since(&p, told));
        assert!(!answered_since(&p, told + 1));
        // githost's plugin answering in its place is no answer, and hides none from before it.
        let kept = r#"{"type":"assistant","timestamp":"2026-12-16T01:09:00.000Z","message":{"content":[{"type":"text","text":"githost hasn't said what this agent may still spend, so nothing was sent to the model."}]}}"#;
        std::fs::write(&p, [&at("2026-12-16T01:08:42.886Z"), kept].join("\n")).unwrap();
        assert!(answered_since(&p, told));
        assert!(!answered_since(&p, told + 1));
        assert!(crate::harness::kept_from_model(&p));
        // It had its turn all the same: it isn't stopped and started again for not having begun.
        assert_eq!(crate::harness::begun_since(&p, told + 1), Begun::Asked);
        // Told to go on once githost answered, it isn't kept from its model any more.
        std::fs::write(&p, [kept, said].join("\n")).unwrap();
        assert!(!crate::harness::kept_from_model(&p));
        // Asking, and asking again.
        let ask = r#"{"type":"api-request","params":{}}"#;
        std::fs::write(&p, [ask, answered, said, ask, after, ask, ask].join("\n")).unwrap();
        assert_eq!(unanswered(&p), 3);
        assert_eq!(unanswered(Path::new("/nowhere")), 0);
    }

    #[test]
    fn a_condition_shows_the_persons_home_as_a_tilde_and_nothing_else() {
        // As this system writes its paths.
        let p = |s: &str| s.replace('/', std::path::MAIN_SEPARATOR_STR);
        let tilde = |said: &str, home: &str| home_as_tilde(&p(said), Path::new(&p(home)));
        assert_eq!(
            tilde(
                "Claude Code doesn't trust /h/ada/.githostd/agents yet",
                "/h/ada"
            ),
            p("Claude Code doesn't trust ~/.githostd/agents yet")
        );
        // Another folder that only begins with the same letters isn't the home.
        assert_eq!(tilde("in /h/adam/x", "/h/ada"), p("in /h/adam/x"));
        assert_eq!(tilde("in /h/ada/x", "/h/ada/"), p("in ~/x"));
        assert_eq!(tilde("in /x", ""), p("in /x"));
        // Nor is one with the same name further in.
        assert_eq!(tilde("in /srv/h/ada/x", "/h/ada"), p("in /srv/h/ada/x"));
        // Named by where links lead, it's the home still.
        #[cfg(unix)]
        {
            let d = crate::util::TestDir::new("tilde");
            let real = d.real().unwrap().join("ada");
            std::fs::create_dir(&real).unwrap();
            let home = d.join("home");
            std::os::unix::fs::symlink(&real, &home).unwrap();
            let said = format!("in {}/x and {}/y", real.display(), home.display());
            assert_eq!(home_as_tilde(&said, &home), "in ~/x and ~/y");
        }
    }

    #[test]
    fn saves_that_keep_failing_are_one_warning() {
        let (r, _, _dir) = with_storage_away("warnings", usize::MAX);
        for _ in 0..5 {
            assert!(!r.save());
        }
        assert_eq!(r.warnings.lock().unwrap().len(), 1);
    }

    #[test]
    fn its_person_reads_one_line_for_each_agent_that_comes_or_goes() {
        let job = |kind: &str, goal: serde_json::Value, message: Option<&str>| -> Job {
            serde_json::from_value(json!({
                "id": "j", "kind": kind, "by": "lead",
                "agent": { "login": "harbor/scout", "name": "scout", "email": "s@x.example" },
                "goal": goal, "message": message,
            }))
            .unwrap()
        };
        let ok = json!({ "ok": true });
        let goal = json!({ "repo": "acme/atlas", "number": 3, "text": "Fix the flaky test\nand then more" });
        assert_eq!(
            said_of(&job("start", goal.clone(), None), &ok).unwrap(),
            "harbor/scout started by lead, for acme/atlas#3: Fix the flaky test"
        );
        assert_eq!(
            said_of(
                &job("start", json!(null), Some("Look at \u{1b}[2Kthis")),
                &ok
            )
            .unwrap(),
            "harbor/scout started by lead, told \u{201c}Look at [2Kthis\u{201d}"
        );
        assert_eq!(
            said_of(&job("stop", json!(null), None), &ok).unwrap(),
            "harbor/scout stopped by lead"
        );
        let moved = Job {
            moved: true,
            by: None,
            ..job("stop", json!(null), None)
        };
        let gone = "harbor/scout went on somewhere else while this computer was offline, so it stopped here.";
        assert_eq!(said_of(&moved, &ok).unwrap(), gone);
        let ended = json!({ "ok": true, "kept": [
            { "repo": "atlas", "result": "kept", "ref": "ended/harbor/scout/1" },
            { "repo": "wide", "result": "failed" },
            { "repo": "same", "result": "nothing" },
        ] });
        assert_eq!(
            said_of(&moved, &ended).unwrap(),
            format!(
                "{gone} What it hadn't pushed here is saved on ended/harbor/scout/1 in atlas. Some of its work \
                 couldn't be pushed, and is still in its folder here."
            )
        );
        let partly = json!({ "ok": true, "kept": [
            { "repo": "atlas", "result": "kept", "ref": "ended/harbor/scout/1", "left_out": 2 },
        ] });
        assert!(said_of(&moved, &partly).unwrap().ends_with(
            "in atlas. 2 files couldn't be saved with the rest, and are only in its folder here."
        ));
        let refused = json!({ "ok": false, "error": "Claude Code isn't signed in\nmore" });
        assert_eq!(
            said_of(&job("start", goal, None), &refused).unwrap(),
            "harbor/scout couldn't start here: Claude Code isn't signed in"
        );
        assert!(said_of(&job("remove", json!(null), None), &ok).is_none());
        assert_eq!(plain(&"x".repeat(100), 10), format!("{}…", "x".repeat(9)));
    }

    #[test]
    fn a_signal_saves_at_once() {
        let (r, manifests, _dir) = with_storage_away("signal", 0);
        r.stop_by_signal();
        assert_eq!(*manifests.lock().unwrap(), 1);
        assert!(r.stopping.load(Ordering::Relaxed));
    }

    #[test]
    fn one_whose_sign_in_ended_isnt_told_its_machine_stopped() {
        let told = cut_off(Some(SIGNED_OUT), true, true, false);
        assert!(told.starts_with("Claude stopped taking the sign-in"));
        assert!(!told.contains("new one") && !told.contains("packages"));
    }

    #[test]
    fn in_a_codespace_an_agent_is_told_its_files_are_whole_only_when_both_signs_say_so() {
        let told = |how, went_back| cut_off(Some(how), true, true, went_back);
        let stopped = told(PUT_TO_SLEEP, false);
        assert!(stopped.starts_with(CUT_OFF));
        assert!(stopped.contains("with your files as they were when it stopped"));
        // A crash, in the engine's words; a crash githostd told of first; and one after a sign-in ended.
        for older in [
            told("its container stopped", false),
            told(PUT_TO_SLEEP, true),
            told(SIGNED_OUT, true),
        ] {
            assert!(older.contains("Its whole disk went back further"));
        }
    }

    #[test]
    fn only_a_session_that_was_running_was_cut_off_and_stays_so_until_its_told() {
        let session = |state: &str| -> Session {
            serde_json::from_value(json!({
                "session": "s1", "agent": { "login": "a1", "name": "a1", "email": "a1@x.example" },
                "native": { "id": "", "session_id": "n1" }, "nonce": "n", "workdir": "/w",
                "state": state, "started": 0
            }))
            .unwrap()
        };
        let mut ran = session("running");
        lay_down(&mut ran);
        assert!(ran.cut && ran.state == "asleep");
        // Another container died before it could be woken.
        lay_down(&mut ran);
        assert!(ran.cut);
        let mut slept = session("asleep");
        lay_down(&mut slept);
        assert!(!slept.cut);
    }

    /// A start waits for githost's MCP server until it answers, and no longer than it's given.
    #[test]
    fn a_start_waits_for_mcp_until_it_answers_or_the_wait_is_over() {
        let mut asked = 0;
        let t = Instant::now();
        assert!(wait_until(Duration::from_secs(10), || {
            asked += 1;
            asked == 3
        }));
        assert_eq!(asked, 3);
        // Half a second, then a second.
        assert!(
            t.elapsed() >= Duration::from_millis(1500),
            "{:?}",
            t.elapsed()
        );
        let t = Instant::now();
        assert!(!wait_until(Duration::from_millis(700), || false));
        let took = t.elapsed();
        assert!(
            took >= Duration::from_millis(700) && took < Duration::from_secs(3),
            "{took:?}"
        );
        let mut once = 0;
        assert!(wait_until(Duration::ZERO, || {
            once += 1;
            true
        }));
        assert_eq!(once, 1);
    }

    #[test]
    fn a_sessions_token_goes_to_mcp_only_over_https_unless_githost_is_local() {
        assert!(mcp_allowed("https://githost.ai", "https://mcp.githost.ai/mcp").is_ok());
        assert!(mcp_allowed("http://127.0.0.1:7800", "http://127.0.0.1:7800/mcp").is_ok());
        for url in ["", "http://mcp.githost.ai/mcp", "ftp://x", "/mcp"] {
            assert!(mcp_allowed("https://githost.ai", url).is_err(), "{url}");
        }
    }

    #[test]
    fn an_agents_ended_branches_never_share_a_second() {
        assert_eq!(next_ended_at(None, 100), 100);
        assert_eq!(next_ended_at(Some(90), 100), 100);
        // Two ends in the same second (the e2e's stop, resume, stop): the second takes the next.
        assert_eq!(next_ended_at(Some(100), 100), 101);
        // And a third within it, after that.
        assert_eq!(next_ended_at(Some(101), 100), 102);
    }
}
