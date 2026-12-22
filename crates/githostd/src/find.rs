//! Finding things in an agent's folder, for a person in its machine (program#489): every file's name
//! (`/names`), and a search of what's in the files (`/search`). The machine door (machine_door.rs) lets
//! the caller in and hands over the folder.
//!
//! Agents are at work in the same machine, so everything here gives way to them and ends:
//! - it runs at a lower priority (`give_way`), on `THREADS` threads, holding at most `MAX_HELD` of a file
//!   on each;
//! - a search stops when nobody waits for it: a newer one from the same page takes its place, a closed
//!   connection ends it, and `MAX_TIME` ends one whose reader left without either being seen;
//! - names, lines and time each have a limit, and an answer that met one says so.
//!
//! What a project ignores (.gitignore) is left out unless asked for. git's own folder and the door's
//! half-written saves are never listed. Links aren't followed, so nothing outside the folder is read.
//!
//! Nothing here prints a name, a search or what it found: githostd's stdout counts as published.

use std::io::Write;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use grep_matcher::{LineTerminator, Matcher};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::overrides::{Override, OverrideBuilder};
use ignore::{WalkBuilder, WalkParallel, WalkState};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Threads one walk or search uses: ripgrep on one took three times as long on githost's own tree, and
/// more than two takes a small machine's processor from its agents.
const THREADS: usize = 2;
/// Names answered at once: a list the page can hold and match on each key. Past it the page asks by `q`.
const MAX_NAMES: usize = 50_000;
/// Files and folders a walk looks at.
const MAX_SEEN: usize = 1_000_000;
/// Lines a search answers with, and how many of them from one file.
const MAX_LINES: usize = 2_000;
const MAX_FILE_LINES: usize = 200;
/// Characters of a line that are answered, and how many of them come before its first match.
const MAX_TEXT: usize = 300;
const BEFORE: usize = 60;
/// Matches marked in one line.
const MAX_HITS: usize = 50;
/// A file longer than this isn't searched: it's data, and one would use the time every other file needs.
const MAX_FILE: u64 = 32 << 20;
/// Bytes of a file held at once on a thread. A line longer than it ends that file's search.
const MAX_HELD: usize = 4 << 20;
/// How long a walk or a search goes on.
const MAX_TIME: Duration = Duration::from_secs(20);
/// How often a search with nothing to say checks that its reader is still there.
const STILL_THERE: Duration = Duration::from_secs(1);
/// Searches at once, whichever pages they're for.
const MAX_SEARCHES: usize = 4;
/// How the door names a save it hasn't finished (machine_door.rs `write_file`).
pub(crate) const SAVING: &str = ".githost-door-";

type Refused = (u16, String);

/// A door's searches under way: the page each is for, and the flag that stops it.
#[derive(Default)]
pub(crate) struct Searches(Mutex<Vec<(String, Arc<AtomicBool>)>>);

/// A search's place among them, given back when it ends.
struct Place<'a> {
    all: &'a Searches,
    stop: Arc<AtomicBool>,
}

impl Searches {
    /// A place for a search by `page`, whose search before it stops. None when there are too many.
    fn place(&self, page: &str) -> Option<Place<'_>> {
        let mut all = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !page.is_empty() {
            all.retain(|(p, stop)| {
                if p == page {
                    stop.store(true, Ordering::Relaxed);
                }
                p != page
            });
        }
        if all.len() >= MAX_SEARCHES {
            return None;
        }
        let stop = Arc::new(AtomicBool::new(false));
        all.push((page.to_string(), stop.clone()));
        Some(Place { all: self, stop })
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        let mut all = self.all.0.lock().unwrap_or_else(|e| e.into_inner());
        all.retain(|(_, stop)| !Arc::ptr_eq(stop, &self.stop));
    }
}

/// Let agents' work go before this thread's, and before that of the threads it starts: on Linux each has a
/// priority of its own, taken from the thread that starts it. The lowest ordinary priority: measured on one
/// busy processor, work beside searches made one after another kept 95% of its speed (82% at 10), and a
/// search took 1.7 s at most. Linux's idle class kept 98% but left a search waiting until it was stopped, so
/// a person on a busy machine would get no answer. The door answers each connection on a thread
/// that ends with it, so nothing has to be put back.
fn give_way() {
    #[cfg(target_os = "linux")]
    // SAFETY: setpriority takes plain integers and changes only this thread (0 is the caller).
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
    }
}

