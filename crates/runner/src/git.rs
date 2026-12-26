//! Git for the runner, in Rust: fetch a commit over smart HTTP (protocol v0, stateless), index the
//! pack with gix-pack, and check it out into a job's workspace with a usable `.git`.
//!
//! Why not gix's own clone: its HTTP transport pulls in curl or reqwest; the runner already
//! speaks HTTP with ureq (as the engine does), and a stateless v0 fetch of known commits is a
//! handful of pkt-lines. Objects are then plain gix: pack indexing, the object database, trees.

use crate::pulse::Pulse;
use gix::ObjectId;
use gix::objs::FindExt;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Where jobs check out from: a repository, and the credential that reads it.
pub struct Objects {
    full: std::sync::Mutex<Option<std::sync::Arc<Store>>>,
    base: String,
    token: String,
    dir: PathBuf,
}

impl Objects {
    pub fn new(base: String, token: String, dir: PathBuf) -> Objects {
        Objects {
            full: std::sync::Mutex::new(None),
            base,
            token,
            dir,
        }
    }

    /// The commit with `depth` of its history (0: all of it), into `dir`, by `deadline`.
    pub fn at_depth(
        &self,
        sha: &ObjectId,
        depth: u32,
        dir: &Path,
        deadline: Instant,
        pulse: &Pulse,
        say: &mut dyn FnMut(&str),
    ) -> Res<Store> {
        patiently(deadline, say, || {
            fetch(&self.base, &self.token, sha, depth, dir, deadline, pulse)
        })
    }

    /// The commit's whole tree, one deep: fetched by the first step that asks, kept for the next.
    pub fn full(
        &self,
        sha: &ObjectId,
        deadline: Instant,
        pulse: &Pulse,
        say: &mut dyn FnMut(&str),
    ) -> Res<std::sync::Arc<Store>> {
        let mut g = self.full.lock().unwrap();
        if let Some(s) = g.as_ref() {
            return Ok(s.clone());
        }
        let dir = self.dir.join("full");
        std::fs::remove_dir_all(&dir).ok();
        let s = std::sync::Arc::new(patiently(deadline, say, || {
            fetch(&self.base, &self.token, sha, 1, &dir, deadline, pulse)
        })?);
        *g = Some(s.clone());
        Ok(s)
    }
}

pub struct Store {
    pub dir: PathBuf,
    /// The handle caches per thread state; a mutex makes the store shareable.
    db: std::sync::Mutex<gix::odb::Handle>,
    /// Commits the fetch cut history at (their parents are absent).
    pub shallow: Vec<ObjectId>,
}

fn pkt(s: &str) -> Vec<u8> {
    githost_wire::pkt(s.as_bytes())
}

/// Read one pkt-line: `None` for a flush (or delim/response-end), `Some(data)` otherwise.
fn read_pkt(r: &mut dyn Read) -> Res<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let n = usize::from_str_radix(std::str::from_utf8(&len)?, 16)?;
    if n < 4 {
        return Ok(None);
    }
    let mut data = vec![0u8; n - 4];
    r.read_exact(&mut data)?;
    Ok(Some(data))
}

/// Why a fetch failed, where the same fetch may do better a little later.
#[derive(Debug)]
enum Passing {
    /// githost's git server had no turn for it. Its own words are the server's.
    Busy(String),
    /// Its answer ended before it was whole: githost said so ("the pack was cut short"), or the
    /// connection ended.
    Cut(String),
}

impl Passing {
    /// How often a fetch is made while it fails this way.
    ///
    /// Busy: each try waits up to two minutes in the server's own line (flight.rs, `WAIT_CAP`), so this
    /// is about ten minutes: many jobs that start at once, each fetching the whole history, are through
    /// by then. Cut: fewer, since what's fetched again may be a gigabyte.
    fn tries(&self) -> u32 {
        match self {
            Passing::Busy(_) => 5,
            Passing::Cut(_) => 3,
        }
    }

    /// How long until the next try, `spread` being up to 1: jobs that failed together don't all come
    /// back together. Wider after a cut, where each of them is a whole download.
    fn pause(&self, spread: f64) -> Duration {
        let (least, more) = match self {
            Passing::Busy(_) => (5.0, 10.0),
            Passing::Cut(_) => (10.0, 80.0),
        };
        Duration::from_secs_f64(least + more * spread)
    }
}

