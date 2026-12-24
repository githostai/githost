//! What a session's subagents did, as githost is sent it (githost#612): Claude Code keeps each one's conversation
//! in a file of its own beside the session's, with a small file that says which call started it. githost keeps
//! each as one object under that call's id, so the session's page can open it from the call's row.
//!
//! Agents a workflow starts have no call of their own, and are in a folder further down: they're left out.
use crate::said::{Rules, Sent};
use crate::util::parse_time_ms;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A long one goes without its middle: what it was asked is at its start, and what it concluded at its end.
const START: usize = 1 << 20;
/// With `START` and the line between them, no more than githost takes at once (4 MiB).
const END: usize = (3 << 20) - 128;
/// Claude Code says one is finished a moment before it writes its last lines.
const QUIET: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Subagent {
    /// The id of the call that started it.
    pub call: String,
    pub file: PathBuf,
    pub size: u64,
    /// When it was last written, in ms since the epoch.
    pub written: i64,
    /// Claude Code has said it was done, and its last lines are in. It still says so of one that works again on
    /// another message: its last words tell (`Told::answered`).
    pub finished: bool,
}

/// Those whose files are in `folders`, by their call. A conversation that goes on in a copy may have one in both:
/// the longer is it.
pub fn of(folders: &[PathBuf], now: SystemTime) -> Vec<Subagent> {
    let mut found = BTreeMap::<String, Subagent>::new();
    for entry in folders
        .iter()
        .filter_map(|f| std::fs::read_dir(f).ok())
        .flat_map(|d| d.flatten())
    {
        let Some(s) = one(&entry.path(), now) else {
            continue;
        };
        if found.get(&s.call).is_none_or(|had| had.size < s.size) {
            found.insert(s.call.clone(), s);
        }
    }
    found.into_values().collect()
}

/// The one that `about`, an `agent-<id>.meta.json`, is of.
fn one(about: &Path, now: SystemTime) -> Option<Subagent> {
    let name = about.file_name()?.to_str()?.strip_suffix(".meta.json")?;
    let file = about.with_file_name(format!("{name}.jsonl"));
    let kept = std::fs::metadata(&file).ok()?;
    let about: Value = serde_json::from_slice(&std::fs::read(about).ok()?).ok()?;
    let call = about["toolUseId"].as_str().filter(|c| is_call(c))?;
    let written = kept.modified().ok()?;
    let quiet = now.duration_since(written).is_ok_and(|d| d >= QUIET);
    Some(Subagent {
        call: call.into(),
        file,
        size: kept.len(),
        written: ms(written)?,
        finished: about["finished"] == true && quiet,
    })
}