/// A walk of `root`: hidden files included, what the project ignores left out unless `ignored`.
fn walk(root: &Path, ignored: bool) -> WalkParallel {
    WalkBuilder::new(root)
        .hidden(false)
        .ignore(!ignored)
        .git_ignore(!ignored)
        .git_exclude(!ignored)
        .git_global(!ignored)
        // Ignore files above the folder are outside it.
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .threads(THREADS)
        .filter_entry(|e| {
            let name = e.file_name();
            name != ".git"
                && !name.to_string_lossy().starts_with(SAVING)
                // The runner's own, at the top.
                && !(e.depth() == 1 && name == crate::ended::RUNNERS_OWN)
        })
        .build_parallel()
}

/// Ask `each` about every file under `root`, by its path there with `/` between folders, until it says
/// false or a limit is met → whether it saw them all.
fn every_file(
    root: &Path,
    ignored: bool,
    stop: &AtomicBool,
    each: &(dyn Fn(&Path, String) -> bool + Sync),
) -> bool {
    let until = Instant::now() + MAX_TIME;
    let (seen, whole) = (AtomicUsize::new(0), AtomicBool::new(true));
    walk(root, ignored).run(|| {
        let (seen, whole) = (&seen, &whole);
        Box::new(move |e| {
            if stop.load(Ordering::Relaxed)
                || Instant::now() > until
                || seen.fetch_add(1, Ordering::Relaxed) > MAX_SEEN
            {
                whole.store(false, Ordering::Relaxed);
                return WalkState::Quit;
            }
            // A folder that can't be read is passed over, as `/ls` does.
            let Ok(e) = e else { return WalkState::Continue };
            if !e.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            let Ok(rel) = e.path().strip_prefix(root) else {
                return WalkState::Continue;
            };
            // A name that isn't UTF-8 couldn't be asked for again.
            let Some(rel) = rel.to_str() else {
                return WalkState::Continue;
            };
            if each(e.path(), rel.replace(std::path::MAIN_SEPARATOR, "/")) {
                WalkState::Continue
            } else {
                WalkState::Quit
            }
        })
    });
    whole.load(Ordering::Relaxed)
}

/// Whether `name` holds `q`'s characters in order, letter case aside, as an editor's file finder takes them.
/// Spaces in `q` are passed over. Which name suits best is the page's to say.
fn holds_in_order(name: &str, q: &str) -> bool {
    let mut left = name.chars().flat_map(char::to_lowercase);
    q.chars()
        .flat_map(char::to_lowercase)
        .filter(|c| !c.is_whitespace())
        .all(|c| left.any(|n| n == c))
}

/// Every file's path under `root`, sorted, those that hold `q`'s letters when it says some:
/// `{files, truncated}`.
fn names(root: &Path, q: &str, ignored: bool, max: usize) -> Value {
    give_way();
    let (found, more) = (Mutex::new(Vec::new()), AtomicBool::new(false));
    let whole = every_file(root, ignored, &AtomicBool::new(false), &|_, rel| {
        if !holds_in_order(&rel, q) {
            return true;
        }
        let mut found = found.lock().unwrap_or_else(|e| e.into_inner());
        if found.len() >= max {
            more.store(true, Ordering::Relaxed);
            return false;
        }
        found.push(rel);
        true
    });
    let mut files = found.into_inner().unwrap_or_else(|e| e.into_inner());
    files.sort_unstable();
    json!({ "files": files, "truncated": !whole || more.load(Ordering::Relaxed) })
}

/// A list of names as it's answered, and what it was asked for by.
struct Listed {
    q: String,
    ignored: bool,
    body: Arc<str>,
    tag: String,
    /// When its walk ended.
    at: Instant,
}

/// A door's lists of names, one walk at a time: a page asks for them by itself, so several left open would
/// otherwise walk the folder together. Holds the last one made.
#[derive(Default)]
pub(crate) struct Names(Mutex<Option<Listed>>);

impl Names {
    /// The list, from a walk that ended since this was asked for (one it waited for), else from its own;
    /// None when its reader left while it waited.
    fn list(
        &self,
        root: &Path,
        q: &str,
        ignored: bool,
        gone: impl Fn() -> bool,
    ) -> Option<(Arc<str>, String)> {
        let asked = Instant::now();
        let mut last = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(l) = last
            .as_ref()
            .filter(|l| l.at >= asked && l.q == q && l.ignored == ignored)
        {
            return Some((l.body.clone(), l.tag.clone()));
        }
        if gone() {
            return None;
        }
        let body: Arc<str> = names(root, q, ignored, MAX_NAMES).to_string().into();
        let tag = format!("\"{}\"", tag_of(body.as_bytes()));
        *last = Some(Listed {
            q: q.to_string(),
            ignored,
            body: body.clone(),
            tag: tag.clone(),
            at: Instant::now(),
        });
        Some((body, tag))
    }

