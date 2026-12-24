//! What githostd says about a session, typed (docs/contributing/runners.md, and
//! docs/contributing/agents.md for the causes table): GitHub's run `status` (`waiting` for
//! asleep, never a conclusion), its `conclusion` once `completed`, a `cause` from githost's one
//! table of causes, `until` with a limit, and a `message` for people, only beside a cause or a
//! conclusion.
//!
//! The harness's own signals are mapped to these at githostd's edge (harness.rs): no field a
//! program reads names a vendor or quotes one. `message` may quote the harness; nothing matches it.
//!
//! A job's failure carries its cause through githostd's plain-string errors: the place that knows
//! (a clone, the disk, the saved memory, the role's guide, the sign-in) wraps its error with `tag`,
//! and the job's answer (`failure`) reads the tag back off and says the cause beside the message.
//! An untagged error is the job's own default: `start-failed`, or `wake-refused` for a wake. The
//! tag never leaves githostd.

use serde_json::{Value, json};

/// A cause githostd can know, by its name in githost's causes table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    /// Ended because someone stopped it: its session, or its agent and so its session.
    Stopped,
    /// Ended because its agent was retired.
    Retired,
    /// Ended because a new session took its place.
    Renewed,
    /// Asleep: its budget is spent.
    BudgetSpent,
    /// Asleep on the model provider's usage or rate limit, until it resets.
    Limit,
    /// Asleep: the model provider failed after the harness's own retries.
    ProviderAway,
    /// Asleep on a turn the model refused for good.
    TurnRefused,
    /// Asleep: there's no model by the name it was started with, or none it can use.
    NoModel,
    /// Asleep: its session came up without githost's plugin, which keeps it to its budget: a new session has it.
    NoPlugin,
    /// Asleep: githost keeps no Claude secret it may use (removed, or not chosen for it).
    NoKey,
    /// Asleep: started or woken with something to do, it never began, nor when it was tried again.
    Unanswered,
    /// Asleep: started or woken, and tried again, it never signed in to githost, so it has none of
    /// githost's tools and its plugin keeps it from its model.
    NoGithost,
    /// Asleep: Claude Code there couldn't reach githost, so its plugin kept what it was told from its model.
    /// The words are kept, and githost wakes it to be given them again.
    GithostAway,
    /// No sign-in for the model.
    Credential,
    /// Asleep: the harness died in the middle of its turn with nobody stopping it. Its session is
    /// kept, and githost wakes it to carry on, until it's happened too often in a row.
    HarnessFailed,
    /// Asleep: its turn was over, and a command it had left running was stopped, having had as long as one may
    /// (`harness::COMMAND_SECS`). githost wakes it once to say so.
    CommandStopped,
    /// Its conversation or folder is gone from this machine.
    MachineLost,
    /// Asleep: its machine stopped in the middle of its turn. Its session is kept, and githost wakes
    /// it to carry on.
    MachineStopped,
    /// A repository it works from couldn't be cloned or fetched.
    FetchFailed,
    /// Its role's guide couldn't be read.
    RoleUnread,
    /// This machine's disk is full.
    DiskFull,
    /// The secrets chosen for it couldn't be read as it was launched, so it wasn't, without them.
    SecretsUnread,
    /// Its saved memory couldn't be restored or saved.
    MemoryFailed,
    /// Its start failed, for a reason none of the above names.
    StartFailed,
    /// Its wake was refused, for a reason none of the above names.
    WakeRefused,
}

const ALL: &[Cause] = &[
    Cause::Stopped,
    Cause::Retired,
    Cause::Renewed,
    Cause::BudgetSpent,
    Cause::Limit,
    Cause::ProviderAway,
    Cause::TurnRefused,
    Cause::NoModel,
    Cause::NoPlugin,
    Cause::NoKey,
    Cause::Unanswered,
    Cause::NoGithost,
    Cause::GithostAway,
    Cause::Credential,
    Cause::HarnessFailed,
    Cause::CommandStopped,
    Cause::MachineLost,
    Cause::MachineStopped,
    Cause::FetchFailed,
    Cause::RoleUnread,
    Cause::DiskFull,
    Cause::SecretsUnread,
    Cause::MemoryFailed,
    Cause::StartFailed,
    Cause::WakeRefused,
];

