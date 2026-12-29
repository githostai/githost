//! A project's code fetched from another host (`POST /repos/<repo>/fetch`, a job): githost's own `git fetch` of every
//! branch and tag, over git's smart HTTP, from this container, taken in as a push is (`receive`).
//!
//! - Body: `{remote: "http://github.com/owner/name.git", key, packs, maxBytes, seconds, coming, tokens_allow,
//!   tokens_report}`. `remote` is plain HTTP on purpose: EngineDomain intercepts the host on this machine, and its door
//!   sends the call on as HTTPS with a key where the person gave one. No key is ever in this container, nor asked for.
//! - No redirect is followed: a project that moved is said to have moved.
//! - Protocol v2 only: discovery, `ls-refs` for HEAD, `refs/heads/` and `refs/tags/`, then one `fetch` of all of them. What
//!   else a host keeps (GitHub's `refs/pull/`) isn't asked for.
//! - The pack is indexed as it arrives, and nothing is kept until all of it came and was checked: a fetch cut short, stopped
//!   or refused stores nothing, so the next one starts over with nothing to clean up.
//! - How far it is (`Progress`) is read while it runs, by the job's id: git's own count of objects, from the pack's header,
//!   and how many arrived.
//! - Answer: `{stored, objects, bytes, duplicates, cut, lfs, refs: [{ref, oid, kind, peeled, workflows?}], head, listed_at}`:
//!   the refs as the host listed them, and the branch its HEAD names. Never the commits, which `receive` lists: a long
//!   history's would outgrow the report. A fetch that didn't work answers `why`, one of `Why`'s names, `error`, a sentence,
//!   how far it was (`progress`), and githost's own tokens where they refused it (`tokens`, `tokens_more`).

use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gix::progress::{Count, Id, MessageLevel, NestedProgress, Step, StepShared, Unit};
use githost_wire::Pkt;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Cfg, MAX_REF_UPDATES, ReceiveReq, ReceiveRes, Res, TipInfo};

/// Longest silence from the host. GitHub says something every few seconds while it counts and compresses.
const SILENCE: Duration = Duration::from_secs(120);

/// Longest list of refs read: names past MAX_REF_UPDATES are counted, so the refusal can say how many there are.
const MAX_LIST: u64 = 256 << 20;

/// Most bytes of names a project's branches and tags have together: they go in one report, and one row, of the Repo's.
const MAX_NAMES: usize = 1 << 20;

/// How far a fetch is, written by its thread and read by whoever asks (jobs.rs).
#[derive(Default)]
pub(crate) struct Progress {
    /// Objects the pack's header says it holds; 0 until it has come.
    of: AtomicU64,
    /// Objects that have arrived, and then those put together from their deltas: gix counts in these itself.
    arrived: StepShared,
    resolved: StepShared,
    bytes: AtomicU64,
    /// When the host last said anything, as Unix milliseconds; 0: not yet.
    heard_at: AtomicU64,
    /// Somebody asked it to end.
    stop: AtomicBool,
}

impl Progress {
    pub(crate) fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    /// As a running job's answer carries it; none before the host has said anything, or for a job that doesn't tell.
    pub(crate) fn told(&self) -> Option<Value> {
        let heard_at = self.heard_at.load(Ordering::Relaxed);
        let (of, arrived) = (self.of.load(Ordering::Relaxed), self.arrived.load(Ordering::Relaxed) as u64);
        // Once every object is here, what's left is checking them and storing the pack.
        let step = if of == 0 { "asking" } else if arrived < of { "fetching" } else { "checking" };
        (heard_at > 0).then(|| {
            json!({
                "step": step,
                "of": of,
                "arrived": arrived,
                "resolved": self.resolved.load(Ordering::Relaxed),
                "bytes": self.bytes.load(Ordering::Relaxed),
                "heard_at": heard_at,
            })
        })
    }

