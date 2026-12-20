//! Workflow jobs on a person's own computer (githost#463): a job with `runs-on: self-hosted`, for a
//! repository its person offered this computer to, run here by the same code that runs a job in
//! githost's containers (crates/runner `one`), and reporting straight to githost as that does.
//!
//! A `workflow` job from the queue only names the CI job. githostd takes it with its own credential
//! (`POST /api/runner/ci/take`), and githost answers with everything the job needs, its report
//! credential included, so nothing of a job waits in the queue in the open.
//!
//! On a person's computer a job is somebody's workflow file, so it never runs without the operating
//! system's sandbox: no fallback to running unisolated, as the native runner has for machines where
//! every workflow is trusted. The sandbox hides the person's home folders and githostd's own (its
//! credential, the agents' folders) from every step, and puts back only what the person listed in
//! `read`.

use crate::api::{CiTake, Client, Job};
use githost_job_runner::exec::{Fallback, Kind, Limits, Sandbox};
use githost_job_runner::job::Config as JobConfig;
use githost_job_runner::one::{self, JobReq, Shared, Slots};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// What a `workflow` job names: the CI job githost has for this computer, and what its person lets
/// jobs read.
#[derive(Deserialize, Clone, Debug)]
pub struct Workflow {
    pub repo_id: String,
    pub job_id: u64,
    /// `owner/name`.
    pub repo: String,
    /// Folders jobs may read besides their own, each absolute or under `~/`. Empty unless the
    /// person said otherwise.
    #[serde(default)]
    pub read: Vec<String>,
}

/// How long a take githost can't answer now is asked again, before the job is answered as failed.
pub const TAKE_WITHIN: Duration = Duration::from_secs(5 * 60);
/// The most jobs at once GITHOST_WORKFLOW_JOBS may ask for: each is a build on somebody's laptop.
const MOST_AT_ONCE: usize = 4;
/// How long a job may make no progress of the runner's own before it ends as stuck, as in a container.
const STUCK: Duration = Duration::from_secs(20 * 60);

/// The workflow jobs this computer runs.
pub struct Workflows {
    /// `<home>/workflows`: the jobs' workspaces and objects, emptied when githostd starts.
    dir: PathBuf,
    ready: OnceLock<Ready>,
    slots: Arc<Slots>,
    /// The jobs here by `<repoId>/<jobId>`, from the moment one is asked for until it ends: what it
    /// runs under once githost has handed it over.
    running: Arc<Mutex<HashMap<String, Option<Arc<Shared>>>>>,
    /// The computer's name, as its jobs' logs say who ran them.
    name: OnceLock<String>,
}

/// What `prepare` found.
struct Ready {
    sandbox: Sandbox,
    refused: Option<String>,
    /// githostd's own folders, which no `read` opens to a job.
    own: Vec<PathBuf>,
    /// The person's home, which `~/` in `read` stands for.
    person: PathBuf,
}

/// A job githost handed over, to run once its answer is given (`Workflows::go`).
pub struct Go {
    req: JobReq,
    shared: Arc<Shared>,
    held: Held,
}

/// A job's place in `running`, given up when it's dropped: when a take fails, or the job ends.
struct Held {
    id: String,
    running: Arc<Mutex<HashMap<String, Option<Arc<Shared>>>>>,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.id);
    }
}

fn ok() -> Value {
    json!({ "ok": true })
}

fn not_ok(why: &str) -> Value {
    json!({ "ok": false, "error": why })
}

impl Workflows {
    pub fn new(home: &Path) -> Workflows {
        Workflows {
            dir: home.join("workflows"),
            ready: OnceLock::new(),
            slots: Slots::new(at_once(
                std::env::var("GITHOST_WORKFLOW_JOBS").ok().as_deref(),
            )),
            running: Arc::default(),
            name: OnceLock::new(),
        }
    }