impl std::fmt::Display for Passing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (Passing::Busy(said) | Passing::Cut(said)) = self;
        f.write_str(said)
    }
}

impl std::error::Error for Passing {}

/// `fetch`, made again while it fails in a way that may pass ([`Passing`]), and never past `deadline`.
/// Twelve of a run's twenty jobs once failed in their first two minutes, with a refusal that said to
/// try again (githost/githost#1033), and a pack cut short says to fetch again (#1116). Any other
/// failure is the fetch's answer.
fn patiently<T>(
    deadline: Instant,
    say: &mut dyn FnMut(&str),
    fetch: impl FnMut() -> Res<T>,
) -> Res<T> {
    patiently_by(deadline, say, &mut std::thread::sleep, fetch)
}

/// [`patiently`], waiting by `sleep`.
fn patiently_by<T>(
    deadline: Instant,
    say: &mut dyn FnMut(&str),
    sleep: &mut dyn FnMut(Duration),
    mut fetch: impl FnMut() -> Res<T>,
) -> Res<T> {
    let started = Instant::now();
    for next in 2.. {
        let error = match fetch() {
            Err(e) => e,
            fetched => return fetched,
        };
        let Some(passing) = error.downcast_ref::<Passing>() else {
            return Err(error);
        };
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos());
        let pause = passing.pause(f64::from(nanos) / 1e9);
        let tries = passing.tries();
        if next > tries || Instant::now() + pause >= deadline {
            return Err(format!(
                "{passing} (tried {} in {} s)",
                match next - 1 {
                    1 => "once".to_owned(),
                    n => format!("{n} times"),
                },
                started.elapsed().as_secs()
            )
            .into());
        }
        let why = match passing {
            Passing::Busy(_) => "githost's git server is busy".to_owned(),
            Passing::Cut(said) => format!("The download ended partway ({said})"),
        };
        say(&format!(
            "{why}. Trying again in {} seconds (try {next} of {tries})",
            pause.as_secs()
        ));
        sleep(pause);
    }
    unreachable!("the last try returns")
}

/// The next pkt-line of githost's answer. One that can't be read because the answer ended is a cut.
fn answered(r: &mut dyn Read) -> Res<Option<Vec<u8>>> {
    read_pkt(r).map_err(|e| {
        if e.is::<std::io::Error>() {
            Passing::Cut(format!("githost's answer ended early: {e}")).into()
        } else {
            e
        }
    })
}

/// What githost says of an answer it couldn't finish (apps/git/src/protocol.ts, `cutShort`).
const FETCH_AGAIN: &str = "; fetch again";

/// Fetch commit `want` (and history `depth` deep; 0 = all of it) from `base` (githost's git front,
/// `<origin>/<owner>/<name>`) with the job's GITHUB_TOKEN, into `dir`.
/// How long the fetch's connection may take to open: githost answers at once or not at all.
const CONNECT: Duration = Duration::from_secs(30);

