//! What of a session's conversation is sent to githost: what its page shows, and nothing else.
//!
//! Claude Code's file holds more than the conversation: whose session it is, each request whole, what Claude
//! Code told the model. So a line that goes is built from the fields named here, and a type or field a later
//! Claude Code adds stays on the machine until it's named. In what goes, keys, email addresses and the
//! person's home folder are masked. githost's plugin sends the same of a conversation in the person's own
//! Claude Code window (plugins/githost/hooks/register.ts, `conversation`, `maskKnown` and `hideHome`), all but
//! what Claude Code's engine masks there, which nothing outside it can ask for. said-cases.json holds the two
//! to the same answers.
//!
//! The same line always gives the same bytes, so where githost's copy ends can be found again.
use crate::pictures::{self, Picture};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::ops::Range;
use std::sync::LazyLock;

/// A line of what's sent, by where it ends there and where the line it's from ends in the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct End {
    sent: usize,
    raw: usize,
}

/// What a session's plugin says of the data rules its Claude account is under, zero data retention say, and which
/// of its conversation it was told none applied to (plugins/githost/hooks/register.ts, `RulesSaid`).
#[derive(Clone, Debug, Deserialize)]
pub struct Rules {
    pub now: RulesNow,
    /// The conversation file `spans` is of, without `.jsonl`.
    pub file: String,
    /// Where Claude Code said none applied, each from a place in the file to another, in order.
    spans: Vec<(usize, usize)>,
    /// When it said none applied, each from one answer to another with no other answer, or none, in between: ms
    /// since the epoch, in order. For what's written in another file (subagents.rs). A plugin from before these
    /// says none.
    #[serde(default)]
    times: Vec<(i64, i64)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RulesNow {
    Clear,
    /// One applies, or did: a session stays held.
    Held,
    /// Claude Code doesn't say.
    Unknown,
}

impl Rules {
    /// Where nothing was said of `file`.
    pub fn unsaid(file: &str) -> Rules {
        Rules {
            now: RulesNow::Unknown,
            file: file.into(),
            spans: Vec::new(),
            times: Vec::new(),
        }
    }

    /// Whether Claude Code said none applied both before and after `at`, in ms, and nothing else meanwhile.
    pub fn cleared(&self, at: i64) -> bool {
        self.times.iter().any(|t| t.0 <= at && at <= t.1)
    }

    /// Whether `at` is past the last it said, so what it says next may still clear it.
    pub fn may_yet_clear(&self, at: i64) -> bool {
        self.times.last().is_none_or(|t| t.1 < at)
    }

    fn cover(&self, start: usize, end: usize) -> bool {
        self.spans.iter().any(|s| s.0 <= start && end <= s.1)
    }

    /// Why the line that starts at `start`, which none of `spans` has, stays on the computer: None while it may
    /// yet be covered.
    fn kept(&self, start: usize, waited: bool, last: bool) -> Option<&'static str> {
        let passed = self.spans.iter().any(|s| s.0 > start);
        match self.now {
            _ if passed => Some("rules-unknown"),
            RulesNow::Held => Some("data-rule"),
            RulesNow::Unknown if last => Some("rules-unknown"),
            _ if waited => Some("rules-unknown"),
            _ => None,
        }
    }
}

/// A line that says, in githost's copy, that what was said from a place in the conversation stayed here. githostd
/// keeps it in its record before it's sent, since the reason can be another by the next try, and githost may
/// have it though its answer was lost.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kept {
    /// The conversation file, without `.jsonl`, and where in it the first line that stayed starts.
    pub file: String,
    pub at: usize,
    /// `data-rule` or `rules-unknown`.
    pub why: String,
}

/// `Rules`, with what's known of the lines they don't cover.
#[derive(Clone, Copy, Debug)]
pub struct Under<'a> {
    pub rules: &'a Rules,
    /// Where the line that has waited long enough for them starts (`Said::waits`).
    pub waited: Option<usize>,
    /// Those already said, or about to be, in any file.
    pub kept: &'a [Kept],
}

impl Under<'_> {
    fn said_at(&self, at: usize) -> Option<&Kept> {
        self.kept
            .iter()
            .find(|k| k.at == at && k.file == self.rules.file)
    }

    /// Whether what was said just before `from` stayed here too, and githost's copy says so.
    fn told(&self, from: usize) -> bool {
        self.kept
            .iter()
            .filter(|k| k.file == self.rules.file && k.at < from)
            .any(|k| !self.rules.spans.iter().any(|s| s.0 < from && s.1 > k.at))
    }
}

