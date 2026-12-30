//! The runner's side of githost's runner protocol (docs/api/runners.md). Every call is one
//! request with the runner token; nothing here loops over sessions or agents on githost's side.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::time::Duration;

/// The agent a job is for. githost always sends its commit identity (name, and
/// `<id>+<login>@noreply.<host>`); they're empty only for a session the runner took back from
/// `GET /api/runner`, until the next job for it brings them.
#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub struct Agent {
    pub login: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
    /// It has a budget, so it runs only where githost's plugin can keep it. Not said is taken as
    /// having one.
    #[serde(default = "yes")]
    pub budget: bool,
    /// Its owner, a person, opted it in to Remote Control: its sessions run with
    /// `--remote-control`, so the owner can steer them from the Claude app, and in a container on
    /// the owner's own Claude login rather than through the door (claude_login.rs).
    #[serde(default)]
    pub remote_control: bool,
    /// The model its session runs on and how hard it thinks, as githost chose them, in the harness's
    /// own words. Not said (an older githost, or a session taken back): this runner's own setting.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// The model Claude Code makes its own small calls on (titles, summaries), where githost holds
    /// the session to models that don't include its usual one: the session's own, so none of those
    /// calls is refused at githost's door. Not said: Claude Code's own.
    #[serde(default)]
    pub small_model: Option<String>,
    /// The model Claude Code goes on with where Claude refuses the session's own: said only on
    /// githost's default that nobody chose, which some organizations can't use.
    #[serde(default)]
    pub fallback_model: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Repo {
    pub url: String,
    #[serde(default)]
    pub dir: Option<String>,
}

/// The session an agent left behind when it moved to this machine (githost#237).
#[derive(Deserialize, Clone, Debug)]
pub struct MovedFrom {
    pub session: String,
    /// The computer that went offline, by name. Absent: it was removed.
    #[serde(default)]
    pub computer: Option<String>,
    /// githost has a transcript of that session, which the agent may read.
    #[serde(default)]
    pub transcript: bool,
    /// What that session was started with, by whoever started it then.
    #[serde(default)]
    pub message: Option<String>,
    /// What wasn't pushed there may be only in its folder, and githost saves it: `now`, or at that codespace's
    /// `next-start`.
    #[serde(default)]
    pub saves: Option<String>,
    /// The branches it was saved on as that session ended.
    #[serde(default)]
    pub saved: Vec<SavedOn>,
    /// Some of it couldn't be saved then, and is still in the agent's folder there.
    #[serde(default)]
    pub unsaved: bool,
    /// It was a codespace, which was deleted.
    #[serde(default)]
    pub deleted: Option<DeletedWith>,
}

/// A branch an agent's work was saved on, and the repository it's in.
#[derive(Deserialize, Clone, Debug)]
pub struct SavedOn {
    pub repo: String,
    #[serde(rename = "ref")]
    pub branch: String,
}

/// What went with a deleted codespace (codespace-deleted.ts's DeletedWith, githost#860).
#[derive(Deserialize, Clone, Debug)]
pub struct DeletedWith {
    /// Absent: nobody could look in the agent's folder there.
    #[serde(default)]
    pub found: Option<FoundThere>,
}

/// What the last look at the agent's folder found there that was saved nowhere else.
#[derive(Deserialize, Clone, Debug)]
pub struct FoundThere {
    pub commits: u64,
    pub files: u64,
    pub stashes: u64,
    /// Files in no repository. Absent: nobody could look for those.
    #[serde(default)]
    pub loose: Option<u64>,
    /// It looked everywhere there.
    pub whole: bool,
}

/// A repository's wiki: where it's cloned from, and about what a clone of it brings.
#[derive(Deserialize, Clone, Debug)]
pub struct Wiki {
    pub url: String,
    pub bytes: u64,
}