impl Cause {
    /// Its name in the causes table.
    pub fn name(self) -> &'static str {
        match self {
            Cause::Stopped => "stopped",
            Cause::Retired => "retired",
            Cause::Renewed => "renewed",
            Cause::BudgetSpent => "budget",
            Cause::Limit => "limit",
            Cause::ProviderAway => "provider-away",
            Cause::TurnRefused => "turn-refused",
            Cause::NoModel => "no-model",
            Cause::NoPlugin => "no-plugin",
            Cause::NoKey => "no-key",
            Cause::Unanswered => "unanswered",
            Cause::NoGithost => "no-githost",
            Cause::GithostAway => "githost-away",
            Cause::Credential => "credential",
            Cause::HarnessFailed => "harness-failed",
            Cause::CommandStopped => "command-stopped",
            Cause::MachineLost => "machine-lost",
            Cause::MachineStopped => "machine-stopped",
            Cause::FetchFailed => "fetch-failed",
            Cause::RoleUnread => "role-unread",
            Cause::DiskFull => "disk-full",
            Cause::SecretsUnread => "secrets-unread",
            Cause::MemoryFailed => "memory-failed",
            Cause::StartFailed => "start-failed",
            Cause::WakeRefused => "wake-refused",
        }
    }

    pub fn from_name(name: &str) -> Option<Cause> {
        ALL.iter().copied().find(|c| c.name() == name)
    }

    /// githostd's own sentence for it, for people: never the harness's words, which may quote the
    /// conversation (transcripts are private to the agent's chain) or name the vendor.
    pub fn sentence(self) -> &'static str {
        match self {
            Cause::Stopped => "It was stopped.",
            Cause::Retired => "Its agent was retired.",
            Cause::Renewed => "A new session took its place.",
            // auth's ending.ts reads "budget is spent" in it.
            Cause::BudgetSpent => "Its budget is spent: funding it wakes it, with its memory.",
            Cause::Limit => {
                "The model provider's usage limit was reached: it wakes when the limit resets."
            }
            Cause::ProviderAway => "The model provider kept failing: what it's sent next wakes it.",
            Cause::TurnRefused => "The model refused its last turn, and would refuse it again.",
            Cause::NoModel => "Its model wasn't found.",
            Cause::NoPlugin => "Its session came up without githost's plugin: a new one has it.",
            // auth's ending.ts reads "no secret for its model" in it.
            Cause::NoKey => "There's no secret for its model that it can use.",
            // githost lets this through by its words (packages/lib/src/failed-turn.ts).
            Cause::Unanswered => {
                "It hasn't answered since it was last started, though it was tried again."
            }
            Cause::NoGithost => {
                "It couldn't sign in to githost on its computer, so it can't work there."
            }
            Cause::GithostAway => "Its harness couldn't reach githost, though its computer could.",
            Cause::Credential => "It has no working sign-in for the model.",
            Cause::HarnessFailed => "Its harness crashed in the middle of its turn.",
            Cause::CommandStopped => {
                "A command it left running was stopped, having had as long as one may."
            }
            Cause::MachineLost => "Its conversation or folder is gone from the machine it ran on.",
            Cause::MachineStopped => {
                "Its machine stopped in the middle of its turn; its session is kept, asleep."
            }
            Cause::FetchFailed => "A repository it works from couldn't be cloned or fetched.",
            Cause::RoleUnread => "Its role's guide couldn't be read.",
            Cause::DiskFull => "The machine's disk is full.",
            Cause::SecretsUnread => "The secrets chosen for it couldn't be read.",
            Cause::MemoryFailed => "Its saved memory couldn't be restored or saved.",
            Cause::StartFailed => "Its session couldn't be started.",
            Cause::WakeRefused => "Its session couldn't be woken.",
        }
    }

    /// Its sentence for a session started on `model`: a model nobody has is named, so whoever started
    /// the agent sees the slip. The name is the one the agent was given, never the harness's words.
    /// githost lets this one shape through by its words (packages/lib/src/failed-turn.ts).
    pub fn sentence_on(self, model: Option<&str>) -> String {
        match (self, model) {
            (Cause::NoModel, Some(m)) => format!("There's no model named {m} that it can use."),
            _ => self.sentence().to_string(),
        }
    }

    /// The conclusion a session ended for this cause has (GitHub's spelling). Only for a session
    /// that ended: a sleep has a status, never a conclusion.
    pub fn conclusion(self) -> &'static str {
        match self {
            Cause::Stopped | Cause::Retired | Cause::Renewed => "cancelled",
            _ => "failure",
        }
    }
}

