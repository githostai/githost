//! Workflow jobs on a person's own computer (githost#463): a job with `runs-on: self-hosted`, for a
//! repository its person offered this computer to, run here by the same code that runs a job in
//! githost's containers (crates/runner `one`), and reporting straight to githost as that does.
//!
//! A `workflow` job from the queue only names the CI job. githostd takes it with its own credential
//! (`POST /api/runner/ci/take`), and githost answers with everything the job needs, its report
//! credential included, so nothing of a job waits in the queue in the open.
//!
//! A job runs as the person whose computer it is, with what they can reach, in a folder of its own that
//! goes when it ends. Nothing walls it off: it can write to their home folder, and what it leaves there
//! the person or an agent may run later, so a wall would promise what it can't keep. The offer says so
//! before the yes. What protects the person is whose jobs come here, which they choose.

use crate::api::{CiTake, Client, Job};
use crate::{say, warn};
use githost_job_runner::exec::Sandbox;
use githost_job_runner::job::Config as JobConfig;
use githost_job_runner::one::{self, JobReq, Shared, Slots};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// What a `workflow` job names: the CI job githost has for this computer.
#[derive(Deserialize, Clone, Debug)]
pub struct Workflow {
    pub repo_id: String,
    pub job_id: u64,
    /// `owner/name`.
    pub repo: String,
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
    /// Why this githostd takes no workflow jobs; None: it takes them.
    refused: Option<&'static str>,
    slots: Arc<Slots>,
    /// The jobs here by `<repoId>/<jobId>`, from the moment one is asked for until it ends: what it
    /// runs under once githost has handed it over.
    running: Arc<Mutex<HashMap<String, Here>>>,
    /// The computer's name, as its jobs' logs say who ran them.
    name: OnceLock<String>,
}

/// A job here: what it runs under, once githost has handed it over, and whether it's to stop.
#[derive(Default)]
struct Here {
    shared: Option<Arc<Shared>>,
    stop: bool,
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
    running: Arc<Mutex<HashMap<String, Here>>>,
}

impl Held {
    fn told_to_stop(&self) -> bool {
        let running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        running.get(&self.id).is_some_and(|h| h.stop)
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.id);
    }
}

/// Cancel what runs under `sh`: its steps stop.
fn cancel(sh: &Shared) {
    let jobs = sh.jobs.lock().unwrap_or_else(PoisonError::into_inner);
    for flag in jobs.values() {
        flag.store(true, Ordering::Relaxed);
    }
}

fn ok() -> Value {
    json!({ "ok": true })
}

fn not_ok(why: &str) -> Value {
    json!({ "ok": false, "error": why })
}

impl Workflows {
    /// `container`: githostd runs in a container of githost's, which is one agent's.
    pub fn new(home: &Path, container: bool) -> Workflows {
        Workflows {
            dir: home.join("workflows"),
            refused: container
                .then_some("a container runs its agent's sessions, not workflow jobs"),
            slots: Slots::new(at_once(
                std::env::var("GITHOST_WORKFLOW_JOBS").ok().as_deref(),
            )),
            running: Arc::default(),
            name: OnceLock::new(),
        }
    }

