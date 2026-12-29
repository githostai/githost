//! What a run's jobs are and which go next: the planning githost does in the engine Worker, as two
//! pure functions over JSON. [`start`] reads a commit's workflow files for one event and says which
//! run and with which jobs. [`step`], asked when a run registers and each time one of its jobs ends,
//! says which jobs are ready, which end without running, and which to stop.
//!
//! No secret's value comes in: a job's secrets are named here, and Repo decides which of the names
//! the run may have. The files may be hostile, so Repo checks what's answered all the same.

use crate::expr::{self, Expr, Part, Scope, Status};
use crate::action::Uses;
use crate::{CallSecrets, Job, StepKind, Workflow, filter, matrix};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// The most a call's inputs come to, as JSON: each of its jobs keeps them.
const MAX_CALL_INPUTS: usize = 16 * 1024;
/// The most jobs a run has, late matrices included (GitHub's limit for one matrix).
pub const MAX_JOBS: usize = 256;
/// Read though no workflow names them: each turns debug logging on.
const DEBUG_SECRETS: [&str; 2] = ["ACTIONS_STEP_DEBUG", "ACTIONS_RUNNER_DEBUG"];
/// What stands for a new run's id and number until Repo, making the run, has them: it puts them in place
/// of these wherever the run's answer holds them (its group, names, matrices, `github`). Private-use
/// characters, which no real value has and `toJSON` leaves as they are.
pub const RUN_ID: &str = "\u{e000}run_id\u{e000}";
pub const RUN_NUMBER: &str = "\u{e000}run_number\u{e000}";
const ZERO: &str = "0000000000000000000000000000000000000000";

#[derive(Debug, Clone, Deserialize)]
pub struct File {
    pub path: String,
    #[serde(default)]
    pub content: String,
    /// It couldn't be had, and why: a called workflow's in another repository.
    #[serde(default)]
    pub why: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pull {
    pub number: u64,
    pub base_ref: String,
    pub base_sha: String,
    pub head_ref: String,
    pub action: Option<String>,
    pub fork: bool,
    pub author: Option<String>,
    pub head_repo: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MergeGroup {
    pub base_ref: String,
    pub base_sha: String,
}

/// What happened, as Repo's dispatch has it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Event {
    pub repo: String,
    pub event: String,
    pub sha: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub before: Option<String>,
    pub actor: String,
    pub pr: Option<Pull>,
    pub merge_group: Option<MergeGroup>,
    pub inputs: Option<Map<String, Value>>,
    /// GitHub's action for an event with types other than a pull's (release's), judged against them.
    pub action: Option<String>,
    /// GitHub's webhook body, for an event Repo judged itself: laid over `github.event`.
    pub payload: Option<Map<String, Value>>,
    pub vars: BTreeMap<String, String>,
    /// Which attempt this is: none is the first.
    pub run_attempt: Option<u64>,
    /// Where people reach githost.
    pub server_url: String,
    /// The repository's default branch, as `github.event.repository.default_branch`.
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartIn {
    pub files: Vec<File>,
    pub event: Event,
    /// The head commit, as `github.event.head_commit`.
    #[serde(default)]
    pub commit: Value,
    /// These start whatever their `on:` says (a re-run, a workflow_dispatch, an event Repo judged);
    /// nothing else does.
    #[serde(default)]
    pub only: Option<Vec<String>>,
    /// Whether `changed` was read yet. Until it is, a `paths:` filter answers `needsChanged`.
    #[serde(default)]
    pub changed_read: bool,
    /// The files the event changed; null when that can't be known, which passes every filter.
    #[serde(default)]
    pub changed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartOut {
    /// A `paths:` filter needs the changed files: ask again with them. Nothing else is answered.
    pub needs_changed: bool,
    pub runs: Vec<Run>,
    /// The workflows that don't start, by name, so one that only runs by hand can be listed. None
    /// where `only` chose.
    pub others: Vec<Other>,
}

/// A workflow the event doesn't start.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Other {
    pub path: String,
    pub name: String,
}

/// A workflow that starts.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub path: String,
    pub name: String,
    /// It can't run, and why: its run is made to fail, saying so.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The head commit's subject, for the run's title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<Group>,
    pub github: Value,
    pub inputs: Value,
    pub jobs: Vec<NewJob>,
    /// Where the reusable workflows its jobs call are, each once: `step` is given those the commit has.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub calls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub group: String,
    pub cancel_in_progress: bool,
    /// `queue: max`: whoever waits in it goes on waiting when this one comes, as it does itself.
    pub queue_max: bool,
}

/// A job of a run: one of the file's, or one combination of its matrix.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NewJob {
    /// Its id in the file.
    pub id: String,
    /// Its own name within the run.
    pub key: String,
    pub name: String,
    /// The ids it waits for.
    pub needs: Vec<String>,
    pub permissions: BTreeMap<String, String>,
    pub matrix: Map<String, Value>,
    pub strategy: Value,
    /// It stands for a matrix that can't be worked out yet, or at all, or a call of a reusable
    /// workflow: `step` replaces it or ends it.
    pub late: bool,
    /// Its file says it runs on somebody's own computer, with nothing to work out first (`runs-on: self-hosted`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub own: bool,
    /// One of a called workflow's jobs: `id` is its id in that file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call: Option<CallOf>,
}

/// The call a called workflow's job is part of: one combination of the calling job.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CallOf {
    /// The calling job's id in the run's file.
    pub via: String,
    /// The calling job's key and name (a matrix combination's): its jobs' keys and names start with them.
    pub key: String,
    pub name: String,
    /// The called file, as the run's `calls` has it.
    pub path: String,
    /// Its `inputs`, worked out from the caller's `with`.
    pub inputs: Value,
    /// `secrets: inherit`: the caller's secrets, by their own names.
    pub inherit: bool,
    /// Otherwise each secret it passes on: the called workflow's name, and the caller's.
    pub secrets: BTreeMap<String, String>,
}