/// A run's status, as GitHub names them, with `waiting` for asleep.
pub const QUEUED: &str = "queued";
pub const IN_PROGRESS: &str = "in_progress";
pub const WAITING: &str = "waiting";
pub const COMPLETED: &str = "completed";

/// What githostd reports of a session's state: the typed fields, beside the old `state` and `why`
/// (which auth reads until it takes these, for one deploy's overlap).
#[derive(Clone, Debug, PartialEq)]
pub struct Report {
    pub status: &'static str,
    pub conclusion: Option<&'static str>,
    pub cause: Option<Cause>,
    /// With `limit`: when it resets, epoch ms.
    pub until: Option<i64>,
    /// For people, only with a cause or a conclusion.
    pub message: Option<String>,
    /// With `harness-failed`: a turn ended since it was last launched, so this crash begins a new row.
    pub after_turn: bool,
    /// Asleep after it stayed up for an app its agent left listening: which, and for how long.
    pub kept_up: Option<KeptUp>,
    /// Asleep with nothing else to say of it, its last turn ended while its plugin couldn't ask githost about
    /// its goal: githost wakes it, and its plugin asks (githost#777).
    pub goal_unasked: bool,
}

/// How long a session stayed up past its idle time for an app its agent left listening.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct KeptUp {
    pub port: u16,
    pub program: Option<String>,
    pub seconds: i64,
}

impl Report {
    pub fn status(status: &'static str) -> Self {
        Report {
            status,
            conclusion: None,
            cause: None,
            until: None,
            message: None,
            after_turn: false,
            kept_up: None,
            goal_unasked: false,
        }
    }

    /// Asleep, for `cause` if one is known, saying its sentence.
    pub fn waiting(cause: Option<Cause>, until: Option<i64>) -> Self {
        Report {
            status: WAITING,
            conclusion: None,
            cause,
            until: until.filter(|_| cause == Some(Cause::Limit)),
            message: cause.map(|c| c.sentence().to_string()),
            after_turn: false,
            kept_up: None,
            goal_unasked: false,
        }
    }

    /// Ended, for `cause`, saying `message`.
    pub fn ended(cause: Cause, message: String) -> Self {
        Report {
            status: COMPLETED,
            conclusion: Some(cause.conclusion()),
            cause: Some(cause),
            until: None,
            message: Some(message),
            after_turn: false,
            kept_up: None,
            goal_unasked: false,
        }
    }

    /// The fields, set on `v` (a state report's body, or an ended session's entry).
    pub fn put(&self, v: &mut Value) {
        v["status"] = json!(self.status);
        if let Some(c) = self.conclusion {
            v["conclusion"] = json!(c);
        }
        if let Some(c) = self.cause {
            v["cause"] = json!(c.name());
        }
        if let Some(u) = self.until {
            v["until"] = json!(u);
        }
        if let Some(m) = &self.message {
            v["message"] = json!(m);
        }
        if self.after_turn {
            v["after_turn"] = json!(true);
        }
        if self.goal_unasked {
            v["goal_unasked"] = json!(true);
        }
        if let Some(k) = &self.kept_up {
            v["kept_up"] = json!(k);
        }
    }
}

/// The tag's marks: control characters no error text githostd writes holds.
const OPEN: char = '\u{1}';
const CLOSE: char = '\u{2}';

/// `error`, marked as having happened for `cause`. A tag already on it stands: the innermost
/// place that knew is the one that's right.
pub fn tag(cause: Cause, error: impl Into<String>) -> String {
    let error = error.into();
    if untag(&error).0.is_some() {
        return error;
    }
    format!("{OPEN}{}{CLOSE}{error}", cause.name())
}

/// The cause a tagged error carries, and its text without the tag. A tag anywhere in it counts (an
/// error wrapped with more words keeps its cause); every tag is taken out of the text.
pub fn untag(error: &str) -> (Option<Cause>, String) {
    let mut cause = None;
    let mut text = String::with_capacity(error.len());
    let mut rest = error;
    while let Some(i) = rest.find(OPEN) {
        text.push_str(&rest[..i]);
        let after = &rest[i + OPEN.len_utf8()..];
        match after.find(CLOSE) {
            Some(j) => {
                cause = cause.or_else(|| Cause::from_name(&after[..j]));
                rest = &after[j + CLOSE.len_utf8()..];
            }
            None => {
                rest = after;
            }
        }
    }
    text.push_str(rest);
    (cause, text)
}

