//! What the agents' folders on a person's computer, or in their codespace, hold that's saved nowhere else
//! (githost#778). githostd deletes none of them unasked, so githost's pages show them, and somebody deletes one on
//! what this says. So what couldn't be looked at is said, never left out, and a count is only of what was found:
//! what git ignores isn't seen, nor a clone inside `node_modules`.
//!
//! A look costs a walk of the whole folder, so githostd makes one when a folder may have changed: as its agent's
//! session ends, after its retire, as githostd starts, and as a codespace goes to sleep. Between those it says nothing.

use crate::ended::{Loose, loose};
use crate::left_here;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Folders told of. The rest are counted.
const MAX_FOLDERS: usize = 20;
/// Clones named in each. The rest are counted.
const MAX_CLONES: usize = 3;
/// What all of them may come to as JSON. Past it names go before folders do.
const MAX_BYTES: usize = 32 << 10;

/// One agent's folder, as it was at `looked_at`.
#[derive(Clone, Debug)]
pub struct Folder {
    pub agent: String,
    pub path: PathBuf,
    pub bytes: u64,
    /// When the agent's last session here ended, ms. None while one hasn't.
    pub last_used_at: Option<i64>,
    pub retired: bool,
    /// When the look began, ms: whatever is written during it counts as changed since.
    pub looked_at: i64,
    /// None where nobody looked, since the agent has a session here and may be changing it.
    pub found: Option<Found>,
}

#[derive(Clone, Debug)]
pub struct Found {
    loose: Loose,
    /// As `left_here::look` says it.
    unpushed: Value,
}

/// What's in `path` that's saved nowhere else, looked for until `until`.
pub fn look(path: &Path, host: &str, at: i64, until: Instant) -> Found {
    let unpushed = left_here::look(&[(path.to_path_buf(), Vec::new())], host, None, at, until);
    Found {
        loose: loose(path, until),
        unpushed,
    }
}

impl Folder {
    /// Whether anything may be here alone: something was found, or it couldn't look everywhere.
    fn holds(&self) -> bool {
        self.found.as_ref().is_some_and(|f| {
            let some = |k: &str| f.unpushed[k].as_u64() != Some(0);
            !f.loose.none()
                || f.unpushed["clones"]
                    .as_array()
                    .is_none_or(|c| !c.is_empty())
                || some("more")
                || some("unread")
                || f.unpushed["cut"] != json!(false)
        })
    }

    fn said(&self, clones: usize, names: bool) -> Value {
        let (loose, unpushed) = self.found.as_ref().map_or((Value::Null, Value::Null), |f| {
            let mut u = f.unpushed.clone();
            if let Some(all) = u["clones"].as_array_mut() {
                let past = all.len().saturating_sub(clones);
                all.truncate(clones);
                u["more"] = json!(u["more"].as_u64().unwrap_or(0) + past as u64);
            }
            let named: &[String] = if names { &f.loose.named } else { &[] };
            (
                json!({ "files": f.loose.files, "named": named, "whole": f.loose.whole }),
                u,
            )
        });
        json!({
            "agent": self.agent,
            "path": crate::trust::shown(&self.path),
            "bytes": self.bytes,
            "last_used_at": self.last_used_at,
            "looked_at": self.looked_at,
            "session": self.last_used_at.is_none(),
            "retired": self.retired,
            "loose": loose,
            "unpushed": unpushed,
        })
    }
}

/// The report's `agent_folders`: those that hold something saved nowhere else first, then the largest.
pub fn report(mut folders: Vec<Folder>) -> Value {
    folders.sort_by_key(|f| (!f.holds(), std::cmp::Reverse(f.bytes)));
    let all = folders.len();
    folders.truncate(MAX_FOLDERS);
    let of = |n: usize, clones: usize, names: bool| {
        let said: Vec<Value> = folders[..n].iter().map(|f| f.said(clones, names)).collect();
        json!({ "folders": said, "more": all - n })
    };
    let fits = |v: &Value| v.to_string().len() <= MAX_BYTES;
    let n = folders.len();
    let mut said = of(n, MAX_CLONES, true);
    if !fits(&said) {
        said = of(n, 0, true);
    }
    if !fits(&said) {
        said = of(n, 0, false);
    }
    for n in (0..n).rev() {
        if fits(&said) {
            break;
        }
        said = of(n, 0, false);
    }
    said
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn folder(agent: &str, bytes: u64, files: usize, name: &str) -> Folder {
        Folder {
            agent: agent.into(),
            path: PathBuf::from("/work").join(agent),
            bytes,
            last_used_at: Some(5),
            retired: false,
            looked_at: 9,
            found: Some(Found {
                loose: Loose {
                    files,
                    named: vec![name.to_string(); files.min(3)],
                    whole: true,
                },
                unpushed: json!({ "at": 9, "clones": [], "more": 0, "unread": 0, "cut": false }),
            }),
        }
    }

    fn agents(v: &Value) -> Vec<&str> {
        let all = v["folders"].as_array().unwrap().iter();
        all.map(|f| f["agent"].as_str().unwrap()).collect()
    }

    #[test]
    fn what_only_a_folder_has_comes_before_how_large_it_is() {
        let mut unseen = folder("ann/unseen", 1, 0, "");
        unseen.found.as_mut().unwrap().loose.whole = false;
        let v = report(vec![
            folder("ann/large", 900, 0, ""),
            folder("ann/notes", 2, 1, "notes.txt"),
            unseen,
        ]);
        assert_eq!(agents(&v), ["ann/notes", "ann/unseen", "ann/large"]);
        assert_eq!(v["more"], 0);
        assert_eq!(
            v["folders"][1]["loose"],
            json!({ "files": 0, "named": [], "whole": false })
        );
    }

    #[test]
    fn one_its_agent_works_in_says_nobody_looked() {
        let mut f = folder("ann/busy", 3, 0, "");
        (f.last_used_at, f.found) = (None, None);
        let said = &report(vec![f])["folders"][0];
        assert_eq!(said["session"], true);
        assert!(said["loose"].is_null() && said["unpushed"].is_null());
    }

    #[test]
    fn it_stays_small_and_counts_what_it_leaves_out() {
        let many = (0..30).map(|i| folder(&format!("ann/a{i}"), i, 0, ""));
        let v = report(many.collect());
        assert_eq!((agents(&v).len(), &v["more"]), (20, &json!(10)));
        // Names go first, and every folder stays.
        let long = "n".repeat(2000);
        let many = (0..20).map(|i| folder(&format!("ann/a{i}"), i, 3, &long));
        let v = report(many.collect());
        assert!(v.to_string().len() <= MAX_BYTES);
        assert_eq!(agents(&v).len(), 20);
        assert_eq!(v["folders"][0]["loose"]["files"], 3);
        assert_eq!(v["folders"][0]["loose"]["named"], json!([]));
    }

    #[test]
    fn a_look_finds_loose_files_and_says_when_it_ran_out_of_time() {
        let d = std::env::temp_dir().join(format!("agent-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("notes")).unwrap();
        std::fs::write(d.join("notes/a.txt"), "1").unwrap();
        let found = look(
            &d,
            "https://githost.example",
            7,
            Instant::now() + Duration::from_secs(20),
        );
        assert_eq!((found.loose.files, found.loose.whole), (1, true));
        let late = look(&d, "https://githost.example", 7, Instant::now());
        assert!(!late.loose.whole);
        assert_eq!(late.unpushed["cut"], true);
        let _ = std::fs::remove_dir_all(&d);
    }
}
