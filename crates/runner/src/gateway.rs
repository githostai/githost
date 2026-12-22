//! What the runner tells githost about a job, and asks of it: the bodies, and the client for
//! `/api/runner/ci/jobs/<repoId>/<jobId>/…`, the only address it calls besides git's.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The longest between two tries.
const LONGEST_WAIT: Duration = Duration::from_secs(10);
/// How long a job's log, then its end, are sent again while githost can't take them. Together they're less
/// than the 15 minutes after which githost gives up on a job it doesn't hear from (repo's SILENT_MS). The
/// log goes first, since githost takes none after the end, and leaves the end some of that time.
const LOG_PATIENCE: Duration = Duration::from_secs(9 * 60);
const END_PATIENCE: Duration = Duration::from_secs(5 * 60);

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepStatus {
    pub number: u32,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

/// `POST …`: where the job stands.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub steps: Vec<StepStatus>,
    /// `::error`/`::warning`/`::notice` since the last report (masked), GitHub's annotation shape.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<Annotation>,
    /// Annotations past the runner's cap since the last report: counted, not sent.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub annotations_dropped: u32,
    /// With the last report: the job's outputs, for the repository to plan on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Map<String, Value>>,
    /// With the last report: the address its `environment.url` came to, for its deployment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_url: Option<String>,
    /// With a conclusion the runner reached for a reason of its own: a name from githost's one causes
    /// table (packages/lib/src/causes.ts), never free text. The sentence for people is the annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// A check-run annotation (GitHub's checks API field names).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Annotation {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
    pub annotation_level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: String,
}

impl Annotation {
    /// Why a job couldn't run, shown with it as GitHub shows what isn't about a file.
    pub fn failure(why: &str) -> Annotation {
        let message = why.chars().take(1000).collect();
        Annotation {
            path: ".github".into(),
            start_line: 1,
            end_line: 1,
            start_column: None,
            end_column: None,
            annotation_level: "failure".into(),
            title: None,
            message,
        }
    }

    /// What the job's reader should know that isn't about a file, as a warning.
    pub fn warning(what: &str) -> Annotation {
        Annotation {
            annotation_level: "warning".into(),
            ..Annotation::failure(what)
        }
    }
}

/// The answer to a job's status: whether to stop.
#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct JobReply {
    #[serde(default)]
    pub cancel: bool,
}

/// `POST …/artifacts`: start an artifact upload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCreate {
    pub name: String,
    pub size: u64,
    pub digest: String,
    pub retention_days: Option<u32>,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCreated {
    pub artifact_id: u64,
    pub upload_id: String,
    /// Bytes per part (every part but the last is exactly this long).
    pub part_size: u64,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UploadedPart {
    pub part_number: u32,
    pub etag: String,
    /// What was sent, for a cache entry's: githost keeps it for a restore to check by.
    #[serde(flatten, default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<PartHash>,
}

/// A part of a cache entry's archive as it was saved.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PartHash {
    pub size: u64,
    /// Lowercase hex.
    pub sha256: String,
}

impl PartHash {
    fn of(b: &[u8]) -> PartHash {
        use sha2::{Digest, Sha256};
        PartHash {
            size: b.len() as u64,
            sha256: Sha256::digest(b)
                .iter()
                .map(|x| format!("{x:02x}"))
                .collect(),
        }
    }
}

/// An artifact of a run, as the runner lists them for download.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactInfo {
    pub id: u64,
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub digest: String,
}

#[derive(Debug, Deserialize)]
struct ArtifactList {
    artifacts: Vec<ArtifactInfo>,
}

/// The cache entry a lookup found (`POST …/caches/lookup`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CacheHit {
    pub id: u64,
    pub key: String,
    pub scope: String,
    pub size: u64,
    /// The primary key matched exactly (not a restore key's prefix).
    pub exact: bool,
    /// What each part of its archive hashes to, in order; none for an entry saved without them.
    #[serde(default)]
    pub parts: Vec<PartHash>,
}

#[derive(Debug, Deserialize)]
struct CacheLookup {
    hit: Option<CacheHit>,
}

/// A reserved cache entry (`POST …/caches`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheReserved {
    pub cache_id: u64,
    pub scope: String,
    pub upload_id: String,
    pub part_size: u64,
}