/// A job's answer when it failed: `ok: false`, its `error` (as before) and the typed fields, the
/// cause read off the error's tag or else the job kind's own.
pub fn failure(kind: &str, error: &str) -> Value {
    let (cause, text) = untag(error);
    let cause = cause.unwrap_or(if kind == "wake" {
        Cause::WakeRefused
    } else {
        Cause::StartFailed
    });
    // `error` is githostd's detail, for the runner's owner, as before; `message` is for anyone who
    // sees the run, so it's the cause's own sentence.
    let mut v = json!({ "ok": false, "error": text });
    v["cause"] = json!(cause.name());
    v["message"] = json!(cause.sentence());
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    /// githostd names no cause githost's one table (packages/lib/src/causes.ts) doesn't have.
    #[test]
    fn every_cause_is_a_row_of_githosts_table() {
        let table = include_str!("../../../packages/lib/src/causes.ts");
        for c in ALL {
            let n = c.name();
            let row = if n.contains('-') {
                format!("\n  \"{n}\": ")
            } else {
                format!("\n  {n}: ")
            };
            assert!(table.contains(&row), "{n} isn't in causes.ts");
        }
    }

    #[test]
    fn every_name_is_its_own_and_none_names_a_vendor() {
        for c in ALL {
            assert_eq!(Cause::from_name(c.name()), Some(*c));
            assert!(!c.name().contains("claude") && !c.name().contains("anthropic"));
            let s = c.sentence().to_lowercase();
            assert!(!s.contains("claude") && !s.contains("anthropic"), "{s}");
        }
    }

    #[test]
    fn a_model_nobody_has_is_named() {
        assert_eq!(
            Cause::NoModel.sentence_on(Some("claude-opus-55")),
            "There's no model named claude-opus-55 that it can use."
        );
        assert_eq!(Cause::NoModel.sentence_on(None), Cause::NoModel.sentence());
        let refused = Cause::TurnRefused;
        assert_eq!(refused.sentence_on(Some("x")), refused.sentence());
    }

    #[test]
    fn a_tag_rides_an_error_and_comes_off_whole() {
        let e = tag(Cause::FetchFailed, "github.com/x/y: 403");
        assert_eq!(
            untag(&e),
            (Some(Cause::FetchFailed), "github.com/x/y: 403".to_string())
        );
        // Wrapped in more words, with an outer tag that doesn't win.
        let wrapped = tag(Cause::StartFailed, format!("cloning: {e}"));
        assert_eq!(
            untag(&wrapped),
            (
                Some(Cause::FetchFailed),
                "cloning: github.com/x/y: 403".to_string()
            )
        );
        assert_eq!(untag("plain"), (None, "plain".to_string()));
    }

    #[test]
    fn a_failed_job_says_its_cause_or_its_kinds() {
        let v = failure("start", &tag(Cause::DiskFull, "no room"));
        assert_eq!(
            (v["ok"].clone(), v["cause"].clone(), v["error"].clone()),
            (json!(false), json!("disk-full"), json!("no room"))
        );
        assert_eq!(failure("wake", "nope")["cause"], "wake-refused");
        assert_eq!(failure("resume", "nope")["cause"], "start-failed");
    }

    #[test]
    fn a_sleep_has_no_conclusion_and_says_a_message_only_with_a_cause() {
        let mut v = json!({});
        Report::waiting(None, Some(5)).put(&mut v);
        assert_eq!(v, json!({ "status": "waiting" }));
        let mut v = json!({});
        Report::waiting(Some(Cause::Limit), Some(5)).put(&mut v);
        assert_eq!(
            v,
            json!({ "status": "waiting", "cause": "limit", "until": 5, "message": Cause::Limit.sentence() })
        );
        // A budget refusal is a hold: waiting, never a conclusion.
        let mut v = json!({});
        Report::waiting(Some(Cause::BudgetSpent), Some(5)).put(&mut v);
        assert_eq!(
            v,
            json!({ "status": "waiting", "cause": "budget", "message": Cause::BudgetSpent.sentence() })
        );
        let mut v = json!({});
        Report::ended(Cause::Stopped, "stopped by ada".into()).put(&mut v);
        assert_eq!(v["conclusion"], "cancelled");
        assert_eq!(Cause::MachineLost.conclusion(), "failure");
    }
}