/// A run's job as Repo has it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobNow {
    pub id: String,
    pub key: String,
    pub matrix: Map<String, Value>,
    pub strategy: Value,
    pub late: bool,
    pub state: State,
    /// With `done`: success, failure, cancelled, skipped or timed_out.
    pub conclusion: Option<String>,
    /// Its `continue-on-error`, as [`Ready`] said it.
    pub continues: bool,
    pub outputs: Map<String, Value>,
    pub call: Option<CallOf>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum State {
    #[default]
    Waiting,
    /// Said to be ready before, and not over.
    Active,
    Done,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepIn {
    pub path: String,
    pub source: String,
    /// The run's contexts, as `start` gave them, with the run's id, number and attempt filled in.
    pub github: Value,
    #[serde(default)]
    pub inputs: Value,
    #[serde(default)]
    pub vars: Map<String, Value>,
    /// The run was asked to stop: nothing more starts.
    #[serde(default)]
    pub cancelled: bool,
    pub jobs: Vec<JobNow>,
    /// The reusable workflows it calls, of those `start` named, as the commit has them.
    #[serde(default)]
    pub calls: Vec<File>,
}

/// In the order Repo applies them.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct StepOut {
    /// A late job, and the jobs that take its place.
    pub expand: Vec<Expansion>,
    /// Jobs over without running.
    pub end: Vec<End>,
    /// Jobs to start.
    pub ready: Vec<Ready>,
    /// Active jobs to stop: one of their matrix failed, and it's fail-fast.
    pub cancel: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Expansion {
    pub key: String,
    pub jobs: Vec<NewJob>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct End {
    pub key: String,
    pub conclusion: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub key: String,
    /// The `needs` context.
    pub needs: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<Group>,
    /// A failure of it counts as success for what depends on it.
    pub continues: bool,
    /// The secrets it names.
    pub secrets: Vec<String>,
    /// It reads secrets in a way that names none: it needs every one its run may have.
    pub all_secrets: bool,
    /// The Container size its `runs-on` names (runs_on.rs SIZES); none for the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    /// `self-hosted`: what it asks of a computer offered to the repository. None: a Container.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub computer: Option<crate::runs_on::Computer>,
    /// Where it deploys, when it says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<Deploys>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Deploys {
    pub name: String,
    /// Whether that's recorded as a deployment.
    pub deployment: bool,
    /// The secrets the job names, by its own names: the environment's reach it directly, whatever a call
    /// passes on.
    pub secrets: Vec<String>,
    /// It reads secrets in a way that names none: it needs every one the environment has.
    pub all_secrets: bool,
}

/// Which workflows an event starts, each with its jobs.
pub fn start(i: &StartIn) -> StartOut {
    let mut out = StartOut::default();
    let skipped = i.only.is_none() && asks_to_skip(&i.event.event, &i.commit);
    for f in &i.files {
        if i.only.as_ref().is_some_and(|only| !only.contains(&f.path)) {
            continue;
        }
        let wf = match crate::parse(&f.path, &f.content) {
            Ok(wf) => wf,
            Err(_) if skipped => continue,
            Err(e) => {
                out.runs.push(failed(&f.path, &f.path, format!("Invalid workflow file: {}\n{e}", f.path)));
                continue;
            }
        };
        if i.only.is_none() {
            if skipped {
                out.others.push(other(&wf));
                continue;
            }
            if !i.changed_read && filter::needs_paths(&wf.on, &i.event.event) {
                // Whether its other filters already rule it out, the changed files can't change that.
                if fires(&wf, &i.event, None) {
                    return StartOut { needs_changed: true, ..Default::default() };
                }
                out.others.push(other(&wf));
                continue;
            }
            if !fires(&wf, &i.event, i.changed.as_deref()) {
                out.others.push(other(&wf));
                continue;
            }
        }
        out.runs.push(match run(&wf, &i.event, &i.commit) {
            Ok(r) => r,
            Err(e) => failed(&f.path, &wf.display_name(), e),
        });
    }
    out
}

/// Whether the head commit's message says to start nothing. As on GitHub, only a push and a pull request
/// heed it, `pull_request_target` doesn't, and a run somebody asks for (`only`) starts all the same.
fn asks_to_skip(event: &str, commit: &Value) -> bool {
    const WORDS: [&str; 5] = ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"];
    if !matches!(event, "push" | "pull_request") {
        return false;
    }
    let Some(message) = commit.get("message").and_then(Value::as_str) else {
        return false;
    };
    if WORDS.iter().any(|w| message.contains(w)) {
        return true;
    }
    // Or the trailer `skip-checks: true`, the last of them, which a blank line sets apart.
    let mut lines = message.trim_end().lines().rev();
    let last = lines.next().and_then(|l| l.trim().strip_prefix("skip-checks:"));
    last.is_some_and(|v| v.trim() == "true") && lines.any(|l| l.trim().is_empty())
}

fn other(wf: &Workflow) -> Other {
    Other { path: wf.path.clone(), name: wf.display_name() }
}

fn failed(path: &str, name: &str, error: String) -> Run {
    Run { path: path.into(), name: name.into(), error: Some(error), ..Default::default() }
}

fn fires(wf: &Workflow, e: &Event, changed: Option<&[String]>) -> bool {
    let git_ref = match e.event.as_str() {
        // Both match their branch filters against the pull request's base.
        "pull_request" | "pull_request_target" => e.pr.as_ref().map(|p| p.base_ref.as_str()).unwrap_or_default(),
        // As on GitHub: a merge group's branch filters match the branch it merges into.
        "merge_group" => e.merge_group.as_ref().map(|m| m.base_ref.as_str()).unwrap_or_default(),
        _ => &e.git_ref,
    };
    let action = e.pr.as_ref().and_then(|p| p.action.as_deref()).or(e.action.as_deref());
    filter::triggers(&wf.on, &filter::Event { name: &e.event, git_ref, changed, action })
}

fn run(wf: &Workflow, e: &Event, commit: &Value) -> Result<Run, String> {
    let inputs = inputs(wf, e)?;
    let github = github_context(e, wf, commit, &inputs);
    let vars: Map<String, Value> = e.vars.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let scope = base_scope(&github, &inputs, &vars);
    let concurrency = group(&wf.concurrency, &scope).map_err(|e| format!("{}: {e}", wf.path))?;
    let mut jobs = Vec::new();
    let mut calls: Vec<String> = Vec::new();
    for j in &wf.jobs {
        if let Some(c) = &j.call {
            // Kept for its turn, which says what's wrong with a call, if anything.
            if let Ok(p) = call_path(wf, j, &c.uses)
                && !calls.iter().any(|x| x == p)
            {
                calls.push(p.to_string());
            }
            // Its `needs` and `if` first, then the called file's jobs take its place.
            jobs.push(NewJob { late: true, ..job_of(wf, j, j.id.clone(), j.name.clone().unwrap_or_else(|| j.id.clone())) });
            continue;
        }
        match combinations(wf, j, &scope) {
            Ok(js) if !reads_needs(j) => jobs.extend(js),
            // Its matrix waits for an earlier job, or is wrong, which its turn says.
            _ => jobs.push(NewJob { late: true, ..job_of(wf, j, j.id.clone(), j.name.clone().unwrap_or_else(|| j.id.clone())) }),
        }
    }
    if jobs.len() > MAX_JOBS {
        return Err(format!("{} makes {} jobs; a run has at most {MAX_JOBS}", wf.path, jobs.len()));
    }
    let title = title(wf, &scope).or_else(|| subject(commit));
    Ok(Run { path: wf.path.clone(), name: wf.display_name(), error: None, title, concurrency, github, inputs, jobs, calls })
}

/// The run's `run-name`, as GitHub evaluates it: with `github`, `inputs` and `vars`. One that fails
/// or comes out empty leaves the run its usual title, as on GitHub.
fn title(wf: &Workflow, scope: &Scope) -> Option<String> {
    let n = wf.run_name.as_ref()?;
    expr::eval_string(n, scope).ok().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
}

fn base_scope(github: &Value, inputs: &Value, vars: &Map<String, Value>) -> Scope {
    let mut s = Scope::default();
    s.set("github", github.clone());
    s.set("inputs", inputs.clone());
    s.set("vars", Value::Object(vars.clone()));
    s
}

fn group(c: &Option<crate::Concurrency>, scope: &Scope) -> Result<Option<Group>, String> {
    Ok(c.as_ref().map(|c| c.eval(scope)).transpose()?.flatten())
}

/// Whether the job's matrix is made from an earlier job's outputs.
fn reads_needs(j: &Job) -> bool {
    let mut reads = false;
    if let Some(s) = &j.strategy {
        for v in [Some(&s.matrix), s.fail_fast.as_ref(), s.max_parallel.as_ref()].into_iter().flatten() {
            each_expr(v, &mut |e| {
                let mut names = Vec::new();
                e.contexts(&mut names);
                reads |= names.iter().any(|n| n == "needs");
            });
        }
    }
    reads
}

fn job_of(wf: &Workflow, j: &Job, key: String, name: String) -> NewJob {
    // A label with an expression in it is none a computer carries, so that isn't one yet.
    let own = matches!(crate::runs_on::machine(&j.runs_on), Ok(crate::runs_on::Machine::Computer(_)));
    NewJob { id: j.id.clone(), key, name, needs: j.needs.clone(), permissions: crate::job_permissions(wf, j), matrix: Map::new(), strategy: json!({}), late: false, own, call: None }
}

/// Where the reusable workflow a job calls is, as the run's `calls` names it: a file of the commit's
/// own by its path, or one in another repository as `uses` has it, whole. Err says why it can't be called.
fn call_path<'a>(wf: &Workflow, j: &Job, uses: &'a str) -> Result<&'a str, String> {
    let at = |why: String| format!("{}: jobs.{}.uses: {why}", wf.path, j.id);
    if j.concurrency.is_some() {
        return Err(at("githost doesn't hold a concurrency group for a call yet; put concurrency on the called workflow's jobs".into()));
    }
    let file = |path: &str| path.strip_prefix(".github/workflows/").is_some_and(|f| !f.contains('/') && (f.ends_with(".yml") || f.ends_with(".yaml")));
    if let Some(path) = uses.strip_prefix("./") {
        return if file(path) { Ok(path) } else { Err(at(format!("{uses:?} isn't a workflow file of this repository's (./.github/workflows/<file>.yml)"))) };
    }
    match Uses::parse(uses) {
        Ok(Uses::Remote(r)) if file(&r.path) => Ok(uses),
        _ => Err(at(format!("{uses:?} isn't a reusable workflow: write ./.github/workflows/<file>.yml, or <owner>/<repository>/.github/workflows/<file>.yml@<ref>"))),
    }
}

