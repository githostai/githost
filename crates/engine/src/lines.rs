//! Where review comments' lines are in a pull request's head now (githost#849), the code action
//! `lines`. Each is placed from where it was first written, never from where the last push left it, so
//! the answer is the same whichever order pushes are read in, and a comment outdated by one push is
//! placed again once a later one brings its lines back.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gix::ObjectId;
use serde_json::{Value, json};

use crate::Res;
use crate::api::{Out, oid};
use crate::code::{Caps, merge_base_capped, or_missed, walk_commits};
use crate::linediff::{LineDiff, Whitespace};
use crate::review::{Side, binary};

/// The most comments one call places.
const MOST: usize = 300;
/// The most bytes of files one call reads. What's past it isn't placed.
const BYTES: usize = 32 << 20;
/// How long one call's walks for merge bases may take in all, and how many commits each may read.
const TIME: Duration = Duration::from_secs(10);
const COMMITS: usize = 300_000;

/// `{base, head, comments: [{commit, base?, path, side?, start?, line, last?: {commit, base?, start?, line},
/// applied?: {oid, text}}]}` → `[{start, line} | null]`, in order. `commit`, `start` and `line` are where a
/// comment was written; one on the LEFT is on the text at the merge base of `base` (its own, or else the
/// call's) and `commit`. `last` is where it was placed since, in the same terms: it's gone by only when what
/// the comment was written on can't be read, as when a rewritten branch's old commits are no longer kept.
///
/// Null for one that isn't in the pull request as it was written:
/// - one of its lines changed, or a line was added among them;
/// - its file is gone, moved or isn't text, or neither its commit nor `last`'s can be read;
/// - its line isn't one the diff from the merge base to `head` shows, where a page has nowhere to put it;
/// - its suggestion was applied: `applied.oid` is among `head`'s commits that `base` doesn't have, or the file
///   already has `applied.text` around its lines (a rebase gives the commit another id);
/// - it's past what one call reads (BYTES, TIME).
///
/// 422 when `base` and `head` themselves are too far apart.
pub(crate) fn action(g: &gix::Repository, o: &Value) -> Res<Out> {
    place(g, o, BYTES)
}

