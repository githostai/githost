//! An agent's work as it happens, for a page that follows it (program#489): `GET /follow` on the machine door, one
//! socket a page. Text frames of JSON to the page, each with `seq`, which counts up on one connection, and `at`,
//! when it happened, in ms. For something still running that's now, and it began at `began`:
//! - `{"step": id, "whole", "kind", …}`: something the agent did. One that takes time comes as `whole: false` when
//!   it begins and again, by the same id, once it's over. By `kind`: `told`, what somebody wrote to it, and `said`,
//!   its own words, with `text`, and in `pictures` those it looked at since it last said something, each as the
//!   conversation names it (pictures.rs), with the `session` githost keeps them by; `command`, with `command` and `why`; `edit`, with `path`; `read`, with `path`, and the
//!   line it starts `from` and how many `lines` where it asked for some; `tool`, with `name` and
//!   `input`, and each of these has `began`, by this machine's clock. Over, they have `result` and `failed`. `past`
//!   marks what happened before the page came: what it last said, the last thing that was over, and what has begun since.
//! - `{"changed": path, "diff", "gone", "during", "by", "saved"}`: a file in one of its clones holds something else,
//!   whatever wrote it: the lines since the last time this was said, as a unified diff's hunks, null where that isn't
//!   text or isn't known. `during` has the ids of the steps that were running as it was written, which may be none.
//!   `by` is there only with good reason to say whose it is (`Told::by`), and `saved` when it came through a page.
//!   `{"changed_many": n, "during"}` when a great many did at once, as a checkout's.
//! - `{"now": {…, "running"}}`: what's going on, as its session's plugin says in `NOW`, with `running` as the ids of
//!   the steps that are, and any `path` as the steps have it. The rest is passed on as the plugin wrote it
//!   (docs/using/claude-code-plugin.md): `turn_since`, `waiting_since`, `thinking_since`, each absent when it isn't so.
//!   `asking` is githostd's own: the question Claude Code has open, `{"for", "since"}`, `for` in its own words for the
//!   kind. A command it asks about is among `running` meanwhile, though it waits.
//! - `{"writing": id, "more": text}`: what it has written since the last one, of the command or the edit it's
//!   writing, or all of it with `again`. `now` says its tool, and its file once that's known.
//! - `{"folder": path}`: the agent's folder on the machine, first and whenever it's another, so a page can show
//!   a command's paths as somebody's tree has them. Paths elsewhere are relative to it.
//! - `{"away": why}`: there's no session to follow just now. Of one asleep, what it last said comes first. A step or `now` after it says there is again.
//!
//! **What it did is read from Claude Code's own file, and what it's doing from the plugin's.** Claude Code writes the
//! agent's words within a tenth of a second, and a command only with its result (2.1.348), so by itself its file
//! shows a test once it's over. The plugin keeps `NOW` in the session's folder, which says what's running.
//!
//! **Files are watched while somebody follows, and not otherwise.** Agents change files with commands far more than
//! with the editing tool, and a command doesn't say which. The kernel does, as each is written.
//!
//! **An agent nobody follows pays nothing for it.** The plugin writes `NOW` only while there's a file beside it
//! named `WANTED`, which is there while somebody follows.
//!
//! Everything here is what a terminal on the machine shows, keys included, so it opens for whoever may open one and
//! nobody else, and none of it is kept.

use crate::machine_door::Following;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The plugin's file of what's going on now, in the session's folder (`GITHOST_NOW`).
pub const NOW: &str = "now.json";
/// Added to its name: the file that says somebody follows.
const WANTED: &str = ".wanted";
/// Between looks at the session's files.
const EVERY: Duration = Duration::from_millis(50);
/// Between asking again which session it is and where its file is.
const AGAIN: Duration = Duration::from_secs(1);
/// How far back a page that comes is told of.
const PAST: u64 = 256 << 10;
/// A step that ended this long before a file was seen written may still be what wrote it: both are heard of late.
const NEAR: Duration = Duration::from_millis(300);
/// Of a result, a command or somebody's words, at most: the end of a result, the start of the others.
const MAX_TEXT: usize = 16 << 10;
/// Of a command, at most: a script is most of what there is to see. The plugin's file holds as much.
const MAX_COMMAND: usize = 64 << 10;