/// One job's way to githost, with the credential its reports carry. That credential is good for this
/// job alone, whatever address it's sent to.
pub struct Gateway {
    base: String,
    url: String,
    secret: String,
    agent: ureq::Agent,
    /// githost refused a report or the log: the job is over there (cancelled, or its computer taken
    /// back), and nothing it says is kept.
    over: AtomicBool,
    /// The job's: its downloads beat it as bytes come, and so does the rest of the runner's own work.
    pub pulse: crate::pulse::Pulse,
}

/// Milliseconds for githost's report, from the runner's timestamps (left out when unreadable).
fn millis(t: &Option<String>) -> Value {
    t.as_deref()
        .and_then(crate::log::iso_millis)
        .map(Value::from)
        .unwrap_or(Value::Null)
}

/// A job's status as githost's report reads it: times in milliseconds, and annotations in its
/// checks API's own form (the job is its check run).
fn report_of(s: &JobStatus) -> Value {
    let annotations: Vec<Value> = s
        .annotations
        .iter()
        .map(|a| {
            serde_json::json!({
                "path": a.path,
                "startLine": a.start_line,
                "endLine": a.end_line,
                "startColumn": a.start_column,
                "endColumn": a.end_column,
                "level": a.annotation_level,
                "title": a.title,
                "message": a.message,
            })
        })
        .collect();
    let steps: Vec<Value> = s
        .steps
        .iter()
        .map(|st| {
            serde_json::json!({
                "number": st.number,
                "name": st.name,
                "status": st.status,
                "conclusion": st.conclusion,
                "startedAt": millis(&st.started_at),
                "completedAt": millis(&st.completed_at),
            })
        })
        .collect();
    let mut r = serde_json::json!({
        "status": s.status,
        "conclusion": s.conclusion,
        "startedAt": millis(&s.started_at),
        "completedAt": millis(&s.completed_at),
        "steps": steps,
        "annotations": annotations,
    });
    if let Some(c) = &s.cause {
        r["cause"] = serde_json::json!(c);
    }
    if let Some(o) = &s.outputs {
        r["outputs"] = serde_json::json!(o);
    }
    if let Some(u) = &s.environment_url {
        r["environmentUrl"] = serde_json::json!(u);
    }
    r
}

type Answer = ureq::http::Response<ureq::Body>;

/// RFC 9530's Content-Digest of `b`: its sha256.
fn content_digest(b: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha-256=:{}:", crate::job::base64(&Sha256::digest(b)))
}

/// Why a call was refused, when the answer says.
fn reason(resp: &mut Answer) -> Option<String> {
    let v = resp.body_mut().read_json::<Value>().ok()?;
    v["error"]
        .as_str()
        .or(v["message"].as_str())
        .map(str::to_string)
}