/// Who an agent that was taken over answers to now, by login, and since when (an ISO time).
#[derive(Deserialize, Clone, Debug)]
pub struct TakenOver {
    pub by: String,
    pub at: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Job {
    pub id: String,
    /// start, resume, wake, fresh, stop, retire, remove, key, open (a person visiting the machine), keep
    /// (a closed codespace's work), workflow (a CI job for this computer, workflows.rs).
    pub kind: String,
    /// Absent from a `keep` or a `workflow` job, which is no agent's.
    #[serde(default)]
    pub agent: Agent,
    /// For `keep`: the whole ref its work goes to, `refs/heads/ended/<login>/<codespace>/<time>`.
    #[serde(default, rename = "ref")]
    pub keep_ref: Option<String>,
    /// For `keep`: the credential for that push and no other, held only in memory.
    #[serde(default)]
    pub token: Option<Secret>,
    /// For `keep`, in place of the ref and the credential: what its person calls the codespace, whose work goes to
    /// downloads of its (last_zips.rs), as nobody has used it for so long that it's deleted soon.
    #[serde(default)]
    pub downloads: Option<String>,
    /// For `keep`: whose work it is, for the commit.
    #[serde(default)]
    pub author: Option<Author>,
    /// The session the job is about (for `fresh`, the new one).
    #[serde(default)]
    pub session: Option<String>,
    /// For `fresh`: the session it ends.
    #[serde(default)]
    pub ends: Option<String>,
    #[serde(default)]
    pub goal: Option<serde_json::Value>,
    /// The starter's words, if any.
    #[serde(default)]
    pub message: Option<String>,
    /// For `start`: where the agent was, when it moved here because its computer was gone.
    #[serde(default)]
    pub moved_from: Option<MovedFrom>,
    /// For `start`: the session it was stopped in, when that ran on another machine (githost#742).
    #[serde(default)]
    pub stopped_on: Option<MovedFrom>,
    /// For `start` and `fresh`: somebody took the agent over since its last conversation began (githost#835).
    #[serde(default)]
    pub taken_over: Option<TakenOver>,
    /// For `start` and `fresh`: the agent has had a conversation under its name before, and this start begins without
    /// it (githost#913). Never with `taken_over`: whoever it answers to now may not read what came before.
    #[serde(default)]
    pub worked_before: bool,
    /// When it was asked for, where it waited long for this computer to come back (githost#1156).
    #[serde(default)]
    pub asked_at: Option<String>,
    /// Who asked, for the record and the ended-work commit.
    #[serde(default)]
    pub by: Option<String>,
    /// For `stop`: nobody asked for it. The agent went on somewhere else while this computer was offline (githost#237).
    #[serde(default)]
    pub moved: bool,
    #[serde(default)]
    pub repos: Vec<Repo>,
    /// `false` when the goal repository's `.githost/config` turns transcripts off. Absent, the
    /// runner's own setting decides; the stricter of the two wins.
    #[serde(default)]
    pub transcripts: Option<bool>,
    /// For `resume`: the stopped session this one continues, and its conversation's id.
    #[serde(default)]
    pub resumes: Option<String>,
    #[serde(default)]
    pub native_id: Option<String>,
    /// For `wake`: the session's container ended while it was running, and how, in words.
    #[serde(default)]
    pub cut: Option<String>,
    /// For `wake`: somebody asked for it just now (Wake, or Start it again), rather than githost by itself.
    #[serde(default)]
    pub pressed: bool,
    /// What its role's program gives its agents (kit.rs): with a start, a renew or a resume.
    #[serde(default)]
    pub kit: Option<crate::kit::Kit>,
    /// For `remove`: the folder to take out of the agent's folder, relative to it.
    #[serde(default)]
    pub path: Option<String>,
    /// For `key`: the saved key its agent was just given.
    #[serde(default)]
    pub key: Option<JobKey>,
    /// The goal repository's devcontainer.json, read and normalized by githost at a start
    /// (devcontainer.rs): absent when it has none. In a container, githostd keeps it for the agent's
    /// later jobs, which don't carry it.
    #[serde(default)]
    pub devcontainer: Option<crate::devcontainer::Devcontainer>,
    /// On a start, fresh or resume that clones one repository, on githost's own machine: its session begins in that clone.
    #[serde(default)]
    pub begins_in: Option<BeginsIn>,
    /// On a start, fresh or resume: the repository's wiki, where it has pages (githost/program#477).
    #[serde(default)]
    pub wiki: Option<Wiki>,
    /// On a start, fresh, resume or wake: the machine's idle timeout, GitHub's codespace field, as
    /// githost sets it from its one rule (liveness.md). Absent or null, githostd's configured
    /// default; 0, never put to sleep for idleness (something reaches the session that githost can't
    /// hear, so nothing could start it again). The latest job's value holds until the next.
    #[serde(default)]
    pub idle_timeout_minutes: Option<u64>,
    /// For `workflow`: which CI job, and what this computer's person lets jobs read.
    #[serde(default)]
    pub workflow: Option<crate::workflows::Workflow>,
}

/// A saved key given to an agent at work: its id, and the variable it's set as.
#[derive(Deserialize, Clone, Debug)]
pub struct JobKey {
    pub id: String,
    pub name: String,
}

/// What the engine made of one (container-domain.ts `give`): its stand-in, the same each time it's asked, or why not.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyGiven {
    #[serde(default)]
    pub stand_in: Option<String>,
    /// The hosts it's for.
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub not_set: Option<String>,
}