    /// `GET /names`. `known` is the caller's `If-None-Match`: a list that hasn't changed since is a 304 with
    /// no body, so a page can ask again as often as agents make files.
    pub(crate) fn answer(
        &self,
        root: &Path,
        q: &str,
        ignored: bool,
        known: Option<&str>,
        w: &mut TcpStream,
    ) -> std::io::Result<()> {
        let Some((body, tag)) = self.list(root, q, ignored, || left(w)) else {
            return Ok(());
        };
        // A proxy on the way may have marked it weak (`W/`).
        let same = known.is_some_and(|k| {
            k.split(',')
                .any(|k| k.trim().trim_start_matches("W/") == tag)
        });
        if same {
            return w.write_all(format!("HTTP/1.1 304 Not Modified\r\nETag: {tag}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").as_bytes());
        }
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: {tag}\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        w.write_all(head.as_bytes())?;
        w.write_all(body.as_bytes())
    }
}

/// Whether the other end of `s` has closed it.
fn left(s: &TcpStream) -> bool {
    if s.set_nonblocking(true).is_err() {
        return true;
    }
    let gone = matches!(s.peek(&mut [0]), Ok(0));
    s.set_nonblocking(false).is_err() || gone
}

/// What tells one list from another.
pub(crate) fn tag_of(b: &[u8]) -> String {
    hex(&Sha256::digest(b)[..16])
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}

/// What a search looks for, and where.
#[derive(Default)]
pub(crate) struct Asked<'a> {
    pub(crate) q: &'a str,
    /// Letter case counts.
    pub(crate) case: bool,
    /// Whole words only.
    pub(crate) word: bool,
    /// `q` is a regular expression, not plain text.
    pub(crate) regex: bool,
    /// Globs, by commas: only these files, or not those that begin with `!`.
    pub(crate) include: &'a str,
    /// What the project ignores too.
    pub(crate) ignored: bool,
    /// The page asking, by an id it made up: its next search ends this one.
    pub(crate) page: &'a str,
}

impl Asked<'_> {
    fn matcher(&self) -> Result<RegexMatcher, Refused> {
        if self.q.is_empty() {
            return Err((400, "say what to search for".into()));
        }
        RegexMatcherBuilder::new()
            .case_insensitive(!self.case)
            .word(self.word)
            .fixed_strings(!self.regex)
            // `^` and `$` are each line's.
            .multi_line(true)
            // `$` ends a line that ends in \r\n too. The searcher (`in_file`) has to say the same.
            .crlf(true)
            // A small expression can ask for an enormous machine.
            .size_limit(10 << 20)
            .dfa_size_limit(10 << 20)
            .build(self.q)
            .map_err(|e| {
                (
                    400,
                    format!("that isn't a regular expression this can search for: {e}"),
                )
            })
    }

    fn globs(&self, root: &Path) -> Result<Override, Refused> {
        let bad = |e: ignore::Error| (400, format!("files to include: {e}"));
        let mut b = OverrideBuilder::new(root);
        for g in self
            .include
            .split(',')
            .map(str::trim)
            .filter(|g| !g.is_empty())
        {
            b.add(g).map_err(bad)?;
            // A folder's name is everything in it.
            b.add(&format!("{}/**", g.trim_end_matches('/')))
                .map_err(bad)?;
        }
        b.build().map_err(bad)
    }
}

/// `GET /search`: an NDJSON line for each file with a match, as it's found, then one that ends it:
/// - `{path, lines: [{line, text, at, hits: [[start, end]]}], more}`: `hits` are offsets in `text`, and
///   `at` is where `text` starts in the line, all counted as JavaScript counts a string (UTF-16). `more`
///   says that this file has lines beyond its share.
/// - `{done: true, files, lines, stopped}`: `stopped` is the limit that ended it, `"lines"` or `"time"`,
///   or null when every file was searched.
///
/// Err before anything is written is a refusal; the connection failing ends the search.
pub(crate) fn search(
    searches: &Searches,
    root: &Path,
    asked: &Asked<'_>,
    w: &mut TcpStream,
) -> Result<std::io::Result<()>, Refused> {
    let matcher = asked.matcher()?;
    let globs = asked.globs(root)?;
    let place = searches
        .place(asked.page)
        .ok_or((503, "too many searches at once; try again".to_string()))?;
    Ok(answer(root, asked, &matcher, &globs, &place, w))
}