impl Gateway {
    pub fn new(base: &str, secret: &str, repo_id: &str, job_id: u64) -> Gateway {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(120)))
            .build()
            .into();
        let base = base.trim_end_matches('/').to_string();
        Gateway {
            url: format!("{base}/api/runner/ci/jobs/{repo_id}/{job_id}"),
            base,
            secret: secret.to_string(),
            agent,
            over: AtomicBool::new(false),
            pulse: Default::default(),
        }
    }

    fn at(&self, rest: &str) -> String {
        format!("{}/{rest}", self.url)
    }

    fn bearer(&self) -> String {
        format!("Bearer {}", self.secret)
    }

    /// A call home with a body, stating its sha256: the way there checks it, and answers 502 when it
    /// arrived changed (githost/githost#423), having passed on less than the whole. A 5xx that says why
    /// is an error that says it.
    fn send(
        &self,
        call: ureq::RequestBuilder<ureq::typestate::WithBody>,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Answer, ureq::Error> {
        let mut resp = self.send_once(call, content_type, bytes)?;
        let status = resp.status().as_u16();
        if status < 400 {
            return Ok(resp);
        }
        if status >= 500
            && let Some(why) = reason(&mut resp)
        {
            return Err(ureq::Error::Other(
                format!("githost answered {status}: {why}").into(),
            ));
        }
        Err(ureq::Error::StatusCode(status))
    }

    /// The same, with whatever githost answers.
    fn send_once(
        &self,
        call: ureq::RequestBuilder<ureq::typestate::WithBody>,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Answer, ureq::Error> {
        call.config()
            .http_status_as_error(false)
            .build()
            .header("authorization", &self.bearer())
            .header("content-type", content_type)
            .header("content-digest", &content_digest(bytes))
            .send(bytes)
    }

    fn send_json(&self, url: &str, body: &impl Serialize) -> Result<Answer, ureq::Error> {
        self.send(
            self.agent.post(url),
            "application/json",
            &serde_json::to_vec(body)?,
        )
    }

    /// A few tries with backoff for transient failures (connection errors, 5xx, 429).
    fn retry<T>(&self, what: &str, f: impl FnMut() -> Result<T, ureq::Error>) -> Res<T> {
        self.retry_for(Duration::ZERO, what, f)
    }

    /// The same, and past those few tries, more until `patience` has gone by since the first.
    fn retry_for<T>(
        &self,
        patience: Duration,
        what: &str,
        mut f: impl FnMut() -> Result<T, ureq::Error>,
    ) -> Res<T> {
        let began = Instant::now();
        let mut delay = Duration::from_millis(500);
        let mut tries = 0;
        loop {
            tries += 1;
            match f() {
                Ok(v) => return Ok(v),
                Err(ureq::Error::StatusCode(s)) if s < 500 && s != 429 => {
                    return Err(format!("{what}: githost answered {s}").into());
                }
                Err(e) if tries >= 4 && began.elapsed() + delay > patience => {
                    return Err(format!("{what}: {e}").into());
                }
                Err(_) => {
                    std::thread::sleep(delay);
                    delay = (delay * 2).min(LONGEST_WAIT);
                }
            }
        }
    }

    /// The repository's smart HTTP (githost's git front), which the job's GITHUB_TOKEN reads.
    pub fn git_base(&self, repo: &str) -> String {
        format!("{}/{repo}", self.base)
    }

    /// The credential the job's reports carry.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// Whether githost has said, by refusing the job's own report or log, that the job is over.
    pub fn over(&self) -> bool {
        self.over.load(Ordering::Relaxed)
    }

    /// `f`'s answer; a refusal (403) means the job is over, and that's None. Nothing more is asked after.
    fn while_running<T>(
        &self,
        patience: Duration,
        what: &str,
        mut f: impl FnMut() -> Result<T, ureq::Error>,
    ) -> Res<Option<T>> {
        if self.over() {
            return Ok(None);
        }
        let said = self.retry_for(patience, what, || match f() {
            Err(ureq::Error::StatusCode(403)) => Ok(None),
            r => r.map(Some),
        })?;
        if said.is_none() {
            self.over.store(true, Ordering::Relaxed);
        }
        Ok(said)
    }

    /// Report where the job stands; the answer says whether to stop. One that's over stops. The job's
    /// end is said until githost has it, for END_PATIENCE: nothing says it later.
    pub fn job_status(&self, s: &JobStatus) -> Res<JobReply> {
        let url = self.url.clone();
        let body = report_of(s);
        let patience = if s.status == "completed" {
            END_PATIENCE
        } else {
            Duration::ZERO
        };
        let said = self.while_running(patience, "reporting job status", || {
            self.send_json(&url, &body)?
                .body_mut()
                .read_json::<JobReply>()
        })?;
        Ok(said.unwrap_or(JobReply { cancel: true }))
    }

    pub fn log_part(&self, seq: u32, bytes: &[u8]) -> Res<()> {
        let url = self.at(&format!("log/parts/{seq}"));
        // 204; whether to stop comes with the job's next report.
        self.while_running(Duration::ZERO, "posting a log part", || {
            self.send(self.agent.post(&url), "text/plain; charset=utf-8", bytes)
                .map(|_| ())
        })
        .map(|_| ())
    }

    /// The job's whole log, sent before its end is reported: githost takes none after.
    pub fn log_whole(&self, bytes: &[u8]) -> Res<()> {
        let url = self.at("log");
        self.while_running(LOG_PATIENCE, "storing the job log", || {
            self.send(self.agent.post(&url), "text/plain; charset=utf-8", bytes)
                .map(|_| ())
        })
        .map(|_| ())
    }

    pub fn artifact_create(&self, a: &ArtifactCreate) -> Res<ArtifactCreated> {
        let url = self.at("artifacts");
        // 4xx answers carry a reason the job log should show.
        let mut resp = self
            .send_once(
                self.agent.post(&url),
                "application/json",
                &serde_json::to_vec(a)?,
            )
            .map_err(|e| format!("starting the artifact upload: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<ArtifactCreated>()?);
        }
        let msg = reason(&mut resp);
        Err(format!(
            "githost refused the artifact ({}): {}",
            resp.status().as_u16(),
            msg.unwrap_or_default()
        )
        .into())
    }

    pub fn artifact_part(
        &self,
        artifact_id: u64,
        upload_id: &str,
        part: u32,
        bytes: &[u8],
    ) -> Res<UploadedPart> {
        let url = self.at(&format!("artifacts/{artifact_id}/parts/{part}"));
        self.retry("uploading an artifact part", || {
            self.send(
                self.agent
                    .put(&url)
                    .header("x-githost-upload-id", upload_id),
                "application/octet-stream",
                bytes,
            )?
            .body_mut()
            .read_json::<UploadedPart>()
        })
    }

    pub fn artifact_complete(
        &self,
        artifact_id: u64,
        upload_id: &str,
        parts: &[UploadedPart],
    ) -> Res<()> {
        let url = self.at(&format!("artifacts/{artifact_id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the artifact", || {
            self.send_json(&url, &body).map(|_| ())
        })
    }

    pub fn artifact_abort(&self, artifact_id: u64, upload_id: &str) -> Res<()> {
        let url = self.at(&format!("artifacts/{artifact_id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the artifact", || {
            self.send_json(&url, &body).map(|_| ())
        })
    }

    /// The run's artifacts (every attempt's), newest first.
    pub fn artifacts(&self, run_id: u64) -> Res<Vec<ArtifactInfo>> {
        let url = self.at(&format!("runs/{run_id}/artifacts"));
        let l: ArtifactList = self.retry("listing the run's artifacts", || {
            self.agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?
                .body_mut()
                .read_json::<ArtifactList>()
        })?;
        Ok(l.artifacts)
    }

    /// Stream artifact `id`'s zip into `dest`.
    pub fn artifact_download(&self, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = self.at(&format!("artifacts/{id}/zip"));
        self.retry("downloading the artifact", || {
            let resp = self
                .agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?;
            let mut f = std::fs::File::create(dest).map_err(ureq::Error::Io)?;
            let n = std::io::copy(
                &mut self.pulse.reading(resp.into_body().into_reader()),
                &mut f,
            )
            .map_err(ureq::Error::Io)?;
            Ok(n)
        })
    }

    /// actions/cache: the entry `keys` (primary, then restore-key prefixes) find for this job.
    pub fn cache_lookup(&self, keys: &[String], version: &str) -> Res<Option<CacheHit>> {
        let url = self.at("caches/lookup");
        let body = serde_json::json!({"keys": keys, "version": version});
        let l: CacheLookup = self.retry("looking up the cache", || {
            self.send_json(&url, &body)?
                .body_mut()
                .read_json::<CacheLookup>()
        })?;
        Ok(l.hit)
    }

    /// The archive of the entry a lookup found, from its first byte: each part is fetched by itself and
    /// given only once it's what was saved (githost/githost#423), or as it comes for an entry whose parts'
    /// hashes githost hasn't. The first part is here, and checked, before this answers.
    pub fn cache_read(self: &std::sync::Arc<Self>, hit: &CacheHit) -> Res<Box<dyn Read + Send>> {
        if hit.parts.is_empty() {
            let url = self.at(&format!("caches/{}", hit.id));
            let body = self.retry("reading the cache", || {
                Ok(self
                    .agent
                    .get(&url)
                    .header("authorization", &self.bearer())
                    .call()?
                    .into_body())
            })?;
            return Ok(Box::new(self.pulse.reading(body.into_reader())));
        }
        let (gw, id, parts) = (self.clone(), hit.id, hit.parts.clone());
        Ok(Box::new(Parts::new(parts.len(), move |n| {
            let at = parts[..n].iter().map(|p| p.size).sum();
            gw.cache_part_read(id, at, &parts[n])
        })?))
    }

    /// The part of entry `id` that starts at `at`, fetched again while what comes isn't what was saved.
    fn cache_part_read(&self, id: u64, at: u64, part: &PartHash) -> Res<Vec<u8>> {
        let url = self.at(&format!("caches/{id}"));
        let range = format!("bytes={at}-{}", at + part.size - 1);
        self.retry("reading a part of the cache", || {
            let resp = self.agent.get(&url).header("authorization", &self.bearer()).header("range", &range).call()?;
            let status = resp.status().as_u16();
            if status != 206 {
                return Err(ureq::Error::Other(format!("githost answered {status} to a request for a part").into()));
            }
            let mut b = Vec::with_capacity(part.size as usize);
            self.pulse.reading(resp.into_body().into_reader()).take(part.size + 1).read_to_end(&mut b).map_err(ureq::Error::Io)?;
            let got = PartHash::of(&b);
            if got != *part {
                return Err(ureq::Error::Other(
                    format!("the part at {at} arrived changed: {} bytes hash to {}, saved as {} bytes, {}", got.size, got.sha256, part.size, part.sha256).into(),
                ));
            }
            Ok(b)
        })
    }

    /// Reserve an entry of `size` bytes in this job's own scope (refused: githost's reason).
    pub fn cache_reserve(&self, key: &str, version: &str, size: u64) -> Res<CacheReserved> {
        let url = self.at("caches");
        let body = serde_json::json!({"key": key, "version": version, "size": size});
        let mut resp = self
            .send_once(
                self.agent.post(&url),
                "application/json",
                &serde_json::to_vec(&body)?,
            )
            .map_err(|e| format!("reserving the cache entry: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<CacheReserved>()?);
        }
        let msg = reason(&mut resp);
        Err(format!(
            "githost refused the cache entry ({}): {}",
            resp.status().as_u16(),
            msg.unwrap_or_default()
        )
        .into())
    }

    pub fn cache_part(
        &self,
        id: u64,
        upload_id: &str,
        part: u32,
        bytes: &[u8],
    ) -> Res<UploadedPart> {
        let url = self.at(&format!("caches/{id}/parts/{part}"));
        let sent = self.retry("uploading a cache part", || {
            self.send(
                self.agent
                    .put(&url)
                    .header("x-githost-upload-id", upload_id),
                "application/octet-stream",
                bytes,
            )?
            .body_mut()
            .read_json::<UploadedPart>()
        })?;
        Ok(UploadedPart {
            sent: Some(PartHash::of(bytes)),
            ..sent
        })
    }

    pub fn cache_complete(&self, id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = self.at(&format!("caches/{id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the cache entry", || {
            self.send_json(&url, &body).map(|_| ())
        })
    }

    pub fn cache_abort(&self, id: u64, upload_id: &str) -> Res<()> {
        let url = self.at(&format!("caches/{id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the cache entry", || {
            self.send_json(&url, &body).map(|_| ())
        })
    }

    /// Store the job's step summary (markdown, already masked, ≤ 1 MiB).
    pub fn summary(&self, markdown: &[u8]) -> Res<()> {
        let url = self.at("summary");
        self.retry("storing the job summary", || {
            self.send(
                self.agent.put(&url),
                "text/markdown; charset=utf-8",
                markdown,
            )
            .map(|_| ())
        })
    }
}

/// How much of a part is kept back while the next one isn't here yet, and given a little at a time: GitHub's
/// cache library drops a download that brings it nothing for five seconds.
const KEPT_BACK: usize = 4 << 20;
const A_LITTLE: usize = 64 << 10;
const A_WHILE: Duration = Duration::from_secs(1);

/// Whole parts as one stream, the next fetched while this one is read: two in memory at most, and the
/// end of a third (KEPT_BACK).
struct Parts {
    /// Parts still to come from `next`.
    left: usize,
    next: std::sync::mpsc::Receiver<Res<Vec<u8>>>,
    here: std::io::Cursor<Vec<u8>>,
    then: Option<Vec<u8>>,
}

impl Parts {
    /// `count` parts, part `n` (from 0) by `fetch`: the first before this returns.
    fn new(count: usize, fetch: impl Fn(usize) -> Res<Vec<u8>> + Send + 'static) -> Res<Parts> {
        let here = std::io::Cursor::new(fetch(0)?);
        // No room in it, so a part is fetched only once the one before has been taken. It ends with the
        // reader, or with the first part that can't be had.
        let (give, next) = std::sync::mpsc::sync_channel(0);
        std::thread::spawn(move || {
            for n in 1..count {
                let part = fetch(n);
                let failed = part.is_err();
                if give.send(part).is_err() || failed {
                    return;
                }
            }
        });
        Ok(Parts {
            left: count - 1,
            next,
            here,
            then: None,
        })
    }
}

impl Read for Parts {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        use std::sync::mpsc::RecvTimeoutError::{Disconnected, Timeout};
        loop {
            let here = self.here.get_ref().len() - self.here.position() as usize;
            let mut most = buf.len();
            if here == 0 && self.then.is_some() {
                self.here = std::io::Cursor::new(self.then.take().unwrap_or_default());
                continue;
            }
            if self.left > 0 && self.then.is_none() {
                if here > KEPT_BACK {
                    most = most.min(here - KEPT_BACK);
                } else {
                    match self.next.recv_timeout(A_WHILE) {
                        Ok(part) => {
                            // The one after is being fetched now, so this one's room goes: only its end is kept.
                            let end = self.here.get_ref()[self.here.position() as usize..].to_vec();
                            self.here = std::io::Cursor::new(end);
                            self.then = Some(part.map_err(std::io::Error::other)?);
                            self.left -= 1;
                            continue;
                        }
                        Err(Timeout) if here == 0 => continue,
                        Err(Timeout) => most = most.min(A_LITTLE),
                        Err(Disconnected) => {
                            return Err(std::io::Error::other("the cache's next part never came"));
                        }
                    }
                }
            }
            return self.here.read(&mut buf[..most]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An entry restored a part at a time: a part that arrives changed is fetched again, and one that
    /// never arrives whole ends the read before any of it is given.
    #[test]
    fn gives_a_cache_entrys_parts_only_once_each_is_what_was_saved() {
        let whole: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        let parts: Vec<PartHash> = whole.chunks(400).map(PartHash::of).collect();
        let hit = |parts| CacheHit {
            id: 9,
            key: "k".into(),
            scope: "s".into(),
            size: 1000,
            exact: true,
            parts,
        };
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr().to_ip().unwrap());
        let bytes = whole.clone();
        std::thread::spawn(move || {
            let mut changed = 0;
            for r in server.incoming_requests() {
                let range = r
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("range"))
                    .map(|h| h.value.to_string())
                    .unwrap();
                let (a, b) = range
                    .strip_prefix("bytes=")
                    .unwrap()
                    .split_once('-')
                    .unwrap();
                let mut part = bytes[a.parse().unwrap()..=b.parse().unwrap()].to_vec();
                // The second part, the first time each entry's is asked for, with two bytes swapped.
                if a == "400" && changed == 0 {
                    changed += 1;
                    part.swap(0, 1);
                }
                r.respond(tiny_http::Response::from_data(part).with_status_code(206))
                    .ok();
            }
        });
        let gw = std::sync::Arc::new(Gateway::new(&base, "s", "501", 12));
        let mut got = Vec::new();
        gw.cache_read(&hit(parts.clone()))
            .unwrap()
            .read_to_end(&mut got)
            .unwrap();
        assert_eq!(got, whole);
        // Kept as something else than what's there: no try can make it whole.
        let mut wrong = parts.clone();
        wrong[1].sha256 = "0".repeat(64);
        let mut got = Vec::new();
        let e = gw
            .cache_read(&hit(wrong))
            .unwrap()
            .read_to_end(&mut got)
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("arrived changed") && e.contains(&parts[1].sha256),
            "{e}"
        );
        assert!(got.len() <= 400 && whole.starts_with(&got));
        let mut wrong = parts;
        wrong[0].size = 399;
        assert!(
            gw.cache_read(&hit(wrong)).is_err(),
            "nothing is given when the first part is wrong"
        );
    }

    #[test]
    fn keeps_a_reader_fed_while_the_next_part_is_slow() {
        let len = KEPT_BACK + 10;
        let mut r = Parts::new(2, move |n| {
            if n == 1 {
                std::thread::sleep(A_WHILE * 3);
            }
            Ok(vec![n as u8; len])
        })
        .unwrap();
        let (mut got, mut longest) = (0, Duration::ZERO);
        let mut buf = vec![0; 1 << 20];
        loop {
            let t = std::time::Instant::now();
            let n = r.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            assert!(
                buf[..n]
                    .iter()
                    .enumerate()
                    .all(|(i, b)| *b == ((got + i) / len) as u8)
            );
            got += n;
            longest = longest.max(t.elapsed());
        }
        assert_eq!(got, 2 * len);
        assert!(longest < A_WHILE * 2, "nothing came for {longest:?}");
    }

    /// githost away for longer than a few tries: a job's log and its end are sent until they're taken,
    /// a report that will be said again isn't, and a refusal ends it at once.
    #[test]
    fn keeps_sending_a_jobs_log_and_its_end_while_githost_is_away() {
        let ask = |away: usize, refusal: u16, what: fn(&Gateway) -> bool| {
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let base = format!("http://{}", server.server_addr().to_ip().unwrap());
            let asked = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let n = asked.clone();
            std::thread::spawn(move || {
                for r in server.incoming_requests() {
                    let status = if n.fetch_add(1, Ordering::Relaxed) < away {
                        refusal
                    } else {
                        200
                    };
                    r.respond(
                        tiny_http::Response::from_string(r#"{"cancel":false}"#)
                            .with_status_code(status),
                    )
                    .ok();
                }
            });
            std::thread::spawn(move || {
                let taken = what(&Gateway::new(&base, "s", "501", 12));
                (taken, asked.load(Ordering::Relaxed))
            })
        };
        fn status(s: &str) -> JobStatus {
            serde_json::from_value(serde_json::json!({
                "status": s, "steps": [],
            }))
            .unwrap()
        }
        let end = ask(5, 503, |gw| gw.job_status(&status("completed")).is_ok());
        let log = ask(5, 503, |gw| gw.log_whole(b"log").is_ok());
        let step = ask(5, 503, |gw| gw.job_status(&status("in_progress")).is_ok());
        let refused = ask(5, 422, |gw| gw.job_status(&status("completed")).is_ok());
        assert_eq!(end.join().unwrap(), (true, 6));
        assert_eq!(log.join().unwrap(), (true, 6));
        assert_eq!(step.join().unwrap(), (false, 4));
        assert_eq!(refused.join().unwrap(), (false, 1));
    }

    /// A part that arrives changed (a 502 with both hashes) is sent again, the same each time, stating its
    /// sha256, and one that never arrives whole fails saying so.
    #[test]
    fn states_the_digest_of_what_it_sends_and_sends_a_changed_part_again() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr().to_ip().unwrap());
        let changed = r#"{"type":"runner-egress","message":"the body arrived changed: 3 bytes hash to aa, sent as bb"}"#;
        let heard = std::thread::spawn(move || {
            let mut heard = Vec::new();
            for n in 0..6 {
                let mut r = server.recv().unwrap();
                let mut body = Vec::new();
                r.as_reader().read_to_end(&mut body).unwrap();
                let digest = r
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("content-digest"))
                    .map(|h| h.value.to_string());
                heard.push((body, digest));
                let (status, answer) = if n == 1 {
                    (200, r#"{"partNumber":1,"etag":"e"}"#)
                } else {
                    (502, changed)
                };
                r.respond(tiny_http::Response::from_string(answer).with_status_code(status))
                    .unwrap();
            }
            heard
        });
        let gw = Gateway::new(&base, "s", "501", 12);
        assert_eq!(gw.artifact_part(7, "u", 1, b"abc").unwrap().etag, "e");
        let e = gw.cache_part(9, "u", 1, b"abc").unwrap_err().to_string();
        assert!(e.contains("hash to aa, sent as bb"), "{e}");
        for (body, digest) in heard.join().unwrap() {
            assert_eq!(body, b"abc");
            // `printf abc | openssl dgst -sha256 -binary | base64`
            assert_eq!(
                digest.as_deref(),
                Some("sha-256=:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=:")
            );
        }
    }
}