/// Whether a call's workflow is in a repository of another owner than the run's own.
fn is_others(uses: &str, github: &Value) -> bool {
    !uses.starts_with("./") && uses.split('/').next().is_some_and(|owner| !github["repository_owner"].as_str().unwrap_or_default().eq_ignore_ascii_case(owner))
}

/// The workflow a job calls, if it can be called: one of the run's `calls`, reusable, and making no calls of its own.
fn called_workflow<'a>(files: &'a Files, j: &Job, uses: &str) -> Result<&'a Workflow, String> {
    let path = call_path(files.run, j, uses)?;
    let at = |why: String| format!("{}: jobs.{}.uses: {why}", files.run.path, j.id);
    let called = match files.called.get(path) {
        None if path == uses => return Err(at(format!("{uses:?} wasn't read"))),
        None => return Err(at(format!("{uses:?} isn't a workflow file in this commit"))),
        Some(Err(e)) => return Err(at(format!("{path} can't be read: {e}"))),
        Some(Ok(w)) => w,
    };
    if called.on.workflow_call.is_none() {
        return Err(at(format!("{} isn't a reusable workflow: its on: has no workflow_call", called.path)));
    }
    if let Some(inner) = called.jobs.iter().find(|x| x.call.is_some()) {
        return Err(at(format!("{} calls another reusable workflow itself (jobs.{}), and githost runs one level of calls for now", called.path, inner.id)));
    }
    if called.concurrency.is_some() {
        return Err(at(format!("{} has a concurrency group of its own, and githost doesn't hold one for a call yet; put concurrency on its jobs", called.path)));
    }
    Ok(called)
}

/// The job's matrix expanded, keyed and named as on GitHub; itself when it has none.
fn combinations(wf: &Workflow, j: &Job, scope: &Scope) -> Result<Vec<NewJob>, String> {
    let Some(st) = &j.strategy else {
        let name = j.name.as_ref().map_or_else(|| j.id.clone(), |n| expr::eval_string(n, scope).unwrap_or_else(|_| n.clone()));
        let strategy = json!({"fail-fast": true, "job-index": 0, "job-total": 1, "max-parallel": 1});
        return Ok(vec![NewJob { strategy, ..job_of(wf, j, j.id.clone(), name) }]);
    };
    let combos = matrix::expand(&st.matrix, scope).map_err(|e| format!("jobs.{}: {e}", j.id))?;
    let total = combos.len();
    let at = |what: &str, e: expr::ExprError| format!("jobs.{}.strategy.{what}: {e}", j.id);
    let fail_fast = match &st.fail_fast {
        Some(v) => expr::truthy(&expr::eval_deep(v, scope).map_err(|e| at("fail-fast", e))?),
        None => true,
    };
    let max_parallel = match &st.max_parallel {
        Some(v) => expr::eval_deep(v, scope).map_err(|e| at("max-parallel", e))?,
        None => json!(total),
    };
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(total);
    for (i, m) in combos.into_iter().enumerate() {
        let mut key = matrix::default_name(&j.id, &m);
        if !seen.insert(key.clone()) {
            key = format!("{key} #{}", i + 1);
            seen.insert(key.clone());
        }
        let mut s = scope.clone();
        s.set("matrix", Value::Object(m.clone()));
        let name = match &j.name {
            // A fixed name on a matrix job: GitHub appends the values.
            Some(n) if !expr::has_template(n) && total > 1 => matrix::default_name(n, &m),
            Some(n) => expr::eval_string(n, &s).unwrap_or_else(|_| n.clone()),
            None => key.clone(),
        };
        let strategy = json!({"fail-fast": fail_fast, "job-index": i, "job-total": total, "max-parallel": max_parallel});
        out.push(NewJob { matrix: m, strategy, ..job_of(wf, j, key, name) });
    }
    Ok(out)
}