/// A fetch that's over by `deadline` (its step's, or its job's `timeout-minutes`), answered or not:
/// one whose answer stops coming would otherwise hold its step past any timeout, since it runs in
/// the runner, not in a process the step's deadline can stop (githost/mq-proof, 17 Dec: two
/// checkouts waited on a pack that never came, past their job's 10 minutes). Each read that brings
/// bytes beats `pulse`, so a pack that's still coming is the runner's work moving, and one that stopped
/// is silence the job's reports see (job.rs, STUCK) long before a 6-hour timeout.
pub fn fetch(
    base: &str,
    token: &str,
    want: &ObjectId,
    depth: u32,
    dir: &Path,
    deadline: Instant,
    pulse: &Pulse,
) -> Res<Store> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(format!(
            "fetching {want} from githost: no time left before the step's timeout"
        )
        .into());
    }
    let pack_dir = dir.join("pack");
    std::fs::create_dir_all(&pack_dir)?;
    let mut body = Vec::new();
    body.extend(pkt(&format!(
        "want {want} side-band-64k ofs-delta shallow no-progress agent=githost-job-runner\n"
    )));
    if depth > 0 {
        body.extend(pkt(&format!("deepen {depth}\n")));
    }
    body.extend_from_slice(b"0000");
    body.extend(pkt("done\n"));
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(left))
        .timeout_connect(Some(CONNECT.min(left)))
        .build()
        .into();
    let resp = agent
        .post(format!("{base}/git-upload-pack"))
        .header("authorization", &format!("Bearer {token}"))
        .header("content-type", "application/x-git-upload-pack-request")
        .send(&body[..])
        .map_err(|e| format!("fetching {want} from githost: {e}"))?;
    let mut r = BufReader::with_capacity(1 << 16, pulse.reading(resp.into_body().into_reader()));
    let mut shallow = Vec::new();
    // Protocol lines: shallow list (then a flush), then NAK.
    loop {
        match answered(&mut r)? {
            None => continue,
            Some(d) => {
                let line = String::from_utf8_lossy(&d).trim_end().to_string();
                if let Some(id) = line.strip_prefix("shallow ") {
                    shallow.push(ObjectId::from_hex(id.as_bytes())?);
                } else if line.starts_with("unshallow ") {
                } else if line == "NAK" || line.starts_with("ACK ") {
                    break;
                } else if let Some(e) = line
                    .strip_prefix("ERR ")
                    .filter(|e| e.starts_with(githost_wire::BUSY))
                {
                    return Err(Passing::Busy(e.to_owned()).into());
                } else if let Some(e) = line
                    .strip_prefix("ERR ")
                    .filter(|e| e.ends_with(FETCH_AGAIN))
                {
                    return Err(Passing::Cut(e.to_owned()).into());
                } else if let Some(e) = line.strip_prefix("ERR ") {
                    return Err(format!("the gateway refused the fetch: {e}").into());
                } else {
                    return Err(format!("unexpected line from upload-pack: {line:?}").into());
                }
            }
        }
    }
    // The pack, in side-band.
    let tmp = dir.join(format!("incoming-{}.pack", std::process::id()));
    {
        let mut f = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp)?);
        loop {
            match answered(&mut r)? {
                None => break,
                Some(d) if d.is_empty() => continue,
                Some(d) => match d[0] {
                    1 => f.write_all(&d[1..])?,
                    2 => {}
                    3 => {
                        let said = String::from_utf8_lossy(&d[1..]).trim().to_owned();
                        return Err(if said.ends_with(FETCH_AGAIN) {
                            Passing::Cut(said).into()
                        } else {
                            format!("the gateway failed the fetch: {said}").into()
                        });
                    }
                    b => return Err(format!("unexpected side-band {b}").into()),
                },
            }
        }
        f.flush()?;
    }
    let indexed = (|| -> Res<()> {
        gix_pack::Bundle::write_to_directory(
            &mut BufReader::with_capacity(1 << 20, std::fs::File::open(&tmp)?),
            Some(&pack_dir),
            &mut gix::progress::Discard,
            &AtomicBool::new(false),
            None::<gix::objs::find::Never>,
            gix::hash::Kind::Sha1,
            gix_pack::bundle::write::Options::default(),
        )?;
        Ok(())
    })();
    std::fs::remove_file(&tmp).ok();
    indexed?;
    for e in std::fs::read_dir(&pack_dir)? {
        let p = e?.path();
        if p.extension().is_some_and(|x| x == "keep") {
            std::fs::remove_file(p).ok();
        }
    }
    Store::open(dir, shallow)
}

impl Store {
    pub fn open(dir: &Path, shallow: Vec<ObjectId>) -> Res<Store> {
        let mut db = gix::odb::at(dir, gix::hash::Kind::Sha1)?;
        db.prevent_pack_unload();
        Ok(Store {
            dir: dir.to_path_buf(),
            db: std::sync::Mutex::new(db),
            shallow,
        })
    }

    pub fn commit_tree(&self, commit: &ObjectId) -> Res<ObjectId> {
        let mut buf = Vec::new();
        Ok(self
            .db
            .lock()
            .unwrap()
            .find_commit(commit, &mut buf)?
            .tree())
    }

    fn entries(&self, tree: &ObjectId) -> Res<Vec<(String, gix::objs::tree::EntryMode, ObjectId)>> {
        let mut buf = Vec::new();
        let t = self.db.lock().unwrap().find_tree(tree, &mut buf)?;
        Ok(t.entries
            .iter()
            .map(|e| (e.filename.to_string(), e.mode, e.oid.to_owned()))
            .collect())
    }