fn ms(at: SystemTime) -> Option<i64> {
    let since = at.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

/// Whether it can be part of an address as it is.
fn is_call(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What's sent of one.
#[derive(Debug, PartialEq, Eq)]
pub struct Told {
    pub text: Vec<u8>,
    /// Its last words are an answer, with nothing to follow. Cut off, they're a tool's answer, what it was asked,
    /// or Claude Code's note that it was interrupted.
    pub answered: bool,
}

/// The tool some subagents answer with, in place of words.
const HANDS_BACK: &str = "SubagentHandback";

/// Whether a subagent has answered once it wrote `goes`, having answered before it with the call `handed`.
fn answers(goes: &Value, handed: &mut Option<String>) -> bool {
    let parts = goes["message"]["content"].as_array();
    let of = |kind: &'static str| {
        parts
            .into_iter()
            .flatten()
            .filter(move |p| p["type"] == kind)
    };
    if goes["type"] == "assistant" {
        *handed = of("tool_use")
            .find(|p| p["name"] == HANDS_BACK)
            .and_then(|p| p["id"].as_str())
            .map(Into::into);
        return handed.is_some() || of("text").next().is_some() && of("tool_use").next().is_none();
    }
    // What Claude Code says to that call.
    handed.is_some() && of("tool_result").any(|p| p["tool_use_id"].as_str() == handed.as_deref())
}

/// What goes of the conversation in `file`, read a line at a time since one can be hundreds of MB: the same of
/// each line as of the session's own, and of a long one its start and its end, with how much is missing.
///
/// `rules`: on a person's machine, what Claude Code said of their data rules. It says nothing of a subagent's
/// lines, so they go by when they were written, and None goes unless all of them, and the file as it was read,
/// are from times it said none applied.
pub fn told(file: &Path, sent: &Sent, rules: Option<&Rules>) -> std::io::Result<Option<Told>> {
    told_within(file, sent, rules, START, END)
}

fn told_within(
    file: &Path,
    sent: &Sent,
    rules: Option<&Rules>,
    start: usize,
    end: usize,
) -> std::io::Result<Option<Told>> {
    let covered = |at: Option<i64>| rules.is_none_or(|r| at.is_some_and(|at| r.cleared(at)));
    let mut lines = BufReader::new(std::fs::File::open(file)?);
    let mut text = Vec::new();
    let mut last = VecDeque::<String>::new();
    let (mut held, mut left_out, mut answered) = (0, 0, false);
    let mut raw = Vec::new();
    let mut handed = None;
    while lines.read_until(b'\n', &mut raw)? > 0 {
        if let Some(goes) = sent.line(&raw) {
            if !covered(goes["timestamp"].as_str().and_then(parse_time_ms)) {
                return Ok(None);
            }
            answered = answers(&goes, &mut handed);
            let goes = format!("{goes}\n");
            if last.is_empty() && left_out == 0 && text.len() + goes.len() <= start {
                text.extend(goes.into_bytes());
            } else {
                held += goes.len();
                last.push_back(goes);
                while held > end
                    && let Some(gone) = last.pop_front()
                {
                    held -= gone.len();
                    left_out += gone.len();
                }
            }
        }
        raw.clear();
    }
    // Once it's read, so nothing was added to it later than this says.
    if !covered(ms(lines.get_ref().metadata()?.modified()?)) {
        return Ok(None);
    }
    if left_out > 0 {
        let gap = json!({ "type": "githost", "left_out": left_out });
        text.extend(format!("{gap}\n").into_bytes());
    }
    text.extend(last.into_iter().flat_map(String::into_bytes));
    Ok(Some(Told { text, answered }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::TestDir;

    const HOME: &str = "/Users/ada"; // paths-ok

    fn line(kind: &str, text: &str) -> String {
        json!({ "type": kind, "isSidechain": true, "agentId": "a", "message": {
            "content": [{ "type": "text", "text": text }]
        } })
        .to_string()
            + "\n"
    }

    fn sends(kind: &str, text: &str) -> String {
        json!({ "type": kind, "message": { "content": [{ "type": "text", "text": text }] } })
            .to_string()
            + "\n"
    }

    #[test]
    fn one_is_finished_once_claude_code_says_so_and_its_last_lines_are_in() {
        let d = TestDir::new("subagents-of");
        let (a, b) = (d.join("a"), d.join("b"));
        let put = |folder: &Path, id: &str, about: &str, text: &str| {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join(format!("agent-{id}.meta.json")), about).unwrap();
            std::fs::write(folder.join(format!("agent-{id}.jsonl")), text).unwrap();
        };
        put(&a, "1", r#"{"toolUseId":"toolu_1","finished":true}"#, "one");
        put(&a, "2", r#"{"toolUseId":"toolu_2"}"#, "two");
        // The same in a copy, with more in it. And those no call is known of, or whose id is no id.
        put(&b, "2", r#"{"toolUseId":"toolu_2"}"#, "two and more");
        put(&b, "3", r#"{"finished":true}"#, "three");
        put(&b, "4", r#"{"toolUseId":"../../x"}"#, "four");
        std::fs::write(b.join("agent-5.meta.json"), r#"{"toolUseId":"toolu_5"}"#).unwrap();
        let folders = [a, b, d.join("none")];
        let seen = |now| {
            of(&folders, now)
                .into_iter()
                .map(|s| (s.call, s.size, s.finished))
                .collect::<Vec<_>>()
        };
        let now = SystemTime::now();
        assert_eq!(
            seen(now),
            [("toolu_1".into(), 3, false), ("toolu_2".into(), 12, false)]
        );
        assert_eq!(
            seen(now + 2 * QUIET),
            [("toolu_1".into(), 3, true), ("toolu_2".into(), 12, false)]
        );
    }

    #[test]
    fn what_goes_is_what_goes_of_any_conversation() {
        let d = TestDir::new("subagents-told");
        let file = d.join("a.jsonl");
        let sent = Sent::from(HOME);
        let text = "{\"type\":\"mode\"}\n".to_string()
            + &line("user", &format!("Look in {HOME}/x, ask bob@example.com"))
            + &line("assistant", "Done");
        std::fs::write(&file, &text).unwrap();
        let goes = sends("user", "Look in ~/x, ask [email]") + &sends("assistant", "Done");
        let told_of = told(&file, &sent, None).unwrap().unwrap();
        assert_eq!(String::from_utf8(told_of.text).unwrap(), goes);
        assert!(told_of.answered);
        // Cut off: asked again and not answered, and a line that was still being written.
        std::fs::write(&file, text + &line("user", "And y?") + "{\"type\":\"assi").unwrap();
        let told_of = told(&file, &sent, None).unwrap().unwrap();
        let more = goes + &sends("user", "And y?");
        assert_eq!(String::from_utf8(told_of.text).unwrap(), more);
        assert!(!told_of.answered);
    }

    #[test]
    fn one_that_hands_its_answer_back_with_a_call_has_answered() {
        let uses = |id: &str, name: &str| {
            json!({ "type": "assistant", "message": {
                "content": [{ "type": "tool_use", "id": id, "name": name, "input": {} }]
            } })
        };
        let result = |id: &str| {
            json!({ "type": "user", "message": {
                "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }]
            } })
        };
        let asked = serde_json::from_str(&sends("user", "And y?")).unwrap();
        let mut handed = None;
        let mut seen = |line: &Value| answers(line, &mut handed);
        assert!(!seen(&uses("t1", "Read")));
        assert!(!seen(&result("t1")));
        assert!(seen(&uses("t2", HANDS_BACK)));
        assert!(seen(&result("t2")));
        // Sent on, it's at work again.
        assert!(!seen(&asked));
        assert!(!seen(&uses("t3", "Read")));
        assert!(!seen(&result("t2")));
    }

    #[test]
    fn what_was_typed_in_the_session_isnt_the_subagents() {
        let typed = |more: Value| {
            let mut a = json!({ "type": "queued_command", "prompt": "look" });
            a.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            json!({ "type": "attachment", "attachment": a }).to_string()
        };
        let sent = Sent::from(HOME);
        for typed_there in [
            json!({ "origin": { "kind": "unclassified" }, "forwardedIntent": { "source": "typed" } }),
            json!({ "origin": { "kind": "unclassified" } }),
            json!({}),
        ] {
            assert_eq!(sent.line(typed(typed_there).as_bytes()), None);
        }
        // Said to it while it was at work.
        let told = typed(json!({ "origin": { "kind": "coordinator" }, "isMeta": true }));
        let told = sent.line(told.as_bytes()).unwrap();
        assert_eq!(
            told["attachment"],
            json!({ "type": "queued_command", "prompt": "look" })
        );
    }

    #[test]
    fn on_a_persons_machine_it_goes_only_if_all_of_it_is_from_when_no_rule_applied() {
        let d = TestDir::new("subagents-rules");
        let file = d.join("a.jsonl");
        let sent = Sent::from(HOME);
        let at = |time: &str| {
            json!({ "type": "assistant", "timestamp": time, "message": {
                "content": [{ "type": "text", "text": "x" }]
            } })
            .to_string()
                + "\n"
        };
        let of = |s: &str| parse_time_ms(s).unwrap();
        let goes = |lines: &[&str], written: &str, times: Value| {
            std::fs::write(&file, lines.concat()).unwrap();
            let on = std::fs::File::options().append(true).open(&file).unwrap();
            on.set_modified(UNIX_EPOCH + Duration::from_millis(of(written) as u64))
                .unwrap();
            let rules = json!({ "now": "clear", "file": "n1", "spans": [], "times": times });
            let rules: Rules = serde_json::from_value(rules).unwrap();
            told(&file, &sent, Some(&rules)).unwrap().is_some()
        };
        let [t1, t2, t3, t4] = [1, 2, 3, 4].map(|n| format!("2026-12-22T10:00:0{n}.500Z"));
        let (one, two, four) = (at(&t1), at(&t2), at(&t4));
        let whole = json!([[of(&t1), of(&t4)]]);
        assert!(goes(&[&one, &two, &four], &t4, whole.clone()));
        // Claude Code couldn't say between the second and the fourth: each side of it was cleared.
        let parted = json!([[of(&t1), of(&t2)], [of(&t4), of(&t4) + 9]]);
        assert!(goes(&[&one, &two, &four], &t4, parted.clone()));
        assert!(!goes(&[&one, &at(&t3), &four], &t4, parted.clone()));
        assert!(!goes(&[&one, &two], &t3, parted));
        // The last moment before a stop, by a millisecond.
        let short = json!([[of(&t1), of(&t4) - 1]]);
        assert!(!goes(&[&one, &four], &t4, short.clone()));
        assert!(!goes(&[&one], &t4, short));
        // No time, or none that can be read, and a plugin that says no times.
        assert!(!goes(&[&one, &line("user", "x")], &t4, whole.clone()));
        assert!(!goes(&[&one, &at("soon")], &t4, whole));
        assert!(!goes(&[&one], &t1, json!([])));
    }

    #[test]
    fn a_long_one_goes_without_its_middle_and_says_how_much_is_missing() {
        let d = TestDir::new("subagents-long");
        let file = d.join("a.jsonl");
        let said: Vec<String> = (0..10).map(|n| n.to_string()).collect();
        let whole: String = said.iter().map(|t| line("user", t)).collect();
        std::fs::write(&file, whole).unwrap();
        let sent = Sent::from(HOME);
        let one = sends("user", "0").len();
        let goes = |start, end| {
            let told_of = told_within(&file, &sent, None, start, end)
                .unwrap()
                .unwrap();
            String::from_utf8(told_of.text).unwrap()
        };
        let some = |r: std::ops::Range<usize>| -> String {
            said[r].iter().map(|t| sends("user", t)).collect()
        };
        // Whole where both together have room, however it falls between them.
        assert_eq!(goes(2 * one, 8 * one), some(0..10));
        assert_eq!(goes(100 * one, 0), some(0..10));
        // Two and a half have room at the start, and three at the end.
        let gap = |n: usize| format!("{{\"type\":\"githost\",\"left_out\":{}}}\n", n * one);
        assert_eq!(
            goes(2 * one + one / 2, 3 * one),
            some(0..2) + &gap(5) + &some(7..10)
        );
        // A line longer than its room is left out whole.
        assert_eq!(goes(one, one - 1), some(0..1) + &gap(9));
        assert!(START + END + gap(usize::MAX / one).len() <= 4 << 20);
    }
}