    /// Look for the sandbox jobs will run in, once, as githostd starts (`Runner::run`): never in
    /// `Runner::new`, which `leave` makes too, while another githostd may be running jobs here.
    /// `own`: githostd's home and the agents' folders, hidden from jobs; `person`: the person's home.
    pub fn prepare(&self, container: bool, own: Vec<PathBuf>, person: PathBuf) {
        let ready = if container {
            refused(
                "a container runs its agent's sessions, not workflow jobs",
                own,
                person,
            )
        } else if githost_job_runner::exec::is_root() {
            refused(
                "githost-runner runs as root here, so its jobs would too",
                own,
                person,
            )
        } else {
            // Whatever a job left when githostd was last stopped is no job's now.
            let _ = std::fs::remove_dir_all(&self.dir);
            let probe = self.dir.join("probe");
            let found = Sandbox::probe(
                Fallback::Refuse,
                &probe,
                deny_read(&person, &own),
                vec![],
                true,
            )
            .unwrap_or_else(|e| Sandbox::refused(&e));
            let _ = std::fs::remove_dir_all(&probe);
            let refused = match &found.kind {
                Kind::Refused(why) => Some(refusal(why)),
                _ => None,
            };
            Ready {
                sandbox: found,
                refused,
                own: own.iter().map(|p| canonical(p)).collect(),
                person,
            }
        };
        let _ = self.ready.set(ready);
    }

    /// Say in the terminal, as githostd starts, whose workflow jobs it takes: the repositories its
    /// person offered it to, or why it takes none. Running githost-runner is the consent for this run,
    /// so the person sees what that consent covers (githost#463).
    pub fn announce(&self, api: &Client) {
        if let Some(why) = self.ready.get().and_then(|r| r.refused.as_ref()) {
            eprintln!("githost-runner: takes no workflow jobs: {why}");
            return;
        }
        let Ok(me) = api.me() else { return };
        if me.workflow_repos.is_empty() {
            eprintln!("githost-runner: takes no workflow jobs: no repository has this computer offered to it (its page, under Workflows)");
        } else {
            eprintln!("githost-runner: takes workflow jobs (runs-on: self-hosted) from {}", me.workflow_repos.join(", "));
        }
    }

    /// What a report says of them: whether this computer takes workflow jobs, why not, and in what
    /// sandbox.
    pub fn said(&self) -> Value {
        match self.ready.get() {
            Some(r) => json!({ "refused": r.refused, "sandbox": r.sandbox.describe() }),
            None => {
                json!({ "refused": "githost-runner hasn't looked for a sandbox yet", "sandbox": Sandbox::refused("not looked for yet").describe() })
            }
        }
    }

    /// Whether a job is being taken or runs here: githostd neither upgrades nor stops under one.
    pub fn busy(&self) -> bool {
        !self
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_empty()
    }