    /// Clear what a job left when githostd was last stopped, once, as githostd starts (`Runner::run`):
    /// never in `Runner::new`, which `leave` makes too, while another githostd may be running jobs here.
    pub fn prepare(&self) {
        if self.refused.is_none() {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Say as githostd starts whose workflow jobs it takes: the repositories its person offered it to.
    /// Running githost-runner is the consent for this run, so the person sees what that consent covers
    /// (githost#463). With none offered there's nothing to say.
    pub fn announce(&self, api: &Client) {
        if self.refused.is_some() {
            return;
        }
        let Ok(me) = api.me() else { return };
        if !me.workflow_repos.is_empty() {
            warn!(
                "Workflow jobs run here as you, from {}",
                me.workflow_repos.join(", ")
            );
        }
    }

    /// What a report says of them: why this computer takes no workflow jobs, or null when it does.
    pub fn said(&self) -> Value {
        json!({ "refused": self.refused })
    }

    /// The jobs here, as `<repoId>/<jobId>`, for a report: its answer names those to stop.
    pub fn here(&self) -> Vec<String> {
        let running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        running.keys().cloned().collect()
    }

    /// Stop these: the computer isn't offered to their repositories any more. Each ends cancelled, and
    /// says so to githost itself. The computer's side does this alone, so it needs nothing of the repository.
    pub fn take_back(&self, ids: &[String]) {
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        for id in ids {
            if let Some(here) = running.get_mut(id) {
                here.stop = true;
                if let Some(sh) = &here.shared {
                    cancel(sh);
                }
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
        if let Some(why) = self.refused {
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
            running.insert(id.clone(), Here::default());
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
        let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) else {
            return Some((
                not_ok("githost-runner was started without HOME, which its jobs run in"),
                None,
            ));
        };
        let home = PathBuf::from(home);
        let name = self.name.get_or_init(|| computer_name(api)).clone();
        let cfg = JobConfig {
            data: self.dir.clone(),
            sandbox: Sandbox::person(home),
            limits: None,
            actions_url: "https://github.com".into(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
            name,
            kill_grace: Duration::from_millis(2500),
            heartbeat: Duration::from_secs(30),
            stuck: STUCK,
        };
        // Each job's own `Shared`, so a stop finds its flag; the slots are the computer's.
        let shared = Arc::new(Shared {
            cfg: Arc::new(cfg),
            gateway: api.host.clone(),
            slots: self.slots.clone(),
            jobs: Mutex::default(),
        });
        self.running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(id)
            .or_default()
            .shared = Some(shared.clone());
        Some((ok(), Some(Go { req, shared, held })))
    }

    /// Run a job githost handed over, on its own thread, once its answer is given: any answer is
    /// final, so it's never left waiting on the job.
    pub fn go(&self, g: Go) {
        std::thread::spawn(move || {
            let Go { req, shared, held } = g;
            // The person at the terminal sees what runs on their computer as it starts and ends
            // (githost#463): the repository, the workflow, the job, and where its log is. Timed, as the
            // lines about agents are (`Runner::tell_person`).
            let what = format!("{} · {} · {}", req.repo, req.workflow.path, req.name);
            let page = page_of(&req);
            let flag = one::take(&shared, &req);
            // Taken back while githost was handing it over: it ends cancelled, before its first step.
            if held.told_to_stop() {
                flag.store(true, Ordering::Relaxed);
            }
            // `one::run` ends the job, deletes its objects, and the job's workspace goes with it
            // (job.rs `cleanup`). Whatever goes wrong is in the job's log.
            one::run(&shared, req, flag, || {
                say!(
                    "{} Workflow job started: {what} ({page})",
                    crate::util::clock()
                );
            });
            say!(
                "{} Workflow job ended: {what} ({page})",
                crate::util::clock()
            );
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
            .filter_map(|h| h.shared.clone())
            .collect();
        for sh in &all {
            cancel(sh);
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
    let server = req.github["server_url"]
        .as_str()
        .unwrap_or_default()
        .trim_end_matches('/');
    let run = match &req.github["run_id"] {
        Value::String(s) => s.clone(),
        v => v.to_string(),
    };
    format!(
        "{server}/{}/actions/runs/{run}/job/{}",
        req.repo, req.job_id
    )
}

#[cfg(test)]
impl Workflows {
    /// Job `id` as if it were running here.
    pub(crate) fn hold(&self, id: &str) {
        self.running
            .lock()
            .unwrap()
            .insert(id.to_string(), Here::default());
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
    fn a_container_takes_none_and_its_report_says_why() {
        let w = Workflows::new(Path::new("/nowhere"), true);
        let job: Job = serde_json::from_value(json!({
            "id": "q1", "kind": "workflow",
            "workflow": { "repo_id": "r1", "job_id": 7, "repo": "o/n" }
        }))
        .unwrap();
        // Nothing listens there: a take would fail differently.
        let api = Client::new("http://127.0.0.1:1", "t");
        let (v, go) = w
            .take(&api, &job, Duration::ZERO, &AtomicBool::new(false))
            .unwrap();
        assert!(go.is_none());
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], w.said()["refused"]);
        assert!(w.said()["refused"].is_string());
        assert!(!w.busy());
        assert!(Workflows::new(Path::new("/nowhere"), false).said()["refused"].is_null());
    }
}