/// What's sent of a stretch of a conversation file.
#[derive(Debug, Default)]
pub struct Said {
    pub text: Vec<u8>,
    ends: Vec<End>,
    /// Where the lines that were read end in the file: all the whole ones.
    read: usize,
    /// Where the line starts, in the whole file, that waits for Claude Code to say whether a data rule covers it.
    pub waits: Option<usize>,
    /// The lines in `text` that say something stayed here.
    pub kept: Vec<Kept>,
    /// The lines in `text` that name a picture: where each begins there, and where the line it's from is in
    /// the whole file. The pictures are read from it again as they're sent, so only one line's are held.
    pub pictured: Vec<(usize, Range<usize>)>,
}

impl Said {
    /// What's sent of `whole` past `from`, where a line begins. A line still being written waits for its end,
    /// unless the session is over (`last`). Where data rules are asked about (`under`), only what they were said
    /// not to cover goes, and a line of githost-runner's own says, once, where something stayed.
    pub fn of(whole: &[u8], from: usize, last: bool, home: &str, under: Option<Under<'_>>) -> Said {
        let home = Home::new(home);
        let mut said = Said::default();
        let mut told = under.is_some_and(|u| u.told(from));
        for line in whole[from..].split_inclusive(|&b| b == b'\n') {
            if !line.ends_with(b"\n") && !last {
                break;
            }
            let start = from + said.read;
            let goes = parsed(line).as_ref().and_then(conversation);
            let mut kept = None;
            if let Some(u) = under {
                if let Some(k) = u.said_at(start) {
                    kept = Some(k.clone());
                    told = true;
                } else if u.rules.cover(start, start + line.len()) {
                    told = false;
                } else if goes.is_some() && !told {
                    let Some(why) = u.rules.kept(start, u.waited == Some(start), last) else {
                        said.waits = Some(start);
                        break;
                    };
                    kept = Some(Kept {
                        file: u.rules.file.clone(),
                        at: start,
                        why: why.into(),
                    });
                    told = true;
                } else {
                    said.read += line.len();
                    continue;
                }
            }
            said.read += line.len();
            let goes = match (kept, goes) {
                (Some(k), _) => {
                    let line = json!({ "type": "githost", "kept": k.why });
                    said.kept.push(k);
                    line
                }
                (None, Some(goes)) => {
                    if names_a_picture(&goes) {
                        said.pictured
                            .push((said.text.len(), start..start + line.len()));
                    }
                    masked(goes, &home)
                }
                (None, None) => continue,
            };
            said.text.extend(goes.to_string().into_bytes());
            said.text.push(b'\n');
            said.ends.push(End {
                sent: said.text.len(),
                raw: said.read,
            });
        }
        said
    }

    /// `line`, whole and as it is, before all of it.
    pub fn begin_with(&mut self, line: &str) {
        self.text.splice(0..0, line.bytes());
        for e in &mut self.ends {
            e.sent += line.len();
        }
        for p in &mut self.pictured {
            p.0 += line.len();
        }
        self.ends.insert(
            0,
            End {
                sent: line.len(),
                raw: 0,
            },
        );
    }

    /// Where the line that `sent` bytes end in, or after, ended in the file, and how much of what's sent that
    /// is. After the last one, all that was read, as nothing in the rest goes.
    pub fn place(&self, sent: usize) -> (usize, usize) {
        if sent >= self.text.len() {
            return (self.read, self.text.len());
        }
        match self.ends.iter().rev().find(|e| e.sent <= sent) {
            Some(e) => (e.raw, e.sent),
            None => (0, 0),
        }
    }

    /// Whether githost's copy can end `sent` bytes into this: at a line's end, or where a line longer than a
    /// `piece` was cut.
    pub fn ends_at(&self, sent: usize, piece: usize) -> bool {
        sent <= self.text.len() && (sent - self.place(sent).1).is_multiple_of(piece)
    }
}

/// What's sent of a line on its own, for a conversation that isn't sent as it grows (subagents.rs).
pub struct Sent {
    home: Home,
}

impl Sent {
    pub fn from(home: &str) -> Sent {
        Sent {
            home: Home::new(home),
        }
    }