fn place(g: &gix::Repository, o: &Value, bytes: usize) -> Res<Out> {
    let (base, head) = (oid(o, "base")?, oid(o, "head")?);
    let asked = o.get("comments").and_then(Value::as_array).ok_or("comments required")?;
    if asked.len() > MOST {
        return Err(format!("at most {MOST} comments").into());
    }
    let asked = asked.iter().map(Asked::of).collect::<Res<Vec<_>>>()?;
    let started = Instant::now();
    let left = || TIME.saturating_sub(started.elapsed());
    let from = match merge_base_capped(g, base, head, left(), COMMITS) {
        Ok(mb) => mb,
        Err(v) => return Ok(Out::Json(422, v)),
    };
    // Past the walk's limits, whether a suggestion was applied isn't known: none is offered again.
    let own: Option<HashSet<ObjectId>> = if asked.iter().any(|a| a.applied.is_some()) {
        let caps = Caps::new(g, left(), COMMITS);
        let walked = walk_commits(&caps, head, &[base]);
        match caps.timeout("finding a pull request's own commits", "") {
            Some(_) => None,
            None => Some(walked?.0.into_iter().map(|(_, id)| id).collect()),
        }
    } else {
        Some(HashSet::new())
    };
    let mut files = Files { g, left: Cell::new(bytes), texts: HashMap::new(), at: HashMap::new() };
    let mut diffs: HashMap<(ObjectId, ObjectId), Rc<Vec<Hunk>>> = HashMap::new();
    let mut bases: HashMap<(ObjectId, ObjectId), Option<ObjectId>> = HashMap::new();
    let mut hunks_of = |files: &mut Files<'_>, old: Option<ObjectId>, new: Option<ObjectId>| -> Res<Option<Rc<Vec<Hunk>>>> {
        let null = ObjectId::null(gix::hash::Kind::Sha1);
        let key = (old.unwrap_or(null), new.unwrap_or(null));
        if let Some(d) = diffs.get(&key) {
            return Ok(Some(d.clone()));
        }
        let mut text = |id: Option<ObjectId>| id.map_or(Ok(Some(Rc::new(Vec::new()))), |id| files.text(id));
        let (Some(a), Some(b)) = (text(old)?, text(new)?) else { return Ok(None) };
        let d = Rc::new(LineDiff::new(&a, &b, Whitespace::Shown).changes());
        diffs.insert(key, d.clone());
        Ok(Some(d))
    };
    let mut out = Vec::with_capacity(asked.len());
    for a in &asked {
        out.push(
            (|| -> Res<Option<(usize, usize)>> {
                let now = match a.side {
                    Side::Right => Some(head),
                    Side::Left => from,
                };
                let mut read = None;
                for w in std::iter::once(&a.written).chain(&a.last) {
                    if !files.commit(w.commit) {
                        continue;
                    }
                    let was = match a.side {
                        Side::Right => Some(w.commit),
                        Side::Left => {
                            let b = w.base.unwrap_or(base);
                            if !files.commit(b) {
                                continue;
                            }
                            *bases.entry((b, w.commit)).or_insert_with(|| if left().is_zero() { None } else { merge_base_capped(g, b, w.commit, left(), COMMITS).ok().flatten() })
                        }
                    };
                    if let Some(was) = was {
                        read = Some((was, w));
                        break;
                    }
                }
                let (Some((was, w)), Some(now)) = (read, now) else { return Ok(None) };
                let (Some(old), Some(new)) = (files.blob(was, &a.path)?, files.blob(now, &a.path)?) else { return Ok(None) };
                let Some(text) = files.text(new)? else { return Ok(None) };
                let moves = if old == new { Rc::new(Vec::new()) } else { match hunks_of(&mut files, Some(old), Some(new))? { Some(h) => h, None => return Ok(None) } };
                let lines: Vec<&[u8]> = text.split_inclusive(|b| *b == b'\n').collect();
                let Some(at) = moved(&moves, w.start - 1..w.line).filter(|at| at.end <= lines.len()) else { return Ok(None) };
                // Where the pull request's own diff shows it.
                let before = match from {
                    Some(c) => files.blob(c, &a.path)?,
                    None => None,
                };
                let after = files.blob(head, &a.path)?;
                let Some(shown) = hunks_of(&mut files, before, after)? else { return Ok(None) };
                if !shows(&shown, a.side, at.end - 1) {
                    return Ok(None);
                }
                if let Some((by, suggested)) = &a.applied
                    && (own.as_ref().is_none_or(|own| own.contains(by)) || already(&lines, &at, suggested))
                {
                    return Ok(None);
                }
                Ok(Some((at.start + 1, at.end)))
            })()?
            .map_or(Value::Null, |(start, line)| json!({"start": a.written.ranged.then_some(start), "line": line})),
        );
    }
    Ok(Out::Json(200, Value::Array(out)))
}

struct Asked {
    path: String,
    side: Side,
    written: Place,
    last: Option<Place>,
    /// The commit that applied its suggestion, and the suggestion.
    applied: Option<(ObjectId, String)>,
}

/// Where a comment was at one commit.
struct Place {
    commit: ObjectId,
    base: Option<ObjectId>,
    /// 1-based, `line` too: its first and last line, the same for one on a single line.
    start: usize,
    line: usize,
    /// Whether it named a first line.
    ranged: bool,
}

impl Place {
    fn of(c: &Value) -> Res<Place> {
        let number = |k: &str| -> Res<Option<usize>> {
            match c.get(k) {
                None | Some(Value::Null) => Ok(None),
                Some(v) => Ok(Some(v.as_u64().and_then(|n| usize::try_from(n).ok()).filter(|n| *n > 0).ok_or_else(|| format!("{k} must be a line's number"))?)),
            }
        };
        let line = number("line")?.ok_or("line required")?;
        let first = number("start")?;
        let start = first.unwrap_or(line);
        if start > line {
            return Err("start is past line".into());
        }
        Ok(Place {
            commit: oid(c, "commit")?,
            base: if c.get("base").is_some_and(|b| !b.is_null()) { Some(oid(c, "base")?) } else { None },
            start,
            line,
            ranged: first.is_some(),
        })
    }
}

