//! What the agents' folders on a person's computer, or in their codespace, hold that's saved nowhere else
//! (githost#778). githostd deletes none of them unasked, so githost's pages show them, and somebody deletes one on
//! what this says. So what couldn't be looked at is said, never left out, and a count is only of what was found:
//! what git ignores isn't seen, nor a clone inside `node_modules`.
//!
//! A look costs a walk of the whole folder, so githostd makes one when a folder may have changed: as its agent's
//! session ends, after its retire, as githostd starts, and as a codespace goes to sleep. Between those it says nothing.

use crate::ended::{Loose, NAMED, bundles, loose, says_left_out};
use crate::left_here;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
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
    /// None where nobody looked: the agent has a session here that may be changing it, as any but one asleep may.
    pub found: Option<Found>,
}

#[derive(Clone, Debug)]
pub struct Found {
    loose: Loose,
    /// As `left_here::look` says it.
    unpushed: Value,
}

/// How far behind the clock a file's time may be: Linux stamps files by its last tick.
const TICK_MS: i64 = 20;
/// The same on a disk that keeps only whole seconds, or every other one.
const COARSE_MS: i64 = 2000;

/// Whether a file's time (ns) is before `at` (ms), however coarsely its disk keeps it.
fn before(time: i128, at: i64) -> bool {
    let coarse = time % 1_000_000_000 == 0;
    let behind = if coarse { COARSE_MS } else { TICK_MS };
    time < i128::from(at - behind) * 1_000_000
}

/// When this was last changed, ns: its contents, its name or its mode, where the system keeps that.
fn changed_at(m: &std::fs::Metadata) -> Option<i128> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec()))
    }
    #[cfg(not(unix))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let ns = |t: SystemTime| i128::try_from(t.duration_since(UNIX_EPOCH).ok()?.as_nanos()).ok();
        // One copied in keeps the time it was changed elsewhere, so when it came counts too.
        Some(ns(m.modified().ok()?)?.max(ns(m.created().ok()?)?))
    }
}

/// Whether nothing in the clone changed since `at`, its branches, stashes and index included. False where it
/// can't tell. git's objects aren't looked at: a fetch adds some, and none counts until something names it.
fn unchanged_since(clone: &Path, at: i64, until: Instant) -> bool {
    let git = clone.join(".git");
    // A linked worktree's branch, index and stashes are in another clone. And a clock set back since makes a later
    // change look older.
    let here = std::fs::symlink_metadata(&git).is_ok_and(|m| m.is_dir());
    if !here || crate::util::now_ms() < at {
        return false;
    }
    let objects = git.join("objects");
    let folder_before = |p: &Path| {
        let m = std::fs::symlink_metadata(p).ok()?;
        before(changed_at(&m)?, at).then_some(m.is_dir())
    };
    let mut next = vec![clone.to_path_buf()];
    while let Some(p) = next.pop() {
        if Instant::now() > until {
            return false;
        }
        match folder_before(&p) {
            None => return false,
            Some(false) => continue,
            Some(true) => {}
        }
        let Ok(entries) = std::fs::read_dir(&p) else {
            return false;
        };
        for x in entries {
            match x {
                Ok(x) if x.path() == objects => {}
                Ok(x) => next.push(x.path()),
                Err(_) => return false,
            }
        }
    }
    true
}

/// When each clone was last found to hold what its save noted, ms, by where it is and that digest: until its times
/// change again, the next look needn't read it all.
static SAME_AT: Mutex<BTreeMap<(PathBuf, String), i64>> = Mutex::new(BTreeMap::new());