fn answer(
    root: &Path,
    asked: &Asked<'_>,
    matcher: &RegexMatcher,
    globs: &Override,
    place: &Place<'_>,
    w: &mut TcpStream,
) -> std::io::Result<()> {
    give_way();
    // No length: the answer ends as the connection does.
    w.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")?;
    // A reader that takes nothing for this long has gone.
    w.set_write_timeout(Some(MAX_TIME))?;
    // Small, so a slow reader holds the search back and nothing piles up here.
    let (send, found) = mpsc::sync_channel::<Value>(16);
    let lines = AtomicUsize::new(0);
    std::thread::scope(|s| {
        let stop = &place.stop;
        let lines = &lines;
        let looking = s.spawn(move || {
            every_file(root, asked.ignored, stop, &|path, rel| {
                if globs.matched(path, false).is_ignore() {
                    return true;
                }
                let Some(v) = in_file(path, &rel, matcher, lines, stop) else {
                    return true;
                };
                send.send(v).is_ok() && lines.load(Ordering::Relaxed) < MAX_LINES
            })
        });
        let mut files = 0;
        let written = loop {
            let line = match found.recv_timeout(STILL_THERE) {
                Ok(v) => {
                    files += 1;
                    format!("{v}\n")
                }
                // Nothing yet: an empty line, which fails once the reader has gone.
                Err(mpsc::RecvTimeoutError::Timeout) => "\n".to_string(),
                Err(mpsc::RecvTimeoutError::Disconnected) => break Ok(()),
            };
            if let Err(e) = w.write_all(line.as_bytes()) {
                break Err(e);
            }
        };
        // Nobody reads on: the walk stops at its next file, and one waiting to send hears it here.
        if written.is_err() {
            stop.store(true, Ordering::Relaxed);
        }
        drop(found);
        let whole = looking.join().unwrap_or(false);
        written?;
        let lines = lines.load(Ordering::Relaxed).min(MAX_LINES);
        let stopped = if lines >= MAX_LINES {
            Some("lines")
        } else if whole {
            None
        } else {
            Some("time")
        };
        w.write_all(
            format!(
                "{}\n",
                json!({ "done": true, "files": files, "lines": lines, "stopped": stopped })
            )
            .as_bytes(),
        )
    })
}

/// Open a file the walk saw, unless what's there now isn't one: a link or a pipe put in its place since
/// would lead out of the folder, or never answer.
fn open(path: &Path) -> Option<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut o, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let f = o.open(path).ok()?;
    let m = f.metadata().ok()?;
    (m.is_file() && m.len() <= MAX_FILE).then_some(f)
}

/// The lines of the file at `path` that match, as the answer's line for it; None with none.
fn in_file(
    path: &Path,
    rel: &str,
    matcher: &RegexMatcher,
    lines: &AtomicUsize,
    stop: &AtomicBool,
) -> Option<Value> {
    let f = open(path)?;
    let mut found = Lines {
        matcher,
        lines,
        stop,
        found: Vec::new(),
        more: false,
    };
    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(0))
        .line_number(true)
        .line_terminator(LineTerminator::crlf())
        .heap_limit(Some(MAX_HELD))
        .build();
    // A file that stops being readable partway, or has a line too long to hold, gives what came before.
    let _ = searcher.search_file(matcher, &f, &mut found);
    (!found.found.is_empty())
        .then(|| json!({ "path": rel, "lines": found.found, "more": found.more }))
}

/// Takes one file's matching lines.
struct Lines<'a> {
    matcher: &'a RegexMatcher,
    /// How many every file has given.
    lines: &'a AtomicUsize,
    stop: &'a AtomicBool,
    found: Vec<Value>,
    more: bool,
}

impl Sink for Lines<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _: &Searcher, m: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        if self.stop.load(Ordering::Relaxed) {
            return Ok(false);
        }
        if self.found.len() >= MAX_FILE_LINES {
            self.more = true;
            return Ok(false);
        }
        if self.lines.fetch_add(1, Ordering::Relaxed) >= MAX_LINES {
            self.more = true;
            return Ok(false);
        }
        self.found.push(line_of(
            self.matcher,
            m.line_number().unwrap_or(0),
            m.bytes(),
        ));
        Ok(true)
    }
}