impl Asked {
    fn of(c: &Value) -> Res<Asked> {
        Ok(Asked {
            path: c.get("path").and_then(Value::as_str).ok_or("path required")?.trim_matches('/').to_owned(),
            side: Side::parse(c.get("side").and_then(Value::as_str))?,
            written: Place::of(c)?,
            last: c.get("last").filter(|l| !l.is_null()).map(Place::of).transpose()?,
            applied: match c.get("applied") {
                None | Some(Value::Null) => None,
                Some(a) => Some((oid(a, "oid")?, a.get("text").and_then(Value::as_str).ok_or("applied.text required")?.to_owned())),
            },
        })
    }
}

/// Lines `before` of the old text became lines `after` of the new one, both 0-based.
pub(crate) type Hunk = (std::ops::Range<usize>, std::ops::Range<usize>);

/// Where the old text's lines `at` are in the new one, when none of them changed and nothing was added among them.
fn moved(hunks: &[Hunk], at: std::ops::Range<usize>) -> Option<std::ops::Range<usize>> {
    let (mut start, mut end) = (at.start, at.end);
    for (before, after) in hunks {
        if before.end <= at.start {
            // Hunks are in order, so what's added so far is never less than what's taken away.
            start = start + after.len() - before.len();
            end = end + after.len() - before.len();
        } else if before.start < at.end {
            return None;
        } else {
            break;
        }
    }
    Some(start..end)
}

/// Whether a diff of `hunks` shows line `line` (0-based) of `side`, with the three lines around each change it shows.
fn shows(hunks: &[Hunk], side: Side, line: usize) -> bool {
    hunks.iter().any(|(before, after)| {
        let r = if side == Side::Left { before } else { after };
        line + 3 >= r.start && line < r.end + 3
    })
}

/// Whether `lines` have `suggested` around `at`, a suggestion that keeps those lines and adds to them. One that
/// changes or drops any of them, once applied, leaves nothing to find at all.
fn already(lines: &[&[u8]], at: &std::ops::Range<usize>, suggested: &str) -> bool {
    fn bare(l: &[u8]) -> &[u8] {
        let l = l.strip_suffix(b"\n").unwrap_or(l);
        l.strip_suffix(b"\r").unwrap_or(l)
    }
    let text = suggested.strip_suffix('\n').unwrap_or(suggested);
    let want: Vec<&[u8]> = text.split('\n').map(|l| bare(l.as_bytes())).collect();
    let more = want.len().saturating_sub(at.len());
    more > 0 && (0..=more.min(at.start)).any(|above| lines.get(at.start - above..at.start - above + want.len()).is_some_and(|have| have.iter().map(|l| bare(l)).eq(want.iter().copied())))
}

/// The files the comments are on, each read once.
struct Files<'a> {
    g: &'a gix::Repository,
    /// Bytes still to be read.
    left: Cell<usize>,
    texts: HashMap<ObjectId, Option<Rc<Vec<u8>>>>,
    at: HashMap<(ObjectId, String), Option<ObjectId>>,
}