    /// What goes of a subagent's `line`. None where nothing does.
    pub fn line(&self, line: &[u8]) -> Option<Value> {
        let line = parsed(line)?;
        // Claude Code also puts what was typed in the session in its subagents' files, which wasn't said to them.
        // Named by what goes, so that nothing more does where it's written another way later.
        if line["type"] == "attachment" && !from_coordinator(&line["attachment"]) {
            return None;
        }
        Some(masked(conversation(&line)?, &self.home))
    }
}

/// Every part of the tool answers in a line, Claude Code's own or what's sent of it.
fn answered(line: &Value) -> impl Iterator<Item = &Value> {
    let parts = line["message"]["content"].as_array().into_iter().flatten();
    parts
        .filter(|p| p["type"] == "tool_result")
        .filter_map(|p| p["content"].as_array())
        .flatten()
}

fn names_a_picture(goes: &Value) -> bool {
    answered(goes).any(|b| b["picture"].is_string())
}

/// The pictures in a line of Claude Code's file, those `pictured` says are named in what's sent of it.
pub fn pictures_in(line: &[u8]) -> Vec<Picture> {
    let Some(line) = parsed(line) else {
        return vec![];
    };
    answered(&line)
        .filter(|b| b["type"] == "image")
        .filter_map(pictures::of)
        .collect()
}

/// A line's JSON. Claude Code writes half a character where it cut a text inside one, which is JSON to
/// JavaScript and not here: it's read as the character for one that can't be.
fn parsed(line: &[u8]) -> Option<Value> {
    let line = String::from_utf8_lossy(line);
    serde_json::from_str(&line)
        .or_else(|_| serde_json::from_str(&whole_characters(&line)))
        .ok()
}

/// JSON text with each escaped half of a character, on its own, as U+FFFD.
fn whole_characters(json: &str) -> String {
    let unit = |s: &str| -> Option<u32> {
        let hex = s.strip_prefix("\\u")?.get(..4)?;
        u32::from_str_radix(hex, 16).ok()
    };
    let mut out = String::with_capacity(json.len());
    let mut rest = json;
    while let Some(at) = rest.find('\\') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let take = match unit(rest) {
            Some(0xD800..=0xDBFF)
                if unit(&rest[6..]).is_some_and(|u| (0xDC00..=0xDFFF).contains(&u)) =>
            {
                12
            }
            Some(0xD800..=0xDFFF) => {
                out.push('\u{FFFD}');
                rest = &rest[6..];
                continue;
            }
            Some(_) => 6,
            None => 1 + rest[1..].chars().next().map_or(0, char::len_utf8),
        };
        out.push_str(&rest[..take]);
        rest = &rest[take..];
    }
    out + rest
}

/// `fields` of `from`, those it has.
fn picked(from: &Value, fields: &[&str]) -> Map<String, Value> {
    fields
        .iter()
        .filter_map(|f| Some((f.to_string(), from.get(f)?.clone())))
        .collect()
}

fn with(mut fields: Map<String, Value>, name: &str, value: Value) -> Option<Value> {
    fields.insert(name.into(), value);
    Some(Value::Object(fields))
}

/// What's sent of a line, or None where its page shows nothing of it.
fn conversation(line: &Value) -> Option<Value> {
    let when = picked(line, &["type", "timestamp", "cwd"]);
    let kind = line["type"].as_str()?;
    match kind {
        "system" => {
            return (line["subtype"] == "compact_boundary")
                .then(|| with(when, "subtype", line["subtype"].clone()))?;
        }
        "attachment" => {
            let a = &line["attachment"];
            let prompt = match a["type"].as_str()? {
                "queued_command" => told_in(a["prompt"].as_str()?),
                "hook_additional_context" => told_in(&given_beside(&a["content"])),
                _ => return None,
            };
            // Given beside the prompt that began a turn or in the middle of one, it's read the same.
            return (!prompt.is_empty()).then(|| {
                with(
                    when,
                    "attachment",
                    json!({ "type": "queued_command", "prompt": prompt }),
                )
            })?;
        }
        "user" | "assistant" => {}
        _ => return None,
    }
    if !line["message"].is_object() {
        return None;
    }
    let mut parts: Vec<Value> = match &line["message"]["content"] {
        Value::Array(parts) => parts.iter().filter_map(part).collect(),
        Value::String(text) => vec![json!({ "type": "text", "text": text })],
        _ => vec![],
    };
    if kind == "user" {
        if parts.iter().any(|p| p["type"] == "tool_result") {
            parts.retain(|p| p["type"] == "tool_result");
        } else if line["isSidechain"] == true && from_coordinator(line) {
            // What a subagent was told more, once it had finished: a line of Claude Code's own, with those words in it.
            parts = texts(&parts, |t| told_in(told_more(t)));
        } else if line["isMeta"] == true {
            // Claude Code's own words to the model, but for githost's own among them, which its page shows.
            parts.retain(|p| p["type"] == "text");
            let githosts = |p: &Value| p["text"].as_str().is_some_and(|t| HOOK_SAID.is_match(t));
            if line["hookText"] != true || parts.is_empty() || !parts.iter().all(githosts) {
                return None;
            }
            let mut out = when;
            out.insert("isMeta".into(), true.into());
            out.insert("hookText".into(), true.into());
            return with(out, "message", json!({ "content": parts }));
        } else if line["isCompactSummary"] == true {
            let mut out = when;
            out.insert("isCompactSummary".into(), true.into());
            return with(out, "message", json!({ "content": "" }));
        } else {
            parts = texts(&parts, told_in);
        }
    }
    (!parts.is_empty()).then(|| with(when, "message", json!({ "content": parts })))?
}