    fn heard(&self) {
        self.heard_at.store(now_ms(), Ordering::Relaxed);
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// One of gix's counters while it indexes a pack: the two a person is told of are `Progress`'s own, the rest go nowhere.
pub(crate) struct Indexing {
    of: Arc<Progress>,
    id: Id,
    count: StepShared,
}

impl Indexing {
    pub(crate) fn new(of: Arc<Progress>) -> Self {
        Self { of, id: gix::progress::UNKNOWN, count: StepShared::default() }
    }
}

impl Count for Indexing {
    fn set(&self, step: Step) {
        self.count.store(step, Ordering::Relaxed);
    }
    fn step(&self) -> Step {
        self.count.load(Ordering::Relaxed)
    }
    fn inc_by(&self, step: Step) {
        self.count.fetch_add(step, Ordering::Relaxed);
    }
    fn counter(&self) -> StepShared {
        self.count.clone()
    }
}

impl gix::Progress for Indexing {
    fn init(&mut self, _max: Option<Step>, _unit: Option<Unit>) {}
    fn set_name(&mut self, _name: String) {}
    fn name(&self) -> Option<String> {
        None
    }
    fn id(&self) -> Id {
        self.id
    }
    fn message(&self, _level: MessageLevel, _message: String) {}
}

impl NestedProgress for Indexing {
    type SubProgress = Self;
    fn add_child(&mut self, name: impl Into<String>) -> Self {
        self.add_child_with_id(name, gix::progress::UNKNOWN)
    }
    fn add_child_with_id(&mut self, _name: impl Into<String>, id: Id) -> Self {
        use gix_pack::index::write::ProgressId;
        let count = if id == Id::from(ProgressId::IndexObjects) {
            self.of.arrived.clone()
        } else if id == Id::from(ProgressId::ResolveObjects) {
            self.of.resolved.clone()
        } else {
            StepShared::default()
        };
        Self { of: self.of.clone(), id, count }
    }
}

/// Why a fetch didn't work, as its caller tells them apart.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Why {
    /// No such project, or one the host doesn't show to the key it was asked with: it says the same for both.
    NotFound,
    /// The host doesn't take the key it was asked with, or wants one. GitHub answers a stranger so for a private project
    /// and for one that isn't there. Whether there was a key, only the door and the caller know.
    Unauthorized,
    /// The host answers elsewhere for this name.
    Moved,
    /// More bytes than the caller allows, or than the disk here holds.
    TooLarge,
    TooManyRefs(usize),
    TooLong,
    Stopped,
    /// The host's own trouble, or the way there: it may work later.
    Host(String),
    /// Something in it that a push of the same would be refused for.
    Refused(String),
    /// githost's own tokens are in it, as `Refused`: whoever hears has them revoked.
    Tokens(super::leaked::TokensFound),
}

impl Why {
    fn name(&self) -> &'static str {
        match self {
            Why::NotFound => "not-found",
            Why::Unauthorized => "unauthorized",
            Why::Moved => "moved",
            Why::TooLarge => "too-large",
            Why::TooManyRefs(_) => "too-many-refs",
            Why::TooLong => "too-long",
            Why::Stopped => "stopped",
            Why::Host(_) => "host",
            Why::Refused(_) | Why::Tokens(_) => "refused",
        }
    }
}

impl std::fmt::Display for Why {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Why::NotFound => f.write_str("there's no such project, or it's private"),
            Why::Unauthorized => f.write_str("the host refused the key it was asked with, or wants one"),
            Why::Moved => f.write_str("the project has moved to another name"),
            Why::TooLarge => f.write_str("the project is larger than a fetch may bring"),
            Why::TooManyRefs(n) => write!(f, "it has {n} branches and tags, and at most {MAX_REF_UPDATES} can come at once"),
            Why::TooLong => f.write_str("the fetch took longer than it may"),
            Why::Stopped => f.write_str("the fetch was stopped"),
            Why::Host(said) => write!(f, "the host didn't send it: {said}"),
            Why::Refused(what) => f.write_str(what),
            Why::Tokens(t) => write!(f, "{t}"),
        }
    }
}
impl std::error::Error for Why {}