    pub fn blob(&self, id: &ObjectId) -> Res<Vec<u8>> {
        let mut buf = Vec::new();
        Ok(self
            .db
            .lock()
            .unwrap()
            .find_blob(id, &mut buf)?
            .data
            .to_vec())
    }

    /// Write `commit`'s tree into `dest` and make `dest/.git` a repository at it: objects
    /// (hard-linked), HEAD (on `branch` when given, else detached), the shallow list, an index.
    pub fn checkout(
        &self,
        commit: &ObjectId,
        dest: &Path,
        branch: Option<&str>,
        pulse: &Pulse,
    ) -> Res<usize> {
        std::fs::create_dir_all(dest)?;
        let tree = self.commit_tree(commit)?;
        let mut files = 0;
        self.write_tree(&tree, dest, &mut files, pulse)?;
        let git = dest.join(".git");
        let packs = git.join("objects/pack");
        std::fs::create_dir_all(&packs)?;
        std::fs::create_dir_all(git.join("refs/heads"))?;
        std::fs::create_dir_all(git.join("refs/tags"))?;
        for e in std::fs::read_dir(self.dir.join("pack"))? {
            let p = e?.path();
            let to = packs.join(p.file_name().unwrap_or_default());
            if std::fs::hard_link(&p, &to).is_err() {
                std::fs::copy(&p, &to)?;
            }
        }
        match branch {
            Some(b) => {
                let r = git.join("refs/heads").join(b);
                std::fs::create_dir_all(r.parent().unwrap_or(&git))?;
                std::fs::write(r, format!("{commit}\n"))?;
                std::fs::write(git.join("HEAD"), format!("ref: refs/heads/{b}\n"))?;
            }
            None => std::fs::write(git.join("HEAD"), format!("{commit}\n"))?,
        }
        if !self.shallow.is_empty() {
            let list: String = self.shallow.iter().map(|s| format!("{s}\n")).collect();
            std::fs::write(git.join("shallow"), list)?;
        }
        std::fs::write(
            git.join("config"),
            "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
        )?;
        let state =
            gix::index::State::from_tree(&tree, &*self.db.lock().unwrap(), Default::default())?;
        let mut index = gix::index::File::from_state(state, git.join("index"));
        index.write(Default::default(), Default::default())?;
        Ok(files)
    }