impl Files<'_> {
    /// Whether `id` is a commit here. A rewritten branch's old one may be gone for good.
    fn commit(&self, id: ObjectId) -> bool {
        or_missed("a review comment's commit", self.g.find_commit(id)).is_some()
    }

    fn blob(&mut self, commit: ObjectId, path: &str) -> Res<Option<ObjectId>> {
        let key = (commit, path.to_owned());
        if let Some(b) = self.at.get(&key) {
            return Ok(*b);
        }
        let found = self.g.find_commit(commit)?.tree()?.lookup_entry_by_path(path)?.filter(|e| e.mode().is_blob() || e.mode().is_link()).map(|e| e.object_id());
        self.at.insert(key, found);
        Ok(found)
    }

    /// A file's text; None when it isn't text or there's no more to be read.
    fn text(&mut self, id: ObjectId) -> Res<Option<Rc<Vec<u8>>>> {
        if let Some(t) = self.texts.get(&id) {
            return Ok(t.clone());
        }
        let size = usize::try_from(self.g.find_header(id)?.size())?;
        let text = match self.left.get().checked_sub(size) {
            None => None,
            Some(left) => {
                self.left.set(left);
                Some(self.g.find_blob(id)?.take_data()).filter(|d| !binary(d)).map(Rc::new)
            }
        };
        self.texts.insert(id, text.clone());
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;

    fn body(lines: &[&str]) -> String {
        lines.iter().map(|l| format!("{l}\n")).collect()
    }

    fn ask(g: &gix::Repository, base: ObjectId, head: ObjectId, comments: Value) -> Vec<Value> {
        match action(g, &json!({"base": base.to_string(), "head": head.to_string(), "comments": comments})).unwrap() {
            Out::Json(200, Value::Array(v)) => v,
            _ => panic!("not placed"),
        }
    }

    fn on(commit: ObjectId, line: usize) -> Value {
        json!({"commit": commit.to_string(), "path": "a.txt", "line": line})
    }

    const EIGHT: [&str; 8] = ["1", "2", "3", "4", "5", "6", "7", "8"];

    /// A new file in the pull request, so its diff shows every line of it.
    fn pull(name: &str) -> (Repo, ObjectId, ObjectId) {
        let r = Repo::new(name);
        let base = r.commit("start.txt", "start\n", "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let first = r.commit("a.txt", &body(&EIGHT), "add a file");
        (r, base, first)
    }

    #[test]
    fn a_comment_stays_on_its_lines_while_others_change() {
        let (r, base, first) = pull("lines-moves");
        // Two lines for the second one: every line under it moves down by one.
        let head = r.commit("a.txt", &body(&["1", "two", "and a half", "3", "4", "5", "6", "7", "8"]), "take a suggestion");
        let g = r.open();
        let ranged = |start: usize, line: usize| json!({"commit": first.to_string(), "path": "a.txt", "start": start, "line": line});
        let got = ask(&g, base, head, json!([on(first, 1), on(first, 2), on(first, 7), ranged(3, 5), ranged(1, 3), on(first, 9), on(head, 3)]));
        assert_eq!(
            got,
            [
                json!({"start": null, "line": 1}),
                Value::Null,
                json!({"start": null, "line": 8}),
                json!({"start": 4, "line": 6}),
                // Its middle line changed; there's no line 9.
                Value::Null,
                Value::Null,
                json!({"start": null, "line": 3}),
            ]
        );
    }

    #[test]
    fn a_line_added_among_a_comments_own_outdates_it_and_one_beside_them_moves_it() {
        let (r, base, first) = pull("lines-among");
        let head = r.commit("a.txt", &body(&["1", "2", "3", "new", "4", "5", "6", "7", "8"]), "add a line");
        let g = r.open();
        let ranged = |start: usize, line: usize| json!({"commit": first.to_string(), "path": "a.txt", "start": start, "line": line});
        assert_eq!(ask(&g, base, head, json!([ranged(3, 4), ranged(2, 3), ranged(4, 5)])), [Value::Null, json!({"start": 2, "line": 3}), json!({"start": 5, "line": 6})]);
    }

    #[test]
    fn a_comment_comes_back_with_its_lines() {
        let (r, base, first) = pull("lines-back");
        let changed = r.commit("a.txt", &body(&["1", "2", "3", "4", "5", "6", "seven", "8"]), "change it");
        let back = r.commit("a.txt", &body(&["0", "1", "2", "3", "4", "5", "6", "7", "8"]), "put it back, further down");
        let g = r.open();
        assert_eq!(ask(&g, base, changed, json!([on(first, 7)])), [Value::Null]);
        assert_eq!(ask(&g, base, back, json!([on(first, 7)])), [json!({"start": null, "line": 8})]);
    }

    #[test]
    fn a_file_or_a_commit_thats_gone_places_nothing_and_fails_nothing() {
        let (r, base, first) = pull("lines-gone");
        r.git(&["mv", "a.txt", "b.txt"]);
        let head = r.commit("c.txt", "c\n", "move the file");
        let g = r.open();
        let nowhere = json!({"commit": "1".repeat(40), "path": "c.txt", "line": 1});
        let there = json!({"commit": head.to_string(), "path": "c.txt", "line": 1});
        assert_eq!(ask(&g, base, head, json!([on(first, 1), nowhere, there])), [Value::Null, Value::Null, json!({"start": null, "line": 1})]);
    }

    #[test]
    fn a_comment_whose_commit_is_gone_goes_by_where_it_was_last() {
        let r = Repo::new("lines-last");
        let base = r.commit("a.txt", &body(&EIGHT), "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let before = r.commit("a.txt", &body(&["0", "1", "2", "3", "4", "5", "6", "8"]), "add a line and drop one");
        let head = r.commit("a.txt", &body(&["-1", "0", "1", "2", "3", "4", "5", "6", "8"]), "and another above");
        let g = r.open();
        let gone = "1".repeat(40);
        let c = |commit: &str, side: &str, line: usize, last: Value| json!({"commit": commit, "path": "a.txt", "side": side, "line": line, "last": last});
        let last = |line: usize| json!({"commit": before.to_string(), "base": base.to_string(), "start": null, "line": line});
        let at = |line: usize| json!({"start": null, "line": line});
        let mut lost_base = c(&before.to_string(), "LEFT", 3, last(7));
        lost_base["base"] = json!(gone);
        let ranged = json!({"commit": gone, "path": "a.txt", "start": 5, "line": 6, "last": {"commit": before.to_string(), "start": 1, "line": 2}});
        let got = ask(&g, base, head, json!([c(&gone, "RIGHT", 5, last(1)), c(&gone, "LEFT", 3, last(7)), lost_base, ranged, c(&gone, "RIGHT", 1, Value::Null)]));
        assert_eq!(got, [at(2), at(7), at(7), json!({"start": 2, "line": 3}), Value::Null]);
        // What it was written on can be read: that decides, whether its line still stands or changed.
        let first = base.to_string();
        assert_eq!(ask(&g, base, head, json!([c(&first, "RIGHT", 1, last(4)), c(&first, "RIGHT", 7, last(1))])), [at(3), Value::Null]);
    }

    #[test]
    fn only_a_line_the_pull_requests_diff_shows_is_placed() {
        let r = Repo::new("lines-shown");
        let twenty: Vec<String> = (1..=20).map(|i| i.to_string()).collect();
        let with = |first: &str, last: &str| {
            let mut l: Vec<&str> = twenty.iter().map(String::as_str).collect();
            (l[0], l[19]) = (first, last);
            body(&l)
        };
        let base = r.commit("a.txt", &with("1", "20"), "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let first = r.commit("a.txt", &with("one", "twenty"), "change both ends");
        let head = r.commit("a.txt", &with("one", "20"), "put the last line back");
        let g = r.open();
        // Three lines around a change are shown, as `hunks` answers them.
        let lines = [2, 4, 5, 17];
        let asked: Vec<Value> = lines.iter().map(|l| on(first, *l)).collect();
        let placed: Vec<bool> = ask(&g, base, head, json!(asked)).iter().map(|v| !v.is_null()).collect();
        assert_eq!(placed, [true, true, false, false]);
        let asked: Vec<Value> = lines.iter().map(|l| json!({"path": "a.txt", "line": l})).collect();
        let Out::Json(200, Value::Array(hunks)) = crate::api::hunks(&g, &json!({"base": base.to_string(), "head": head.to_string(), "mergeBase": true, "comments": asked})).unwrap() else { panic!("no hunks") };
        assert_eq!(hunks.iter().map(|v| !v.is_null()).collect::<Vec<_>>(), placed);
    }

    #[test]
    fn a_comment_on_the_old_side_follows_the_text_the_pull_request_starts_from() {
        let r = Repo::new("lines-left");
        let start = r.commit("a.txt", &body(&EIGHT), "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let first = r.commit("a.txt", &body(&["1", "2", "3", "4", "5", "6", "8"]), "drop the seventh line");
        let pushed = r.commit("a.txt", &body(&["1", "2", "3", "4", "5", "six", "8"]), "and change the sixth");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.txt", &body(&["0", "1", "2", "3", "4", "5", "6", "7", "8"]), "main adds a line above");
        r.git(&["checkout", "-q", "topic"]);
        r.git(&["reset", "-q", "--hard", "main"]);
        let rebased = r.commit("a.txt", &body(&["0", "1", "2", "3", "4", "5", "6", "8"]), "drop the seventh line");
        let g = r.open();
        let old = |line: usize| json!({"commit": first.to_string(), "path": "a.txt", "side": "LEFT", "line": line});
        // The push changed the file, and not the text the pull request started from, main's move or not.
        assert_eq!(ask(&g, start, pushed, json!([old(7)])), [json!({"start": null, "line": 7})]);
        assert_eq!(ask(&g, main, pushed, json!([old(7)])), [json!({"start": null, "line": 7})]);
        assert_eq!(ask(&g, main, rebased, json!([old(7)])), [json!({"start": null, "line": 8})]);
    }

    #[test]
    fn an_applied_suggestion_isnt_offered_again_until_its_change_is_gone() {
        let (r, base, first) = pull("lines-applied");
        let mut more = EIGHT.to_vec();
        more.insert(2, "and a half");
        let applied = r.commit("a.txt", &body(&more), "apply it");
        more[2] = "and two halves";
        let edited = r.commit("a.txt", &body(&more), "change what it added");
        let at = |head: ObjectId, line: usize, text: &str| {
            let g = r.open();
            let c = json!({"commit": first.to_string(), "path": "a.txt", "line": line, "applied": {"oid": applied.to_string(), "text": text}});
            ask(&g, base, head, json!([c])).remove(0)
        };
        assert_eq!(at(applied, 2, "2\nand a half"), Value::Null);
        // By its commit, whatever became of the lines it added.
        assert_eq!(at(edited, 2, "2\nand a half"), Value::Null);
        // Replayed as another commit: by its lines, under the comment's or over them.
        r.git(&["checkout", "-q", "-b", "replayed", &first.to_string()]);
        r.commit("other.txt", "other\n", "another change");
        more[2] = "and a half";
        let replayed = r.commit("a.txt", &body(&more), "apply it");
        assert_eq!(at(replayed, 2, "2\nand a half\n"), Value::Null);
        assert_eq!(at(replayed, 3, "and a half\r\n3"), Value::Null);
        // Gone with a force push: it can be applied again. So can one that only drops a line, which would have gone.
        r.git(&["checkout", "-q", "-b", "without", &first.to_string()]);
        let without = r.commit("other.txt", "something else\n", "another change");
        assert_eq!(at(without, 2, "2\nand a half"), json!({"start": null, "line": 2}));
        let g = r.open();
        let drops = json!({"commit": first.to_string(), "path": "a.txt", "start": 2, "line": 3, "applied": {"oid": applied.to_string(), "text": "2"}});
        assert_eq!(ask(&g, base, without, json!([drops])), [json!({"start": 2, "line": 3})]);
    }

    #[test]
    fn past_its_limits_a_call_places_what_it_read_and_refuses_too_many() {
        let (r, base, first) = pull("lines-limits");
        let small = r.commit("small.txt", "s\n", "a small file");
        let g = r.open();
        let c = json!([{"commit": small.to_string(), "path": "small.txt", "line": 1}, on(first, 1)]);
        let Out::Json(200, v) = place(&g, &json!({"base": base.to_string(), "head": small.to_string(), "comments": c}), 4).unwrap() else { panic!("not placed") };
        assert_eq!(v, json!([{"start": null, "line": 1}, null]));
        let many: Vec<Value> = (0..=MOST).map(|_| on(first, 1)).collect();
        assert!(action(&g, &json!({"base": base.to_string(), "head": small.to_string(), "comments": many})).is_err());
    }
}