/// The deliveries githost's plugin gave beside a prompt that was starting a turn anyway (its `besideText`), such as
/// what somebody wrote while the agent was starting (githost#874). Claude Code writes them as a hook's context.
/// Empty for any other hook's, and what the plugin tells the agent of itself before them stays.
fn given_beside(content: &Value) -> String {
    let given = |text: &Value| {
        let words = text.as_str()?.strip_prefix(BESIDE)?;
        let at = match words.starts_with(DELIVERY) {
            true => 0,
            false => words.find(&format!("\n{DELIVERY}"))? + 1,
        };
        Some(words[at..].to_string())
    };
    let texts = content.as_array().into_iter().flatten();
    texts.filter_map(given).collect::<Vec<_>>().join("\n\n")
}

/// The texts among `parts`, each as `words` has it, but for those it leaves nothing of.
fn texts(parts: &[Value], words: impl Fn(&str) -> String) -> Vec<Value> {
    parts
        .iter()
        .filter_map(|p| p["text"].as_str())
        .map(words)
        .filter(|t| !t.is_empty())
        .map(|t| json!({ "type": "text", "text": t }))
        .collect()
}

/// Whether the conversation that started a subagent said this to it, by Claude Code's `origin`.
fn from_coordinator(said: &Value) -> bool {
    said["origin"]["kind"] == "coordinator"
}

/// What a subagent that had finished was told, out of what Claude Code 2.1.355 puts around it. Worded any other
/// way, the whole of it.
fn told_more(text: &str) -> &str {
    let Some(words) = text.strip_prefix("The coordinator sent a message while you were working:\n")
    else {
        return text;
    };
    words
        .strip_suffix("\n\nAddress this before completing your current task.")
        .unwrap_or(words)
}

/// One part of a message, with only the fields its page shows.
fn part(b: &Value) -> Option<Value> {
    match b["type"].as_str()? {
        "text" => Some(json!({ "type": "text", "text": b["text"].as_str()? })),
        "thinking" => Some(json!({ "type": "thinking", "thinking": b["thinking"].as_str()? })),
        "tool_use" => Some(Value::Object(picked(b, &["type", "id", "name", "input"]))),
        "tool_result" => {
            let mut out = picked(b, &["type", "tool_use_id"]);
            out.insert("is_error".into(), (b["is_error"] == true).into());
            with(out, "content", answer(&b["content"]))
        }
        _ => None,
    }
}

/// A tool's answer as its page shows it: its text, and which picture was where.
fn answer(content: &Value) -> Value {
    match content {
        Value::String(_) => content.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|b| {
                if b["type"] == "image" {
                    return Some(pictures::named(b));
                }
                Some(json!({ "type": "text", "text": b["text"].as_str()? }))
            })
            .collect(),
        _ => "".into(),
    }
}

