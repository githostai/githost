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
/// Files on their way at once.
const AT_ONCE: usize = 8;
/// What one file is given however little time is left, so that every try gets further.
const LEAST: Duration = Duration::from_secs(20);

const LATE: &str = "there wasn't time to send it";

/// A file to be sent: what it is, and where it may be on this disk.
#[derive(Debug, Clone)]
pub struct File {
    pub is: Pointer,
    pub at: Vec<PathBuf>,
}

/// What became of one that isn't on githost now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Not {
    /// It's here, and didn't get there this time.
    Yet(String),
    /// It's here, and no other try would get it there: it's too large for githost, or nobody lets it be read.
    Ever(String),
    /// Neither has it.
    Anywhere,
    /// It isn't here, and githost didn't say whether it has it.
    Said,
}

/// `files` to the repository at `url`, those githost hasn't got. → by SHA-256, those that still aren't there.
/// `refname`: the branch they're for, which a credential that may write one branch is asked about by.
pub(crate) fn send(
    http: &ureq::Agent,
    url: &str,
    ctx: &Ctx,
    refname: &str,
    files: &[File],
    until: Instant,
) -> BTreeMap<String, Not> {
    let to = To {
        http,
        url,
        ctx,
        refname,
        until,
    };
    let (here, gone): (Vec<&File>, Vec<&File>) = files.iter().partition(|f| !f.at.is_empty());
    let mut not = BTreeMap::new();
    let sent = AtomicBool::new(false);
    for some in here.chunks(BATCH) {
        if sent.load(Ordering::Relaxed) && Instant::now() > until {
            let late = Not::Yet(LATE.into());
            not.extend(some.iter().map(|f| (f.is.oid.clone(), late.clone())));
            continue;
        }
        to.some(some, &sent, &mut not);
    }
    // Asked apart: githost makes room for each it doesn't have, and may have none to make.
    for some in gone.chunks(BATCH) {
        let told = if Instant::now() > until {
            Err(LATE.into())
        } else {
            to.batch(some)
        };
        match told {
            Ok(told) => {
                for (f, told) in some.iter().zip(told) {
                    if !matches!(told, Told::There) {
                        not.insert(f.is.oid.clone(), Not::Anywhere);
                    }
                }
            }
            Err(_) => not.extend(some.iter().map(|f| (f.is.oid.clone(), Not::Said))),
        }
    }
    not
}

struct To<'a> {
    http: &'a ureq::Agent,
    url: &'a str,
    ctx: &'a Ctx<'a>,
    refname: &'a str,
    until: Instant,
}

/// What githost says of one file.
enum Told {
    There,
    /// Where to send it, and where to say it was sent.
    Wanted(Value),
    Never(String),
}

impl To<'_> {
    /// One batch of files that are on this disk. `sent`: whether one has been, as past its time only the first is.
    fn some(&self, files: &[&File], sent: &AtomicBool, not: &mut BTreeMap<String, Not>) {
        let told = match self.batch(files) {
            Ok(told) => told,
            Err(why) => {
                not.extend(
                    files
                        .iter()
                        .map(|f| (f.is.oid.clone(), Not::Yet(why.clone()))),
                );
                return;
            }
        };
        let left = Mutex::new(files.iter().zip(told));
        let said = Mutex::new(not);
        let next = || {
            left.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .next()
        };
        std::thread::scope(|scope| {
            for _ in 0..AT_ONCE.min(files.len()) {
                scope.spawn(|| {
                    while let Some((f, told)) = next() {
                        let late = Instant::now() > self.until;
                        let why = match told {
                            Told::There => continue,
                            Told::Never(why) => Not::Ever(why),
                            Told::Wanted(_) if sent.swap(true, Ordering::Relaxed) && late => {
                                Not::Yet(LATE.into())
                            }
                            // Read whole first: the agent could write over git-lfs's copy.
                            Told::Wanted(to) => match find(f) {
                                Ok(at) => match self.one(&f.is, at, &to) {
                                    Ok(()) => continue,
                                    Err(why) => Not::Yet(why),
                                },
                                Err(not) => not,
                            },
                        };
                        said.lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .insert(f.is.oid.clone(), why);
                    }
                });
            }
        });
    }

    fn batch(&self, files: &[&File]) -> Result<Vec<Told>, String> {
        let objects: Vec<Value> = files.iter().map(|f| named(&f.is)).collect();
        let asked = json!({
            "operation": "upload",
            "transfers": ["basic"],
            "ref": { "name": self.refname },
            "hash_algo": "sha256",
            "objects": objects,
        });
        let said = self.post(&format!("{}/info/lfs/objects/batch", self.url), &asked)?;
        let mut each: BTreeMap<&str, &Value> = said["objects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| Some((o["oid"].as_str()?, o)))
            .collect();
        files
            .iter()
            .map(|f| {
                let o = each
                    .remove(f.is.oid.as_str())
                    .ok_or("githost didn't answer for every file kept in Git LFS")?;
                Ok(if let Some(why) = o["error"]["message"].as_str() {
                    Told::Never(why.into())
                } else if o["actions"]["upload"].is_object() {
                    Told::Wanted(o["actions"].clone())
                } else {
                    Told::There
                })
            })
            .collect()
    }

    /// One file sent, and said to have been.
    fn one(&self, is: &Pointer, at: &Path, actions: &Value) -> Result<(), String> {
        let mut tried = 0;
        loop {
            tried += 1;
            match patiently(self.until, || self.put(is, at, &actions["upload"])) {
                Ok(()) => break,
                // A connection that broke, once more.
                Err(r) if tried < 2 && r.status.is_none_or(|s| s >= 500) => {}
                Err(r) => return Err(r.why),
            }
        }
        match actions["verify"]["href"].as_str() {
            Some(href) => self.post(href, &named(is)).map(|_| ()),
            None => Ok(()),
        }
    }

    fn put(&self, is: &Pointer, at: &Path, to: &Value) -> Result<(), Refused> {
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
            put = put.header("Authorization", basic(self.ctx)?);
        }
        let left = self.until.saturating_duration_since(Instant::now());
        let put = put
            .config()
            .timeout_global(Some(left.max(LEAST)))
            .http_status_as_error(false)
            .build();
        answered(put.send(&file)).map(|_| ())
    }

    fn on_githost(&self, href: &str) -> bool {
        href.strip_prefix(self.ctx.host.trim_end_matches('/'))
            .is_some_and(|rest| rest.starts_with('/'))
    }

    /// Asked of githost itself, and its answer or its own words for why not.
    fn post(&self, at: &str, body: &Value) -> Result<Value, String> {
        if !self.on_githost(at) {
            return Err("githost named an address that isn't its own".into());
        }
        let answer = patiently(self.until, || {
            let mut r = answered(
                self.http
                    .post(at)
                    .config()
                    .http_status_as_error(false)
                    .build()
                    .header("Authorization", basic(self.ctx)?)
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
        });
        match answer {
            Ok(said) => serde_json::from_slice(&said).map_err(|e| format!("{at}: {e}")),
            Err(r) => Err(r.why),
        }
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
/// there is: another try may read it, unless its permissions are what's in the way (githost#985).
fn find(f: &File) -> Result<&Path, Not> {
    let mut not = Not::Anywhere;
    for at in &f.at {
        match is_at(&f.is, at) {
            Ok(true) => return Ok(at),
            Ok(false) => {}
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                if not == Not::Anywhere {
                    not = Not::Ever(format!("it couldn't be read: {e}"));
                }
            }
            Err(e) => not = Not::Yet(format!("it couldn't be read: {e}")),
        }
    }
    Err(not)
}