/// The branch githost took all of a clone's work on, by one of the `saved` answers (runner.rs `EndedFolder`),
/// unless the clone changed since that save began. One that left files out doesn't count.
fn saved_on(saved: &[Value], folder: &Path, clone: &str, until: Instant) -> Option<String> {
    let of = |s: &&Value| match s["repo"].as_str() {
        Some(".") => folder.to_string_lossy() == clone,
        Some(repo) => folder.join(repo).to_string_lossy() == clone,
        None => false,
    };
    let s = saved.iter().rfind(of)?;
    let notes = s["notes"].as_array().into_iter().flatten();
    let all = s["result"] == "kept" && !notes.filter_map(Value::as_str).any(says_left_out);
    let on = s["ref"].as_str().filter(|_| all)?;
    let began = s["began"].as_i64()?;
    let clone = Path::new(clone);
    // Times say it at once, and a disk put back has new ones. What it holds then tells, where the save noted it.
    let same = || {
        let Some(held) = s["holds"].as_str() else {
            return false;
        };
        let key = (clone.to_path_buf(), held.to_string());
        let seen = || SAME_AT.lock().unwrap_or_else(PoisonError::into_inner);
        let last = seen().get(&key).copied();
        if last.is_some_and(|at| unchanged_since(clone, at, until)) {
            return true;
        }
        let at = crate::util::now_ms();
        let same = crate::clone_state::digest(folder, clone, until).as_deref() == Some(held);
        if same {
            seen().insert(key, at);
        }
        same
    };
    (unchanged_since(clone, began, until) || same()).then(|| on.to_string())
}

/// The clones in `path` whose work is all on a branch of githost's by one of these answers, unchanged since. Never a
/// guess: one that can't be told isn't among them.
pub fn still_saved(path: &Path, saved: &[Value], until: Instant) -> Vec<PathBuf> {
    let clones = saved.iter().filter_map(|s| match s["repo"].as_str()? {
        "." => Some(path.to_path_buf()),
        repo => Some(path.join(repo)),
    });
    clones
        .filter(|c| saved_on(saved, path, &c.to_string_lossy(), until).is_some())
        .collect()
}

/// What's in `path` that's saved nowhere else, looked for until `until`. Each clone says the branch its work was
/// `saved` to, or null once it has changed since, so newer work never passes for saved.
pub fn look(path: &Path, host: &str, saved: &[Value], at: i64, until: Instant) -> Found {
    let mut unpushed = left_here::look(
        &[(path.to_path_buf(), Vec::new())],
        &[],
        host,
        None,
        at,
        until,
    );
    for c in unpushed["clones"].as_array_mut().into_iter().flatten() {
        let on = c["path"]
            .as_str()
            .and_then(|p| saved_on(saved, path, p, until));
        c["saved"] = json!(on);
    }
    // Those with work only here are named first.
    if let Some(all) = unpushed["clones"].as_array_mut() {
        all.sort_by_key(|c| !c["saved"].is_null());
    }
    // Work githost didn't take, which may be in no clone any more.
    let mut loose = loose(path, until);
    let bundles = bundles(path);
    loose.files += bundles.len();
    let named = std::mem::take(&mut loose.named);
    loose.named = bundles
        .into_iter()
        .rev()
        .map(|(name, _)| name)
        .chain(named)
        .take(NAMED)
        .collect();
    Found { loose, unpushed }
}