/// Claude Code's own wrappers: a slash command and what it printed, which was for the person, and a background
/// task's return.
const MACHINERY: [&str; 7] = [
    "<command-name>",
    "<command-message>",
    "<command-args>",
    "<local-command-stdout>",
    "<local-command-stderr>",
    "<local-command-caveat>",
    "<task-notification>",
];
/// Claude Code's word that something it ran in the background is over: which call started that, and how it ended.
static OVER: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^<task-notification>[\s\S]*?<tool-use-id>([A-Za-z0-9_-]+)</tool-use-id>[\s\S]*?<status>([A-Za-z0-9_]+)</status>",
    )
});
/// githost's own words in a hook's feedback.
static HOOK_SAID: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?:[A-Za-z]+ hook feedback:\n)?githost:"));
/// How what githost itself gives an agent begins: others' words, quoted line by line.
const DELIVERED: [&str; 5] = [
    "githost: ",
    "githost delivery ",
    "githost goal ",
    "githost role ",
    "githost budget ",
];
const DELIVERY: &str = "githost delivery ";
/// What the plugin says before what it gives beside a prompt.
const BESIDE: &str = "The githost plugin, with what piled up while you worked: ";
const REMINDER: &str = "<system-reminder>";
const REMINDER_END: &str = "</system-reminder>";
const OUTPUTS: [&str; 2] = ["<bash-stdout>", "<bash-stderr>"];
/// What says, in the page's row, that something was kept here.
const KEPT_REMINDER: &str = "<system-reminder></system-reminder>";
const KEPT_OUTPUT: &str = "<bash-stdout></bash-stdout>";

/// What's kept of Claude Code's own words: only that something it ran is over, for the agent's page (#884).
fn over_in(words: &str) -> String {
    OVER.captures(words).map_or_else(String::new, |c| {
        format!(
            "<task-notification><tool-use-id>{}</tool-use-id><status>{}</status></task-notification>",
            &c[1], &c[2]
        )
    })
}

/// Words the agent was given, without Claude Code's own; empty where they're all its own. The reminders before
/// them go unsaid, as on the page. Further on, in what githost gave it, only a tag that starts a line is Claude
/// Code's, since each line of someone's words is quoted. Anywhere else a tag can't be told from somebody's
/// words, so what's in it is kept here, and the row says so. What a command typed with `!` printed is kept from
/// where it starts, since an output can hold any text, these tags as well.
fn told_in(text: &str) -> String {
    let space = |c: char| c.is_whitespace() || c == '\u{feff}';
    let mut words = text;
    while let Some((_, after)) = words
        .trim_start_matches(space)
        .strip_prefix(REMINDER)
        .and_then(|r| r.split_once(REMINDER_END))
    {
        words = after;
    }
    let words = words.trim_matches(space);
    if MACHINERY.iter().any(|m| words.starts_with(m)) {
        return over_in(words);
    }
    let delivered = DELIVERED.iter().any(|d| words.starts_with(d));
    let mut out = String::new();
    // Before `kept`, it's in `out` already.
    let (mut kept, mut at) = (0, 0);
    while let Some(next) = words[at..].find('<').map(|i| at + i) {
        at = next + 1;
        let tag = &words[next..];
        let output = OUTPUTS.iter().any(|t| tag.starts_with(t));
        if (delivered && !words[..next].ends_with('\n')) || !(output || tag.starts_with(REMINDER)) {
            continue;
        }
        out.push_str(&words[kept..next]);
        if output {
            return out + KEPT_OUTPUT;
        }
        out.push_str(KEPT_REMINDER);
        let Some(end) = tag.find(REMINDER_END) else {
            return out;
        };
        kept = next + end + REMINDER_END.len();
        at = kept;
    }
    out + &words[kept..]
}

/// A value with every text in it masked, and every name of a field.
fn masked(value: Value, home: &Home) -> Value {
    match value {
        Value::String(s) => Value::String(mask(&home.hide(&s))),
        Value::Array(a) => a.into_iter().map(|v| masked(v, home)).collect(),
        Value::Object(o) => Value::Object(
            o.into_iter()
                .map(|(k, v)| (mask(&home.hide(&k)), masked(v, home)))
                .collect(),
        ),
        other => other,
    }
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a pattern of ours")
}

/// The person's home folder, whose name is often theirs, wherever a path has it.
struct Home {
    path: Option<Regex>,
    /// As Claude Code names a project's folder by its path, every other character a dash.
    dashed: Option<Regex>,
}

