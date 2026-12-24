//! The contents of files kept in Git LFS, sent to githost by githost-runner itself as it saves an agent's work
//! (ended.rs, githost#975). A commit holds only a pointer to each, so a save of the commits alone would leave the
//! files on a disk that may go next.
//!
//! git-lfs isn't asked: the agent wrote the clone's settings, and nothing it wrote runs in a save. This speaks
//! git-lfs's own API (<https://github.com/git-lfs/git-lfs/tree/main/docs/api>), with the save's credential. Always as
//! an upload, whose answer says which files githost has already: a stopped agent's token may read nothing.

use crate::ended::{Ctx, Refused, answered, basic, open_itself, patiently};
use crate::lfs::Pointer;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const TYPE: &str = "application/vnd.git-lfs+json";
/// Files asked about at once: git-lfs's own number. An address is good for some minutes, and these are sent in them.
const BATCH: usize = 100;
/// Small files on their way at once.
const AT_ONCE: usize = 8;
/// Past this a file goes alone. One that doesn't finish starts from nothing at the next try, so on a slow connection
/// several side by side might never arrive, where one after another each try gets some there.
const ALONE: u64 = 8 << 20;
/// What one file is given however little time is left, so that every try gets further.
const LEAST: Duration = Duration::from_secs(20);
/// The most a try's first file is given, whatever its size: with the rest of a save, what an agent's end waits for.
const MOST: Duration = Duration::from_secs(9 * 60);
/// How long githost has to answer what's asked of it, beside the files themselves.
const ASKED: Duration = Duration::from_secs(60);
/// A slow connection's bytes in a second, which a try's first file is given time for.
const SLOW: u64 = 1 << 20;

/// A file to be sent: what it is, and where it may be on this disk.
#[derive(Debug, Clone)]
pub struct File {
    pub is: Pointer,
    pub at: Vec<PathBuf>,
    /// Only commits that are on githost already name it. Then it stays gone if an administrator removed it there.
    pub pushed: bool,
}

/// What stopped a file that another try may send. The last of these in this order is what's said of several.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Why {
    /// Its turn didn't come, and the next try goes on with it.
    Turn,
    /// It had all the time a file its size is given, and that was too little.
    Slow,
    Other,
    /// The storage of the repository's owner is used up.
    Storage,
}

/// What became of one that isn't on githost now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Not {
    /// It's here, and didn't get there this time.
    Yet(Why, String),
    /// It's here, and no other try would get it there, such as one that's too large for githost.
    Ever(String),
    /// An administrator removed it from githost, and nothing that isn't there yet names it.
    Removed,
    /// Neither has it.
    Anywhere,
    /// It isn't here, and githost didn't say whether it has it.
    Said,
}

/// The time a try has.
#[derive(Debug, Clone, Copy)]
pub struct Time {
    pub until: Instant,
    /// Whether its first file has as long as its size takes, though that's past `until`.
    pub first_by_size: bool,
}

/// `files` to the repository at `url`, those githost hasn't got, the smallest first. → by SHA-256, those that still
/// aren't there. `refname`: the branch they're for, which a credential that may write one branch is asked about by.
pub(crate) fn send(
    http: &ureq::Agent,
    url: &str,
    ctx: &Ctx,
    refname: &str,
    files: &[File],
    time: Time,
) -> BTreeMap<String, Not> {
    // Each once, as githost answers: two paths may hold the same file.
    let mut each: BTreeMap<&str, File> = BTreeMap::new();
    for f in files {
        each.entry(&f.is.oid)
            .and_modify(|one| {
                one.at.extend(f.at.iter().cloned());
                one.pushed &= f.pushed;
            })
            .or_insert_with(|| f.clone());
    }
    let auth = match basic(ctx) {
        Ok(auth) => auth,
        Err(r) => {
            return each
                .into_keys()
                .map(|oid| (oid.to_string(), Not::Yet(Why::Other, r.why.clone())))
                .collect();
        }
    };
    let to = To {
        http,
        url,
        host: ctx.host.trim_end_matches('/'),
        auth,
        refname,
        time,
        sent: AtomicBool::new(false),
    };
    let (mut here, gone): (Vec<File>, Vec<File>) =
        each.into_values().partition(|f| !f.at.is_empty());
    // One that takes a try of its own comes last, so that it holds up no other.
    here.sort_by_key(|f| f.is.bytes);
    let mut not = BTreeMap::new();
    for some in here.chunks(BATCH) {
        if to.late() {
            not.extend(some.iter().map(|f| (f.is.oid.clone(), no_time())));
        } else {
            to.some(some, &mut not);
        }
    }
    // Asked apart: githost makes room for each it doesn't have, and may have none to make.
    for some in gone.chunks(BATCH) {
        let told = if to.late() { None } else { to.batch(some).ok() };
        for (n, f) in some.iter().enumerate() {
            match told.as_ref().map(|told| &told[n]) {
                Some(Told::There) => {}
                Some(Told::Wanted { removed: true, .. }) if f.pushed => {
                    not.insert(f.is.oid.clone(), Not::Removed);
                }
                Some(_) => {
                    not.insert(f.is.oid.clone(), Not::Anywhere);
                }
                None => {
                    not.insert(f.is.oid.clone(), Not::Said);
                }
            }
        }
    }
    not
}