    /// A `workflow` job: its answer, and the job to run once that's given. Asks githost for the job,
    /// again while it can't answer, for up to `within`. None: githostd is stopping and has no answer
    /// yet, so it gives none, and the next githostd takes the job.
    pub fn take(
        &self,
        api: &Client,
        job: &Job,
        within: Duration,
        stopping: &AtomicBool,
    ) -> Option<(Value, Option<Go>)> {
        let Some(w) = &job.workflow else {
            return Some((not_ok("a workflow job needs its workflow"), None));
        };
        let Some(ready) = self.ready.get() else {
            return Some((
                not_ok("githost-runner hasn't looked for a sandbox yet"),
                None,
            ));
        };
        if let Some(why) = &ready.refused {
            return Some((not_ok(why), None));
        }
        let id = format!("{}/{}", w.repo_id, w.job_id);
        // Handed again (its first answer lost, or sent anew): the one here answers for it. One still
        // being taken counts too, since whatever it ends as, githost hears it from that one.
        {
            let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
            if running.contains_key(&id) {
                return Some((ok(), None));
            }
            running.insert(id.clone(), None);
        }
        let held = Held {
            id: id.clone(),
            running: self.running.clone(),
        };
        let body = match take_within(api, w, within, stopping) {
            Ok(b) => b,
            Err(_) if stopping.load(Ordering::Relaxed) => return None,
            Err(why) => return Some((not_ok(&why), None)),
        };
        let req: JobReq = match serde_json::from_str(&body) {
            Ok(r) => r,
            Err(e) => {
                return Some((
                    not_ok(&format!("githost's answer for job {id} isn't a job: {e}")),
                    None,
                ));
            }
        };
        if let Err(e) = req.check() {
            return Some((not_ok(&e), None));
        }
        if req.id() != id {
            return Some((
                not_ok(&format!("githost answered job {id} with job {}", req.id())),
                None,
            ));
        }
        let name = self.name.get_or_init(|| computer_name(api)).clone();
        let cfg = JobConfig {
            data: self.dir.clone(),
            sandbox: Sandbox {
                allow_read: allow_read(&w.read, &ready.person, &ready.own),
                ..ready.sandbox.clone()
            },
            limits: Limits::default(),
            actions_url: "https://github.com".into(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
            name,
            kill_grace: Duration::from_millis(2500),
            heartbeat: Duration::from_secs(30),
            stuck: STUCK,
        };
        // Each job's own `Shared`, for its own `read`; the slots are the computer's.
        let shared = Arc::new(Shared {
            cfg: Arc::new(cfg),
            gateway: api.host.clone(),
            slots: self.slots.clone(),
            jobs: Mutex::default(),
        });
        self.running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id, Some(shared.clone()));
        Some((ok(), Some(Go { req, shared, held })))
    }

    /// Run a job githost handed over, on its own thread, once its answer is given: any answer is
    /// final, so it's never left waiting on the job.
    pub fn go(&self, g: Go) {
        std::thread::spawn(move || {
            let Go { req, shared, held } = g;
            // The person at the terminal sees what runs on their computer as it starts and ends
            // (githost#463): the repository, the workflow, the job, and where its log is.
            let what = format!("{} · {} · {}", req.repo, req.workflow.path, req.name);
            let page = page_of(&req);
            eprintln!("githost-runner: workflow job started: {what}\n  {page}");
            let flag = one::take(&shared, &req);
            // `one::run` ends the job, deletes its objects, and the job's workspace goes with it
            // (job.rs `cleanup`). Whatever goes wrong is in the job's log.
            one::run(&shared, req, flag);
            eprintln!("githost-runner: workflow job ended: {what}; its result and log: {page}");
            drop(held);
        });
    }