/// One matching line: its text, cut around its first match when it's long, and where its matches are.
fn line_of(matcher: &RegexMatcher, line: u64, bytes: &[u8]) -> Value {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    let mut spans = Vec::new();
    let _ = matcher.find_iter(bytes, |m| {
        spans.push((m.start(), m.end()));
        spans.len() < MAX_HITS
    });
    let first = spans.first().map_or(0, |s| s.0);
    // Where the text is cut, on whole characters.
    let from = back(bytes, first, BEFORE);
    let to = on(bytes, from, MAX_TEXT);
    let utf16 = |b: &[u8]| String::from_utf8_lossy(b).encode_utf16().count();
    let hits: Vec<[usize; 2]> = spans
        .iter()
        .filter(|(s, _)| *s < to)
        .map(|(s, e)| {
            let start = utf16(&bytes[from..*s]);
            [start, start + utf16(&bytes[*s..(*e).min(to)])]
        })
        .collect();
    json!({ "line": line, "text": String::from_utf8_lossy(&bytes[from..to]), "at": utf16(&bytes[..from]), "hits": hits })
}

/// Whether a character starts at `i` (or the text ends there).
fn starts(b: &[u8], i: usize) -> bool {
    b.get(i).is_none_or(|c| c & 0xC0 != 0x80)
}

/// `n` characters back from `i`, or the start when that's nearer.
fn back(b: &[u8], mut i: usize, n: usize) -> usize {
    for _ in 0..n {
        while i > 0 {
            i -= 1;
            if starts(b, i) {
                break;
            }
        }
    }
    i
}

/// `n` characters on from `i`, or the end when that's nearer.
fn on(b: &[u8], mut i: usize, n: usize) -> usize {
    for _ in 0..n {
        while i < b.len() {
            i += 1;
            if starts(b, i) {
                break;
            }
        }
    }
    i
}