    fn write_tree(&self, tree: &ObjectId, dir: &Path, files: &mut usize, pulse: &Pulse) -> Res<()> {
        std::fs::create_dir_all(dir)?;
        for (name, mode, id) in self.entries(tree)? {
            pulse.beat();
            if name == ".git"
                || name == "."
                || name == ".."
                || name.contains('/')
                || name.contains('\0')
            {
                continue;
            }
            let path = dir.join(&name);
            if mode.is_tree() {
                self.write_tree(&id, &path, files, pulse)?;
            } else if mode.is_link() {
                let target = String::from_utf8_lossy(&self.blob(&id)?).to_string();
                std::os::unix::fs::symlink(target, &path)?;
                *files += 1;
            } else if mode.is_commit() {
                std::fs::create_dir_all(&path)?;
            } else {
                std::fs::write(&path, self.blob(&id)?)?;
                if mode.is_executable() {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
                }
                *files += 1;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `fetch` says of each answer, given in turn by a server that then hangs up.
    fn fetched(name: &str, answers: &[&[u8]]) -> Vec<Box<dyn std::error::Error + Send + Sync>> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let dir =
            std::env::temp_dir().join(format!("githost-job-runner-{name}-{}", std::process::id()));
        let want = ObjectId::from_hex(b"29e042b336126709a09e3bef42f19126aa5e10d4").unwrap();
        let errors = answers
            .iter()
            .map(|answer| {
                std::thread::scope(|s| {
                    s.spawn(|| {
                        let (mut c, _) = listener.accept().unwrap();
                        let mut buf = [0u8; 4096];
                        // Its headers and its body, which may come apart.
                        let mut asked = Vec::new();
                        while !asked.ends_with(b"done\n") {
                            let n = c.read(&mut buf).unwrap();
                            asked.extend_from_slice(&buf[..n]);
                        }
                        c.write_all(b"HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n")
                            .unwrap();
                        c.write_all(answer).unwrap();
                    });
                    let deadline = Instant::now() + Duration::from_secs(20);
                    fetch(&base, "t", &want, 0, &dir, deadline, &Pulse::default())
                        .err()
                        .expect("an answer that isn't whole fails")
                })
            })
            .collect();
        let _ = std::fs::remove_dir_all(&dir);
        errors
    }

    /// A pack that ends partway may come whole the next time, whether githost says it was cut or its
    /// connection just ends. What githost refuses for another reason isn't asked again.
    #[test]
    fn only_an_answer_cut_short_is_a_cut() {
        let cut = "githost: the pack was cut short (the connection closed); fetch again\n";
        let answer = |lines: &[&[u8]]| -> Vec<u8> {
            lines.iter().flat_map(|l| githost_wire::pkt(l)).collect()
        };
        let band = |n: u8, said: &str| [&[n], said.as_bytes()].concat();
        let said = answer(&[b"NAK\n", b"\x01PACK", &band(3, cut)]);
        let early = answer(&[format!("ERR {cut}").as_bytes()]);
        let ended = answer(&[b"NAK\n", b"\x01PACK"]);
        let refused = answer(&[b"NAK\n", &band(3, "no such commit\n")]);
        let errors = fetched("cut", &[&said, &early, &ended, &refused]);
        let is_cut: Vec<bool> = errors
            .iter()
            .map(|e| matches!(e.downcast_ref(), Some(Passing::Cut(_))))
            .collect();
        assert_eq!(is_cut, [true, true, true, false], "{errors:?}");
    }

    /// A cut fetch is made three times in all, each a while after the last, and says so. Another
    /// failure ends it at once, and so does a deadline that the next try couldn't meet.
    #[test]
    fn a_cut_fetch_is_made_again() {
        let run = |left: u64, fails: usize, cut: bool| {
            let (mut said, mut slept, mut made) = (Vec::new(), Vec::new(), 0);
            let got = patiently_by(
                Instant::now() + Duration::from_secs(left),
                &mut |s| said.push(s.to_owned()),
                &mut |d| slept.push(d),
                || {
                    made += 1;
                    match made > fails {
                        true => Ok(()),
                        false if cut => Err(Passing::Cut("cut short".into()).into()),
                        false => Err("refused".into()),
                    }
                },
            );
            (got.map_err(|e| e.to_string()), made, said, slept)
        };
        let (got, made, said, slept) = run(3600, 1, true);
        assert_eq!((got, made), (Ok(()), 2));
        assert!(said[0].starts_with("The download ended partway (cut short). Trying again in "));
        assert!(said[0].ends_with("(try 2 of 3)"), "{said:?}");
        assert!((10..=90).contains(&slept[0].as_secs()), "{slept:?}");

        let (got, made, ..) = run(3600, 9, true);
        assert_eq!(
            (got, made),
            (Err("cut short (tried 3 times in 0 s)".into()), 3)
        );
        let (got, made, ..) = run(5, 9, true);
        assert_eq!(
            (got, made),
            (Err("cut short (tried once in 0 s)".into()), 1)
        );
        let (got, made, ..) = run(3600, 9, false);
        assert_eq!((got, made), (Err("refused".into()), 1));
    }

    /// githost answers the fetch's headers and then nothing more, as a pack whose stream stopped
    /// does: the fetch fails at its deadline rather than holding its step for good.
    #[test]
    fn a_fetch_whose_answer_stops_ends_at_its_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-result\r\ntransfer-encoding: chunked\r\n\r\n");
                std::thread::sleep(Duration::from_secs(30));
            }
        });
        let dir =
            std::env::temp_dir().join(format!("githost-job-runner-fetch-{}", std::process::id()));
        let want = ObjectId::from_hex(b"29e042b336126709a09e3bef42f19126aa5e10d4").unwrap();
        let t = Instant::now();
        let r = fetch(
            &format!("http://{addr}"),
            "t",
            &want,
            1,
            &dir,
            t + Duration::from_secs(2),
            &Pulse::default(),
        );
        assert!(r.is_err(), "a stalled fetch fails");
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "at its deadline: {:?}",
            t.elapsed()
        );
        let past = fetch(
            &format!("http://{addr}"),
            "t",
            &want,
            1,
            &dir,
            Instant::now(),
            &Pulse::default(),
        );
        assert!(
            past.err()
                .is_some_and(|e| e.to_string().contains("no time left"))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