    /// githostd is stopping and can't wait for its jobs (a signal, or the computer removed): each is
    /// cancelled, which stops its steps, and given `within` to say so. One that hasn't by then dies
    /// with githostd, and githost ends it as machine-lost once it has heard nothing for 15 minutes
    /// (`SILENT_MS`). Cancelled rather than left: on a Mac nothing would stop a step's processes
    /// when githostd goes, and they'd go on with nobody watching them.
    pub fn stop(&self, within: Duration) {
        let all: Vec<Arc<Shared>> = self
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .flatten()
            .cloned()
            .collect();
        for sh in &all {
            for flag in sh
                .jobs
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .values()
            {
                flag.store(true, Ordering::Relaxed);
            }
        }
        let until = Instant::now() + within;
        while self.busy() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// How many jobs run at once: GITHOST_WORKFLOW_JOBS, 1 unless it says more, and at most `MOST_AT_ONCE`.
fn at_once(said: Option<&str>) -> usize {
    said.and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, MOST_AT_ONCE)
}

fn refused(why: &str, own: Vec<PathBuf>, person: PathBuf) -> Ready {
    Ready {
        sandbox: Sandbox::refused(why),
        refused: Some(refusal(why)),
        own,
        person,
    }
}

/// Why this computer takes no workflow jobs, for its person and in each refused job's answer. The
/// native runner's own words name a setting githostd doesn't have.
fn refusal(why: &str) -> String {
    format!(
        "This computer has no working sandbox for workflow jobs ({why}), so it takes none: without one, a job could read its person's files and githost-runner's credential.{}",
        if cfg!(target_os = "linux") {
            " Install bubblewrap, and allow it user namespaces."
        } else {
            ""
        }
    )
}

fn canonical(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// What no job here may read: the person's home and everyone's (on a Mac the sandbox hides /Users
/// itself), and githostd's own folders, wherever they are. A path inside another is left out: it's
/// hidden already.
fn deny_read(person: &Path, own: &[PathBuf]) -> Vec<PathBuf> {
    let mut all: Vec<PathBuf> = vec![person.to_path_buf()];
    if cfg!(target_os = "linux") {
        all.extend([PathBuf::from("/home"), PathBuf::from("/root")]);
    }
    all.extend(own.iter().cloned());
    let all: Vec<PathBuf> = all
        .iter()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| canonical(p))
        .collect();
    let mut kept: Vec<PathBuf> = Vec::new();
    for p in &all {
        if !all.iter().any(|q| q != p && p.starts_with(q)) && !kept.contains(p) {
            kept.push(p.clone());
        }
    }
    kept
}

/// A job's `read`, as the sandbox takes it: `~/` is the person's home, a path that isn't there or
/// isn't absolute is left out, and so is one that holds or is inside githostd's own folders, so no
/// list can hand a job githost-runner's credential or another agent's folder.
fn allow_read(read: &[String], person: &Path, own: &[PathBuf]) -> Vec<PathBuf> {
    read.iter()
        .filter_map(|r| match r.as_str() {
            "~" => Some(person.to_path_buf()),
            r if r.starts_with("~/") => Some(person.join(&r[2..])),
            r if r.starts_with('/') => Some(PathBuf::from(r)),
            _ => None,
        })
        .filter_map(|p| std::fs::canonicalize(p).ok())
        .filter(|p| !own.iter().any(|o| p.starts_with(o) || o.starts_with(p)))
        .collect()
}

/// The computer's name as githost has it, which its person gave it; else as the computer says it.
fn computer_name(api: &Client) -> String {
    api.me()
        .ok()
        .map(|v| v.name)
        .filter(|n| !n.is_empty())
        .unwrap_or_else(crate::join::name)
}

/// Ask githost for the job: again with a growing wait while it can't answer now, for up to `within`.
/// A refusal is final.
fn take_within(
    api: &Client,
    w: &Workflow,
    within: Duration,
    stopping: &AtomicBool,
) -> Result<String, String> {
    let until = Instant::now() + within;
    let mut wait = Duration::from_secs(1);
    loop {
        match api.ci_take(&w.repo_id, w.job_id) {
            CiTake::Job(body) => return Ok(body),
            CiTake::Refused(why) => return Err(why),
            CiTake::Later(why) => {
                if Instant::now() + wait > until || stopping.load(Ordering::Relaxed) {
                    return Err(format!("githost couldn't hand this job over: {why}"));
                }
                let end = Instant::now() + wait;
                while Instant::now() < end && !stopping.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                }
                wait = (wait * 2).min(Duration::from_secs(30));
            }
        }
    }
}

#[cfg(test)]
impl Workflows {
    /// As `prepare` would leave it, with `sandbox`.
    pub(crate) fn ready_with(&self, sandbox: Sandbox) {
        let _ = self.ready.set(Ready {
            refused: sandbox.refusal(),
            sandbox,
            own: vec![],
            person: PathBuf::from("/nowhere"),
        });
    }

