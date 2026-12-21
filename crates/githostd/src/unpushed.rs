//! What githost keeps of an agent's work that isn't pushed (program#474): each clone's files and how many lines,
//! so its page can still say what's only on this computer when the computer is off. Cut from a look at its folder
//! (`changes.rs`), without what the files say or a commit's subject.

use serde_json::{Value, json};

/// The most one report may be, as githost takes it (apps/auth/src/transcript/transcript-changes.ts), with room to spare.
const MOST: usize = 120 << 10;
/// While a turn goes on, looked at this often (s): a computer closed in the middle of one has said what was there.
const IN_TURN_SECS: i64 = 600;
/// A report githost didn't get is made again after this long (s), from a new look.
const AGAIN_SECS: i64 = 60;

/// A session's last look: when, how big its conversation was then, and what githost has.
#[derive(Default, Clone, Debug)]
pub struct Looked {
    pub at: i64,
    pub size: u64,
    /// The last report githost took. Compared, so one that says the same isn't sent.
    pub has: Option<Value>,
    /// The last one didn't reach it.
    pub owed: bool,
}

/// Whether it's time to look: a turn ended since the last look, or a turn has gone on for a while.
pub fn due(last: Option<&Looked>, in_turn: bool, size: u64, now: i64) -> bool {
    match last {
        None => true,
        Some(l) if l.owed => now - l.at >= AGAIN_SECS,
        Some(l) if in_turn => size != l.size && now - l.at >= IN_TURN_SECS,
        Some(l) => size != l.size,
    }
}

/// The report of a look: the files no remote has, at most as many as fit. `total` counts them all.
pub fn report(look: &Value) -> Value {
    let mut clones: Vec<(Value, Vec<Value>)> = look["clones"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            let files = c["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|f| f["pushed"] == json!(false))
                .map(|f| {
                    json!({ "path": f["path"], "was": f["was"], "added": f["added"], "deleted": f["deleted"],
                            "gone": f["gone"], "new": f["new"] })
                })
                .collect();
            let c = json!({ "path": c["path"], "branch": c["branch"], "commits": c["unpushed"]["commits"],
                            "total": c["unpushed"]["files"], "unsure": c["unsure"] });
            (c, files)
        })
        .collect();
    let size = |v: &Value| v.to_string().len() + 1;
    let mut all: usize = 64
        + clones
            .iter()
            .map(|(c, files)| 16 + size(c) + files.iter().map(size).sum::<usize>())
            .sum::<usize>();
    // From the longest list, its oldest change first: they're newest first.
    while all > MOST
        && let Some((_, files)) = clones.iter_mut().max_by_key(|(_, f)| f.len())
        && let Some(f) = files.pop()
    {
        all -= size(&f);
    }
    let clones: Vec<_> = clones
        .into_iter()
        .map(|(mut c, files)| {
            c["files"] = files.into();
            c
        })
        .collect();
    json!({ "clones": clones })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn look(n: usize, name: &str) -> Value {
        let files: Vec<_> = (0..n)
            .map(|i| {
                json!({ "path": format!("{name}{i}"), "was": null, "added": 1, "deleted": null, "gone": false,
                        "new": true, "committed": false, "pushed": i % 2 == 1, "mtime": 5 })
            })
            .collect();
        json!({ "clones": [{ "path": "app", "branch": "fix", "against": "origin/main", "files": files,
            "commits": [{ "id": "a", "at": 1, "subject": "not to be sent", "pushed": false }],
            "unpushed": { "files": 900, "commits": 1 }, "truncated": true, "unsure": true }] })
    }

    #[test]
    fn it_names_only_what_isnt_pushed_and_nothing_a_commit_says() {
        assert_eq!(
            report(&look(3, "f")),
            json!({ "clones": [{ "path": "app", "branch": "fix", "commits": 1, "total": 900, "unsure": true, "files": [
                { "path": "f0", "was": null, "added": 1, "deleted": null, "gone": false, "new": true },
                { "path": "f2", "was": null, "added": 1, "deleted": null, "gone": false, "new": true },
            ] }] })
        );
        assert_eq!(report(&json!({ "clones": [] })), json!({ "clones": [] }));
    }

    #[test]
    fn long_names_are_cut_to_what_githost_takes_and_the_count_stays_true() {
        let r = report(&look(300, &"d/".repeat(1500)));
        assert!(r.to_string().len() <= MOST);
        assert_eq!(r["clones"][0]["total"], 900);
        let n = r["clones"][0]["files"].as_array().unwrap().len();
        assert!(n > 30 && n < 150, "{n}");
    }

    #[test]
    fn it_looks_as_a_turn_ends_now_and_then_in_a_long_one_and_again_when_githost_missed_it() {
        let l = Looked {
            at: 1000,
            size: 5,
            has: None,
            owed: false,
        };
        assert!(due(None, false, 5, 1000));
        // Nothing said since.
        assert!(!due(Some(&l), false, 5, 9000));
        assert!(due(Some(&l), false, 6, 1001));
        assert!(!due(Some(&l), true, 6, 1599));
        assert!(due(Some(&l), true, 6, 1600));
        let owed = Looked { owed: true, ..l };
        assert!(!due(Some(&owed), false, 6, 1059));
        assert!(due(Some(&owed), false, 5, 1060));
    }
}