impl Home {
    fn new(home: &str) -> Home {
        let bare = home.trim_end_matches(['/', '\\']);
        if bare.len() < 2 {
            return Home {
                path: None,
                dashed: None,
            };
        }
        let separators = regex(r"[/\\]+");
        // A separator may be doubled, escaped, as JSON in a string has it, or percent-encoded.
        let path = separators
            .split(bare)
            .map(regex::escape)
            .collect::<Vec<_>>()
            .join(r"(?:\\*/|(?:\\|%5c)+|%2f)");
        let dashed: String = bare
            .encode_utf16()
            .map(|u| match u8::try_from(u) {
                Ok(b) if b.is_ascii_alphanumeric() => b as char,
                _ => '-',
            })
            .collect();
        Home {
            path: Some(regex(&format!("(?i){path}"))),
            // One folder deep (/root), it would be found in ordinary words.
            dashed: (dashed.rfind('-') > Some(0))
                .then(|| regex(&format!("(?i){}", regex::escape(&dashed)))),
        }
    }

    fn hide(&self, text: &str) -> String {
        // The folder's name whole, and not the start of a longer one.
        let whole = |text: &str, end: usize| {
            !text[end..]
                .chars()
                .next()
                .is_some_and(|c| c == '_' || c.is_alphanumeric())
        };
        let mut out = text.to_string();
        for (pattern, stands) in [(&self.path, "~"), (&self.dashed, "-home")] {
            if let Some(pattern) = pattern {
                out = replaced(pattern, &out, |text, start, end| {
                    if whole(text, end) {
                        Found::Put(start, stands.into())
                    } else {
                        Found::Not(end)
                    }
                });
            }
        }
        out
    }
}

/// What to do with a match: put a text in its place, from a place in it on, or go on looking from a place.
enum Found {
    Put(usize, String),
    Not(usize),
}

/// `text` with `pattern`'s matches (by `text`, start and end) replaced as `with` says.
fn replaced(pattern: &Regex, text: &str, with: impl Fn(&str, usize, usize) -> Found) -> String {
    let mut out = String::new();
    let (mut kept, mut at) = (0, 0);
    while let Some(m) = pattern.find_at(text, at) {
        match with(text, m.start(), m.end()) {
            Found::Put(from, stands) => {
                out.push_str(&text[kept..from]);
                out.push_str(&stands);
                kept = m.end();
                at = kept;
            }
            Found::Not(next) => at = next,
        }
    }
    out + &text[kept..]
}

/// githost's own tokens (packages/lib/src/leaked.ts LEAK): the 43 characters after `gh<kind>_` or `github_pat_` are
/// the secret.
static GITHOST_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?:gh[pourcanwbm]_|github_pat_)[A-Za-z0-9_-]{43}\.[1-9][0-9]{0,5}\.[1-9][0-9]{0,15}")
});
/// Keys that say what they are by how they begin, as the plugin's KEY_PREFIXES.
static KNOWN_KEY: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        "(?:cfut_|cfat_|npm_|github_pat_|ghp_|cio|pypi-|sk-ant-api03-|sk-ant-oat01-|sk-ant-)[A-Za-z0-9_-]{20,}",
    )
});
/// How much of a known key says which kind it is.
static KEY_KIND: LazyLock<Regex> = LazyLock::new(|| {
    regex("^(?:cfut_|cfat_|npm_|github_pat_|ghp_|cio|pypi-|sk-ant-api03-|sk-ant-oat01-|sk-ant-)")
});
/// A held-back secret's stand-in (apps/engine/src/stand-in.ts).
static STAND_IN: LazyLock<Regex> = LazyLock::new(|| regex("githostStandIn[A-Za-z0-9_-]{20,}"));
/// An email address, anyone's: a letter or digit of any script, and an `@`, which may be encoded.
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    let encoded = "%(?:[0-35-9a-f][0-9a-f]|4[1-9a-f])";
    let name = format!(r"(?:[\p{{L}}\p{{N}}\p{{M}}_.+-]|{encoded})");
    let label = format!(r"(?:[\p{{L}}\p{{N}}\p{{M}}-]|{encoded})");
    regex(&format!(
        r"(?i){name}+(?:'{name}+)?(?:@|%40|\\+u0040)(?:{label}+\.)+\p{{L}}[\p{{L}}\p{{N}}\p{{M}}-]+"
    ))
});