/// The folder as the walk takes it, every link in its own path resolved.
pub(crate) fn root(folder: &Path) -> Result<PathBuf, Refused> {
    folder
        .canonicalize()
        .map_err(|e| (503, format!("the agent's folder: {e}")))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;

    /// A folder with `files` in it, gone when dropped.
    struct Folder(PathBuf);

    impl Folder {
        fn of(name: &str, files: &[(&str, &str)]) -> Folder {
            let d =
                std::env::temp_dir().join(format!("githostd-find-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            let f = Folder(d.canonicalize().unwrap());
            for (path, text) in files {
                f.put(path, text);
            }
            f
        }
        fn put(&self, path: &str, text: &str) {
            let to = self.0.join(path);
            std::fs::create_dir_all(to.parent().unwrap()).unwrap();
            std::fs::write(to, text).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn listed(f: &Folder, q: &str, ignored: bool) -> Vec<String> {
        let v = names(&f.0, q, ignored, MAX_NAMES);
        assert_eq!(v["truncated"], false);
        v["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    }

    /// Two ends of one connection: the search's, and its reader's.
    fn pair() -> (TcpStream, TcpStream) {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let reader = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        (l.accept().unwrap().0, reader)
    }

    /// A whole search's answer, its files by path, and its last line.
    fn searched(f: &Folder, asked: &Asked<'_>) -> (Vec<Value>, Value) {
        let (mut w, mut r) = pair();
        let read = std::thread::spawn(move || {
            let mut out = String::new();
            r.read_to_string(&mut out).unwrap();
            out
        });
        search(&Searches::default(), &f.0, asked, &mut w)
            .unwrap()
            .unwrap();
        drop(w);
        let out = read.join().unwrap();
        let body = out.split_once("\r\n\r\n").unwrap().1;
        let mut all: Vec<Value> = body
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let last = all.pop().unwrap();
        all.sort_by_key(|v| v["path"].as_str().unwrap().to_string());
        (all, last)
    }

    fn paths(found: &[Value]) -> Vec<&str> {
        found.iter().map(|v| v["path"].as_str().unwrap()).collect()
    }

    #[test]
    fn names_leave_out_what_the_project_ignores_until_asked() {
        let f = Folder::of(
            "names",
            &[
                (".gitignore", "node_modules\n*.log\n"),
                (".github/workflows/ci.yml", ""),
                ("src/machine_door.rs", ""),
                ("a b.md", ""),
                ("run.log", ""),
                ("node_modules/x/index.js", ""),
                (".git/config", ""),
                (".xdg/state/gh/device-id", ""),
                ("src/.githost-door-1-2", ""),
            ],
        );
        assert_eq!(
            listed(&f, "", false),
            [
                ".github/workflows/ci.yml",
                ".gitignore",
                "a b.md",
                "src/machine_door.rs"
            ]
        );
        assert_eq!(
            listed(&f, "", true),
            [
                ".github/workflows/ci.yml",
                ".gitignore",
                "a b.md",
                "node_modules/x/index.js",
                "run.log",
                "src/machine_door.rs"
            ]
        );
    }

    #[test]
    fn names_by_letters_in_order() {
        let f = Folder::of(
            "letters",
            &[
                ("src/machine_door.rs", ""),
                ("src/main.rs", ""),
                ("docs/Über.md", ""),
            ],
        );
        assert_eq!(listed(&f, "MDoor", false), ["src/machine_door.rs"]);
        assert_eq!(listed(&f, "mach door", false), ["src/machine_door.rs"]);
        assert_eq!(listed(&f, "über", false), ["docs/Über.md"]);
        assert_eq!(listed(&f, "niam", false), Vec::<String>::new());
    }

    #[test]
    fn a_list_past_its_limit_says_so_and_one_unchanged_isnt_sent_again() {
        let f = Folder::of("limit", &[("a", ""), ("b", ""), ("c", "")]);
        let v = names(&f.0, "", false, 2);
        assert_eq!(
            (v["files"].as_array().unwrap().len(), &v["truncated"]),
            (2, &json!(true))
        );
        let all = Names::default();
        let text = |known: Option<&str>| {
            let (mut w, mut r) = pair();
            all.answer(&f.0, "", false, known, &mut w).unwrap();
            drop(w);
            let mut out = String::new();
            r.read_to_string(&mut out).unwrap();
            out
        };
        let first = text(None);
        let tag = first
            .lines()
            .find_map(|l| l.strip_prefix("ETag: "))
            .unwrap()
            .to_string();
        assert!(
            first.ends_with(r#"{"files":["a","b","c"],"truncated":false}"#),
            "{first}"
        );
        assert!(text(Some(&tag)).starts_with("HTTP/1.1 304 "));
        assert!(text(Some(&format!("W/{tag}"))).starts_with("HTTP/1.1 304 "));
        f.put("d", "");
        assert!(text(Some(&tag)).starts_with("HTTP/1.1 200 "));
    }

    #[test]
    fn one_walk_answers_everyone_who_waited_for_it_and_none_runs_for_nobody() {
        let f = Folder::of("one-walk", &[("a", "")]);
        let all = Names::default();
        let ended = |l: &Names| l.0.lock().unwrap().as_ref().map(|l| l.at);
        let last = all.0.lock().unwrap();
        std::thread::scope(|s| {
            // Asked while another walk is on (this lock), so whichever goes first answers all three.
            let asking: Vec<_> = (0..3)
                .map(|_| s.spawn(|| all.list(&f.0, "", false, || false).unwrap()))
                .collect();
            std::thread::sleep(Duration::from_millis(200));
            drop(last);
            let got: Vec<_> = asking.into_iter().map(|t| t.join().unwrap()).collect();
            assert!(got.iter().all(|(body, _)| Arc::ptr_eq(body, &got[0].0)));
        });
        // Asked after it: a walk of its own, which sees what's new.
        let before = ended(&all);
        f.put("b", "");
        assert!(
            all.list(&f.0, "", false, || false)
                .unwrap()
                .0
                .contains("\"b\"")
        );
        assert_ne!(ended(&all), before);
        let before = ended(&all);
        assert!(all.list(&f.0, "", false, || true).is_none());
        assert_eq!(ended(&all), before);

        let (w, r) = pair();
        assert!(!left(&w));
        drop(r);
        std::thread::sleep(Duration::from_millis(50));
        assert!(left(&w));
    }

    #[test]
    fn a_search_says_each_match_where_the_page_counts_it() {
        let f = Folder::of(
            "search",
            &[
                ("a.txt", "no\n😀 Door, door\r\nend"),
                ("b/c.rs", "indoors\n"),
                ("bin", "door\0door"),
            ],
        );
        let (found, last) = searched(
            &f,
            &Asked {
                q: "door",
                ..Asked::default()
            },
        );
        assert_eq!(paths(&found), ["a.txt", "b/c.rs"]);
        // The emoji is two of JavaScript's characters.
        assert_eq!(
            found[0]["lines"],
            json!([{ "line": 2, "text": "😀 Door, door", "at": 0, "hits": [[3, 7], [9, 13]] }])
        );
        assert_eq!(
            last,
            json!({ "done": true, "files": 2, "lines": 2, "stopped": null })
        );
        let (found, _) = searched(
            &f,
            &Asked {
                q: "door",
                case: true,
                word: true,
                ..Asked::default()
            },
        );
        assert_eq!(
            found,
            [
                json!({ "path": "a.txt", "lines": [{ "line": 2, "text": "😀 Door, door", "at": 0, "hits": [[9, 13]] }], "more": false })
            ]
        );
    }

    #[test]
    fn plain_text_is_taken_as_it_is_and_an_expression_as_one() {
        let f = Folder::of("regex", &[("a.txt", "a.b\naxb\r\n")]);
        let lines = |asked: &Asked<'_>| {
            searched(&f, asked)
                .0
                .iter()
                .flat_map(|v| v["lines"].as_array().unwrap().clone())
                .map(|l| l["line"].as_u64().unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            lines(&Asked {
                q: "a.b",
                ..Asked::default()
            }),
            [1]
        );
        assert_eq!(
            lines(&Asked {
                q: "^a.b$",
                regex: true,
                ..Asked::default()
            }),
            [1, 2]
        );
        let refused = |q, include| {
            search(
                &Searches::default(),
                &f.0,
                &Asked {
                    q,
                    include,
                    regex: true,
                    ..Asked::default()
                },
                &mut pair().0,
            )
            .unwrap_err()
            .0
        };
        assert_eq!(refused("a(", ""), 400);
        assert_eq!(refused("", ""), 400);
        assert_eq!(refused("a", "{a"), 400);
    }

    #[test]
    fn only_the_files_asked_for_and_never_what_is_ignored() {
        let f = Folder::of(
            "include",
            &[
                (".gitignore", "out\n"),
                ("src/a.ts", "x"),
                ("src/a.test.ts", "x"),
                ("lib/b.ts", "x"),
                ("c.md", "x"),
                ("out/d.ts", "x"),
            ],
        );
        let of = |include, ignored| {
            paths(
                &searched(
                    &f,
                    &Asked {
                        q: "x",
                        include,
                        ignored,
                        ..Asked::default()
                    },
                )
                .0,
            )
            .join(" ")
        };
        assert_eq!(of("", false), "c.md lib/b.ts src/a.test.ts src/a.ts");
        // Naming a kind of file doesn't bring in the ignored ones of that kind.
        assert_eq!(of("*.ts", false), "lib/b.ts src/a.test.ts src/a.ts");
        assert_eq!(of("*.ts", true), "lib/b.ts out/d.ts src/a.test.ts src/a.ts");
        assert_eq!(of("src, !*.test.ts", false), "src/a.ts");
        assert_eq!(of("!lib/", false), "c.md src/a.test.ts src/a.ts");
    }

    #[test]
    fn nothing_outside_the_folder_is_read() {
        let out = Folder::of("outside", &[("secret", "door")]);
        let f = Folder::of("inside", &[("a", "door")]);
        std::os::unix::fs::symlink(out.0.join("secret"), f.0.join("s")).unwrap();
        std::os::unix::fs::symlink(&out.0, f.0.join("o")).unwrap();
        assert_eq!(listed(&f, "", true), ["a"]);
        assert_eq!(
            paths(
                &searched(
                    &f,
                    &Asked {
                        q: "door",
                        ..Asked::default()
                    }
                )
                .0
            ),
            ["a"]
        );
        // Put there after the walk saw a file.
        assert!(open(&f.0.join("s")).is_none());
        let pipe = std::ffi::CString::new(f.0.join("p").to_str().unwrap()).unwrap();
        // SAFETY: a path of this test's own, ended by its nul.
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        assert!(open(&f.0.join("p")).is_none());
    }

    #[test]
    fn a_long_line_is_cut_around_its_first_match() {
        let f = Folder::of(
            "long",
            &[(
                "a",
                &format!("{}é door{}", "é".repeat(500), " door".repeat(400)),
            )],
        );
        let (found, _) = searched(
            &f,
            &Asked {
                q: "door",
                ..Asked::default()
            },
        );
        let l = &found[0]["lines"][0];
        let text: Vec<char> = l["text"].as_str().unwrap().chars().collect();
        assert_eq!(
            (text.len(), l["at"].as_u64().unwrap()),
            (MAX_TEXT, 502 - BEFORE as u64)
        );
        assert_eq!(l["hits"][0], json!([BEFORE, BEFORE + 4]));
        assert_eq!(text[BEFORE..BEFORE + 4].iter().collect::<String>(), "door");
    }

    #[test]
    fn a_search_that_finds_too_much_stops_and_says_so() {
        let f = Folder::of("much", &[]);
        for i in 0..20 {
            f.put(&format!("{i}"), &"x\n".repeat(MAX_FILE_LINES + 1));
        }
        let (found, last) = searched(
            &f,
            &Asked {
                q: "x",
                ..Asked::default()
            },
        );
        assert_eq!(
            (&last["stopped"], &last["lines"]),
            (&json!("lines"), &json!(MAX_LINES))
        );
        assert_eq!(
            found
                .iter()
                .map(|v| v["lines"].as_array().unwrap().len())
                .sum::<usize>(),
            MAX_LINES
        );
        assert!(found.iter().all(|v| v["more"] == true));
    }

    #[test]
    fn a_pages_next_search_ends_the_one_before_and_a_closed_page_ends_its_own() {
        let all = Searches::default();
        let first = all.place("one").unwrap();
        let second = all.place("one").unwrap();
        assert!(first.stop.load(Ordering::Relaxed) && !second.stop.load(Ordering::Relaxed));
        // The one that was stopped gives back nothing of the one that took its place.
        drop(first);
        assert_eq!(all.0.lock().unwrap().len(), 1);
        drop(second);
        // Pages that don't say which they are never end each other's.
        let some: Vec<_> = (0..MAX_SEARCHES).map(|_| all.place("").unwrap()).collect();
        assert!(all.place("").is_none() && !some.iter().any(|p| p.stop.load(Ordering::Relaxed)));
        drop(some);
        assert!(all.0.lock().unwrap().is_empty());

        // More to find than an unread connection holds, so the search is under way when its reader goes.
        let f = Folder::of("stop", &[]);
        for i in 0..400 {
            f.put(
                &format!("{i}"),
                &format!("{}\n", "x".repeat(MAX_TEXT)).repeat(5),
            );
        }
        let (mut w, r) = pair();
        let since = Instant::now();
        std::thread::scope(|s| {
            let searching = s.spawn(|| {
                search(
                    &all,
                    &f.0,
                    &Asked {
                        q: "x",
                        page: "two",
                        ..Asked::default()
                    },
                    &mut w,
                )
                .unwrap()
            });
            let mut r = BufReader::new(r);
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            assert_eq!(line, "HTTP/1.1 200 OK\r\n");
            drop(r);
            assert!(searching.join().unwrap().is_err());
        });
        assert!(
            since.elapsed() < MAX_TIME / 2,
            "ended with its reader, not at its limit"
        );
        assert!(all.0.lock().unwrap().is_empty());
    }

    /// How much of a busy processor searches take from the agents on it, one after another with no pause:
    /// `taskset -c 0 cargo test -p githostd --release --lib -- --ignored --nocapture searches_give_way`.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "a measurement, run by hand on one processor"]
    fn searches_give_way_to_a_busy_machine() {
        let f = Folder::of("busy", &[]);
        for i in 0..4_000 {
            f.put(
                &format!("{}/{i}.rs", i % 50),
                &"fn main() { println!(\"a line of code\"); }\n".repeat(200),
            );
        }
        let count = || {
            let (since, mut n) = (Instant::now(), 0u64);
            while since.elapsed() < Duration::from_secs(5) {
                for i in 0..10_000u64 {
                    n = std::hint::black_box(n + (i & 1) + 1);
                }
            }
            n
        };
        let one = || {
            let since = Instant::now();
            searched(
                &f,
                &Asked {
                    q: "nothing has this",
                    ..Asked::default()
                },
            );
            since.elapsed()
        };
        // The files just written go to the disk now, on the same processor, and would count against searches.
        // SAFETY: sync takes nothing.
        unsafe { libc::sync() };
        // Each on a thread of its own, as the door answers each: a search lowers the priority of the thread it
        // runs on, so one made here would slow what's counted after it as much.
        let idle = std::thread::scope(|s| s.spawn(one).join().unwrap());
        let alone = count();
        let over = AtomicBool::new(false);
        let (beside, busy, searches) = std::thread::scope(|s| {
            let searching = s.spawn(|| {
                let mut all = Vec::new();
                while !over.load(Ordering::Relaxed) {
                    // On a thread of its own, as the door answers each.
                    all.push(s.spawn(one).join().unwrap());
                }
                all
            });
            let n = count();
            over.store(true, Ordering::Relaxed);
            let all = searching.join().unwrap();
            (n, all.iter().max().copied().unwrap(), all.len())
        });
        println!(
            "a search on an idle processor: {idle:?}; on a busy one: {busy:?} at most, of {searches}"
        );
        println!(
            "the work beside them went at {}% of its own speed",
            beside * 100 / alone
        );
    }
}