fn host(e: impl std::fmt::Display) -> Why {
    Why::Host(e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchReq {
    remote: String,
    /// Key to store the pack under.
    key: String,
    packs: Vec<String>,
    /// Most bytes of pack taken: counted as they arrive, whatever the host said of its size.
    max_bytes: u64,
    /// Longest it may take, from here to the last byte.
    seconds: u64,
    /// Bytes expected, as nearly as the host's API says: what the disk needs room for.
    #[serde(default)]
    coming: u64,
    #[serde(default, rename = "tokens_allow")]
    tokens_allow: Vec<String>,
    #[serde(default, rename = "tokens_report")]
    tokens_report: bool,
}

/// The job: its answer, or the error of trouble here, which is nobody's refusal.
pub(crate) fn job(cfg: &Cfg, repo: &str, body: &[u8], progress: &Arc<Progress>) -> Res<Value> {
    let r: FetchReq = serde_json::from_slice(body)?;
    if !r.remote.starts_with("http://") || !r.remote.ends_with(".git") {
        return Err("remote must be http://host/path.git (its door sends it on as HTTPS)".into());
    }
    if r.tokens_allow.len() > super::leaked::MAX_TOKENS {
        return Err("tokens_allow: too many".into());
    }
    let started = Instant::now();
    let (key, remote) = (r.key.clone(), r.remote.clone());
    eprintln!("fetch {repo} {key}: start, {remote}, at most {} bytes in {} s", r.max_bytes, r.seconds);
    let res = fetch(cfg, repo, r, progress);
    let bytes = progress.bytes.load(Ordering::Relaxed);
    match res {
        Ok(v) => {
            eprintln!("fetch {repo} {key}: done in {:?}, {bytes} bytes came", started.elapsed());
            Ok(v)
        }
        Err(e) => {
            eprintln!("fetch {repo} {key}: failed in {:?}, {bytes} bytes came: {}", started.elapsed(), super::chain(&*e));
            let why = e.downcast::<Why>()?;
            let mut v = json!({"why": why.name(), "error": why.to_string(), "stored": false, "progress": progress.told()});
            match *why {
                Why::TooManyRefs(n) => v["refs_count"] = n.into(),
                Why::Tokens(t) => {
                    v["tokens"] = serde_json::to_value(&t.found)?;
                    v["tokens_more"] = t.more.into();
                }
                _ => {}
            }
            Ok(v)
        }
    }
}

fn fetch(cfg: &Cfg, repo: &str, r: FetchReq, progress: &Arc<Progress>) -> Res<Value> {
    let limits = Limits { progress: progress.clone(), max_bytes: r.max_bytes, until: Instant::now() + Duration::from_secs(r.seconds) };
    let agent = http();
    discover(&agent, &r.remote, &limits)?;
    let listed_at = now_ms();
    let list = ls_refs(&agent, &r.remote, &limits)?;
    let answer = |res: ReceiveRes| -> Res<Value> {
        let tips: HashMap<&str, &TipInfo> = res.tips.iter().map(|t| (&*t.oid, t)).collect();
        let mut refs = Vec::with_capacity(list.refs.len());
        for (name, oid) in &list.refs {
            let tip = tips.get(&**oid).ok_or("a tip wasn't looked at")?;
            if name.starts_with("refs/heads/") && tip.kind != "commit" {
                return Err(Why::Refused(format!("{name} isn't at a commit")).into());
            }
            let mut r = json!({"ref": name, "oid": oid, "kind": tip.kind, "peeled": tip.peeled});
            if let Some(workflows) = tip.workflows {
                r["workflows"] = workflows.into();
            }
            refs.push(r);
        }
        Ok(json!({
            "stored": res.stored, "objects": res.objects, "bytes": res.bytes, "duplicates": res.duplicates, "cut": res.cut, "lfs": res.lfs,
            "tokens": res.tokens, "refs": refs, "head": list.head, "listed_at": listed_at,
        }))
    };
    // A project nobody has pushed to yet.
    if list.refs.is_empty() {
        return answer(ReceiveRes::default());
    }
    // The default branch's first: only the first tips are looked at for workflows.
    let head = list.refs.iter().find(|(name, _)| Some(name) == list.head.as_ref()).map(|(_, oid)| oid.clone());
    let others: BTreeSet<String> = list.refs.iter().map(|(_, oid)| oid.clone()).filter(|oid| Some(oid) != head.as_ref()).collect();
    let tips: Vec<String> = head.into_iter().chain(others).collect();
    let mut pack = ask_for(&agent, &r.remote, &tips, limits)?;
    let ended = pack.ended.clone();
    let res = super::receive(
        cfg,
        repo,
        ReceiveReq { key: r.key, packs: r.packs, tips, coming: r.coming, tokens_allow: r.tokens_allow, tokens_report: r.tokens_report, progress: Some(progress.clone()), ..Default::default() },
        &mut pack,
    );
    match res {
        Ok(res) => answer(res),
        // What cut the pack short, rather than what the indexer made of a pack cut short.
        Err(e) => Err(match ended.lock().unwrap_or_else(|e| e.into_inner()).take() {
            Some(why) => why.into(),
            None => refused(e),
        }),
    }
}

/// A receive's error, as `Why` where the project itself is the reason; else as it was, trouble here.
fn refused(e: Box<dyn std::error::Error + Send + Sync>) -> Box<dyn std::error::Error + Send + Sync> {
    let e = match e.downcast::<super::leaked::TokensFound>() {
        Ok(t) => return Why::Tokens(*t).into(),
        Err(e) => e,
    };
    if e.is::<super::Missing>() {
        return Why::Refused(e.to_string()).into();
    }
    if matches!(e.downcast_ref(), Some(super::evict::NoRoom::Never { .. })) {
        return Why::TooLarge.into();
    }
    e
}

/// What every read of the host's answers is held to.
struct Limits {
    progress: Arc<Progress>,
    max_bytes: u64,
    until: Instant,
}

impl Limits {
    fn check(&self) -> Result<(), Why> {
        if self.progress.stop.load(Ordering::Relaxed) {
            return Err(Why::Stopped);
        }
        if Instant::now() >= self.until {
            return Err(Why::TooLong);
        }
        Ok(())
    }
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(SILENCE))
        .timeout_per_write(Some(SILENCE))
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .new_agent()
}

/// The answer's body, once its status is one that has any.
fn answered(res: Result<ureq::http::Response<ureq::Body>, ureq::Error>, limits: &Limits) -> Result<impl Read + use<>, Why> {
    let resp = res.map_err(host)?;
    limits.progress.heard();
    limits.check()?;
    match resp.status().as_u16() {
        200 => Ok(resp.into_body().into_reader()),
        401 => Err(Why::Unauthorized),
        404 => Err(Why::NotFound),
        // Among these a 403: a limit, or our door's no.
        300..=399 => Err(Why::Moved),
        status => Err(Why::Host(format!("it answered {status}"))),
    }
}

/// Whether the host has the project and speaks protocol v2 for it.
fn discover(agent: &ureq::Agent, remote: &str, limits: &Limits) -> Result<(), Why> {
    let res = agent
        .get(format!("{remote}/info/refs?service=git-upload-pack"))
        .header("user-agent", "git/githost-fetch")
        .header("git-protocol", "version=2")
        .call();
    let mut lines = Lines::new(answered(res, limits)?.take(MAX_LIST));
    while let Some(line) = lines.next().map_err(host)? {
        if matches!(&line, Line::Data(d) if githost_wire::chomp(d) == b"version 2") {
            return Ok(());
        }
    }
    Err(Why::Host("it doesn't speak git's protocol v2".into()))
}

fn command(agent: &ureq::Agent, remote: &str, body: &[u8], limits: &Limits) -> Result<impl Read + use<>, Why> {
    let res = agent
        .post(format!("{remote}/git-upload-pack"))
        .header("user-agent", "git/githost-fetch")
        .header("git-protocol", "version=2")
        .header("content-type", "application/x-git-upload-pack-request")
        .header("accept", "application/x-git-upload-pack-result")
        .send(body);
    answered(res, limits)
}

#[derive(Debug, Default)]
struct Listed {
    /// (name, id), in the host's order.
    refs: Vec<(String, String)>,
    /// The branch HEAD names, where it names one that's there.
    head: Option<String>,
}

fn ls_refs(agent: &ureq::Agent, remote: &str, limits: &Limits) -> Result<Listed, Why> {
    let mut body = Vec::new();
    for line in ["command=ls-refs\n", "agent=git/githost-fetch\n", "object-format=sha1"] {
        githost_wire::push_pkt(&mut body, line.as_bytes());
    }
    body.extend_from_slice(b"0001");
    for line in ["symrefs\n", "ref-prefix HEAD\n", "ref-prefix refs/heads/\n", "ref-prefix refs/tags/\n"] {
        githost_wire::push_pkt(&mut body, line.as_bytes());
    }
    body.extend_from_slice(githost_wire::FLUSH);
    let mut lines = Lines::new(command(agent, remote, &body, limits)?.take(MAX_LIST));
    let mut listed = Listed::default();
    let (mut count, mut names) = (0, 0);
    loop {
        limits.check()?;
        let line = match lines.next().map_err(host)? {
            Some(Line::Data(d)) => d,
            Some(Line::Flush) => break,
            Some(Line::Other) => continue,
            None => return Err(Why::Host("its list of branches was cut short".into())),
        };
        let line = std::str::from_utf8(githost_wire::chomp(&line)).map_err(|_| Why::Refused("a branch or tag has a name that isn't UTF-8".into()))?;
        if let Some(said) = line.strip_prefix("ERR ") {
            return Err(host(said));
        }
        let mut words = line.split(' ');
        let (oid, name) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
        if name == "HEAD" {
            listed.head = words.find_map(|w| w.strip_prefix("symref-target:")).map(str::to_owned);
            continue;
        }
        // The prefixes are a hint a host may ignore: only what was asked for is taken.
        if !name.starts_with("refs/heads/") && !name.starts_with("refs/tags/") {
            continue;
        }
        if !githost_wire::is_oid(oid) {
            return Err(Why::Host("its list of branches doesn't read as one".into()));
        }
        if !githost_wire::valid_ref_name(name) {
            return Err(Why::Refused(format!("githost doesn't take a branch or tag named {name:?}")));
        }
        count += 1;
        names += name.len();
        if names > MAX_NAMES {
            return Err(Why::Refused("the names of its branches and tags are longer than githost takes in together (1 MiB)".into()));
        }
        if count <= MAX_REF_UPDATES {
            listed.refs.push((name.to_owned(), oid.to_owned()));
        }
    }
    if count > MAX_REF_UPDATES {
        return Err(Why::TooManyRefs(count));
    }
    listed.head = listed.head.filter(|h| listed.refs.iter().any(|(name, _)| name == h));
    Ok(listed)
}

/// Ask for everything `tips` reach, and answer the pack as it arrives.
fn ask_for(agent: &ureq::Agent, remote: &str, tips: &[String], limits: Limits) -> Result<Pack<impl Read + use<>>, Why> {
    let mut body = Vec::new();
    for line in ["command=fetch\n", "agent=git/githost-fetch\n", "object-format=sha1"] {
        githost_wire::push_pkt(&mut body, line.as_bytes());
    }
    body.extend_from_slice(b"0001");
    githost_wire::push_pkt(&mut body, b"ofs-delta\n");
    for tip in tips {
        githost_wire::push_pkt(&mut body, format!("want {tip}\n").as_bytes());
    }
    githost_wire::push_pkt(&mut body, b"done\n");
    body.extend_from_slice(githost_wire::FLUSH);
    let mut lines = Lines::new(command(agent, remote, &body, &limits)?);
    loop {
        match lines.next().map_err(host)? {
            Some(Line::Data(d)) => match githost_wire::chomp(&d) {
                b"packfile" => break,
                d if d.starts_with(b"ERR ") => return Err(host(String::from_utf8_lossy(&d[4..]))),
                _ => {}
            },
            Some(_) => {}
            None => return Err(Why::Host("it sent no pack".into())),
        }
    }
    Ok(Pack { lines, limits, ended: Arc::default(), data: Vec::new(), at: 0, header: Vec::with_capacity(12), done: false })
}

/// One packet of an answer.
enum Line {
    Data(Vec<u8>),
    Flush,
    /// A delimiter, or the answer's end.
    Other,
}

/// An answer's packets, read one at a time.
struct Lines<R> {
    from: std::io::BufReader<R>,
}

impl<R: Read> Lines<R> {
    fn new(from: R) -> Self {
        Self { from: std::io::BufReader::with_capacity(128 << 10, from) }
    }

    /// None at the end of the body; an error for one that ends inside a packet.
    fn next(&mut self) -> std::io::Result<Option<Line>> {
        use std::io::BufRead as _;
        if self.from.fill_buf()?.is_empty() {
            return Ok(None);
        }
        let mut packet = vec![0; 4];
        self.from.read_exact(&mut packet)?;
        if let Err(githost_wire::Error::Incomplete) = githost_wire::decode(&packet) {
            // decode has read the length and wants the rest.
            let len = std::str::from_utf8(&packet).ok().and_then(|h| usize::from_str_radix(h, 16).ok()).unwrap_or(4);
            packet.resize(len, 0);
            self.from.read_exact(&mut packet[4..])?;
        }
        let bad = |e: githost_wire::Error| std::io::Error::new(std::io::ErrorKind::InvalidData, e);
        match githost_wire::decode(&packet).map_err(bad)?.0 {
            Pkt::Data(_) => {}
            Pkt::Flush => return Ok(Some(Line::Flush)),
            Pkt::Delim | Pkt::ResponseEnd => return Ok(Some(Line::Other)),
        }
        packet.drain(..4);
        Ok(Some(Line::Data(packet)))
    }
}

/// The pack inside a fetch's answer: band 1 of its packets. Band 2 is what the host says meanwhile, which counts as being
/// heard from, and band 3 its failure.
struct Pack<R> {
    lines: Lines<R>,
    limits: Limits,
    /// What ended it early: a reader of a pack wraps an error in its own, so it's kept here too.
    ended: Arc<Mutex<Option<Why>>>,
    data: Vec<u8>,
    at: usize,
    /// The pack's first 12 bytes, as far as they've come: they end with its count of objects.
    header: Vec<u8>,
    done: bool,
}

impl<R: Read> Pack<R> {
    /// The next piece of the pack into `data`, or `done`.
    fn more(&mut self) -> Result<(), Why> {
        loop {
            self.limits.check()?;
            let line = self.lines.next().map_err(host)?;
            self.limits.progress.heard();
            let mut data = match line {
                Some(Line::Data(d)) => d,
                Some(Line::Flush) => {
                    self.done = true;
                    return Ok(());
                }
                Some(Line::Other) => continue,
                None => return Err(Why::Host("the connection ended before all of it had come".into())),
            };
            match data.first() {
                Some(1) if data.len() > 1 => {}
                Some(3) => return Err(host(String::from_utf8_lossy(&data[1..]).trim())),
                _ => continue,
            }
            data.drain(..1);
            let progress = &self.limits.progress;
            let came = progress.bytes.fetch_add(data.len() as u64, Ordering::Relaxed) + data.len() as u64;
            if came > self.limits.max_bytes {
                return Err(Why::TooLarge);
            }
            if self.header.len() < 12 {
                self.header.extend(data.iter().take(12 - self.header.len()));
                if let Some(count) = self.header.get(8..12).and_then(|n| n.try_into().ok()) {
                    progress.of.store(u32::from_be_bytes(count).into(), Ordering::Relaxed);
                }
            }
            (self.data, self.at) = (data, 0);
            return Ok(());
        }
    }
}

impl<R: Read> Read for Pack<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.at == self.data.len() && !self.done {
            if let Err(why) = self.more() {
                *self.ended.lock().unwrap_or_else(|e| e.into_inner()) = Some(why.clone());
                return Err(std::io::Error::other(why));
            }
        }
        let n = buf.len().min(self.data.len() - self.at);
        buf[..n].copy_from_slice(&self.data[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ranged::tests::gateway;
    use std::io::Write as _;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    fn git(dir: &Path, args: &[&str]) -> String {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        let o = Command::new("git").current_dir(dir).args(who).args(args).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8(o.stdout).unwrap().trim().to_owned()
    }

    /// What git answers `asked`: nothing where no project is, and git isn't started there, since it could end before
    /// it's asked, and the write would fail.
    fn upload_pack(at: &Path, more: &[&str], asked: &[u8]) -> Vec<u8> {
        if !at.exists() {
            return Vec::new();
        }
        let mut c = Command::new("git").env("GIT_PROTOCOL", "version=2").args(["upload-pack", "--stateless-rpc"]).args(more).arg(at)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        c.stdin.take().unwrap().write_all(asked).unwrap();
        c.wait_with_output().unwrap().stdout
    }

    /// Each request's method and address, and whether it carried a key.
    type Asked = Arc<Mutex<Vec<(String, bool)>>>;

    /// A host of the project at `at`, over smart HTTP: `change` may answer in its place, or change what it answers.
    fn hosts(at: PathBuf, change: impl Fn(&str, Vec<u8>) -> (u16, Vec<u8>) + Send + 'static) -> (String, Asked) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/o/p.git", server.server_addr().to_ip().unwrap());
        let asked = Asked::default();
        let seen = asked.clone();
        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let keyed = req.headers().iter().any(|h| h.field.equiv("authorization"));
                seen.lock().unwrap().push((format!("{} {}", req.method(), req.url()), keyed));
                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).unwrap();
                let (what, out) = if req.url().contains("/info/refs") {
                    ("discover", [&b"001e# service=git-upload-pack\n0000"[..], &upload_pack(&at, &["--advertise-refs"], b"")].concat())
                } else if body.windows(15).any(|w| w == b"command=ls-refs") {
                    ("list", upload_pack(&at, &[], &body))
                } else {
                    ("pack", upload_pack(&at, &[], &body))
                };
                let (status, out) = change(what, out);
                let mut res = tiny_http::Response::from_data(out).with_status_code(status);
                if (300..400).contains(&status) {
                    res.add_header(tiny_http::Header::from_bytes("location", "/elsewhere.git/info/refs?service=git-upload-pack").unwrap());
                }
                req.respond(res).ok();
            }
        });
        (url, asked)
    }

    /// Commits, a branch beside main, an annotated tag, and a ref of a kind that isn't asked for.
    fn project(root: &Path) -> PathBuf {
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "-b", "trunk"]);
        for n in 0..20 {
            std::fs::write(src.join("notes.txt"), (0..200 + n).map(|l| format!("line {l}: {}\n", l * 104_729)).collect::<String>()).unwrap();
            git(&src, &["add", "."]);
            git(&src, &["commit", "-qm", &format!("change {n}")]);
        }
        git(&src, &["branch", "beside", "HEAD~3"]);
        git(&src, &["tag", "-a", "v1", "-m", "v1", "HEAD~1"]);
        git(&src, &["checkout", "-q", "--detach"]);
        git(&src, &["commit", "-q", "--allow-empty", "-m", "somebody's pull request"]);
        git(&src, &["update-ref", "refs/pull/1/head", "HEAD"]);
        git(&src, &["checkout", "-q", "trunk"]);
        src
    }

    struct Tried {
        answer: Value,
        progress: Arc<Progress>,
        /// What the storage holds afterward.
        kept: Vec<String>,
        store: HashMap<String, Vec<u8>>,
    }

    fn try_fetch(root: &Path, remote: &str, more: Value, progress: Arc<Progress>) -> Tried {
        let (store, _, stored) = gateway(HashMap::new());
        let cfg = Cfg { data: root.join(format!("data-{}", crate::unique_id())), ..crate::upload_tests::cfg(&store) };
        let mut req = json!({"remote": remote, "key": "r/new.pack", "packs": [], "maxBytes": 1_000_000, "seconds": 60, "coming": 1000});
        for (k, v) in more.as_object().unwrap() {
            req[k] = v.clone();
        }
        let answer = job(&cfg, "r", req.to_string().as_bytes(), &progress).unwrap();
        let store = stored.lock().unwrap().clone();
        let mut kept: Vec<String> = store.keys().cloned().collect();
        kept.sort();
        Tried { answer, progress, kept, store }
    }

    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("fetch-{name}-{}", crate::unique_id()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn every_branch_and_tag_comes_and_says_how_far_it_is() {
        let root = scratch("whole");
        let src = project(&root);
        let (url, asked) = hosts(src.clone(), |_, out| (200, out));
        let t = try_fetch(&root, &url, json!({}), Arc::default());
        assert_eq!((&t.answer["stored"], &t.answer["error"], &t.answer["why"]), (&json!(true), &Value::Null, &Value::Null), "{}", t.answer);
        let at = |name: &str| git(&src, &["rev-parse", name]);
        let refs = json!([
            {"ref": "refs/heads/beside", "oid": at("beside"), "kind": "commit", "peeled": null, "workflows": false},
            {"ref": "refs/heads/trunk", "oid": at("trunk"), "kind": "commit", "peeled": null, "workflows": false},
            {"ref": "refs/tags/v1", "oid": at("refs/tags/v1"), "kind": "tag", "peeled": at("trunk~1"), "workflows": false},
        ]);
        assert_eq!(t.answer["refs"], refs);
        assert_eq!(t.answer["head"], "refs/heads/trunk");
        assert_eq!(t.kept, ["r/new.idx", "r/new.pack"]);
        // The pack stands alone in a repository of git's own, and doesn't hold the pull request's commit.
        let alone = root.join("alone");
        std::fs::create_dir_all(&alone).unwrap();
        git(&alone, &["init", "-q", "--bare"]);
        std::fs::write(root.join("new.pack"), &t.store["r/new.pack"]).unwrap();
        git(&alone, &["index-pack", "--strict", root.join("new.pack").to_str().unwrap()]);
        std::fs::remove_dir_all(&root).ok();
        // git's own count, reached; and nothing asked for but these, with no key.
        let told = t.progress.told().unwrap();
        assert_eq!((&told["step"], &told["arrived"], &told["resolved"]), (&json!("checking"), &told["of"], &told["of"]), "{told}");
        assert_eq!(told["of"], t.answer["objects"]);
        assert_eq!(told["bytes"].as_u64().unwrap(), t.store["r/new.pack"].len() as u64);
        let ask = |a: &str| (a.to_owned(), false);
        assert_eq!(*asked.lock().unwrap(), [ask("GET /o/p.git/info/refs?service=git-upload-pack"), ask("POST /o/p.git/git-upload-pack"), ask("POST /o/p.git/git-upload-pack")]);
    }

    #[test]
    fn an_empty_project_is_fetched_with_nothing_in_it() {
        let root = scratch("empty");
        git(&root, &["init", "-q", "--bare", "none.git"]);
        let (url, _) = hosts(root.join("none.git"), |_, out| (200, out));
        let t = try_fetch(&root, &url, json!({}), Arc::default());
        assert_eq!((&t.answer["stored"], &t.answer["refs"], &t.answer["head"]), (&json!(false), &json!([]), &Value::Null), "{}", t.answer);
        std::fs::remove_dir_all(&root).ok();
    }

    /// Each way a host can fail to give the project: said as what it is, one request each where the first says no, and nothing kept.
    #[test]
    fn a_fetch_that_doesnt_work_says_why_and_keeps_nothing() {
        let root = scratch("fails");
        let src = project(&root);
        let first = |status: u16| move |_: &str, _: Vec<u8>| (status, Vec::new());
        for (status, why) in [(401, "unauthorized"), (404, "not-found"), (301, "moved"), (302, "moved"), (307, "moved"), (403, "host"), (429, "host"), (500, "host")] {
            let (url, asked) = hosts(src.clone(), first(status));
            let t = try_fetch(&root, &url, json!({}), Arc::default());
            assert_eq!((t.answer["why"].as_str(), t.kept.len()), (Some(why), 0), "{status}: {}", t.answer);
            assert_eq!(asked.lock().unwrap().len(), 1, "{status}: not followed, nor asked again");
        }
        // Cut inside the pack, ended early between packets, or failed in the host's own words.
        let cuts: [fn(Vec<u8>) -> Vec<u8>; 3] = [
            |out| out[..out.len() * 2 / 3].to_vec(),
            |out| out[..out.len() - 4].to_vec(),
            |_| {
                let mut said = githost_wire::pkt(b"packfile\n");
                githost_wire::push_sideband(&mut said, 3, b"upload-pack: not our ref\n", githost_wire::SIDEBAND_64K_MAX);
                said
            },
        ];
        for (n, cut) in cuts.into_iter().enumerate() {
            let (url, _) = hosts(src.clone(), move |what, out| (200, if what == "pack" { cut(out) } else { out }));
            let t = try_fetch(&root, &url, json!({}), Arc::default());
            // All of the pack came, and only the packet that ends the answer didn't: that's a whole project.
            if n == 1 && t.answer["stored"] == true {
                continue;
            }
            assert_eq!((t.answer["why"].as_str(), t.kept.len()), (Some("host"), 0), "cut {n}: {}", t.answer);
        }
        std::fs::remove_dir_all(&root).ok();
    }

    /// githost's own token in the history refuses it, as it does a push, and says whose and where.
    #[test]
    fn a_project_with_a_githost_token_in_it_is_refused() {
        let root = scratch("token");
        let src = project(&root);
        std::fs::write(src.join("env"), format!("ghp_{}.1.101\n", "A".repeat(43))).unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "oops"]);
        let (url, _) = hosts(src, |_, out| (200, out));
        let t = try_fetch(&root, &url, json!({}), Arc::default());
        assert_eq!((t.answer["why"].as_str(), t.kept.len()), (Some("refused"), 0), "{}", t.answer);
        assert_eq!(t.answer["tokens"][0]["path"], "env", "{}", t.answer);
        assert_eq!(t.answer["progress"]["step"], "checking", "{}", t.answer);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_fetch_ends_at_its_limits_and_when_its_told_to() {
        let root = scratch("limits");
        let src = project(&root);
        let (url, asked) = hosts(src, |_, out| (200, out));
        let why = |more: Value, progress: Arc<Progress>| {
            let t = try_fetch(&root, &url, more, progress);
            assert!(t.kept.is_empty(), "{:?}", t.kept);
            t.answer["why"].as_str().map(str::to_owned)
        };
        assert_eq!(why(json!({"maxBytes": 500}), Arc::default()).as_deref(), Some("too-large"));
        assert_eq!(why(json!({"seconds": 0}), Arc::default()).as_deref(), Some("too-long"));
        let before = asked.lock().unwrap().len();
        let stopped = Arc::<Progress>::default();
        stopped.stop();
        assert_eq!(why(json!({}), stopped).as_deref(), Some("stopped"));
        assert_eq!(asked.lock().unwrap().len(), before + 1, "nothing asked for after it");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_list_of_refs_is_taken_only_as_asked_for() {
        let oid = "a".repeat(40);
        let list = |lines: Vec<String>| {
            let mut out = Vec::new();
            for l in lines {
                githost_wire::push_pkt(&mut out, l.as_bytes());
            }
            out.extend_from_slice(b"0000");
            let (url, _) = hosts(PathBuf::from("/nowhere"), move |_, _| (200, out.clone()));
            ls_refs(&http(), &url, &Limits { progress: Arc::default(), max_bytes: 0, until: Instant::now() + Duration::from_secs(60) })
        };
        let got = list(vec![format!("{oid} HEAD symref-target:refs/heads/gone\n"), format!("{oid} refs/heads/a\n"), format!("{oid} refs/pull/1/head\n"), format!("{oid} refs/tags/t peeled:{oid}\n")]).unwrap();
        assert_eq!(got.refs.iter().map(|r| &*r.0).collect::<Vec<_>>(), ["refs/heads/a", "refs/tags/t"]);
        assert_eq!(got.head, None, "a HEAD whose branch isn't there");
        let many = |n: usize| list((0..n).map(|i| format!("{oid} refs/heads/b{i}\n")).collect());
        assert_eq!(many(MAX_REF_UPDATES).unwrap().refs.len(), MAX_REF_UPDATES);
        assert_eq!(many(MAX_REF_UPDATES + 7).unwrap_err(), Why::TooManyRefs(MAX_REF_UPDATES + 7));
        assert!(matches!(list(vec![format!("{oid} refs/heads/a..b\n")]), Err(Why::Refused(_))));
        assert_eq!(list(vec!["ERR no\n".into()]).unwrap_err(), Why::Host("no".into()));
    }
}