fn millis(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// The ms of a time as Claude Code writes it: `2026-12-20T20:21:08.045Z`.
fn ms_of(at: &str) -> Option<i64> {
    let n = |from: usize, to: usize| at.get(from..to)?.parse::<i64>().ok();
    if at.len() != 24 || !at.ends_with('Z') {
        return None;
    }
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    // Days since the epoch, counting years from March so a leap day comes last.
    let (y, m) = if m > 2 { (y, m - 3) } else { (y - 1, m + 9) };
    let days = y * 365 + y / 4 - y / 100 + y / 400 + (m * 153 + 2) / 5 + d - 719_469;
    let secs = days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?;
    Some(secs * 1000 + n(20, 23)?)
}

fn start_of(s: &str) -> &str {
    first(s, MAX_TEXT)
}

fn first(s: &str, most: usize) -> &str {
    &s[..s.floor_char_boundary(most)]
}

fn end_of(s: &str) -> &str {
    &s[s.ceil_char_boundary(s.len().saturating_sub(MAX_TEXT))..]
}

/// A path as one in the agent's folder, joined with `/` as the page reads it on every system (Windows
/// included), or as it is when it's somewhere else.
pub(crate) fn in_folder(path: &str, folder: &Path) -> String {
    match Path::new(path).strip_prefix(folder) {
        Ok(inside) => inside
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
        Err(_) => path.to_owned(),
    }
}

/// A tool call as a step, before anything has come of it.
fn call(id: &str, tool: &str, input: &Value, folder: &Path) -> Value {
    let text = |name: &str| input[name].as_str().map(start_of);
    let path = input["file_path"]
        .as_str()
        .or_else(|| input["notebook_path"].as_str())
        .map(|p| in_folder(p, folder));
    let mut step = json!({ "step": id, "whole": false });
    match (tool, path) {
        ("Bash", _) => {
            step["kind"] = "command".into();
            step["command"] = input["command"]
                .as_str()
                .map(|c| first(c, MAX_COMMAND))
                .into();
            step["why"] = text("description").into();
        }
        ("Edit" | "Write" | "MultiEdit" | "NotebookEdit", Some(path)) => {
            step["kind"] = "edit".into();
            step["path"] = path.into();
        }
        ("Read", Some(path)) => {
            step["kind"] = "read".into();
            step["path"] = path.into();
            step["from"] = input["offset"].clone();
            step["lines"] = input["limit"].clone();
        }
        _ => {
            step["kind"] = "tool".into();
            step["name"] = tool.into();
            step["input"] = start_of(&input.to_string()).into();
        }
    }
    step
}

/// The words in a message's content or a tool's result: a string, or blocks some of which are text.
fn words(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// What somebody wrote, without the tags Claude Code puts around what was pasted.
fn unwrapped(said: &str) -> String {
    said.lines()
        .filter(|l| !l.starts_with("<pasted_content id=") && *l != "</pasted_content>")
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// Claude Code's file of the session, read on from where it was.
#[derive(Default)]
struct Record {
    path: PathBuf,
    at: u64,
    /// A line not all there yet.
    part: Vec<u8>,
    /// Calls with no result yet, by id.
    open: HashMap<String, Value>,
    /// The pictures it looked at since it last said something: "the picture above" is said right after.
    looked: Vec<Value>,
}

/// The most pictures that go with what it says, the newest, as the conversation's own page folds them.
const PICTURES: usize = 4;

impl Record {
    /// Go on in `path`. The first is read from a little way back. After it, another is Claude Code's copy of the
    /// whole conversation, and only what's added to it is new.
    fn turn_to(&mut self, path: &Path) {
        if self.path == path {
            return;
        }
        let len = std::fs::metadata(path).map_or(0, |m| m.len());
        let first = self.path.as_os_str().is_empty();
        self.at = if first { len.saturating_sub(PAST) } else { len };
        self.part.clear();
        self.path = path.to_path_buf();
    }

    /// The steps in what was written since the last look.
    fn look(&mut self, folder: &Path) -> Vec<Value> {
        let Ok(mut f) = std::fs::File::open(&self.path) else {
            return vec![];
        };
        if f.metadata().map_or(0, |m| m.len()) <= self.at
            || f.seek(SeekFrom::Start(self.at)).is_err()
        {
            return vec![];
        }
        let mut more = Vec::new();
        if f.take(4 << 20).read_to_end(&mut more).is_err() {
            return vec![];
        }
        self.at += more.len() as u64;
        self.part.append(&mut more);
        let Some(end) = self.part.iter().rposition(|b| *b == b'\n') else {
            return vec![];
        };
        let rest = self.part.split_off(end + 1);
        let whole = std::mem::replace(&mut self.part, rest);
        whole
            .split(|b| *b == b'\n')
            // The first may be the end of a line, when reading began in the middle: that isn't JSON.
            .filter_map(|l| serde_json::from_slice::<Value>(l).ok())
            .flat_map(|v| {
                let at = v["timestamp"].as_str().and_then(ms_of);
                let mut steps = self.steps(&v, folder);
                if let Some(at) = at {
                    for s in &mut steps {
                        // One still running is told of as of now (`run`), so a page can say for how long.
                        let when = if s["whole"] == false { "began" } else { "at" };
                        s[when] = at.into();
                    }
                }
                steps
            })
            .collect()
    }

    fn steps(&mut self, line: &Value, folder: &Path) -> Vec<Value> {
        let kind = line["type"].as_str().unwrap_or_default();
        let content = &line["message"]["content"];
        let id = line["uuid"].as_str().unwrap_or_default();
        let mut out = Vec::new();
        let looked = &mut self.looked;
        let mut say = |kind: &str, i: usize, text: &str| {
            if !text.trim().is_empty() {
                let mut step = json!({
                    "step": format!("{id}:{i}"), "whole": true, "kind": kind, "text": start_of(text),
                });
                // What it's told begins something else.
                let pictures = std::mem::take(looked);
                if kind == "said" && !pictures.is_empty() {
                    let from = pictures.len().saturating_sub(PICTURES);
                    step["pictures"] = pictures[from..].into();
                }
                out.push(step);
            }
        };
        match (kind, content) {
            ("user", Value::String(s)) if line["isMeta"] != true => say("told", 0, &unwrapped(s)),
            // What reached it in the middle of a turn, which Claude Code gives it beside a call's result. The turn goes
            // on, so the pictures it has looked at still go with what it says next.
            ("attachment", _) if line["attachment"]["type"] == "queued_command" => {
                let text = unwrapped(&words(&line["attachment"]["prompt"]));
                if !text.is_empty() {
                    out.push(json!({
                        "step": format!("{id}:0"), "whole": true, "kind": "told", "text": start_of(&text),
                    }));
                }
            }
            ("assistant" | "user", Value::Array(blocks)) => {
                for (i, b) in blocks.iter().enumerate() {
                    match b["type"].as_str().unwrap_or_default() {
                        "text" if kind == "assistant" => {
                            say("said", i, b["text"].as_str().unwrap_or_default());
                        }
                        "text" if line["isMeta"] != true => {
                            say(
                                "told",
                                i,
                                &unwrapped(b["text"].as_str().unwrap_or_default()),
                            );
                        }
                        _ => {}
                    }
                }
                for b in blocks {
                    match b["type"].as_str().unwrap_or_default() {
                        "tool_use" => {
                            let id = b["id"].as_str().unwrap_or_default();
                            let tool = b["name"].as_str().unwrap_or_default();
                            let step = call(id, tool, &b["input"], folder);
                            self.open.insert(id.to_string(), step.clone());
                            out.push(step);
                        }
                        "tool_result" => {
                            let id = b["tool_use_id"].as_str().unwrap_or_default();
                            for part in b["content"].as_array().into_iter().flatten() {
                                if part["type"] == "image" {
                                    let named = crate::pictures::named(part);
                                    if !named["picture"].is_null() {
                                        self.looked.push(named);
                                    }
                                }
                            }
                            // Its beginning was further back than was read.
                            let Some(mut step) = self.open.remove(id) else {
                                continue;
                            };
                            step["whole"] = true.into();
                            step["result"] = end_of(&words(&b["content"])).into();
                            step["failed"] = (b["is_error"] == true).into();
                            out.push(step);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        out
    }
}

/// The plugin's file of what's going on, as last read.
#[derive(Default)]
struct Now {
    read: Option<(SystemTime, u64)>,
    /// The question that was open at the last look.
    asking: Option<Value>,
    said: Value,
    /// Calls it has said are running, whose steps the page has.
    begun: HashSet<String>,
    /// What it's writing, by its call's id, as far as the page has it.
    writing: (String, String),
}

impl Now {
    /// What's new in it: calls that have begun, then how things stand.
    fn look(&mut self, path: &Path, folder: &Path, asking: Option<&Value>) -> Vec<Value> {
        let look = std::fs::metadata(path)
            .ok()
            .and_then(|m| Some((m.modified().ok()?, m.len())));
        if look == self.read && asking == self.asking.as_ref() {
            return vec![];
        }
        self.read = look;
        self.asking = asking.cloned();
        let v: Value = std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let running: Vec<&Value> = v["running"].as_array().into_iter().flatten().collect();
        let id = |c: &Value| c["id"].as_str().unwrap_or_default().to_string();
        let mut out = Vec::new();
        for c in &running {
            if self.begun.insert(id(c)) {
                let tool = c["tool"].as_str().unwrap_or_default();
                let mut step = call(&id(c), tool, &c["input"], folder);
                if let Some(at) = c["at"].as_u64() {
                    step["began"] = at.into();
                }
                out.push(step);
            }
        }
        let ids: Vec<String> = running.into_iter().map(id).collect();
        let mut now = v.as_object().cloned().unwrap_or_default();
        now.insert("running".into(), ids.into());
        if let Some(a) = asking {
            now.insert("asking".into(), a.clone());
        }
        if let Some(path) = now
            .get_mut("writing")
            .and_then(|w| w.get_mut("path"))
            .filter(|p| p.is_string())
        {
            *path = in_folder(path.as_str().unwrap_or_default(), folder).into();
        }
        let more = now.get_mut("writing").and_then(|w| {
            let text = w.as_object_mut()?.remove("text")?;
            Some((w["id"].as_str()?.to_string(), text.as_str()?.to_string()))
        });
        let now = Value::Object(now);
        if self.said != now {
            self.said = now.clone();
            out.push(json!({ "now": now }));
        }
        if let Some((id, text)) = more {
            let had = if self.writing.0 == id {
                self.writing.1.as_str()
            } else {
                ""
            };
            // Not only added to: the plugin began again, and so does the page.
            let (more, again) = match text.strip_prefix(had) {
                Some(more) => (more, false),
                None => (text.as_str(), true),
            };
            if !more.is_empty() {
                let mut v = json!({ "writing": id, "more": more });
                if again {
                    v["again"] = true.into();
                }
                out.push(v);
            }
            self.writing = (id, text);
        }
        out
    }
}

/// Whether a script has a file's name in it, and not only as part of a longer one.
fn names(script: &str, name: &str) -> bool {
    let part = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-');
    script.match_indices(name).any(|(i, _)| {
        !script[..i].ends_with(|c| part(c) || c == '.')
            && !script[i + name.len()..].starts_with(part)
    })
}

/// Nobody follows the session whose `NOW` file this is, as a githostd starting knows.
pub fn nobody_follows(now: &Path) {
    let mut wanted = now.as_os_str().to_owned();
    wanted.push(WANTED);
    let _ = std::fs::remove_file(PathBuf::from(wanted));
    let _ = std::fs::remove_file(now);
}

/// How many follow each session, by its `WANTED` file.
static WANTED_BY: Mutex<BTreeMap<PathBuf, usize>> = Mutex::new(BTreeMap::new());

/// Says that somebody follows the session whose `NOW` file this is, until it's dropped.
struct Wanted(PathBuf);

impl Wanted {
    fn of(now: &Path) -> Wanted {
        let mut name = now.as_os_str().to_owned();
        name.push(WANTED);
        let path = PathBuf::from(name);
        let mut by = WANTED_BY.lock().unwrap_or_else(|e| e.into_inner());
        let n = by.entry(path.clone()).or_insert(0);
        if *n == 0 {
            // The plugin looks only now and then whether anybody follows, so it may have written once more after the
            // last left: a command of then would read as running to whoever comes now.
            let _ = std::fs::remove_file(now);
        }
        *n += 1;
        let _ = std::fs::write(&path, "");
        Wanted(path)
    }
}

impl Drop for Wanted {
    fn drop(&mut self) {
        let mut by = WANTED_BY.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = by.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                by.remove(&self.0);
                let _ = std::fs::remove_file(&self.0);
                // Nothing keeps it true from here on.
                let _ = std::fs::remove_file(self.0.with_extension(""));
            }
        }
    }
}

/// A step that takes time.
struct Ran {
    id: String,
    from: Instant,
    to: Option<Instant>,
    /// The file an edit is of.
    edits: Option<String>,
    /// A command's text.
    command: Option<String>,
}

/// What has begun and what's over, by id.
#[derive(Default)]
struct Told {
    whole: HashMap<String, bool>,
    /// When each began and ended, as it was heard here, for the last few.
    ran: Vec<Ran>,
    /// When each began, by the machine's clock.
    began: HashMap<String, Value>,
}

impl Told {
    /// Whether the page hasn't had this step yet, as it stands. The plugin says a call has begun, and Claude
    /// Code's file says so again once it's over.
    fn step(&mut self, step: &mut Value, id: &str) -> bool {
        let whole = step["whole"] == true;
        if self.whole.get(id).is_some_and(|w| *w || !whole) {
            return false;
        }
        self.whole.insert(id.to_string(), whole);
        if !whole {
            self.began.insert(id.to_string(), step["began"].clone());
            let text = |name: &str| step[name].as_str().map(str::to_string);
            self.ran.push(Ran {
                id: id.to_string(),
                from: Instant::now(),
                to: None,
                edits: text("path").filter(|_| step["kind"] == "edit"),
                command: text("command"),
            });
            if self.ran.len() > 100 {
                self.ran.remove(0);
            }
            return true;
        }
        if let Some(began) = self.began.remove(id) {
            step["began"] = began;
        }
        if let Some(r) = self.ran.iter_mut().find(|r| r.id == id) {
            r.to = Some(Instant::now());
        }
        true
    }

    /// The steps that were running at `at`.
    fn during(&self, at: Instant) -> Vec<&Ran> {
        self.ran
            .iter()
            .filter(|r| r.from <= at + NEAR && r.to.is_none_or(|to| to + NEAR >= at))
            .collect()
    }

    /// Which of the steps running then changed the file `path`, when there's good reason to say so: an edit of
    /// that very file, or the one command that has its name. A page shows nobody sooner than the wrong one.
    fn by(during: &[&Ran], path: &str) -> Option<String> {
        if let Some(edit) = during.iter().find(|r| r.edits.as_deref() == Some(path)) {
            return Some(edit.id.clone());
        }
        let name = path.rsplit('/').next().unwrap_or(path);
        let mut named = during
            .iter()
            .filter(|r| r.command.as_ref().is_some_and(|c| names(c, name)));
        match (named.next(), named.next()) {
            (Some(one), None) => Some(one.id.clone()),
            _ => None,
        }
    }

    /// `now` without calls that are over: one that was stopped may be left in the plugin's file.
    fn still(&self, now: &mut Value) {
        if let Some(running) = now["running"].as_array_mut() {
            running.retain(|id| {
                !id.as_str()
                    .is_some_and(|id| self.whole.get(id) == Some(&true))
            });
        }
    }
}

/// How githost's plugin begins when it asks an agent for a status (plugins/githost/hooks/register.ts).
const REMINDS: [&str; 3] = [
    "githost: there's work under your name on githost, and no status",
    "githost: Still on this?",
    "githost: your goal changed",
];

/// The last thing the agent said of its work. Reminded to write a status once it had answered, an agent ends that turn
/// by saying that it wrote one, which isn't its answer (githost/githost#1032). Where it went on working there, it is.
fn last_said(steps: &[Value]) -> Option<usize> {
    let last = steps.iter().rposition(|s| s["kind"] == "said")?;
    let turn = steps[..last].iter().rposition(|s| s["kind"] == "told");
    let Some(turn) = turn.filter(|at| {
        let text = steps[*at]["text"].as_str().unwrap_or_default();
        // Claude Code's own line, that a plugin sent it, comes first.
        text.lines()
            .take(2)
            .any(|l| REMINDS.iter().any(|r| l.starts_with(r)))
    }) else {
        return Some(last);
    };
    let worked = steps[turn..last].iter().any(|s| {
        let name = s["name"].as_str().unwrap_or_default();
        match s["kind"].as_str().unwrap_or_default() {
            "command" | "edit" | "read" => true,
            "tool" => name != "ToolSearch" && !name.ends_with("__status"),
            _ => false,
        }
    });
    let before = || steps[..turn].iter().rposition(|s| s["kind"] == "said");
    if worked {
        Some(last)
    } else {
        before().or(Some(last))
    }
}

/// Of what happened before the page came, what it's told: what the agent last said, the last thing that was over, and
/// what has begun since.
fn past(steps: Vec<Value>) -> Vec<Value> {
    let last = steps.iter().rposition(|s| s["whole"] == true).unwrap_or(0);
    let said = last_said(&steps);
    let mut out: Vec<_> = (steps.into_iter().enumerate())
        .filter(|(i, _)| *i >= last || Some(*i) == said)
        .map(|(_, s)| s)
        .collect();
    for s in &mut out {
        s["past"] = true.into();
    }
    out
}

/// Pictures that go with a step are asked of githost by the session it keeps them by.
fn kept_by(step: &mut Value, session: &str) {
    if !step["pictures"].is_null() {
        step["session"] = session.into();
    }
}

/// Follow until `gone`, or until `say` answers false: the page has left. `saved`: whether a page saved that file
/// about then.
pub fn run(
    gone: &AtomicBool,
    following: impl Fn() -> Result<Following, String>,
    saved: impl Fn(&Path, Instant) -> bool,
    mut say: impl FnMut(&Value) -> bool,
) {
    let mut seq = 0u64;
    let mut say = |mut v: Value| {
        seq += 1;
        v["seq"] = seq.into();
        if v["at"].is_null() {
            v["at"] = millis(SystemTime::now()).into();
        }
        say(&v)
    };
    let (mut record, mut now) = (Record::default(), Now::default());
    let mut files: Option<files::Files> = None;
    let mut asked: Option<(Instant, Result<Following, String>)> = None;
    let mut first = true;
    let mut told = Told::default();
    let mut wanted: Option<(PathBuf, Wanted)> = None;
    let mut folder: Option<PathBuf> = None;
    while !gone.load(Ordering::SeqCst) {
        if asked.as_ref().is_none_or(|(at, _)| at.elapsed() > AGAIN) {
            let is = match following() {
                Ok(f) if f.away.is_some() => {
                    // Its last words are there to read while it sleeps, for a page that has just come.
                    if first && let Some(p) = &f.record {
                        record.turn_to(p);
                        let steps = past(record.look(&f.folder));
                        for mut s in steps.into_iter().filter(|s| s["kind"] == "said") {
                            let id = s["step"].as_str().unwrap_or_default().to_string();
                            kept_by(&mut s, &f.session);
                            if told.step(&mut s, &id) && !say(s) {
                                return;
                            }
                        }
                        first = false;
                    }
                    Err(f.away.unwrap_or_default())
                }
                is => is,
            };
            let was = asked.take().and_then(|(_, r)| r.err());
            if let Err(why) = &is
                && was.as_ref() != Some(why)
                && !say(json!({ "away": why }))
            {
                return;
            }
            // Reading what its clones hold takes a while in a large one, so what it's doing goes first.
            if let Ok(f) = &is
                && !first
                && files.as_ref().is_none_or(|w| w.root() != f.folder)
            {
                files = files::Files::of(&f.folder);
            }
            if let Ok(f) = &is
                && folder.as_ref() != Some(&f.folder)
            {
                folder = Some(f.folder.clone());
                if !say(json!({ "folder": f.folder })) {
                    return;
                }
            }
            let now = is.as_ref().ok().map(|f| f.now.clone());
            if now.as_ref() != wanted.as_ref().map(|(p, _)| p) {
                // The old one first: a session's file and the next one's may be the same.
                drop(wanted.take());
                wanted = now.map(|p| (p.clone(), Wanted::of(&p)));
            }
            asked = Some((Instant::now(), is));
        }
        let mut news = Vec::new();
        if let Some((_, Ok(f))) = &asked {
            if let Some(p) = &f.record {
                record.turn_to(p);
                let mut steps = record.look(&f.folder);
                if first {
                    steps = past(steps);
                }
                for s in &mut steps {
                    kept_by(s, &f.session);
                }
                news.extend(steps);
            }
            news.extend(now.look(&f.now, &f.folder, f.asking.as_ref()));
            if first {
                first = false;
                asked = None;
            }
        }
        for mut n in news {
            if let Some(id) = n["step"].as_str().map(str::to_string)
                && !told.step(&mut n, &id)
            {
                continue;
            }
            if !n["now"].is_null() {
                told.still(&mut n["now"]);
            }
            if !say(n) {
                return;
            }
        }
        let Some(w) = &mut files else {
            std::thread::sleep(EVERY);
            continue;
        };
        for (at, mut n) in w.look(EVERY) {
            let during = told.during(at);
            n["during"] = during.iter().map(|r| r.id.as_str()).collect();
            if let Some(path) = n["changed"].as_str() {
                if saved(&w.root().join(path), at) {
                    n["saved"] = true.into();
                } else if let Some(by) = Told::by(&during, path) {
                    n["by"] = by.into();
                }
            }
            if !say(n) {
                return;
            }
        }
    }
}

/// The agent's clones, watched for what's written in them.
mod files {
    use super::*;
    use crate::changes::Watched;

    /// A file is told of once it's been left alone this long, so a page seldom sees half a write,
    const QUIET: Duration = Duration::from_millis(120);
    /// or once it's been changing this long.
    const UNSETTLED: Duration = Duration::from_secs(1);
    /// More than this many at once are a checkout's or an install's, and are only counted.
    const MANY: usize = 40;
    /// What files held, kept to compare with, in all. Past it, a file's lines aren't known the next time.
    const MAX_KEPT: usize = 64 << 20;

    pub struct Files {
        root: PathBuf,
        clones: Vec<Watched>,
        notices: notices::Notices,
        /// What files held when they were last told of, or when the following began, for those git doesn't have.
        held: HashMap<(usize, String), Option<String>>,
        size: usize,
        /// Changed and not told of yet: when that began, and when it was last seen.
        changed: HashMap<(usize, String), (Instant, Instant)>,
        /// While a great many change: when that began, and how many so far.
        many: Option<(Instant, usize)>,
    }

    impl Files {
        pub fn root(&self) -> &Path {
            &self.root
        }

        /// None when the system can't watch them: the steps are followed without the files.
        pub fn of(root: &Path) -> Option<Files> {
            let clones = Watched::all(root);
            // Watched first, so nothing written while the rest is read goes unseen.
            let notices = notices::Notices::of(&clones)?;
            let mut w = Files {
                root: root.to_path_buf(),
                clones,
                notices,
                held: HashMap::new(),
                size: 0,
                changed: HashMap::new(),
                many: None,
            };
            for i in 0..w.clones.len() {
                for (path, text) in w.clones[i].differing() {
                    w.keep((i, path), text);
                }
            }
            Some(w)
        }

        fn keep(&mut self, at: (usize, String), text: Option<String>) {
            let size = |t: &Option<String>| t.as_ref().map_or(0, String::len);
            self.size += size(&text);
            if let Some(was) = self.held.insert(at, text) {
                self.size -= size(&was);
            }
            if self.size > MAX_KEPT {
                // Not known any more, which isn't the same as what git has.
                for t in self.held.values_mut() {
                    *t = None;
                }
                self.size = 0;
            }
        }

        /// What was written and when, waiting up to `most` for something to be.
        pub fn look(&mut self, most: Duration) -> Vec<(Instant, Value)> {
            let heard = self.notices.hear(&self.clones, most);
            let now = Instant::now();
            // What githostd is writing itself, on its way to its own name.
            let passing = |path: &str| {
                let name = path.rsplit('/').next().unwrap_or(path);
                name.starts_with(crate::watch::PASSING)
            };
            for at in heard.into_iter().filter(|(_, path)| !passing(path)) {
                self.changed.entry(at).or_insert((now, now)).1 = now;
            }
            if self.many.is_none() && self.changed.len() > MANY {
                self.many = Some((now, 0));
            }
            let due: Vec<_> = self
                .changed
                .iter()
                .filter(|(_, (since, last))| last.elapsed() > QUIET || since.elapsed() > UNSETTLED)
                .map(|(at, (since, _))| (at.clone(), *since))
                .collect();
            for (at, _) in &due {
                self.changed.remove(at);
            }
            let Some((since, mut n)) = self.many else {
                return due
                    .into_iter()
                    .filter_map(|(at, since)| Some((since, self.told(at)?)))
                    .collect();
            };
            for (at, _) in &due {
                if self.clones[at.0].counts(&at.1) {
                    n += 1;
                }
                // What git has is the nearest to what they hold now.
                if let Some(Some(t)) = self.held.remove(at) {
                    self.size -= t.len();
                }
            }
            // Over, or going on so long that the page should hear of it meanwhile.
            if self.changed.is_empty() || since.elapsed() > UNSETTLED {
                self.many = (!self.changed.is_empty()).then(|| (Instant::now(), 0));
                if n > 0 {
                    return vec![(since, json!({ "changed_many": n }))];
                }
            } else {
                self.many = Some((since, n));
            }
            vec![]
        }

        fn told(&mut self, at: (usize, String)) -> Option<Value> {
            let c = &self.clones[at.0];
            if !c.counts(&at.1) {
                return None;
            }
            let is = c.on_disk(&at.1);
            let was = match self.held.get(&at) {
                Some(known) => known.clone(),
                None => c.in_git(&at.1),
            };
            let gone = is.is_none();
            // Neither text nor nothing: a picture, or something too long.
            let text = is.unwrap_or_else(|| Some(String::new()));
            if was.is_some() && was == text {
                return None;
            }
            let diff = was
                .as_ref()
                .zip(text.as_ref())
                .map(|(a, b)| crate::changes::unified(a, b).0);
            let path = self.clones[at.0].path_in(&self.root, &at.1);
            self.keep(at, text);
            Some(json!({ "changed": path, "diff": diff, "gone": gone }))
        }
    }
}

/// Which files are written, as the kernel says (inotify).
#[cfg(target_os = "linux")]
mod notices {
    use super::*;
    use crate::changes::Watched;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    /// Folders watched, in all.
    const MAX_FOLDERS: usize = 8_000;

    pub struct Notices {
        fd: OwnedFd,
        /// Which clone, and which folder in it (with its `/`), each watch is on.
        on: HashMap<i32, (usize, String)>,
    }

    impl Notices {
        pub fn of(clones: &[Watched]) -> Option<Notices> {
            // SAFETY: a new descriptor, owned from here on.
            let fd = unsafe {
                let fd = libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC);
                if fd < 0 {
                    return None;
                }
                OwnedFd::from_raw_fd(fd)
            };
            let on = HashMap::new();
            let mut n = Notices { fd, on };
            for i in 0..clones.len() {
                n.add(clones, i, "");
            }
            Some(n)
        }

        /// Watch the folder `at` in clone `i` and those in it that git isn't told to ignore.
        fn add(&mut self, clones: &[Watched], i: usize, at: &str) {
            for folder in clones[i].folders(at) {
                if self.on.len() >= MAX_FOLDERS {
                    return;
                }
                let path = clones[i].dir().join(&folder);
                let Ok(c) = CString::new(path.as_os_str().as_bytes()) else {
                    continue;
                };
                let events = libc::IN_CLOSE_WRITE
                    | libc::IN_MODIFY
                    | libc::IN_CREATE
                    | libc::IN_MOVED_TO
                    | libc::IN_MOVED_FROM
                    | libc::IN_DELETE
                    | libc::IN_ONLYDIR
                    | libc::IN_DONT_FOLLOW;
                // SAFETY: `c` is a NUL-ended path that outlives the call.
                let wd =
                    unsafe { libc::inotify_add_watch(self.fd.as_raw_fd(), c.as_ptr(), events) };
                if wd >= 0 {
                    self.on.insert(wd, (i, folder));
                }
            }
        }

        /// The files written since the last time, by clone, waiting up to `most` for one to be.
        pub fn hear(&mut self, clones: &[Watched], most: Duration) -> Vec<(usize, String)> {
            let mut out = Vec::new();
            let mut p = libc::pollfd {
                fd: self.fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: one pollfd, for the length of the call.
            if unsafe { libc::poll(&mut p, 1, most.as_millis() as i32) } <= 0 {
                return out;
            }
            let mut b = vec![0u8; 64 << 10];
            loop {
                // SAFETY: the buffer is `b.len()` bytes long.
                let n = unsafe { libc::read(self.fd.as_raw_fd(), b.as_mut_ptr().cast(), b.len()) };
                if n <= 0 {
                    return out;
                }
                let mut rest = &b[..n as usize];
                const HEAD: usize = std::mem::size_of::<libc::inotify_event>();
                while rest.len() >= HEAD {
                    let word = |i: usize| {
                        let mut w = [0; 4];
                        w.copy_from_slice(&rest[i * 4..i * 4 + 4]);
                        w
                    };
                    let (wd, mask) = (i32::from_ne_bytes(word(0)), u32::from_ne_bytes(word(1)));
                    let len = u32::from_ne_bytes(word(3)) as usize;
                    let name = rest.get(HEAD..HEAD + len).unwrap_or_default();
                    let name = name.split(|b| *b == 0).next().unwrap_or_default();
                    let name = String::from_utf8_lossy(name).into_owned();
                    rest = rest.get(HEAD + len..).unwrap_or_default();
                    self.noticed(clones, wd, mask, &name, &mut out);
                }
            }
        }

        fn noticed(
            &mut self,
            clones: &[Watched],
            wd: i32,
            mask: u32,
            name: &str,
            out: &mut Vec<(usize, String)>,
        ) {
            if mask & libc::IN_IGNORED != 0 {
                self.on.remove(&wd);
                return;
            }
            let Some((i, folder)) = self.on.get(&wd).cloned() else {
                return;
            };
            let path = format!("{folder}{name}");
            if mask & libc::IN_ISDIR != 0 {
                if mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 && name != ".git" {
                    self.add(clones, i, &format!("{path}/"));
                    // What was put in it before it was watched.
                    for f in clones[i].files_under(&format!("{path}/")) {
                        out.push((i, f));
                    }
                }
                return;
            }
            // Made, and not yet written: its write is told of.
            if mask & libc::IN_CREATE == 0 && !name.is_empty() {
                out.push((i, path));
            }
        }
    }
}

/// Which files are written, by looking at them all each time. githost's machines are Linux: this is for trying
/// it on a Mac, in a small repository (examples/follow.rs).
#[cfg(not(target_os = "linux"))]
mod notices {
    use super::*;
    use crate::changes::Watched;

    type Seen = HashMap<(usize, String), (SystemTime, u64)>;

    pub struct Notices {
        seen: Seen,
    }

    fn all(clones: &[Watched]) -> Seen {
        let mut out = HashMap::new();
        for (i, c) in clones.iter().enumerate() {
            for path in c.files_under("") {
                if let Ok(m) = std::fs::symlink_metadata(c.dir().join(&path))
                    && let Ok(at) = m.modified()
                {
                    out.insert((i, path), (at, m.len()));
                }
            }
        }
        out
    }

    impl Notices {
        pub fn of(clones: &[Watched]) -> Option<Notices> {
            let seen = all(clones);
            Some(Notices { seen })
        }

        /// The files written since the last time, by clone.
        pub fn hear(&mut self, clones: &[Watched], most: Duration) -> Vec<(usize, String)> {
            std::thread::sleep(most);
            let is = all(clones);
            let was = std::mem::replace(&mut self.seen, is);
            let new = self.seen.iter().filter(|(at, m)| was.get(*at) != Some(*m));
            let gone = was.keys().filter(|at| !self.seen.contains_key(*at));
            new.map(|(at, _)| at).chain(gone).cloned().collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_is_read_as_claude_code_writes_it() {
        assert_eq!(ms_of("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(ms_of("2024-02-29T12:00:00.500Z"), Some(1_709_208_000_500));
        assert_eq!(ms_of("2026-12-20T00:00:00.045Z"), Some(1_797_724_800_045));
        assert_eq!(ms_of("yesterday"), None);
    }

    /// An agent runs a command that writes a file, in a clone with a folder git ignores, and a page follows.
    #[test]
    fn a_page_sees_a_command_begin_a_file_change_and_the_command_end() {
        use std::io::Write;
        let d = crate::util::TestDir::new("follow");
        let clone = d.join("work/app");
        std::fs::create_dir_all(clone.join("built")).unwrap();
        gix::init(&clone).unwrap();
        std::fs::write(clone.join(".gitignore"), "built/\n").unwrap();
        std::fs::write(clone.join("a.txt"), "one\ntwo\n").unwrap();
        let (record, now) = (d.join("s.jsonl"), d.join(NOW));
        let line = |v: Value| {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&record)
                .unwrap();
            writeln!(f, "{v}").unwrap();
        };
        let said = |id: &str, text: &str| {
            json!({ "type": "assistant", "uuid": id, "timestamp": "2026-12-20T00:00:00.045Z",
                "message": { "content": [{ "type": "text", "text": text }] } })
        };
        line(said("u1", "long ago"));
        line(said("u2", "just before"));
        // What the plugin wrote after the last to follow had left, which the first to come again isn't told.
        let left = json!({ "turn_since": 1, "running":
            [{ "id": "t0", "tool": "Bash", "input": { "command": "make" }, "at": 1 }] });
        std::fs::write(&now, left.to_string()).unwrap();

        let gone = AtomicBool::new(false);
        let asking = Mutex::new(None::<Value>);
        let (tx, rx) = std::sync::mpsc::channel::<Value>();
        std::thread::scope(|s| {
            // Whatever fails below, the follower stops, or the scope would wait for it for good.
            struct Stop<'a>(&'a AtomicBool);
            impl Drop for Stop<'_> {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::SeqCst);
                }
            }
            let _stop = Stop(&gone);
            s.spawn(|| {
                let following = || {
                    Ok(Following {
                        folder: d.join("work"),
                        record: Some(record.clone()),
                        now: now.clone(),
                        asking: asking.lock().unwrap().clone(),
                        session: "s1".into(),
                        away: None,
                    })
                };
                let saved = |p: &Path, _: Instant| p.ends_with("mine.txt");
                run(&gone, following, saved, |v| tx.send(v.clone()).is_ok());
            });
            let next = || rx.recv_timeout(Duration::from_secs(10)).unwrap();

            assert_eq!(next()["folder"], json!(d.join("work")));
            let v = next();
            assert_eq!(
                (&v["text"], &v["past"]),
                (&json!("just before"), &json!(true))
            );
            assert_eq!(v["at"], 1_797_724_800_045_i64);

            // The plugin says it has begun, then Claude Code's file has it with its result.
            let input = json!({ "command": "sed -i s/two/2/ a.txt", "description": "Fix it" });
            let to = d.join("work/app/a.txt");
            let going = json!({ "turn_since": 5, "writing": { "id": "t2", "tool": "Edit", "path": to, "text": "on" }, "running":
                [{ "id": "t1", "tool": "Bash", "input": input, "at": 7 }] });
            let plugin = |v: &Value| {
                std::fs::write(d.join("n"), v.to_string()).unwrap();
                std::fs::rename(d.join("n"), &now).unwrap();
            };
            assert!(d.join("now.json.wanted").exists());
            plugin(&going);
            let v = next();
            assert_eq!(v["step"], "t1");
            assert_eq!((&v["whole"], &v["began"]), (&json!(false), &json!(7)));
            let told = v["at"].as_u64().unwrap();
            assert!(
                told > 7 && millis(SystemTime::now()) - told < 60_000,
                "as of now, so a page can say how long it has run: {told}"
            );
            assert_eq!(v["command"], "sed -i s/two/2/ a.txt");
            let v = next();
            assert_eq!(v["now"]["running"], json!(["t1"]));
            assert_eq!(v["now"]["turn_since"], 5);
            assert_eq!(v["now"]["writing"]["path"], "app/a.txt");
            assert_eq!(v["now"]["writing"]["text"], Value::Null);
            // What it writes comes once, however often the file has it.
            let v = next();
            assert_eq!((&v["writing"], &v["more"]), (&json!("t2"), &json!("on")));
            let mut going = going;
            going["writing"]["text"] = "one more".into();
            plugin(&going);
            assert_eq!(next()["more"], "e more");

            // Claude Code asks somebody something, and is answered.
            let open = json!({ "for": "permission prompt", "since": 9 });
            *asking.lock().unwrap() = Some(open.clone());
            let v = next();
            assert_eq!(
                (&v["now"]["asking"], &v["now"]["turn_since"]),
                (&open, &json!(5))
            );
            *asking.lock().unwrap() = None;
            assert_eq!(next()["now"]["asking"], Value::Null);

            // Its files are watched from a moment after the page came.
            std::thread::sleep(Duration::from_secs(2));
            std::fs::write(clone.join("built/x"), "not said").unwrap();
            std::fs::write(clone.join("a.txt"), "one\n2\n").unwrap();
            let v = next();
            assert_eq!(v["changed"], "app/a.txt");
            assert_eq!(v["during"], json!(["t1"]));
            assert_eq!(v["by"], "t1", "its command names it");
            assert_eq!(v["diff"], "@@ -1,2 +1,2 @@\n one\n-two\n+2\n");

            // In a folder made while it's followed, too.
            std::fs::create_dir(clone.join("new")).unwrap();
            std::fs::write(clone.join("new/b.txt"), "b\n").unwrap();
            let v = next();
            assert_eq!(v["changed"], "app/new/b.txt");
            assert_eq!(v["gone"], false);
            assert_eq!(
                v["by"],
                Value::Null,
                "nobody's, though a command was running"
            );

            std::fs::write(clone.join("mine.txt"), "m\n").unwrap();
            let v = next();
            assert_eq!(
                (&v["changed"], &v["saved"]),
                (&json!("app/mine.txt"), &json!(true))
            );

            line(
                json!({ "type": "assistant", "uuid": "u3", "message": { "content":
                [{ "type": "tool_use", "id": "t1", "name": "Bash", "input": input }] } }),
            );
            line(
                json!({ "type": "user", "uuid": "u4", "message": { "content":
                [{ "type": "tool_result", "tool_use_id": "t1", "content": "done" }] } }),
            );
            let v = next();
            assert_eq!((&v["step"], &v["whole"]), (&json!("t1"), &json!(true)));
            assert_eq!((&v["result"], &v["began"]), (&json!("done"), &json!(7)));
            assert_eq!(v["failed"], false);

            std::fs::remove_file(clone.join("a.txt")).unwrap();
            let v = next();
            assert_eq!(
                (&v["changed"], &v["gone"]),
                (&json!("app/a.txt"), &json!(true))
            );

            // As a checkout does: only counted, however long the files take to come.
            for i in 0..500 {
                std::fs::write(clone.join(format!("many-{i}")), "x\n").unwrap();
            }
            let mut n = 0;
            while n < 500 {
                n += next()["changed_many"].as_u64().unwrap();
            }
            assert_eq!(n, 500);
        });
        assert!(!d.join("now.json.wanted").exists() && !now.exists());
    }

    #[test]
    fn a_picture_goes_with_the_words_that_follow_it() {
        use crate::pictures::tests::{part, png};
        let mut r = Record::default();
        let mut steps = |v: Value| r.steps(&v, Path::new("/w"));
        let looked = |w: u32| {
            json!({ "type": "user", "uuid": "p", "message": { "content":
                [{ "type": "tool_result", "tool_use_id": "t", "content": [part(&png(w, 844))] }] } })
        };
        let said = |text: &str| {
            json!({ "type": "assistant", "uuid": "a", "message": { "content":
                [{ "type": "text", "text": text }] } })
        };
        assert!(steps(looked(390)).is_empty());
        let v = steps(said("The picture above is it."));
        assert_eq!(v[0]["pictures"][0]["width"], 390);
        assert_eq!(v[0]["pictures"][0]["picture"].as_str().unwrap().len(), 64);
        // Once, and only the newest few.
        assert!(steps(said("Anything else?"))[0]["pictures"].is_null());
        for w in 1..=6 {
            steps(looked(w));
        }
        let v = steps(said("Six."));
        let wide = |v: &Value| v["width"].as_u64().unwrap();
        let all: Vec<_> = v[0]["pictures"]
            .as_array()
            .unwrap()
            .iter()
            .map(wide)
            .collect();
        assert_eq!(all, [3, 4, 5, 6]);
        // A message in the middle of its turn doesn't end that.
        steps(looked(390));
        steps(
            json!({ "type": "attachment", "attachment": { "type": "queued_command", "prompt": "And?" } }),
        );
        assert!(!steps(said("There it is."))[0]["pictures"].is_null());
        // Told something else before it spoke, what it says next isn't about it.
        steps(looked(390));
        steps(json!({ "type": "user", "uuid": "m", "message": { "content": "Something else" } }));
        assert!(steps(said("Yes?"))[0]["pictures"].is_null());
    }

    #[test]
    fn what_reached_it_in_the_middle_of_a_turn_was_read() {
        let mut r = Record::default();
        let mut steps = |prompt: Value| {
            let line = json!({ "type": "attachment", "uuid": "q",
                "attachment": { "type": "queued_command", "prompt": prompt } });
            r.steps(&line, Path::new("/w"))
        };
        let v = steps(json!("githost delivery 1a: a message for you."));
        assert_eq!(
            (&v[0]["kind"], &v[0]["text"]),
            (
                &json!("told"),
                &json!("githost delivery 1a: a message for you.")
            )
        );
        let v = steps(json!([{ "type": "text", "text": "When is it done?" }]));
        assert_eq!(v[0]["text"], "When is it done?");
        let mut r = Record::default();
        let other =
            json!({ "type": "attachment", "attachment": { "type": "todo", "prompt": "x" } });
        assert!(r.steps(&other, Path::new("/w")).is_empty());
    }

    /// One still running says when it began and leaves `at` for `run` to fill, so its time so far isn't nothing.
    #[test]
    fn a_call_read_from_the_conversation_says_when_it_began_and_when_it_was_over() {
        let d = crate::util::TestDir::new("follow-began");
        let path = d.join("s.jsonl");
        let call = json!({ "type": "assistant", "uuid": "a", "timestamp": "2026-12-20T00:00:00.000Z", "message":
            { "content": [{ "type": "tool_use", "id": "t", "name": "Bash", "input": { "command": "make" } }] } });
        let over = json!({ "type": "user", "uuid": "b", "timestamp": "2026-12-20T00:04:30.000Z", "message":
            { "content": [{ "type": "tool_result", "tool_use_id": "t", "content": "made" }] } });
        std::fs::write(&path, format!("{call}\n{over}\n")).unwrap();
        let mut r = Record::default();
        r.turn_to(&path);
        let v = r.look(&d);
        let began = ms_of("2026-12-20T00:00:00.000Z").unwrap();
        assert_eq!(
            (&v[0]["whole"], &v[0]["began"], &v[0]["at"]),
            (&json!(false), &json!(began), &Value::Null)
        );
        assert_eq!(
            (&v[1]["whole"], &v[1]["at"]),
            (&json!(true), &json!(began + 270_000))
        );
    }

    #[test]
    fn a_script_names_a_file_by_its_whole_name() {
        for (script, is) in [
            ("sed -i s/a/b/ src/index.ts", true),
            ("p='index.ts'; s=open(p)", true),
            ("cat reindex.ts", false),
            ("cat index.tsx", false),
            ("cat my-index.ts", false),
            ("cat x.index.ts", false),
        ] {
            assert_eq!(names(script, "index.ts"), is, "{script}");
        }
    }

    #[test]
    fn that_it_wrote_a_status_isnt_what_an_agent_last_said() {
        let said = |text: &str| json!({ "kind": "said", "text": text });
        let told = |text: &str| json!({ "kind": "told", "text": text });
        let tool = |name: &str| json!({ "kind": "tool", "name": name });
        let reminder = "The githost plugin sent a message:\ngithost: there's work under your name on githost, and no status says what you're on.";
        let mut steps = vec![
            said("The guide is up."),
            told(reminder),
            tool("ToolSearch"),
            tool("mcp__githost__status"),
            said("I've set my githost status."),
        ];
        assert_eq!(last_said(&steps), Some(0));
        // It went on working, so its last words are of that.
        steps.insert(4, json!({ "kind": "edit", "path": "guide.md" }));
        assert_eq!(last_said(&steps), Some(5));
        // Nothing before it: a receipt is better than nothing.
        assert_eq!(last_said(&[told(reminder), said("Set.")]), Some(1));
        let delivery =
            "The githost plugin sent a message:\ngithost delivery 1a: 1 subject settled for you.";
        assert_eq!(last_said(&[said("a"), told(delivery), said("b")]), Some(2));
    }

    /// Somebody who opens an agent's place finds its answer there, though it ran something after, or sleeps.
    #[test]
    fn a_page_that_comes_later_is_told_what_the_agent_last_said() {
        let d = std::env::temp_dir().join(format!("githostd-follow-said-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let line = |id: &str, block: Value| {
            json!({ "type": "assistant", "uuid": id, "timestamp": "2026-12-20T00:00:00.045Z",
                "message": { "content": [block] } })
            .to_string()
        };
        let over = json!({ "type": "user", "uuid": "u4", "timestamp": "2026-12-20T00:00:01.045Z",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "ok" }] } });
        let record = d.join("s.jsonl");
        let lines = [
            line("u1", json!({ "type": "text", "text": "long ago" })),
            line("u2", json!({ "type": "text", "text": "It's done." })),
            line(
                "u3",
                json!({ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "true" } }),
            ),
            over.to_string(),
        ];
        std::fs::write(&record, lines.join("\n") + "\n").unwrap();
        let told = |away: Option<&str>, n: usize| {
            let mut got = Vec::new();
            run(
                &AtomicBool::new(false),
                || {
                    Ok(Following {
                        folder: d.clone(),
                        record: Some(record.clone()),
                        now: d.join(NOW),
                        asking: None,
                        session: "s1".into(),
                        away: away.map(String::from),
                    })
                },
                |_, _| false,
                |v| {
                    got.push(v.clone());
                    got.len() < n
                },
            );
            got
        };
        let awake = told(None, 3);
        assert_eq!(awake[1]["text"], "It's done.");
        assert_eq!(
            (&awake[2]["step"], &awake[2]["past"]),
            (&json!("t1"), &json!(true))
        );
        let asleep = told(Some("the agent is asleep"), 2);
        assert_eq!(asleep[0]["text"], "It's done.");
        assert_eq!(asleep[1]["away"], "the agent is asleep");
        let _ = std::fs::remove_dir_all(&d);
    }
}