impl JobNow {
    /// What `needs.<id>.result` says of it, once it's done.
    fn result(&self) -> &str {
        match self.conclusion.as_deref() {
            Some("failure" | "timed_out") if self.continues => "success",
            Some("failure" | "timed_out") | None => "failure",
            Some(c) => c,
        }
    }
    fn fail_fast(&self) -> bool {
        self.strategy["fail-fast"].as_bool().unwrap_or(true)
    }
    fn of(n: &NewJob) -> JobNow {
        JobNow { id: n.id.clone(), key: n.key.clone(), matrix: n.matrix.clone(), strategy: n.strategy.clone(), late: n.late, call: n.call.clone(), ..Default::default() }
    }
    /// Whether it's of the same call as `other`, or both are the run's own.
    fn beside(&self, other: &JobNow) -> bool {
        self.call.as_ref().map(|c| &c.key) == other.call.as_ref().map(|c| &c.key)
    }
    /// Whether `q` is (one of) the job this one names as `id` in its `needs`: one of its own file's
    /// jobs, or, for one of the run's own, every job of a call that `id` makes.
    fn needs_from(&self, q: &JobNow, id: &str) -> bool {
        (self.beside(q) && q.id == id) || (self.call.is_none() && q.call.as_ref().is_some_and(|c| c.via == id))
    }
}

/// The run's file and the reusable workflows it calls, parsed.
struct Files<'a> {
    run: &'a Workflow,
    /// The run's `github`.
    github: &'a Value,
    /// Each by its path; one that doesn't parse, why, for the call that names it to say.
    called: &'a HashMap<String, Result<Workflow, String>>,
}

impl Files<'_> {
    /// The file a job is of.
    fn of(&self, j: &JobNow) -> Option<&Workflow> {
        match &j.call {
            None => Some(self.run),
            Some(c) => self.called.get(&c.path)?.as_ref().ok(),
        }
    }
    fn job(&self, j: &JobNow) -> Option<&Job> {
        self.of(j)?.job(&j.id)
    }
    /// Why a called job's file isn't to be had: a re-run asks for it again, and it may be gone or refused by then.
    fn lost(&self, j: &JobNow) -> Option<&String> {
        self.called.get(&j.call.as_ref()?.path)?.as_ref().err()
    }
}

/// The run's contexts as a job reads them: a called job's `inputs` are its call's.
fn base_of(base: &Scope, j: &JobNow) -> Scope {
    let mut s = base.clone();
    if let Some(c) = &j.call {
        s.set("inputs", c.inputs.clone());
    }
    s
}