fn no_time() -> Not {
    Not::Yet(Why::Turn, "there wasn't time to send it".into())
}

struct To<'a> {
    http: &'a ureq::Agent,
    url: &'a str,
    host: &'a str,
    auth: String,
    refname: &'a str,
    time: Time,
    /// Whether this try has sent a file, or begun to.
    sent: AtomicBool,
}

/// What githost says of one file.
enum Told {
    There,
    /// Where to send it, and where to say it was sent. `removed`: an administrator removed it.
    Wanted {
        actions: Value,
        removed: bool,
    },
    Not(Not),
}

impl To<'_> {
    /// Whether there's no time for another file: one is sent in every try.
    fn late(&self) -> bool {
        Instant::now() > self.time.until && self.sent.load(Ordering::Relaxed)
    }

    /// One batch of files that are on this disk.
    fn some(&self, files: &[File], not: &mut BTreeMap<String, Not>) {
        let told = match self.batch(files) {
            Ok(told) => told,
            Err(r) => {
                let why = why_of(&r);
                not.extend(
                    files
                        .iter()
                        .map(|f| (f.is.oid.clone(), Not::Yet(why, r.why.clone()))),
                );
                return;
            }
        };
        let mut small: Vec<_> = files.iter().zip(told).collect();
        // The smallest are first.
        let large = small.split_off(files.partition_point(|f| f.is.bytes <= ALONE));
        self.each(AT_ONCE, small, not);
        self.each(1, large, not);
    }

    /// Each of `files`, sent as githost `told`, `at_once` of them side by side.
    fn each(&self, at_once: usize, files: Vec<(&File, Told)>, not: &mut BTreeMap<String, Not>) {
        let threads = at_once.min(files.len());
        let left = Mutex::new(files.into_iter());
        let said = Mutex::new(not);
        let next = || {
            left.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .next()
        };
        std::thread::scope(|scope| {
            for _ in 0..threads {
                scope.spawn(|| {
                    while let Some((f, told)) = next() {
                        let done = match told {
                            Told::There => Ok(()),
                            Told::Not(not) => Err(not),
                            Told::Wanted { removed: true, .. } if f.pushed => Err(Not::Removed),
                            // Read whole first: the agent could write over git-lfs's copy.
                            Told::Wanted { actions, .. } => {
                                find(f).and_then(|at| self.one(&f.is, at, &actions))
                            }
                        };
                        if let Err(not) = done {
                            said.lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner)
                                .insert(f.is.oid.clone(), not);
                        }
                    }
                });
            }
        });
    }

    /// What githost says of each of `files`, in their order.
    fn batch(&self, files: &[File]) -> Result<Vec<Told>, Refused> {
        let objects: Vec<Value> = files.iter().map(|f| named(&f.is)).collect();
        let asked = json!({
            "operation": "upload",
            "transfers": ["basic"],
            "ref": { "name": self.refname },
            "hash_algo": "sha256",
            "objects": objects,
        });
        let said = self.post(&format!("{}/info/lfs/objects/batch", self.url), &asked)?;
        let each: BTreeMap<&str, &Value> = said["objects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| Some((o["oid"].as_str()?, o)))
            .collect();
        files
            .iter()
            .map(|f| {
                let o = each.get(f.is.oid.as_str()).ok_or_else(|| {
                    Refused::said("githost didn't answer for every file kept in Git LFS".into())
                })?;
                let error = &o["error"];
                Ok(if !error.is_null() {
                    let why = error["message"].as_str().unwrap_or("githost refused it");
                    // As a request's own status: one of githost's troubles may pass.
                    Told::Not(match error["code"].as_u64() {
                        Some(400..=428 | 430..=499) => Not::Ever(why.into()),
                        _ => Not::Yet(Why::Other, why.into()),
                    })
                } else if o["actions"]["upload"].is_object() {
                    Told::Wanted {
                        actions: o["actions"].clone(),
                        removed: o["removed"] == true,
                    }
                } else {
                    Told::There
                })
            })
            .collect()
    }

    /// One file sent, and said to have been.
    fn one(&self, is: &Pointer, at: &Path, actions: &Value) -> Result<(), Not> {
        let first = !self.sent.swap(true, Ordering::Relaxed);
        let left = self.time.until.saturating_duration_since(Instant::now());
        if left.is_zero() && !first {
            return Err(no_time());
        }
        let by_size = LEAST.max(Duration::from_secs(is.bytes / SLOW)).min(MOST);
        let time = if first && self.time.first_by_size {
            left.max(by_size)
        } else {
            left.max(LEAST)
        };
        let until = Instant::now() + time;
        let mut tried = 0;
        loop {
            tried += 1;
            match patiently(until, || self.put(is, at, &actions["upload"], until)) {
                Ok(()) => break,
                Err(r) if Instant::now() >= until => {
                    let why = if time >= by_size {
                        Why::Slow
                    } else {
                        Why::Turn
                    };
                    return Err(Not::Yet(why, r.why));
                }
                // A connection that broke, once more.
                Err(r) if tried < 2 && r.status.is_none_or(|s| s >= 500) => {}
                Err(r) => return Err(Not::Yet(why_of(&r), r.why)),
            }
        }
        let Some(href) = actions["verify"]["href"].as_str() else {
            return Ok(());
        };
        let verified = || self.post(href, &named(is));
        verified()
            .or_else(|r| match r.status {
                // Once more, as the file is there: the next try would send it all again.
                None | Some(500..) => verified(),
                Some(_) => Err(r),
            })
            .map(|_| ())
            .map_err(|r| Not::Yet(why_of(&r), r.why))
    }

    fn put(&self, is: &Pointer, at: &Path, to: &Value, until: Instant) -> Result<(), Refused> {
        let said = |why: String| Refused::said(why);
        let href = to["href"]
            .as_str()
            .ok_or_else(|| said("githost named no address for it".into()))?;
        let file = open_itself(at).map_err(|e| said(e.to_string()))?;
        if file.metadata().map_or(0, |m| m.len()) != is.bytes {
            return Err(said("it changed as it was sent".into()));
        }
        let mut put = self
            .http
            .put(href)
            .header("Content-Type", "application/octet-stream");
        for (k, v) in to["header"].as_object().into_iter().flatten() {
            if let Some(v) = v.as_str()
                && !k.eq_ignore_ascii_case("content-type")
                && !k.eq_ignore_ascii_case("content-length")
            {
                put = put.header(k, v);
            }
        }
        // The credential goes to githost alone: an address in its storage carries its own.
        if self.on_githost(href) {
            put = put.header("Authorization", &self.auth);
        }
        let left = until
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(1));
        let put = put
            .config()
            .timeout_global(Some(left))
            .http_status_as_error(false)
            .build();
        answered(put.send(&file)).map(|_| ())
    }

    fn on_githost(&self, href: &str) -> bool {
        href.strip_prefix(self.host)
            .is_some_and(|rest| rest.starts_with('/'))
    }

    /// Asked of githost itself, and its answer or its own words for why not.
    fn post(&self, at: &str, body: &Value) -> Result<Value, Refused> {
        if !self.on_githost(at) {
            return Err(Refused::said(
                "githost named an address that isn't its own".into(),
            ));
        }
        let said = patiently(self.time.until, || {
            let mut r = answered(
                self.http
                    .post(at)
                    .config()
                    .timeout_global(Some(ASKED))
                    .http_status_as_error(false)
                    .build()
                    .header("Authorization", &self.auth)
                    .header("Accept", TYPE)
                    .header("Content-Type", TYPE)
                    .send(body.to_string().as_str()),
            )?;
            let mut said = Vec::new();
            r.body_mut()
                .as_reader()
                .read_to_end(&mut said)
                .map_err(|e| Refused::said(e.to_string()))?;
            Ok(said)
        })?;
        serde_json::from_slice(&said).map_err(|e| Refused::said(format!("{at}: {e}")))
    }
}