/// A credential that never prints: `{:?}` of a job shows only that one is there.
#[derive(Deserialize, Clone)]
#[serde(transparent)]
pub struct Secret(pub String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

/// The one repository a start clones (githost#942).
#[derive(Deserialize, Clone, Debug)]
pub struct BeginsIn {
    pub url: String,
    /// Whose files it has, where its agent's owner hasn't accepted them (`other`, `agent`, `fork`): its Claude Code
    /// settings aren't used then, as its devcontainer.json isn't.
    #[serde(default)]
    pub stranger: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Author {
    pub name: String,
    pub email: String,
}

#[derive(Deserialize)]
pub struct Take {
    pub job: Option<Job>,
    /// In a person's codespace, whether it stands by, as githost has it.
    #[serde(default)]
    pub standing_by: Option<crate::choice::Stands>,
    /// An agent waits for a place here, and every one is taken.
    #[serde(default)]
    pub wants_room: bool,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Token {
    pub token: String,
    pub expires_at: i64,
    /// The one ref it creates, `refs/heads/ended/…`, when it saves a retired agent's work from a codespace: its
    /// session is over, and this does nothing else.
    #[serde(default, rename = "ref")]
    pub ref_name: Option<String>,
}

/// The answer to `persons_credential`.
#[derive(Deserialize, Debug, Clone)]
#[serde(untagged)]
pub enum PersonsCredential {
    Given {
        token: String,
        expires_at: i64,
        login: String,
    },
    /// `why`: `no-access` or `not-allowed`, with `by`, the organization that decided.
    None {
        why: String,
        #[serde(default)]
        by: Option<String>,
    },
}

#[derive(Deserialize, Default, Debug)]
pub struct ReportAnswer {
    /// Sessions githost has ended that the runner still holds live.
    #[serde(default)]
    pub stop: Vec<String>,
    /// Sessions githost has no record of on this runner.
    #[serde(default)]
    pub unknown: Vec<String>,
    /// Workflow jobs it said it's running, `<repoId>/<jobId>`, for repositories its person has taken it
    /// back from.
    #[serde(default)]
    pub stop_workflows: Vec<String>,
    /// Sessions someone has open now (the run page's viewers): only these upload a running turn's
    /// transcript as it grows. Absent from a githost that doesn't say, and then every session does.
    #[serde(default)]
    pub watched: Option<Vec<String>>,
    /// In a person's codespace, whether it stands by, as githost has it now.
    #[serde(default)]
    pub standing_by: Option<crate::choice::Stands>,
    /// In a person's codespace, the agents their Stop cut off, which wait until they're let go on: logins.
    #[serde(default)]
    pub held: Vec<String>,
    /// An agent waits for a place here, and every one is taken.
    #[serde(default)]
    pub wants_room: bool,
}

/// A session as githost has it (`GET /api/runner`).
#[derive(Deserialize, Clone, Debug)]
pub struct KnownSession {
    pub session: String,
    pub agent: String,
    pub state: String,
    #[serde(default)]
    pub native_id: Option<String>,
}

#[derive(Deserialize, Debug, Default)]
pub struct View {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub capacity: usize,
    /// Where githost serves MCP: a host of its own in a deployed githost, so never worked out here
    /// from githost's address.
    #[serde(default)]
    pub mcp_url: String,
    #[serde(default)]
    pub sessions: Vec<KnownSession>,
    /// The repositories whose `self-hosted` workflow jobs this computer takes, as `owner/name`.
    #[serde(default)]
    pub workflow_repos: Vec<String>,
}

pub struct Client {
    pub host: String,
    token: String,
    http: ureq::Agent,
}

pub type Res<T> = Result<T, String>;

impl Client {
    pub fn new(host: &str, token: &str) -> Client {
        let http: ureq::Agent = ureq::Agent::config_builder()
            .user_agent(crate::util::USER_AGENT)
            .timeout_global(Some(Duration::from_secs(90)))
            .http_status_as_error(false)
            .build()
            .into();
        Client {
            host: host.trim_end_matches('/').to_string(),
            token: token.to_string(),
            http,
        }
    }

    fn post(&self, path: &str, body: &serde_json::Value) -> Res<serde_json::Value> {
        let url = format!("{}{path}", self.host);
        let mut r = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(body)
            .map_err(|e| format!("{path}: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| format!("{path}: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!(
                "{path}: githost answered {status}: {}",
                s.chars().take(300).collect::<String>()
            ));
        }
        if s.trim().is_empty() {
            return Ok(serde_json::Value::Null);
        }
        serde_json::from_str(&s).map_err(|e| format!("{path}: {e}"))
    }

    /// A file of a repository on its default branch (`GET /api/v3/repos/{repo}/contents/{file}`), on a client holding a
    /// session's own token. None for a 404: there's no such file, or no such repository for this agent (`reads`).
    pub fn file(
        &self,
        repo: &str,
        file: &str,
        within: Duration,
        most: u64,
    ) -> Res<Option<Vec<u8>>> {
        let path = format!("/api/v3/repos/{repo}/contents/{file}");
        let mut r = self
            .http
            .get(format!("{}{path}", self.host))
            .config()
            .timeout_global(Some(within))
            .build()
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Accept", "application/vnd.github.raw+json")
            .call()
            .map_err(|e| format!("{file}: {e}"))?;
        match r.status().as_u16() {
            200 => {}
            404 => return Ok(None),
            status => return Err(format!("{file}: githost answered {status}")),
        }
        let mut b = Vec::new();
        r.body_mut()
            .as_reader()
            .take(most + 1)
            .read_to_end(&mut b)
            .map_err(|e| format!("{file}: {e}"))?;
        if b.len() as u64 > most {
            return Err(format!("{file} is larger than {most} bytes"));
        }
        Ok(Some(b))
    }

    /// Whether this client's token reads the repository (`GET /api/v3/repos/{repo}`).
    pub fn reads(&self, repo: &str, within: Duration) -> Res<bool> {
        let r = self
            .http
            .get(format!("{}/api/v3/repos/{repo}", self.host))
            .config()
            .timeout_global(Some(within))
            .build()
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("{repo}: {e}"))?;
        match r.status().as_u16() {
            200 => Ok(true),
            404 => Ok(false),
            status => Err(format!("{repo}: githost answered {status}")),
        }
    }

    /// The runner as githost has it: its sessions not ended.
    pub fn view(&self) -> Res<Vec<KnownSession>> {
        Ok(self.me()?.sessions)
    }

    /// What `git` and `gh` use in this codespace's person's own terminal (`POST /api/runner/credential`): their
    /// own, for its one repository, about an hour; or why there's none. An error is githost not answering,
    /// which says nothing about their access.
    pub fn persons_credential(&self) -> Res<PersonsCredential> {
        let v = self.post("/api/runner/credential", &serde_json::json!({}))?;
        serde_json::from_value(v).map_err(|e| format!("credential: {e}"))
    }

    /// In a person's codespace, the secrets of the agent whose session it is, which the engine opens
    /// (`POST gateway.internal/agent-secrets/<session>`).
    pub fn agents_secrets(&self, session: &str) -> Res<crate::secrets::OfAgent> {
        let v = self
            .post(&format!("/agent-secrets/{session}"), &serde_json::json!({}))
            .map_err(|e| format!("its secrets couldn't be read: {e}"))?;
        // Never with what it holds: only that it isn't of a known form.
        serde_json::from_value(v)
            .map_err(|_| "its secrets couldn't be read: an answer of no known form".into())
    }

    /// A saved key the agent of `session` was just given, for this running machine (`POST
    /// gateway.internal/agent-key/<session>`). Asked for `within`, since the agent's next job waits behind it.
    pub fn agent_key(&self, session: &str, key: &JobKey, within: Duration) -> Res<KeyGiven> {
        let path = format!("/agent-key/{session}");
        let mut r = self
            .http
            .post(format!("{}{path}", self.host))
            .config()
            .timeout_global(Some(within))
            .build()
            .send_json(serde_json::json!({ "id": key.id, "name": key.name }))
            .map_err(|e| format!("{path}: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| format!("{path}: {e}"))?;
        if status != 200 {
            return Err(format!("{path}: githost answered {status}"));
        }
        // Never with what it holds: only that it isn't of a known form.
        serde_json::from_str(&s).map_err(|_| format!("{path}: an answer of no known form"))
    }

    /// What this codespace is opened on (`GET /api/runner/codespace`). None where githost has no codespace for
    /// this runner.
    pub fn opened(&self) -> Res<Option<crate::own_codespace::Opened>> {
        #[derive(Deserialize)]
        struct Answer {
            codespace: crate::own_codespace::Opened,
        }
        let url = format!("{}/api/runner/codespace", self.host);
        let mut r = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("/api/runner/codespace: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| e.to_string())?;
        match status {
            200 => serde_json::from_str::<Answer>(&s)
                .map(|a| Some(a.codespace))
                .map_err(|e| format!("/api/runner/codespace: {e}")),
            404 => Ok(None),
            _ => Err(format!(
                "/api/runner/codespace: githost answered {status}: {s}"
            )),
        }
    }

    /// The runner as githost has it (`GET /api/runner`): which runner this token is, and its sessions.
    pub fn me(&self) -> Res<View> {
        let url = format!("{}/api/runner", self.host);
        let mut r = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("/api/runner: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(format!("/api/runner: githost answered {status}: {s}"));
        }
        serde_json::from_str(&s).map_err(|e| format!("/api/runner: {e}"))
    }

    /// A devcontainer.json's text, as githost reads one (`POST /api/runner/devcontainer`).
    pub fn read_devcontainer(
        &self,
        path: &str,
        text: &str,
    ) -> Res<crate::devcontainer::Devcontainer> {
        let v = self.post(
            "/api/runner/devcontainer",
            &serde_json::json!({ "path": path, "text": text }),
        )?;
        serde_json::from_value(v["devcontainer"].clone())
            .map_err(|e| format!("/api/runner/devcontainer: {e}"))
    }

    /// Whether anything answers HTTP at `url` within `within`: any status, a 401 included. No
    /// credential is sent, and the answer isn't read.
    pub fn answers(&self, url: &str, within: Duration) -> bool {
        self.http
            .get(url)
            .config()
            .timeout_global(Some(within))
            .build()
            .call()
            .is_ok()
    }

    /// Which githost-runner this computer may update to by itself (`POST /api/runner/next-version`), found by its own
    /// credential. None: nothing now, or its page doesn't have it keep itself up to date, or a githost without the
    /// question. An answer that can't be read as an offer is an error.
    pub fn next_version(&self, running: &str) -> Res<Option<crate::update::Offer>> {
        let path = "/api/runner/next-version";
        let mut r = self
            .http
            .post(format!("{}{path}", self.host))
            .config()
            .timeout_global(Some(Duration::from_secs(30)))
            .build()
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(serde_json::json!({ "version": running, "target": crate::update::target() }))
            .map_err(|e| format!("{path}: {e}"))?;
        match r.status().as_u16() {
            200 => {}
            204 | 404 => return Ok(None),
            status => return Err(format!("{path}: githost answered {status}")),
        }
        let said = r
            .body_mut()
            .with_config()
            .limit(64 * 1024)
            .read_json()
            .map_err(|e| format!("{path}: {e}"))?;
        crate::update::Offer::of(&said)
            .map(Some)
            .ok_or_else(|| format!("{path}: githost's answer is no version and sum"))
    }

    /// Take this computer off githost (`DELETE /api/runner`), on its own credential. `Ok(true)`: it's
    /// off now, including when githost answers that it was removed (403), as it can to the very call
    /// that removed it. `Ok(false)`: githost doesn't take this credential (401), so it was already off,
    /// or never this githost's. Anything else, or no answer, is an error, and the computer may still be on.
    pub fn leave(&self) -> Res<bool> {
        let url = format!("{}/api/runner", self.host);
        let mut r = self
            .http
            .delete(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("couldn't reach {}: {e}", self.host))?;
        match r.status().as_u16() {
            204 | 200 | 403 => Ok(true),
            401 => Ok(false),
            status => {
                let mut s = String::new();
                let _ = r.body_mut().as_reader().read_to_string(&mut s);
                Err(format!(
                    "{} answered {status}: {}",
                    self.host,
                    s.chars().take(300).collect::<String>()
                ))
            }
        }
    }

    /// The runner's own socket (socket.rs): where, and its credential.
    /// `at`: another URL than the host's own, as the walk's proxy is (GITHOSTD_CHANNEL).
    pub fn channel(&self, at: Option<String>) -> crate::socket::Channel {
        let url = at.unwrap_or_else(|| crate::socket::channel_url(&self.host));
        crate::socket::Channel::open(url, self.token.clone())
    }

    /// Long-poll for a job, up to `wait` seconds.
    pub fn take(&self, wait: u64) -> Res<Take> {
        let v = self.post(
            "/api/runner/jobs/take",
            // The size of the container it runs in, as githost started it: a start asking for another
            // is held back from this one while nothing runs here, so it ends and the next is that size.
            &match std::env::var("GITHOST_SIZE") {
                Ok(size) if !size.is_empty() => serde_json::json!({ "wait": wait, "size": size }),
                _ => serde_json::json!({ "wait": wait }),
            },
        )?;
        serde_json::from_value(v).map_err(|e| format!("take: {e}"))
    }

    /// What a keep did with each clone (`{clones: [...]}`), in place of a job's ack.
    pub fn kept(&self, job: &str, answer: &serde_json::Value) -> Res<()> {
        if job.is_empty()
            || !job
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!("a keep's id that can't go in a path: {job:?}"));
        }
        self.post(&format!("/api/runner/keep/{job}"), answer)
            .map(|_| ())
    }

    pub fn ack(&self, job: &str, result: &serde_json::Value) -> Res<()> {
        self.post(&format!("/api/runner/jobs/{job}/ack"), result)
            .map(|_| ())
    }

    /// Take a CI job githost has for this computer (`POST /api/runner/ci/take`): its whole request,
    /// as crates/runner's `one::JobReq` reads it, with the credential its reports carry.
    pub fn ci_take(&self, repo_id: &str, job_id: u64) -> CiTake {
        let path = "/api/runner/ci/take";
        let sent = self
            .http
            .post(format!("{}{path}", self.host))
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(serde_json::json!({ "repoId": repo_id, "jobId": job_id }));
        let mut r = match sent {
            Ok(r) => r,
            Err(e) => return CiTake::Later(format!("{path}: {e}")),
        };
        let status = r.status().as_u16();
        let mut s = String::new();
        if let Err(e) = r.body_mut().as_reader().read_to_string(&mut s) {
            return CiTake::Later(format!("{path}: {e}"));
        }
        if status == 200 {
            return CiTake::Job(s);
        }
        // githost's own words where it gave them, else what it sent.
        let said: serde_json::Value = serde_json::from_str(&s).unwrap_or_default();
        let why = said["message"]
            .as_str()
            .or_else(|| said["error"].as_str())
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "githost answered {status}: {}",
                    s.chars().take(300).collect::<String>()
                )
            });
        match status {
            // Asking again won't change a refusal; it will a 408 or 429, which ask for exactly that.
            400..500 if status != 408 && status != 429 => CiTake::Refused(why),
            _ => CiTake::Later(why),
        }
    }

    /// Whether an error from a call here is githost's refusal (a 4xx), which asking again won't change;
    /// not 408 or 429, which ask for exactly that. A call that never arrived isn't one.
    pub fn refused(error: &str) -> bool {
        Self::answered(error).is_some_and(|s| (400..500).contains(&s) && s != 408 && s != 429)
    }

    /// Whether a [`Client::token`] error says that githost gives the session no token any more (a 409), as for a revoked
    /// agent's. Not a 401, which is this machine's own credential, and passes while githost is being deployed.
    pub fn over(error: &str) -> bool {
        Self::answered(error) == Some(409)
    }

    /// The status in an error from a call here, where githost answered one.
    fn answered(error: &str) -> Option<u16> {
        let (_, rest) = error.split_once("githost answered ")?;
        rest.get(..3)?.parse().ok()
    }

    pub fn token(&self, session: &str) -> Res<Token> {
        let v = self.post(
            &format!("/api/runner/sessions/{session}/token"),
            &serde_json::json!({}),
        )?;
        serde_json::from_value(v).map_err(|e| format!("token: {e}"))
    }

    /// A move, said both ways: the old `state` and `why`, which auth reads until it takes the typed
    /// fields, and the typed report (`crate::cause::Report`). A plain move has only its status.
    pub fn state(&self, session: &str, state: &str, why: Option<&str>) -> Res<()> {
        let status = if state == "asleep" {
            crate::cause::WAITING
        } else {
            crate::cause::IN_PROGRESS
        };
        self.report_state(session, state, why, &crate::cause::Report::status(status))
    }

    /// A move with its report. For a sleep on a limit, `until` is when it resets (epoch ms): githost
    /// holds wakes until then and wakes the session itself at that time. A server that doesn't know
    /// the typed fields reads `state`, `why` and `until` as before.
    pub fn report_state(
        &self,
        session: &str,
        state: &str,
        why: Option<&str>,
        report: &crate::cause::Report,
    ) -> Res<()> {
        let mut b = serde_json::json!({ "state": state });
        if let Some(w) = why {
            b["why"] = w.into();
        }
        report.put(&mut b);
        self.post(&format!("/api/runner/sessions/{session}/state"), &b)
            .map(|_| ())
    }

    /// One report of a session's turns, as its plugin sends them (`POST /api/v3/user/sessions/:id/usage`),
    /// on a client holding that session's own token. githost counts each turn once.
    pub fn usage(&self, session: &str, turns: &[serde_json::Value]) -> Res<()> {
        self.post(
            &format!("/api/v3/user/sessions/{session}/usage"),
            &serde_json::json!({ "turns": turns }),
        )
        .map(|_| ())
    }

    /// A one-time sign-in to githost's pages for the session's browser, landing on `next`
    /// (`POST /api/v3/user/sessions/:id/web-session`), on a client holding that session's own
    /// token: the URL to send the browser to. A refusal keeps githost's status and its message.
    pub fn web_session(&self, session: &str, next: &str) -> Result<String, (u16, String)> {
        let path = format!("/api/v3/user/sessions/{session}/web-session");
        let mut r = self
            .http
            .post(format!("{}{path}", self.host))
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(serde_json::json!({ "next": next }))
            .map_err(|e| (502, format!("githost didn't answer: {e}")))?;
        let status = r.status().as_u16();
        let body: serde_json::Value = r.body_mut().read_json().unwrap_or_default();
        if (200..300).contains(&status)
            && let Some(url) = body.get("url").and_then(|u| u.as_str())
        {
            return Ok(url.to_string());
        }
        let said = body
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("no reason given");
        Err((
            if (400..500).contains(&status) {
                409
            } else {
                502
            },
            format!("githost didn't sign this browser in ({status}): {said}"),
        ))
    }

    pub fn report(&self, body: &serde_json::Value) -> Res<ReportAnswer> {
        let v = self.post("/api/runner/report", body)?;
        Ok(serde_json::from_value(v).unwrap_or_default())
    }

    /// Append transcript bytes at `offset`, stating their sha256: githost keeps none of them when they
    /// arrive changed (githost/githost#423), and its answer says so. On a 409 githost says how much it
    /// has, returned as `Err(Ok(have))`.
    pub fn transcript(
        &self,
        session: &str,
        offset: u64,
        bytes: &[u8],
        last: bool,
    ) -> Result<Option<Vec<String>>, Result<u64, String>> {
        let url = format!(
            "{}/api/runner/sessions/{session}/transcript?offset={offset}{}",
            self.host,
            if last { "&final=1" } else { "" }
        );
        let mut r = self
            .http
            .put(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/x-ndjson")
            .header("Content-Digest", crate::machine_door::content_digest(bytes))
            .send(bytes)
            .map_err(|e| Err(format!("transcript: {e}")))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        let _ = r.body_mut().as_reader().read_to_string(&mut s);
        // Which sessions someone has open, when githost says (`ReportAnswer::watched`).
        let watched = |v: &serde_json::Value| -> Option<Vec<String>> {
            serde_json::from_value(v["watched"].clone()).ok()
        };
        match status {
            200..=299 => Ok(watched(&serde_json::from_str(&s).unwrap_or_default())),
            409 => {
                let v: serde_json::Value = serde_json::from_str(&s).unwrap_or_default();
                // Already closed: githost has the whole transcript and takes no more.
                if v["final"] == serde_json::json!(true) {
                    return Ok(watched(&v));
                }
                Err(v["have"]
                    .as_u64()
                    .ok_or_else(|| format!("transcript: 409 {s}")))
            }
            _ => Err(Err(format!("transcript: githost answered {status}: {s}"))),
        }
    }

    /// A picture a session's agent looked at, sent before the line that names it (githost#764). `Err(None)`
    /// where githost wasn't reached; otherwise what it said, after a second try where that could go better.
    pub fn picture(
        &self,
        session: &str,
        p: &crate::pictures::Picture,
    ) -> Result<(), Option<String>> {
        let url = format!(
            "{}/api/runner/sessions/{session}/transcript/pictures/{}",
            self.host, p.sha256
        );
        let mut tries = 0;
        loop {
            tries += 1;
            let r = self
                .http
                .put(&url)
                .header("Authorization", format!("Bearer {}", self.token))
                .header("Content-Type", "application/octet-stream")
                .send(&p.bytes[..])
                .map_err(|_| None)?;
            match r.status().as_u16() {
                200..=299 => return Ok(()),
                // 422: it arrived changed.
                422 | 429 | 500.. if tries < 2 => {}
                s => return Err(Some(format!("picture: githost answered {s}"))),
            }
        }
    }

    /// What one of a session's subagents did, in place of what githost had of it (githost#612). `Err(None)` where
    /// trying again later could go better; otherwise what githost said.
    pub fn subagent(
        &self,
        session: &str,
        call: &str,
        finished: bool,
        lines: &[u8],
    ) -> Result<(), Option<String>> {
        let state = if finished { "finished" } else { "cut-off" };
        let url = format!(
            "{}/api/runner/sessions/{session}/transcript/subagents/{call}?state={state}",
            self.host
        );
        let r = self
            .http
            .put(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/x-ndjson")
            .header("Content-Digest", crate::machine_door::content_digest(lines))
            .send(lines)
            .map_err(|_| None)?;
        match r.status().as_u16() {
            200..=299 => Ok(()),
            // 422: it arrived changed.
            422 | 429 | 500.. => Err(None),
            s => Err(Some(format!("githost answered {s}"))),
        }
    }

    /// What a session's agent has changed and not pushed, in place of what githost had. `Err(true)` where trying
    /// again could go better: githost wasn't reached, or couldn't answer.
    pub fn changes(&self, session: &str, report: &serde_json::Value) -> Result<(), (bool, String)> {
        self.replace(
            &format!("/api/runner/sessions/{session}/changes"),
            "changes",
            report,
        )
    }

    #[cfg(unix)]
    /// What a session has listening here, in place of what githost had. `Err` as `changes` says it.
    pub fn apps(&self, session: &str, report: &serde_json::Value) -> Result<(), (bool, String)> {
        self.replace(
            &format!("/api/runner/sessions/{session}/apps"),
            "apps",
            report,
        )
    }

    fn replace(
        &self,
        path: &str,
        what: &str,
        report: &serde_json::Value,
    ) -> Result<(), (bool, String)> {
        let r = self
            .http
            .put(format!("{}{path}", self.host))
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(report)
            .map_err(|e| (true, format!("{what}: {e}")))?;
        match r.status().as_u16() {
            200..=299 => Ok(()),
            s => Err((
                s >= 500 || s == 429,
                format!("{what}: githost answered {s}"),
            )),
        }
    }

    /// A call with no credential, for a computer that has none yet: the status and the answer. It goes
    /// to the host it names and no other: that's the one the person was asked about.
    fn ask(&self, path: &str, body: &serde_json::Value) -> Res<(u16, serde_json::Value)> {
        let mut r = self
            .http
            .post(format!("{}{path}", self.host))
            .config()
            .max_redirects(0)
            .build()
            .send_json(body)
            .map_err(|e| e.to_string())?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| e.to_string())?;
        Ok((status, serde_json::from_str(&s).unwrap_or_default()))
    }

    /// Offer this computer to the account whose code it has (join.rs). `None`: the code doesn't work,
    /// and githost doesn't say why.
    pub fn join(&self, body: &serde_json::Value) -> Res<Option<Offer>> {
        match self.ask("/api/runner/join", body)? {
            (200 | 201, v) => serde_json::from_value(v)
                .map(Some)
                .map_err(|e| format!("its answer wasn't one this version knows ({e})")),
            (404, _) => Ok(None),
            (429, _) => Err("too many tries from here. Wait a few minutes".into()),
            (status, _) => Err(format!("it answered {status}")),
        }
    }

    /// What the person at this computer said.
    pub fn join_answer(&self, join: &str, secret: &str, yes: bool) -> Res<()> {
        let body = serde_json::json!({ "join": join, "secret": secret, "yes": yes });
        match self.ask("/api/runner/join/answer", &body)? {
            (200..=299, _) => Ok(()),
            (404, _) => Err("the code has run out".into()),
            (status, _) => Err(format!("it answered {status}")),
        }
    }

    /// This computer's credential, once the page has said yes too.
    pub fn join_collect(&self, join: &str, secret: &str) -> Res<Collected> {
        let body = serde_json::json!({ "join": join, "secret": secret });
        match self.ask("/api/runner/join/collect", &body)? {
            (200..=299, v) => match (v["token"].as_str(), v["state"].as_str()) {
                (Some(t), _) => Ok(Collected::Joined(t.to_string())),
                (None, Some("waiting")) => Ok(Collected::Waiting),
                (None, Some("refused")) => Ok(Collected::Refused),
                _ => Err("its answer wasn't one this version knows".into()),
            },
            (status, _) => Err(format!("it answered {status}")),
        }
    }
}

/// What githost answers a computer that offers itself with a code.
#[derive(Deserialize, Debug)]
pub struct Offer {
    pub join: String,
    /// Whose code it is: the account whose agents would run here.
    pub account: String,
    /// `Organization` or `User`, as GitHub says it.
    #[serde(default)]
    pub account_type: String,
    /// The same three on the page, so the person can tell this computer from another.
    pub words: Vec<String>,
    /// Seconds until the code runs out: not a time, since this computer's clock may be wrong.
    pub expires_in: u64,
}

/// What githost said to `ci_take`.
#[derive(Debug)]
pub enum CiTake {
    /// The job's request (JSON).
    Job(String),
    /// A refusal (a 4xx), and why: final.
    Refused(String),
    /// Not now (5xx, 408, 429, or no answer), and why: worth asking again.
    Later(String),
}

pub enum Collected {
    Waiting,
    Refused,
    Joined(String),
}

#[cfg(test)]
mod tests {
    use super::Client;

    /// githost.ai is https. Built without TLS, the client refuses before it connects; with it, the
    /// call gets as far as a server that hangs up.
    #[test]
    fn https_is_spoken() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let hung_up = std::thread::spawn(move || l.accept().map(drop));
        let e = Client::new(&format!("https://127.0.0.1:{port}"), "t")
            .me()
            .unwrap_err();
        assert!(!e.contains("TLS required"), "{e}");
        hung_up.join().unwrap().unwrap();
    }

    /// Leaving is done when githost says the computer was removed, as it can to the call that removed
    /// it; a credential it doesn't take was already off; anything else may have left it on.
    #[test]
    fn leaving_reads_a_removed_computer_as_off() {
        for (status, off) in [
            (204, Some(true)),
            (403, Some(true)),
            (401, Some(false)),
            (500, None),
        ] {
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let host = format!("http://{}", server.server_addr().to_ip().unwrap());
            let answers = std::thread::spawn(move || {
                let rq = server.recv().unwrap();
                let said = (rq.method().to_string(), rq.url().to_string());
                let body = r#"{"error":"This runner was removed"}"#;
                rq.respond(tiny_http::Response::from_string(body).with_status_code(status))
                    .unwrap();
                said
            });
            let left = Client::new(&host, "t").leave();
            assert_eq!(left.as_ref().ok().copied(), off, "{status}: {left:?}");
            assert_eq!(
                answers.join().unwrap(),
                ("DELETE".to_string(), "/api/runner".to_string())
            );
        }
    }

    /// Any HTTP answer is an answer, a refusal included; a port where nothing listens isn't.
    #[test]
    fn a_refusal_answers_and_a_closed_port_does_not() {
        use std::io::{Read, Write};
        use std::time::Duration;
        let api = Client::new("http://127.0.0.1:1", "t");
        // A GET of /mcp, without a credential, is refused or not allowed: either is an answer.
        for status in ["401 Unauthorized", "405 Method Not Allowed"] {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = l.local_addr().unwrap().port();
            let served = std::thread::spawn(move || {
                let (mut c, _) = l.accept().unwrap();
                let mut buf = [0u8; 1024];
                let _ = c.read(&mut buf);
                c.write_all(
                    format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .unwrap();
            });
            assert!(
                api.answers(
                    &format!("http://127.0.0.1:{port}/mcp"),
                    Duration::from_secs(5)
                ),
                "{status}"
            );
            served.join().unwrap();
        }
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let gone = closed.local_addr().unwrap().port();
        drop(closed);
        assert!(!api.answers(
            &format!("http://127.0.0.1:{gone}/mcp"),
            Duration::from_secs(5)
        ));
    }
}