    /// Job `id` as if it were running here.
    pub(crate) fn hold(&self, id: &str) {
        self.running.lock().unwrap().insert(id.to_string(), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jobs_at_once_are_one_unless_said_and_never_past_four() {
        assert_eq!(at_once(None), 1);
        assert_eq!(at_once(Some("")), 1);
        assert_eq!(at_once(Some("3")), 3);
        assert_eq!(at_once(Some("64")), 4);
        assert_eq!(at_once(Some("0")), 1);
    }

    #[test]
    fn a_read_list_opens_nothing_of_githostds_and_nothing_that_isnt_there() {
        let base = std::env::temp_dir().join(format!("githostd-wf-read-{}", std::process::id()));
        let person = base.join("person");
        let own = person.join(".githost-runner");
        for d in [
            person.join("tools"),
            own.join("agents"),
            base.join("shared"),
        ] {
            std::fs::create_dir_all(d).unwrap();
        }
        let own_c = vec![canonical(&own)];
        let read: Vec<String> = [
            "~/tools",
            "~",
            "~/.githost-runner/agents",
            "~/gone",
            "relative",
            &base.join("shared").to_string_lossy(),
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let got = allow_read(&read, &person, &own_c);
        assert_eq!(
            got,
            vec![
                canonical(&person.join("tools")),
                canonical(&base.join("shared"))
            ]
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn what_jobs_may_not_read_holds_the_home_and_githostds_folders_once_each() {
        let base = std::env::temp_dir().join(format!("githostd-wf-deny-{}", std::process::id()));
        let (person, elsewhere) = (base.join("person"), base.join("elsewhere"));
        std::fs::create_dir_all(person.join(".githost-runner")).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let deny = deny_read(
            &person,
            &[person.join(".githost-runner"), elsewhere.clone()],
        );
        assert!(
            deny.contains(&canonical(&person)) && deny.contains(&canonical(&elsewhere)),
            "{deny:?}"
        );
        // Inside the home already.
        assert!(
            !deny.contains(&canonical(&person.join(".githost-runner"))),
            "{deny:?}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_computer_without_a_sandbox_refuses_and_its_report_says_why() {
        let w = Workflows::new(Path::new("/nowhere"));
        w.ready_with(Sandbox::refused("bwrap isn't installed"));
        let job: Job = serde_json::from_value(json!({
            "id": "q1", "kind": "workflow",
            "workflow": { "repo_id": "r1", "job_id": 7, "repo": "o/n", "read": [] }
        }))
        .unwrap();
        // Nothing listens there: a take would fail differently.
        let api = Client::new("http://127.0.0.1:1", "t");
        let (v, go) = w
            .take(&api, &job, Duration::ZERO, &AtomicBool::new(false))
            .unwrap();
        assert!(go.is_none());
        assert_eq!(v["ok"], false);
        assert!(
            v["error"]
                .as_str()
                .unwrap()
                .contains("bwrap isn't installed"),
            "{v}"
        );
        assert!(
            w.said()["refused"]
                .as_str()
                .unwrap()
                .contains("bwrap isn't installed")
        );
        assert!(!w.busy());
    }
}

/// This computer's system and processor, as a `self-hosted` job's labels name them (crates/workflow
/// runs_on.rs): `{os: "linux"|"macos", arch: "x64"|"arm64"}`, null where no label names it.
pub fn platform() -> Value {
    let os = match std::env::consts::OS {
        "linux" => Some("linux"),
        "macos" => Some("macos"),
        _ => None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => Some("x64"),
        "aarch64" => Some("arm64"),
        _ => None,
    };
    match (os, arch) {
        (Some(os), Some(arch)) => json!({ "os": os, "arch": arch }),
        _ => Value::Null,
    }
}

/// The job's page on githost, from the `github` context it came with: `<server>/<repo>/actions/runs/<run>/job/<id>`.
fn page_of(req: &one::JobReq) -> String {
    let server = req.github["server_url"].as_str().unwrap_or_default().trim_end_matches('/');
    let run = match &req.github["run_id"] {
        Value::String(s) => s.clone(),
        v => v.to_string(),
    };
    format!("{server}/{}/actions/runs/{run}/job/{}", req.repo, req.job_id)
}