/// Whether a known key may begin here: not inside a longer word, but right after a terminal's color code or an
/// escaped newline, whose last letter would otherwise hide it.
fn begins(before: &str) -> bool {
    let Some(last) = before
        .chars()
        .next_back()
        .filter(|c| *c == '_' || c.is_ascii_alphanumeric())
    else {
        return true;
    };
    match last {
        'n' | 'r' | 't' => before[..before.len() - 1].ends_with('\\'),
        'm' => before[..before.len() - 1]
            .trim_end_matches(|c: char| c == ';' || c.is_ascii_digit())
            .strip_suffix('[')
            .is_some_and(|b| {
                ["\u{1b}", "\\u001b", "\\x1b", "\\e"]
                    .iter()
                    .any(|e| b.ends_with(e))
            }),
        _ => false,
    }
}

/// githost's tokens, known keys, stand-ins and email addresses, written over with `*`, so a text keeps its shape.
fn mask(text: &str) -> String {
    let stars = |n: usize| "*".repeat(n);
    let out = replaced(&GITHOST_TOKEN, text, |t, start, end| {
        if t[end..].starts_with(|c: char| c.is_ascii_digit()) {
            return Found::Not(start + 1);
        }
        let secret = start
            + if t[start..].starts_with("github_pat_") {
                11
            } else {
                4
            };
        Found::Put(secret, stars(43) + &t[secret + 43..end])
    });
    let out = replaced(&KNOWN_KEY, &out, |t, start, end| {
        if !begins(&t[..start]) {
            // One may begin after a dash inside it.
            return Found::Not(t[start..end].find('-').map_or(end, |i| start + i + 1));
        }
        let kind = KEY_KIND
            .find(&t[start..end])
            .map_or(start, |k| start + k.end());
        Found::Put(kind, stars(end - kind))
    });
    let out = replaced(&STAND_IN, &out, |_, start, end| {
        Found::Put(start, stars(end - start))
    });
    replaced(&EMAIL, &out, |t, start, end| {
        // The letter of an escaped newline isn't the address's.
        let escaped =
            t[..start].ends_with('\\') && t[start..].starts_with(['b', 'f', 'n', 'r', 't']);
        let start = start + usize::from(escaped);
        if t[start..].starts_with(['@', '\\']) || t[start..].starts_with("%40") {
            return Found::Not(end);
        }
        // How a repository is named, and no one's address.
        let name = t[start..end].to_ascii_lowercase();
        if name.starts_with("git@") || name.starts_with("git%40") {
            return Found::Not(end);
        }
        Found::Put(start, "[email]".into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/Users/ada"; // paths-ok

    /// The cases with their placeholders filled in: secrets are made here, so none is in the file.
    fn cases() -> Vec<Value> {
        let secret = "aB3".repeat(15)[..43].to_string();
        let stand_in = "x7Q2".repeat(10);
        let filled = [
            ("$MASKEDTOKEN", format!("ghp_{}.1.4242", "*".repeat(43))),
            ("$MASKEDKEY", format!("sk-ant-api03-{}", "*".repeat(90))),
            ("$MASKEDSTANDIN", "*".repeat(54)),
            ("$TOKEN", format!("ghp_{secret}.1.4242")),
            (
                "$MASKEDFINE",
                format!("github_pat_{}.1.4242", "*".repeat(43)),
            ),
            ("$FINE", format!("github_pat_{secret}.1.4242")),
            ("$MASKEDOWN", format!("ghm_{}.1.4242", "*".repeat(43))),
            ("$OWN", format!("ghm_{secret}.1.4242")),
            ("$KEY", format!("sk-ant-api03-{}", "Zq9".repeat(30))),
            ("$STANDIN", format!("githostStandIn{stand_in}")),
            ("$HOME", HOME.to_string()),
        ]
        .iter()
        .fold(
            include_str!("said-cases.json").to_string(),
            |text, (name, value)| text.replace(name, value),
        );
        let all: Value = serde_json::from_str(&filled).unwrap();
        all["cases"].as_array().unwrap().clone()
    }

    fn lines(values: &[Value]) -> String {
        values.iter().map(|v| format!("{v}\n")).collect()
    }

    fn sent(raw: &str) -> Vec<Value> {
        String::from_utf8(Said::of(raw.as_bytes(), 0, false, HOME, None).text)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn user(text: &str) -> Value {
        json!({ "type": "user", "message": { "content": text } })
    }

    #[test]
    fn what_is_sent_is_what_the_plugin_sends() {
        for case in cases() {
            let what = &case["what"];
            if let Some(given) = case["lines"].as_array() {
                let sends = case["sends"].as_array().unwrap();
                assert_eq!(&sent(&lines(given)), sends, "{what}");
                assert!(!lines(sends).contains("STAYS"), "{what}");
            }
            for pair in case["texts"].as_array().into_iter().flatten() {
                let sends: Vec<Value> = pair[1]
                    .as_str()
                    .map(|t| json!({ "type": "user", "message": { "content": [{ "type": "text", "text": t }] } }))
                    .into_iter()
                    .collect();
                let given = user(pair[0].as_str().unwrap());
                assert_eq!(sent(&lines(&[given])), sends, "{what}: {}", pair[0]);
            }
        }
    }

    #[test]
    fn a_windows_home_is_hidden_as_a_path_is_written_there() {
        let home = Home::new(r"C:\People\ada");
        for (text, hidden) in [
            (r"C:\People\ada\x", r"~\x"),
            (r"C:\\People\\ada\\x", r"~\\x"),
            ("c:/People/ada/x", "~/x"),
            (r"\\?\C:\People\ada\x", r"\\?\~\x"),
            ("C:%5C%5CPeople%5C%5Cada", "~"),
            (r"C:\People\adam", r"C:\People\adam"),
        ] {
            assert_eq!(home.hide(text), hidden);
        }
        assert_eq!(
            Home::new("/root").hide("a -root flag, /root/x"),
            "a -root flag, ~/x"
        );
        assert_eq!(Home::new("").hide("/x"), "/x");
        // Nested JSON doubles its backslashes at every level: a long run mustn't hold the upload.
        let run = "\\".repeat(300_000) + "%5c".repeat(100_000).as_str();
        let began = std::time::Instant::now();
        for home in [HOME, r"C:\People\ada", r"\\server\ada"] {
            assert_eq!(Home::new(home).hide(&run), run);
        }
        let long = "a".repeat(1 << 20);
        assert_eq!(mask(&long), long);
        assert!(began.elapsed() < std::time::Duration::from_secs(20));
    }

    #[test]
    fn both_halves_of_a_claude_sign_in_are_masked() {
        for kind in ["oat01", "ort01"] {
            let secret = "Zq9".repeat(30);
            let said = mask(&format!(r#"{{"token":"sk-ant-{kind}-{secret}"}}"#));
            assert!(!said.contains("Zq9") && said.contains("sk-ant-"), "{said}");
        }
    }

    #[test]
    fn a_text_cut_inside_a_character_still_goes() {
        let raw =
            r#"{"type":"user","message":{"content":"a \ud83d b \ud83d\ude00 c \\ud83d \udc00"}}"#;
        let said = sent(&format!("{raw}\n"));
        assert_eq!(
            said[0]["message"]["content"][0]["text"],
            "a \u{fffd} b \u{1f600} c \\ud83d \u{fffd}"
        );
    }

    #[test]
    fn a_place_in_what_is_sent_is_found_in_the_file() {
        let one = lines(&[user("one")]);
        let kept = "{\"type\":\"mode\"}\n";
        let two = lines(&[user("two")]);
        let raw = format!("{kept}{one}{kept}{two}{kept}{{\"type\":\"us");
        let said = Said::of(raw.as_bytes(), 0, false, HOME, None);
        let first = said.text.iter().position(|&b| b == b'\n').unwrap() + 1;
        let after_one = kept.len() + one.len();
        assert_eq!(said.place(0), (0, 0));
        assert_eq!(said.place(first), (after_one, first));
        // Inside a line, the line's start: it goes again whole, or from where githost says.
        assert_eq!(said.place(first + 3), (after_one, first));
        // All of it: what follows and isn't sent needn't be read again, all but the unfinished line.
        let whole = raw.rfind('{').unwrap();
        assert_eq!(said.place(said.text.len()), (whole, said.text.len()));
        assert!(said.ends_at(0, 4096) && said.ends_at(first, 4096));
        assert!(!said.ends_at(first + 3, 4096) && !said.ends_at(said.text.len() + 1, 4096));
        assert!(said.ends_at(first + 4, 4));
        // Over, an unfinished line that isn't JSON goes nowhere, and one that is goes.
        assert_eq!(
            Said::of(raw.as_bytes(), 0, true, HOME, None).text,
            said.text
        );
        let ended = Said::of(two.trim_end().as_bytes(), 0, true, HOME, None);
        assert_eq!(ended.text.last(), Some(&b'\n'));
    }
}