impl Folder {
    /// Whether anything may be here alone: something was found, or it couldn't look everywhere.
    fn holds(&self) -> bool {
        self.found.as_ref().is_some_and(|f| {
            let some = |k: &str| f.unpushed[k].as_u64() != Some(0);
            !f.loose.none()
                || f.unpushed["clones"]
                    .as_array()
                    .is_none_or(|c| c.iter().any(|c| c["saved"].is_null()))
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
            &[],
            7,
            Instant::now() + Duration::from_secs(20),
        );
        assert_eq!((found.loose.files, found.loose.whole), (1, true));
        std::fs::create_dir_all(d.join(crate::ended::KEPT_DIR)).unwrap();
        std::fs::write(d.join(crate::ended::KEPT_DIR).join("1.bundle"), "b").unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        let found = look(&d, "https://githost.example", &[], 7, until);
        assert_eq!(found.loose.files, 2);
        assert_eq!(found.loose.named, [".githost-kept/1.bundle", "notes/a.txt"]);
        let late = look(&d, "https://githost.example", &[], 7, Instant::now());
        assert!(!late.loose.whole);
        assert_eq!(late.unpushed["cut"], true);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_clone_is_saved_until_it_changes() {
        let d = crate::util::TestDir::new("folders-saved");
        let clone = d.join("work");
        std::fs::create_dir_all(&clone).unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@x"])
                .args(args)
                .current_dir(&clone)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .unwrap();
            assert!(ok.status.success(), "git {args:?}");
        };
        git(&["init", "-q"]);
        std::fs::write(clone.join("a"), "1").unwrap();
        let rest = || std::thread::sleep(Duration::from_millis(100));
        // As an end answers for a clone.
        let kept = |result: &str, notes: &[&str]| {
            rest();
            json!({ "repo": "work", "result": result, "ref": "ended/ann/scout/1", "notes": notes,
                    "began": crate::util::now_ms() })
        };
        let said = |s: &Value| {
            let until = Instant::now() + Duration::from_secs(20);
            let all = std::slice::from_ref(s);
            let found = look(&d, "https://githost.example", all, 7, until);
            found.unpushed["clones"][0]["saved"].clone()
        };
        assert!(said(&kept("failed", &[])).is_null());
        assert!(said(&kept("kept", &["1 file(s) left out: big"])).is_null());
        let first = kept("kept", &[]);
        assert_eq!(said(&first), "ended/ann/scout/1");
        // Looking changes nothing.
        assert_eq!(said(&first), "ended/ann/scout/1");
        rest();
        std::fs::write(clone.join("a"), "2").unwrap();
        assert!(said(&first).is_null());
        // Its clock was set back.
        let mut ahead = kept("kept", &[]);
        ahead["began"] = json!(crate::util::now_ms() + 60_000);
        assert!(said(&ahead).is_null());
        // A commit changes no file outside `.git`.
        let next = kept("kept", &[]);
        assert!(!said(&next).is_null());
        rest();
        git(&["add", "a"]);
        git(&["commit", "-qm", "one"]);
        assert!(said(&next).is_null());
        // Its disk was put back after a sleep, so every time is new. What it holds is the same.
        let mut slept = kept("kept", &[]);
        slept["holds"] = json!(crate::clone_state::digest(
            &d,
            &clone,
            Instant::now() + Duration::from_secs(20)
        ));
        rest();
        let put_back = || {
            let what = std::fs::read(clone.join("a")).unwrap();
            std::fs::write(clone.join("a"), what).unwrap();
        };
        put_back();
        assert_eq!(said(&slept), "ended/ann/scout/1");
        // The next look goes by the times again, and still sees a change.
        assert_eq!(said(&slept), "ended/ann/scout/1");
        // Without that, or with files left out, it can't be told.
        let mut older = slept.clone();
        older["holds"] = Value::Null;
        assert!(said(&older).is_null());
        let mut part = slept.clone();
        part["notes"] = json!(["1 file(s) left out: big"]);
        assert!(said(&part).is_null());
        // Changed after the save and before the sleep.
        rest();
        std::fs::write(clone.join("a"), "3").unwrap();
        put_back();
        assert!(said(&slept).is_null());
        // A worktree of it has its branch and index in the clone.
        git(&["worktree", "add", "-q", "../linked"]);
        std::fs::write(d.join("linked/b"), "1").unwrap();
        rest();
        let now = crate::util::now_ms();
        let until = Instant::now() + Duration::from_secs(20);
        assert!(unchanged_since(&clone, now, until));
        assert!(!unchanged_since(&d.join("linked"), now, until));
    }

    #[test]
    fn a_time_in_whole_seconds_may_be_two_behind() {
        let ms = 1_000_000;
        assert!(before(9_970 * ms, 10_000) && !before(9_990 * ms, 10_000));
        assert!(before(7_000 * ms, 10_000) && !before(9_000 * ms, 10_000));
        // One that only happens to be near a whole second.
        assert!(before(9_000 * ms + 1, 10_000));
    }
}