/// What a run does next, from its jobs as they stand. Err when its file can't be read, which a run
/// that started says only if what planned it and this disagree.
pub fn step(i: &StepIn) -> Result<StepOut, String> {
    let wf = crate::parse(&i.path, &i.source).map_err(|e| e.to_string())?;
    let mut called = HashMap::new();
    for f in &i.calls {
        let read = match &f.why {
            Some(why) => Err(why.clone()),
            None => crate::parse(&f.path, &f.content).map_err(|e| e.to_string()),
        };
        called.insert(f.path.clone(), read);
    }
    let files = Files { run: &wf, github: &i.github, called: &called };
    let base = base_scope(&i.github, &i.inputs, &i.vars);
    let mut jobs = i.jobs.clone();
    let mut out = StepOut::default();
    for j in &jobs {
        if files.job(j).is_none() && files.lost(j).is_none() {
            let path = j.call.as_ref().map_or(i.path.as_str(), |c| c.path.as_str());
            return Err(format!("{path} has no job {:?}", j.id));
        }
    }
    // A job that ends here can let another go, so until nothing changes.
    loop {
        let mut changed = false;
        let mut n = 0;
        while n < jobs.len() {
            if jobs[n].state != State::Waiting {
                n += 1;
                continue;
            }
            match turn(&files, i, &base, &jobs, n) {
                Turn::Wait => n += 1,
                Turn::End(conclusion, error) => {
                    let j = &mut jobs[n];
                    j.state = State::Done;
                    j.conclusion = Some(conclusion.into());
                    out.end.push(End { key: j.key.clone(), conclusion, error });
                    changed = true;
                    n += 1;
                }
                Turn::Ready(r) => {
                    jobs[n].state = State::Active;
                    out.ready.push(*r);
                    n += 1;
                }
                // Its jobs take its place, and are judged in their turn.
                Turn::Expand(new) => {
                    let key = jobs[n].key.clone();
                    jobs.splice(n..=n, new.iter().map(JobNow::of));
                    out.expand.push(Expansion { key, jobs: new });
                    changed = true;
                }
            }
        }
        // One said to be ready before a job of its matrix ended failed here doesn't start after all.
        for n in 0..jobs.len() {
            if jobs[n].state == State::Active && jobs[n].fail_fast() && sibling_failed(&files, &base, &jobs, &jobs[n]) {
                let key = jobs[n].key.clone();
                if let Some(at) = out.ready.iter().position(|r| r.key == key) {
                    out.ready.remove(at);
                    jobs[n].state = State::Done;
                    jobs[n].conclusion = Some("cancelled".into());
                    out.end.push(End { key, conclusion: "cancelled", error: None });
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    out.cancel = jobs.iter().filter(|j| j.state == State::Active && j.fail_fast() && sibling_failed(&files, &base, &jobs, j)).map(|j| j.key.clone()).collect();
    Ok(out)
}

enum Turn {
    Wait,
    End(&'static str, Option<String>),
    Ready(Box<Ready>),
    Expand(Vec<NewJob>),
}

/// Another of the job's matrix failed, and wasn't allowed to. One that only asked for a machine githost
/// doesn't have says nothing about the code, so it stops the others only where the file says fail-fast.
fn sibling_failed(files: &Files, base: &Scope, jobs: &[JobNow], j: &JobNow) -> bool {
    let Some(job) = files.job(j) else { return false };
    let written = job.strategy.as_ref().is_some_and(|s| s.fail_fast.is_some());
    jobs.iter().filter(|q| q.id == j.id && q.beside(j) && q.key != j.key && q.state == State::Done && q.result() == "failure").any(|q| written || !matches!(machine(job, &job_scope(files, &base_of(base, q), job, jobs, q)), Err((true, _))))
}

/// The size of the machine the job's `runs-on` asks for (none: the default), if githost has it. If
/// not, why, and whether that's for want of one (true) or because the expression is wrong.
fn machine(job: &Job, scope: &Scope) -> Result<crate::runs_on::Machine, (bool, String)> {
    let (missing, why) = match expr::eval_deep(&job.runs_on, scope) {
        Ok(v) => match crate::runs_on::machine(&v) {
            Ok(m) => return Ok(m),
            Err(m) => (true, m),
        },
        Err(e) => (false, e.to_string()),
    };
    Err((missing, format!("jobs.{}.runs-on: {why}", job.id)))
}

/// What the job's own keys read: the run's contexts, the jobs it needs, and its place in its matrix.
fn job_scope(files: &Files, base: &Scope, job: &Job, jobs: &[JobNow], now: &JobNow) -> Scope {
    let mut s = base.clone();
    s.set("needs", needs_context(files, job, jobs, now));
    s.set("matrix", Value::Object(now.matrix.clone()));
    s.set("strategy", now.strategy.clone());
    s
}

fn turn(files: &Files, i: &StepIn, run_base: &Scope, jobs: &[JobNow], n: usize) -> Turn {
    let now = &jobs[n];
    if let Some(why) = files.lost(now) {
        return if i.cancelled { Turn::End("cancelled", None) } else { Turn::End("failure", Some(why.clone())) };
    }
    let Some(wf) = files.of(now) else { return Turn::Wait };
    let Some(job) = wf.job(&now.id) else { return Turn::Wait };
    if i.cancelled || (now.fail_fast() && sibling_failed(files, run_base, jobs, now)) {
        return Turn::End("cancelled", None);
    }
    let base = &base_of(run_base, now);
    let needed = || jobs.iter().filter(|q| job.needs.iter().any(|id| now.needs_from(q, id)));
    if needed().any(|q| q.state != State::Done) {
        return Turn::Wait;
    }
    // A call that passed earlier and whose file is gone now has no outputs to give: never as if they were empty.
    if let Some(why) = needed().filter(|q| q.result() == "success").find_map(|q| files.lost(q)) {
        return Turn::End("failure", Some(format!("the outputs of {} can't be read again: {why}", job.needs.join(", "))));
    }
    let needs = needs_context(files, job, jobs, now);
    let mut scope = base.clone();
    scope.set("needs", needs.clone());
    scope.status = Status {
        failed: needed().any(|q| q.result() == "failure"),
        cancelled: false,
        blocked: needed().any(|q| matches!(q.result(), "skipped" | "cancelled")),
    };
    let wrong = |e: String| Turn::End("failure", Some(e));
    if now.late {
        // Its `if` first, as on GitHub: a job that's skipped never needs its matrix.
        match holds(job, &scope) {
            Err(e) => return wrong(e),
            Ok(false) => return Turn::End("skipped", crate::moved::why(job, &scope, &wf.path)),
            Ok(true) => {}
        }
        let made = match (&job.call, &now.call) {
            (Some(_), _) => expand_call(files, base, job, &scope),
            (None, Some(c)) => combinations(wf, job, &scope).map(|new| {
                let perms = files.run.job(&c.via).map(|caller| crate::job_permissions(files.run, caller)).unwrap_or_default();
                new.into_iter().map(|n| in_call(n, c, &perms)).collect()
            }),
            (None, None) => combinations(wf, job, &scope),
        };
        let what = if job.call.is_some() { "its call" } else { "its matrix" };
        return match made {
            Err(e) => wrong(e),
            Ok(new) if jobs.len() - 1 + new.len() > MAX_JOBS => wrong(format!("jobs.{}: {what} makes {} jobs, and a run has at most {MAX_JOBS}", job.id, new.len())),
            Ok(new) => Turn::Expand(new),
        };
    }
    scope.set("matrix", Value::Object(now.matrix.clone()));
    scope.set("strategy", now.strategy.clone());
    match holds(job, &scope) {
        Err(e) => return wrong(e),
        Ok(false) => return Turn::End("skipped", crate::moved::why(job, &scope, &wf.path)),
        Ok(true) => {}
    }
    if let Some(u) = &job.unsupported {
        return wrong(u.clone());
    }
    if let Some(why) = crate::pages::refusal(job, &scope, i.github["server_url"].as_str().unwrap_or_default()) {
        return wrong(why);
    }
    let (instance, computer) = match machine(job, &scope) {
        Ok(crate::runs_on::Machine::Container(size)) => (size.map(str::to_string), None),
        Ok(crate::runs_on::Machine::Computer(c)) => (None, Some(c)),
        Err((_, why)) => return wrong(why),
    };
    let most = expr::to_number(&now.strategy["max-parallel"]);
    let active = jobs.iter().filter(|q| q.id == now.id && q.beside(now) && q.state == State::Active).count();
    if job.strategy.is_some() && most.is_finite() && most >= 1.0 && active as f64 >= most {
        return Turn::Wait;
    }
    let concurrency = match group(&job.concurrency, &scope) {
        Ok(c) => c,
        Err(e) => return wrong(format!("jobs.{}.{e}", job.id)),
    };
    let environment = match job.environment.as_ref().map(|e| e.eval(&scope)).transpose() {
        Ok(e) => e.flatten(),
        Err(e) => return wrong(format!("jobs.{}.{e}", job.id)),
    };
    let continues = match job.continue_on_error.as_ref().map(|v| expr::eval_deep(v, &scope)).transpose() {
        Ok(v) => v.is_some_and(|v| expr::truthy(&v)),
        Err(e) => return wrong(format!("jobs.{}.continue-on-error: {e}", job.id)),
    };
    let (names, all_secrets) = secrets(wf, job, &scope);
    let environment = environment.map(|(name, deployment)| Deploys { name, deployment, secrets: names.iter().cloned().collect(), all_secrets });
    let (names, all_secrets) = match &now.call {
        Some(c) => passed_on(names, all_secrets, c),
        None => (names, all_secrets),
    };
    Turn::Ready(Box::new(Ready { key: now.key.clone(), needs, concurrency, continues, secrets: names.into_iter().collect(), all_secrets, instance, computer, environment }))
}

fn holds(job: &Job, scope: &Scope) -> Result<bool, String> {
    expr::parse_condition(job.cond.as_deref().unwrap_or_default())
        .and_then(|e| e.eval(scope))
        .map(|v| expr::truthy(&v))
        .map_err(|e| format!("jobs.{}.if: {e}", job.id))
}

/// `needs.<id>.result` and `.outputs`. A matrix's result is the worst of its jobs', and its outputs
/// are merged in order, a later job's over an earlier's.
fn needs_context(files: &Files, job: &Job, jobs: &[JobNow], now: &JobNow) -> Value {
    let mut out = Map::new();
    for id in &job.needs {
        let of = || jobs.iter().filter(|q| now.needs_from(q, id));
        let result = worst(of());
        let mut outputs: Map<String, Value> = of().filter(|q| q.beside(now)).flat_map(|q| q.outputs.clone()).collect();
        // A call's outputs are its workflow's, from its jobs: each call's in turn, a later one's over an earlier's.
        let mut calls: Vec<&CallOf> = Vec::new();
        for c in of().filter_map(|q| q.call.as_ref().filter(|_| !q.beside(now))) {
            if !calls.iter().any(|x| x.key == c.key) {
                calls.push(c);
            }
        }
        for c in calls {
            outputs.extend(call_outputs(files, c, jobs));
        }
        out.insert(id.clone(), json!({"result": result, "outputs": outputs}));
    }
    Value::Object(out)
}

/// The worst result of some jobs, as `needs.<id>.result` says it of a matrix or a call.
fn worst<'a>(of: impl Iterator<Item = &'a JobNow> + Clone) -> &'static str {
    ["failure", "cancelled", "skipped"].into_iter().find(|r| of.clone().any(|q| q.result() == *r)).unwrap_or("success")
}

/// A call's `outputs`, as its workflow's `on.workflow_call.outputs` work them out from its jobs.
fn call_outputs(files: &Files, c: &CallOf, jobs: &[JobNow]) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(Ok(wf)) = files.called.get(&c.path) else { return out };
    let Some(wc) = &wf.on.workflow_call else { return out };
    let mut ctx = Map::new();
    for j in &wf.jobs {
        let of = || jobs.iter().filter(|q| q.id == j.id && q.call.as_ref().is_some_and(|x| x.key == c.key));
        let outputs: Map<String, Value> = of().flat_map(|q| q.outputs.clone()).collect();
        ctx.insert(j.id.clone(), json!({"result": worst(of()), "outputs": outputs}));
    }
    let mut s = Scope::default();
    s.set("jobs", Value::Object(ctx));
    s.set("inputs", c.inputs.clone());
    for (name, value) in &wc.outputs {
        out.insert(name.clone(), json!(expr::eval_string(value, &s).unwrap_or_default()));
    }
    out
}

/// One of a call's jobs: keyed and named under the calling job's, as GitHub shows it, with no more
/// permission than the calling job has.
fn in_call(n: NewJob, call: &CallOf, caller: &crate::Permissions) -> NewJob {
    let permissions = n
        .permissions
        .iter()
        .filter_map(|(scope, level)| {
            let most = caller.get(scope)?;
            Some((scope.clone(), if most == "read" { "read".to_string() } else { level.clone() }))
        })
        .collect();
    NewJob { key: format!("{} / {}", call.key, n.key), name: format!("{} / {}", call.name, n.name), permissions, call: Some(call.clone()), ..n }
}

/// A calling job's turn: for each combination of its matrix, the called workflow's jobs, with its
/// `with` as their `inputs` and the secrets it passes on.
fn expand_call(files: &Files, base: &Scope, job: &Job, scope: &Scope) -> Result<Vec<NewJob>, String> {
    let Some(c) = &job.call else { return Ok(Vec::new()) };
    let called = called_workflow(files, job, &c.uses)?;
    let path = called.path.as_str();
    if matches!(c.secrets, CallSecrets::Inherit) && is_others(&c.uses, files.github) {
        return Err(format!("jobs.{}.secrets: inherit passes every secret, so it's only for a workflow of the same owner's; pass {path} each secret it needs by name", job.id));
    }
    let wc = called.on.workflow_call.clone().unwrap_or_default();
    let (inherit, secrets) = call_secrets(job, &wc, called)?;
    let perms = crate::job_permissions(files.run, job);
    let mut out = Vec::new();
    for combo in combinations(files.run, job, scope)? {
        let mut s = scope.clone();
        s.set("matrix", Value::Object(combo.matrix.clone()));
        s.set("strategy", combo.strategy.clone());
        let mut given = Map::new();
        for (k, v) in &c.with {
            given.insert(k.clone(), expr::eval_deep(v, &s).map_err(|e| format!("jobs.{}.with.{k}: {e}", job.id))?);
        }
        let inputs = typed_inputs(&wc.inputs, &given, &s, &called.path).map_err(|e| format!("jobs.{}: {e}", job.id))?;
        if inputs.to_string().len() > MAX_CALL_INPUTS {
            return Err(format!("jobs.{}.with: its inputs come to more than {MAX_CALL_INPUTS} bytes; pass large values between jobs as artifacts", job.id));
        }
        let call = CallOf { via: job.id.clone(), key: combo.key, name: combo.name, path: path.into(), inputs: inputs.clone(), inherit, secrets: secrets.clone() };
        let mut cs = base.clone();
        cs.set("inputs", inputs);
        for j in &called.jobs {
            let late = || vec![NewJob { late: true, ..job_of(called, j, j.id.clone(), j.name.clone().unwrap_or_else(|| j.id.clone())) }];
            let made = match combinations(called, j, &cs) {
                Ok(js) if !reads_needs(j) => js,
                _ => late(),
            };
            out.extend(made.into_iter().map(|n| in_call(n, &call, &perms)));
        }
    }
    Ok(out)
}

/// What a call passes on of its caller's secrets: all, by their own names (`inherit`), or each the
/// called workflow names, from one of the caller's. Its required ones have to be passed.
fn call_secrets(job: &Job, wc: &crate::WorkflowCall, called: &Workflow) -> Result<(bool, BTreeMap<String, String>), String> {
    let Some(c) = &job.call else { return Ok((false, BTreeMap::new())) };
    // Debug logging's are the run's own, whatever is passed on.
    let mut map: BTreeMap<String, String> = DEBUG_SECRETS.iter().map(|s| (s.to_string(), s.to_string())).collect();
    match &c.secrets {
        CallSecrets::Inherit => return Ok((true, BTreeMap::new())),
        CallSecrets::None => {}
        CallSecrets::Map(given) => {
            for (name, t) in given {
                if !wc.secrets.iter().any(|(n, _)| n == name) {
                    return Err(format!("jobs.{}.secrets.{name}: {} has no secret {name}", job.id, called.path));
                }
                let from = secret_named(t).ok_or_else(|| format!("jobs.{}.secrets.{name}: githost passes a secret on as ${{{{ secrets.NAME }}}}, not {t:?}", job.id))?;
                map.insert(name.clone(), from);
            }
        }
    }
    if let Some((name, _)) = wc.secrets.iter().find(|(n, required)| *required && !map.contains_key(n)) {
        return Err(format!("jobs.{}: {} requires the secret {name}, and the call doesn't pass it", job.id, called.path));
    }
    Ok((false, map))
}

/// The secret a call's `${{ secrets.NAME }}` passes on, upper-cased; none for anything else.
fn secret_named(t: &str) -> Option<String> {
    let inner = t.trim().strip_prefix("${{")?.strip_suffix("}}")?.trim();
    let name = inner.strip_prefix("secrets.")?;
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')).then(|| name.to_ascii_uppercase())
}

/// A called job's secrets as its caller has them: those its call passes on, by the caller's names.
fn passed_on(names: BTreeSet<String>, all: bool, c: &CallOf) -> (BTreeSet<String>, bool) {
    if c.inherit {
        return (names, all);
    }
    (c.secrets.iter().filter(|(called, _)| all || names.contains(*called)).map(|(_, caller)| caller.clone()).collect(), false)
}

/// The secrets a job names, upper-cased, and whether it reads them in a way that names none.
/// `scope` works out an indexed one (`secrets[matrix.key]`).
fn secrets(wf: &Workflow, job: &Job, scope: &Scope) -> (BTreeSet<String>, bool) {
    let mut names: BTreeSet<String> = DEBUG_SECRETS.iter().map(|s| s.to_string()).collect();
    let mut all = false;
    {
        let mut see = |e: &Expr| all |= !named(e, scope, &mut names);
        each_expr(&Value::Object(wf.env.clone()), &mut see);
        each_expr(&Value::Object(job.env.clone()), &mut see);
        for d in [&wf.defaults, &job.defaults] {
            each_in(d.shell.as_deref(), &mut see);
            each_in(d.working_directory.as_deref(), &mut see);
        }
        for (_, v) in &job.outputs {
            each_in(Some(v), &mut see);
        }
        for v in job.container.iter().chain(job.services.iter().map(|(_, v)| v)) {
            each_expr(v, &mut see);
        }
        for v in [&job.timeout_minutes, &job.continue_on_error].into_iter().flatten() {
            each_expr(v, &mut see);
        }
        for s in &job.steps {
            each_in(s.name.as_deref(), &mut see);
            each_expr(&Value::Object(s.env.clone()), &mut see);
            if let Some(Ok(e)) = s.cond.as_deref().map(expr::parse_condition) {
                see(&e);
            }
            for v in [&s.timeout_minutes, &s.continue_on_error].into_iter().flatten() {
                each_expr(v, &mut see);
            }
            match &s.kind {
                StepKind::Run { script, shell, working_directory } => {
                    each_in(Some(script), &mut see);
                    each_in(shell.as_deref(), &mut see);
                    each_in(working_directory.as_deref(), &mut see);
                }
                StepKind::Uses { action, with } => {
                    each_in(Some(action), &mut see);
                    each_expr(&Value::Object(with.clone()), &mut see);
                }
            }
        }
    }
    // The job's own token, which isn't one of the repository's.
    names.remove("GITHUB_TOKEN");
    (names, all)
}

/// Adds the secrets `e` names to `names`. False when it reads `secrets` without saying which.
fn named(e: &Expr, scope: &Scope, names: &mut BTreeSet<String>) -> bool {
    let is_secrets = |e: &Expr| matches!(e, Expr::Context(c) if c == "secrets");
    match e {
        Expr::Prop(of, name) if is_secrets(of) => {
            names.insert(name.to_ascii_uppercase());
            true
        }
        Expr::Index(of, at) if is_secrets(of) => {
            // What its step alone knows (env, steps, another secret) can't be worked out here.
            let mut reads = Vec::new();
            at.contexts(&mut reads);
            let known = reads.iter().all(|c| scope.contexts.contains_key(c)) && !at.has_status_fn() && !calls_hash_files(at);
            match at.eval(scope) {
                Ok(Value::String(name)) if known => {
                    names.insert(name.to_ascii_uppercase());
                    true
                }
                _ => {
                    named(at, scope, names);
                    false
                }
            }
        }
        Expr::Context(c) => c != "secrets",
        Expr::Lit(_) => true,
        Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => named(e, scope, names),
        Expr::Index(a, b) | Expr::Bin(a, _, b) => {
            let a = named(a, scope, names);
            named(b, scope, names) && a
        }
        // Every argument, not only up to the first unnamed one: each adds what it names.
        Expr::Call(_, args) => {
            let mut ok = true;
            for a in args {
                ok &= named(a, scope, names);
            }
            ok
        }
    }
}

fn calls_hash_files(e: &Expr) -> bool {
    match e {
        Expr::Call(n, a) => n == "hashfiles" || a.iter().any(calls_hash_files),
        Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => calls_hash_files(e),
        Expr::Index(a, b) | Expr::Bin(a, _, b) => calls_hash_files(a) || calls_hash_files(b),
        Expr::Lit(_) | Expr::Context(_) => false,
    }
}

/// Every expression in a value's strings, keys included.
fn each_expr(v: &Value, see: &mut dyn FnMut(&Expr)) {
    match v {
        Value::String(s) => each_in(Some(s), see),
        Value::Array(a) => a.iter().for_each(|v| each_expr(v, see)),
        Value::Object(m) => m.iter().for_each(|(k, v)| {
            each_in(Some(k), see);
            each_expr(v, see);
        }),
        _ => {}
    }
}

fn each_in(s: Option<&str>, see: &mut dyn FnMut(&Expr)) {
    let Some(s) = s.filter(|s| expr::has_template(s)) else { return };
    // One that doesn't parse was refused with its file.
    for p in expr::template(s).unwrap_or_default() {
        if let Part::Expr(e) = p {
            see(&e);
        }
    }
}

/// `inputs` for a workflow_dispatch: given values typed, defaults filled, required checked.
fn inputs(wf: &Workflow, e: &Event) -> Result<Value, String> {
    let Some(disp) = wf.on.workflow_dispatch.as_ref().filter(|_| e.event == "workflow_dispatch") else {
        return Ok(Value::Object(Map::new()));
    };
    typed_inputs(&disp.inputs, &e.inputs.clone().unwrap_or_default(), &Scope::default(), &wf.path)
}

/// Inputs as `inputs` has them: `given` typed as each is declared, defaults (worked out in `scope`)
/// filled, required ones checked, and none that isn't declared.
fn typed_inputs(declared: &[crate::Input], given: &Map<String, Value>, scope: &Scope, path: &str) -> Result<Value, String> {
    let mut out = Map::new();
    for i in declared {
        let default = || i.default.as_ref().map(|d| expr::eval_deep(d, scope).unwrap_or_else(|_| d.clone()));
        let v = given.get(&i.name).cloned().filter(|v| !v.is_null()).or_else(default);
        let v = match (v, i.kind.as_str()) {
            (None, _) if i.required => return Err(format!("Input '{}' is required by {path}", i.name)),
            (None, "boolean") => json!(false),
            (None, _) => json!(""),
            (Some(v), "boolean") => json!(v == json!(true) || expr::to_string(&v) == "true"),
            (Some(v), "number") => {
                let n = expr::to_number(&v);
                if n.is_nan() {
                    return Err(format!("Input '{}' must be a number, got {}", i.name, expr::to_string(&v)));
                }
                expr::num(n)
            }
            (Some(v), kind) => {
                let s = expr::to_string(&v);
                if kind == "choice" && !i.options.contains(&s) {
                    return Err(format!("Input '{}' must be one of {}, got {s:?}", i.name, i.options.join(", ")));
                }
                json!(s)
            }
        };
        out.insert(i.name.clone(), v);
    }
    if let Some(k) = given.keys().find(|k| !declared.iter().any(|i| &&i.name == k)) {
        let names: Vec<&str> = declared.iter().map(|i| i.name.as_str()).collect();
        return Err(format!("Unexpected input '{k}': {path} defines {}", names.join(", ")));
    }
    Ok(Value::Object(out))
}

/// The head commit's subject (its message's first line, at most 256 characters).
fn subject(commit: &Value) -> Option<String> {
    let line = commit.get("message")?.as_str()?.lines().next()?.trim();
    (!line.is_empty()).then(|| line.chars().take(256).collect())
}

/// The `github` context, without what only the run (its id, number, attempt) and the job know.
fn github_context(e: &Event, wf: &Workflow, commit: &Value, inputs: &Value) -> Value {
    let (owner, name) = e.repo.split_once('/').unwrap_or(("", &e.repo));
    let ref_name = e.git_ref.strip_prefix("refs/heads/").or_else(|| e.git_ref.strip_prefix("refs/tags/")).unwrap_or(&e.git_ref);
    let ref_type = if e.git_ref.starts_with("refs/tags/") { "tag" } else { "branch" };
    let mut repository = json!({"full_name": e.repo, "name": name, "owner": {"login": owner}});
    // What actions read of the repository beyond its name: where it is, and its default branch
    // (paths-filter compares a push with it, for one).
    if !e.server_url.is_empty() {
        repository["html_url"] = json!(format!("{}/{}", e.server_url, e.repo));
        repository["clone_url"] = json!(format!("{}/{}.git", e.server_url, e.repo));
        repository["url"] = json!(format!("{}/api/v3/repos/{}", e.server_url, e.repo));
    }
    if let Some(b) = &e.default_branch {
        repository["default_branch"] = json!(b);
        repository["master_branch"] = json!(b);
    }
    let sender = json!({"login": e.actor});
    let mut event = match e.event.as_str() {
        "push" => json!({
            "ref": e.git_ref,
            "before": e.before.as_deref().unwrap_or(ZERO),
            "after": e.sha,
            "created": e.before.as_deref().is_none_or(|b| b == ZERO),
            "deleted": false,
            "head_commit": commit,
            "pusher": {"name": e.actor},
        }),
        // pull_request_target's run is at the base's tip (e.sha), so its head sha is the payload's
        // (eventBodyOf), which replaces this pull_request below.
        "pull_request" | "pull_request_target" => {
            let pr = e.pr.clone().unwrap_or_default();
            json!({
                "action": pr.action.unwrap_or_else(|| "synchronize".into()),
                "number": pr.number,
                "pull_request": {
                    "number": pr.number,
                    "user": {"login": pr.author.unwrap_or_else(|| e.actor.clone())},
                    // head.repo: the base itself, or the fork (as on GitHub, `fork: true`).
                    "head": {
                        "ref": pr.head_ref,
                        "sha": e.sha,
                        "repo": {"full_name": if pr.fork { pr.head_repo.unwrap_or_default() } else { e.repo.clone() }, "fork": pr.fork},
                    },
                    "base": {"ref": pr.base_ref, "sha": pr.base_sha},
                },
            })
        }
        "merge_group" => {
            let m = e.merge_group.clone().unwrap_or_default();
            json!({
                "action": "checks_requested",
                "merge_group": {"head_sha": e.sha, "head_ref": e.git_ref, "base_sha": m.base_sha, "base_ref": m.base_ref, "head_commit": commit},
            })
        }
        "workflow_dispatch" => {
            let given: Map<String, Value> = inputs.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), json!(expr::to_string(v)))).collect();
            json!({"inputs": given, "ref": e.git_ref, "workflow": wf.path})
        }
        _ => json!({}),
    };
    if let Value::Object(o) = &mut event {
        o.insert("repository".into(), repository);
        o.insert("sender".into(), sender);
        o.extend(e.payload.clone().unwrap_or_default());
    }
    let (head_ref, base_ref) = match &e.pr {
        Some(p) if e.event == "pull_request" || e.event == "pull_request_target" => (p.head_ref.as_str(), p.base_ref.as_str()),
        _ => ("", ""),
    };
    let url = |path: &str| if e.server_url.is_empty() { String::new() } else { format!("{}{path}", e.server_url) };
    json!({
        "event_name": e.event,
        "event": event,
        "sha": e.sha,
        "ref": e.git_ref,
        "ref_name": ref_name,
        "ref_type": ref_type,
        "ref_protected": false,
        "head_ref": head_ref,
        "base_ref": base_ref,
        "repository": e.repo,
        "repository_owner": owner,
        "actor": e.actor,
        "triggering_actor": e.actor,
        "workflow": wf.display_name(),
        "workflow_ref": format!("{}/{}@{}", e.repo, wf.path, e.git_ref),
        "server_url": e.server_url,
        "api_url": url("/api/v3"),
        "graphql_url": url("/api/graphql"),
        "token": "",
        "retention_days": "90",
        "run_id": RUN_ID,
        "run_number": RUN_NUMBER,
        "run_attempt": e.run_attempt.unwrap_or(1).to_string(),
    })
}