/// Git LFS's refusal for storage has the plan's words (apps/repo over-limit.ts), as a 403.
fn why_of(r: &Refused) -> Why {
    if r.status == Some(403) && r.why.contains("storage") {
        Why::Storage
    } else {
        Why::Other
    }
}

fn named(p: &Pointer) -> Value {
    json!({ "oid": p.oid, "size": p.bytes })
}

/// Whether what's at `at` is the file `p` names, or why it couldn't be read. Its size first: it may be large.
pub(crate) fn is_at(p: &Pointer, at: &Path) -> std::io::Result<bool> {
    // A link isn't followed, and is no file.
    match std::fs::symlink_metadata(at) {
        Ok(m) if m.is_file() && m.len() == p.bytes => Ok(Pointer::of(open_itself(at)?)? == *p),
        Ok(_) => Ok(false),
        Err(e) if is_gone(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Whether `e` says that there's nothing there, rather than that it couldn't be looked at.
pub(crate) fn is_gone(e: &std::io::Error) -> bool {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    matches!(e.kind(), NotFound | NotADirectory)
}

/// Where on this disk the file is, or what it not being there comes to. One that couldn't be read may be the only one
/// there is, so it counts as not sent.
fn find(f: &File) -> Result<&Path, Not> {
    let mut not = Not::Anywhere;
    for at in &f.at {
        match is_at(&f.is, at) {
            Ok(true) => return Ok(at),
            Ok(false) => {}
            Err(e) => not = Not::Yet(Why::Other, format!("it couldn't be read: {e}")),
        }
    }
    Err(not)
}
