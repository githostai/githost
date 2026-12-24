//! Claude Code's workspace trust for the agents' folders.
//!
//! `claude --bg` checks that its folder is trusted and exits with "Workspace not trusted" when it
//! isn't, with no flag to say otherwise (the first real run failed its first start on this).
//! Trust lives in the person's Claude Code state file, `.claude.json`, as
//! `projects[<folder>].hasTrustDialogAccepted`. A folder that isn't inside a git repository covers
//! its subfolders, so trusting the agents' root once covers every agent's folder.
//!
//! The file is the person's, so githostd changes only that one key, says what it changed and
//! where, and puts the changed file in place only once it reads back as what was meant. It keeps no copy:
//! one would hold the person's settings where they never look, and two computers joined on one login would
//! share it. `leave` takes back what the agents' folders brought into the file (the trust, and what Claude
//! Code kept there about each agent's sessions).

use crate::say;
use crate::util::Real;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// The person's Claude Code state file: in `$CLAUDE_CONFIG_DIR` when that's set, else `~/.claude.json`.
pub fn state_file() -> PathBuf {
    match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(d) if !d.is_empty() => PathBuf::from(d).join(".claude.json"),
        _ => crate::util::person_home().join(".claude.json"),
    }
}

/// A path as its person would write it: from `~` when it's in their home folder.
pub fn shown(path: &Path) -> String {
    shown_from(&crate::util::person_home(), path)
}

/// `path` as `shown` has it, for the person whose home folder is `person`: given as it's named, or real.
fn shown_from(person: &Path, path: &Path) -> String {
    let real = person.real().unwrap_or_default();
    [person, &real]
        .into_iter()
        .filter(|h| !h.as_os_str().is_empty())
        .find_map(|h| path.strip_prefix(h).ok())
        .map_or_else(
            || path.display().to_string(),
            |rest| format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display()),
        )
}

/// Whether `root` is trusted in `file`.
pub fn trusted(file: &Path, root: &Path) -> bool {
    std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .map(|v| v["projects"][key(root)]["hasTrustDialogAccepted"] == json!(true))
        .unwrap_or(false)
}

pub enum Outcome {
    Already,
    /// The file was changed, or made.
    Trusted,
}

/// Trust `root` (made if missing) in `file`. Where the file doesn't exist yet (Claude Code hasn't run
/// on this login), it's made with that one entry, which Claude Code keeps when it first runs, so the
/// trust join promised holds. Refuses when it isn't JSON.
///
/// Live sessions rewrite the file whole, often, so the write is a merge: read, add the one key,
/// write a copy beside it, then read the file again just before renaming the copy into place.
/// If it changed in between, a session wrote it, and the merge starts again from what it wrote.
/// That narrows the race to the instant between the last read and the rename; it can't close it,
/// because Claude Code takes no lock githostd could share (and has no command that sets trust).
pub fn trust(file: &Path, root: &Path) -> Result<Outcome, String> {
    trust_with(file, root, || {})
}

/// Trust `folder` itself where it's a git repository, which takes no trust from the folders above it. Any
/// other needs no line of its own in the person's file. `.git` is a file in a worktree.
pub fn trust_if_repository(folder: &Path) -> Result<(), String> {
    let dir = folder.real().map_err(|e| e.to_string())?;
    if dir.join(".git").symlink_metadata().is_err() {
        return Ok(());
    }
    trust(&state_file(), &dir).map(|_| ())
}

/// Trust `root` again, saying nothing, where githost-runner had trusted it and a Claude Code wrote that away.
pub fn trust_again(root: &Path) -> Result<(), String> {
    let root = root.real().map_err(|e| e.to_string())?;
    trust(&state_file(), &root).map(|_| ())
}

/// A folder as Claude Code names it in `projects`: on Windows with `/` between its names
/// (`C:/Data/agents`), which it writes and looks for whichever way the path came.
fn key(root: &Path) -> String {
    let k = root.display().to_string();
    if cfg!(windows) {
        k.replace('\\', "/")
    } else {
        k
    }
}

fn trust_with(file: &Path, root: &Path, before_rename: impl FnMut()) -> Result<Outcome, String> {
    let key = key(root);
    merge_with(
        file,
        true,
        |v| {
            if v["projects"][&key]["hasTrustDialogAccepted"] == json!(true) {
                return Ok(false);
            }
            let obj = v
                .as_object_mut()
                .ok_or("the state file isn't a JSON object")?;
            let projects = obj.entry("projects").or_insert_with(|| json!({}));
            let p = projects
                .as_object_mut()
                .ok_or("its `projects` isn't an object")?
                .entry(key.clone())
                .or_insert_with(|| json!({}));
            p.as_object_mut()
                .ok_or("its entry for the folder isn't an object")?
                .insert("hasTrustDialogAccepted".into(), json!(true));
            Ok(true)
        },
        before_rename,
    )
}

/// For `leave`: take back what the agents' folders brought into `projects` in `file`, for `root` and
/// every folder inside it (a launch also trusts an agent's folder that is itself a repository).
///
/// When githostd made `root` (`ours`: the default, in its own folder), the entries go whole: they're
/// there because it made those folders, trusted them and ran agents' sessions in them, which Claude
/// Code recorded beside the trust. A `root` set in config.json may be one of the person's own, with
/// their projects in it, and the runner can't tell by a path's shape which folders under it are an
/// agent's; so there only `hasTrustDialogAccepted` goes, the one key githostd added, and Claude Code's
/// own keys stay. Nothing else in the file changes, and folders outside `root` are the person's.
///
/// An entry matches by whole path components, so a folder beside `root` whose name starts the same is
/// never touched, and by `root` as given or with its links resolved, either of which Claude Code may
/// have recorded. `Already` when there's nothing to take back, the file included.
pub fn forget(file: &Path, root: &Path, ours: bool) -> Result<Outcome, String> {
    if !file.exists() {
        return Ok(Outcome::Already);
    }
    let resolved = root.real().ok();
    let within = |key: &str| {
        let key = Path::new(key);
        key.starts_with(root) || resolved.as_deref().is_some_and(|r| key.starts_with(r))
    };
    merge_with(
        file,
        false,
        |v| {
            let Some(projects) = v["projects"].as_object_mut() else {
                return Ok(false);
            };
            if ours {
                let before = projects.len();
                projects.retain(|key, _| !within(key));
                return Ok(projects.len() != before);
            }
            let mut changed = false;
            for (key, p) in projects.iter_mut() {
                if within(key)
                    && let Some(p) = p.as_object_mut()
                {
                    changed |= p.remove("hasTrustDialogAccepted").is_some();
                }
            }
            Ok(changed)
        },
        || {},
    )
}

/// What came of `forget_for_good`.
#[derive(Debug, PartialEq)]
pub enum Forgotten {
    /// There was nothing to take back.
    Nothing,
    /// Taken back, and still gone after `quiet`.
    Gone,
    /// Another Claude Code put it back each time, for as long as it was watched.
    PutBack,
}

/// `forget`, held to: every Claude Code open here writes the whole file, and one that read it before the
/// change can write what was taken back in again just after. So it's looked at until `quiet` has passed
/// with nothing back, and what comes back is taken out again, for at most `most`.
pub fn forget_for_good(
    file: &Path,
    root: &Path,
    ours: bool,
    quiet: Duration,
    most: Duration,
) -> Result<Forgotten, String> {
    if matches!(forget(file, root, ours)?, Outcome::Already) {
        return Ok(Forgotten::Nothing);
    }
    let began = Instant::now();
    let mut gone_since = began;
    while gone_since.elapsed() < quiet {
        if began.elapsed() >= most {
            return Ok(Forgotten::PutBack);
        }
        std::thread::sleep(LOOK_EVERY.min(quiet));
        if matches!(forget(file, root, ours)?, Outcome::Trusted) {
            gone_since = Instant::now();
        }
    }
    Ok(Forgotten::Gone)
}

const LOOK_EVERY: Duration = Duration::from_millis(250);

/// The one-time "Enable Remote Control? (y/n)" answered yes, as a person answers it once at a
/// terminal: `remoteDialogSeen` in the state file. A session `claude --bg` starts has no terminal
/// to ask at, so it can't be asked there. Only for a session the owner opted in to Remote Control.
pub fn consent_to_remote_control(file: &Path) -> Result<Outcome, String> {
    merge_with(
        file,
        false,
        |v| {
            if v[REMOTE_DIALOG_SEEN] == json!(true) {
                return Ok(false);
            }
            v.as_object_mut()
                .ok_or("the state file isn't a JSON object")?
                .insert(REMOTE_DIALOG_SEEN.into(), json!(true));
            Ok(true)
        },
        || {},
    )
}

/// Claude Code's key for having answered "Enable Remote Control?".
pub const REMOTE_DIALOG_SEEN: &str = "remoteDialogSeen";

/// One merge at a time in this githost-runner. Agents started together each trust their own folder, and two
/// merges at once would share the copy's name, or put one in place over what the other had just written
/// (githost#1053).
static MERGING: Mutex<()> = Mutex::new(());

/// Change the state file with `apply` (false: nothing to change), as a merge.
fn merge_with(
    file: &Path,
    make: bool,
    apply: impl Fn(&mut Value) -> Result<bool, String>,
    mut before_rename: impl FnMut(),
) -> Result<Outcome, String> {
    const TRIES: usize = 8;
    let _one = MERGING.lock().unwrap_or_else(PoisonError::into_inner);
    for _ in 0..TRIES {
        let raw = match std::fs::read(file) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !make => {
                return Err(format!(
                    "{}: {e}. Run `claude` once on this login first",
                    file.display()
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut v = json!({});
                apply(&mut v)?;
                let mut out = serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?;
                out.push(b'\n');
                // Made only if it's still missing: Claude Code may be making it now.
                match crate::util::create_private(file, &out) {
                    Ok(()) => return Ok(Outcome::Trusted),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(format!("{}: {e}", file.display())),
                }
            }
            Err(e) => return Err(format!("{}: {e}", file.display())),
        };
        let mut v: Value = serde_json::from_slice(&raw)
            .map_err(|e| format!("{} isn't JSON ({e}); not changing it", file.display()))?;
        if !apply(&mut v)? {
            return Ok(Outcome::Already);
        }
        let mut out = serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?;
        out.push(b'\n');
        let tmp = file.with_extension(format!("githostd{}", std::process::id()));
        // Read back before it takes the file's place: a write cut short (a full disk) never does.
        let wrote = std::fs::write(&tmp, &out)
            .and_then(|()| std::fs::read(&tmp))
            .map_err(|e| e.to_string())
            .and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| e.to_string()))
            .and_then(|read| {
                (read == v)
                    .then_some(())
                    .ok_or_else(|| "it doesn't read back as it was written".to_string())
            });
        if let Err(e) = wrote {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!(
                "{}: {e}; {} is as it was",
                tmp.display(),
                file.display()
            ));
        }
        // The file's own mode, kept. (On Windows the new file has its folder's permissions, as it did.)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(file)
                .map(|m| m.permissions().mode() & 0o777)
                .unwrap_or(0o600);
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode));
        }
        before_rename();
        if std::fs::read(file).ok().as_deref() != Some(&raw[..]) {
            let _ = std::fs::remove_file(&tmp);
            std::thread::sleep(std::time::Duration::from_millis(50));
            continue;
        }
        std::fs::rename(&tmp, file).map_err(|e| format!("{}: {e}", file.display()))?;
        return Ok(Outcome::Trusted);
    }
    Err(format!(
        "{} kept changing while githost-runner merged its change in ({TRIES} tries); not changing it. Try `githost-runner trust` again when fewer sessions are running",
        file.display()
    ))
}

/// The copy of `file` that githost-runner kept up to 0.4.0. `leave` still deletes one it finds, since it holds
/// the person's settings and they never asked for it.
pub fn old_copy(file: &Path) -> PathBuf {
    file.with_file_name(".claude.json.githostd-backup")
}

/// `trust` for the runner's agents' root, told to the person on stdout.
pub fn trust_root(root: &Path) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let root = root.real().map_err(|e| e.to_string())?;
    let file = state_file();
    match trust(&file, &root)? {
        Outcome::Already => say!(
            "Claude Code already trusts {} (in {})",
            root.display(),
            file.display()
        ),
        Outcome::Trusted => say!(
            "Claude Code now trusts the agents' folder, {}, which it needs before a session can start there (in {})",
            root.display(),
            file.display()
        ),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_in_the_persons_home_is_shown_from_a_tilde() {
        let sep = std::path::MAIN_SEPARATOR;
        let person = Path::new("/h/ada");
        assert_eq!(
            shown_from(person, &person.join("code")),
            format!("~{sep}code")
        );
        assert_eq!(shown_from(person, Path::new("/h/adam")), "/h/adam");
        assert_eq!(shown_from(Path::new(""), Path::new("/h/ada")), "/h/ada");
    }

    #[test]
    fn trusts_the_root_once_and_keeps_everything_else() {
        let d = std::env::temp_dir().join(format!("githostd-trust-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        // No file yet (Claude Code never ran here): made, with the one entry.
        assert!(matches!(trust(&f, &root).unwrap(), Outcome::Trusted));
        assert!(trusted(&f, &root));
        std::fs::remove_file(&f).unwrap();
        std::fs::write(
            &f,
            r#"{"numStartups": 3, "projects": {"/x": {"allowedTools": []}}}"#,
        )
        .unwrap();
        assert!(!trusted(&f, &root));
        assert!(matches!(trust(&f, &root).unwrap(), Outcome::Trusted));
        assert!(trusted(&f, &root));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 3);
        assert_eq!(v["projects"]["/x"]["allowedTools"], json!([]));
        // Nothing is left beside it: no copy of the person's settings, nor the file it was written in.
        let beside: Vec<_> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(beside, [".claude.json"]);
        assert!(matches!(trust(&f, &root).unwrap(), Outcome::Already));
        std::fs::write(&f, "not json").unwrap();
        assert!(trust(&f, &d.join("other")).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn forget_takes_the_agents_folders_out_and_nothing_else() {
        let d = std::env::temp_dir().join(format!("githostd-forget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("real/agents")).unwrap();
        let f = d.join(".claude.json");
        // The runner's root reached through a link, as when a home folder is one: Claude Code may
        // record either form.
        std::os::unix::fs::symlink(d.join("real"), d.join("home")).unwrap();
        let root = d.join("home/agents");
        let resolved = root.real().unwrap();
        assert!(
            matches!(forget(&f, &root, true).unwrap(), Outcome::Already),
            "no file: nothing to take back, nothing written"
        );
        assert!(!f.exists());
        std::fs::write(&f, r#"{"numStartups": 3, "projects": {}}"#).unwrap();
        trust(&f, &root).unwrap();
        let agent = resolved.join("quarry/scribe");
        let beside = d.join("home/agents-of-mine");
        let theirs = d.join("project");
        trust(&f, &beside).unwrap();
        let mut v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        v["projects"][agent.display().to_string()] =
            json!({"allowedTools": [], "lastSessionId": "e00a819e"});
        v["projects"][theirs.display().to_string()] =
            json!({"hasTrustDialogAccepted": true, "allowedTools": ["Bash"]});
        std::fs::write(&f, serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(matches!(forget(&f, &root, true).unwrap(), Outcome::Trusted));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        let keys: Vec<&str> = v["projects"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut want = vec![beside.display().to_string(), theirs.display().to_string()];
        want.sort();
        assert_eq!(
            keys, want,
            "the root and the agent inside it, by either path, are gone"
        );
        assert!(
            trusted(&f, &beside),
            "a folder beside it, named alike: the person's"
        );
        assert_eq!(
            v["projects"][theirs.display().to_string()]["allowedTools"],
            json!(["Bash"])
        );
        assert_eq!(v["numStartups"], 3);
        assert!(matches!(forget(&f, &root, true).unwrap(), Outcome::Already));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn what_another_claude_code_puts_back_is_taken_out_again() {
        let d = std::env::temp_dir().join(format!("githostd-forget-back-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        let (quiet, most) = (Duration::from_millis(600), Duration::from_secs(20));
        std::fs::write(&f, r#"{"numStartups": 3}"#).unwrap();
        assert_eq!(
            forget_for_good(&f, &root, true, quiet, most).unwrap(),
            Forgotten::Nothing
        );
        trust(&f, &root).unwrap();
        let old = std::fs::read(&f).unwrap();
        // Written whole beside it and moved into place, so a look never finds half a file.
        let put_back = |n: usize| {
            let tmp = d.join(format!("old{n}"));
            std::fs::write(&tmp, &old).unwrap();
            std::fs::rename(&tmp, &f).unwrap();
        };
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(300));
                put_back(0);
            });
            assert_eq!(
                forget_for_good(&f, &root, true, quiet, most).unwrap(),
                Forgotten::Gone
            );
        });
        assert!(!trusted(&f, &root), "put back once, and taken out again");
        // One that never stops: said so, rather than that it's gone.
        put_back(1);
        let stop = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                let mut n = 2;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    put_back(n);
                    n += 1;
                    std::thread::sleep(Duration::from_millis(100));
                }
            });
            // Quiet for longer than a busy machine holds that thread up.
            let quiet = Duration::from_millis(2500);
            let came = forget_for_good(&f, &root, true, quiet, Duration::from_secs(4));
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            assert_eq!(came.unwrap(), Forgotten::PutBack);
        });
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn under_a_root_of_theirs_only_the_trust_goes() {
        let d = std::env::temp_dir().join(format!("githostd-forget-theirs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("work")).unwrap();
        let f = d.join(".claude.json");
        std::fs::write(&f, r#"{"numStartups": 3, "projects": {}}"#).unwrap();
        // config.json's `root` set to a folder of the person's, with a project of theirs in it.
        let root = d.join("work");
        trust(&f, &root).unwrap();
        let project = root.join("site");
        let agent = root.join("quarry/scribe");
        let mut v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        let theirs = json!({"hasTrustDialogAccepted": true, "allowedTools": ["Bash"], "mcpServers": {"x": {}}});
        v["projects"][super::key(&project)] = theirs.clone();
        v["projects"][super::key(&agent)] =
            json!({"hasTrustDialogAccepted": true, "lastSessionId": "e00a819e"});
        std::fs::write(&f, serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(matches!(
            forget(&f, &root, false).unwrap(),
            Outcome::Trusted
        ));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        let mut kept = theirs;
        kept.as_object_mut()
            .unwrap()
            .remove("hasTrustDialogAccepted");
        assert_eq!(
            v["projects"][super::key(&project)],
            kept,
            "their project keeps all but the trust"
        );
        assert_eq!(
            v["projects"][super::key(&agent)],
            json!({"lastSessionId": "e00a819e"})
        );
        assert_eq!(v["projects"][super::key(&root)], json!({}));
        assert!(!trusted(&f, &root));
        assert!(matches!(
            forget(&f, &root, false).unwrap(),
            Outcome::Already
        ));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_session_writing_the_file_mid_merge_keeps_its_write() {
        let d = std::env::temp_dir().join(format!("githostd-trust-race-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        std::fs::write(&f, r#"{"numStartups": 3}"#).unwrap();
        let mut n = 0;
        let out = trust_with(&f, &root, || {
            n += 1;
            if n == 1 {
                std::fs::write(&f, r#"{"numStartups": 4, "tipsHistory": {"x": 1}}"#).unwrap();
            }
        })
        .unwrap();
        assert!(matches!(out, Outcome::Trusted));
        assert_eq!(n, 2, "merged again after the session's write");
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 4);
        assert_eq!(v["tipsHistory"]["x"], 1);
        assert!(trusted(&f, &root));
        let always = trust_with(&f, &d.join("other"), || {
            let n: u64 = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as u64;
            std::fs::write(&f, format!(r#"{{"numStartups": {n}}}"#)).unwrap();
        });
        assert!(
            always.is_err(),
            "gives up rather than clobbering a busy file"
        );
        assert!(
            !d.join(".claude.githostd".to_string() + &std::process::id().to_string())
                .exists()
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn folders_trusted_at_once_all_stay_trusted() {
        let d = std::env::temp_dir().join(format!("githostd-trust-many-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        // Long enough to write that two at once overlap.
        let tips = "x".repeat(200_000);
        std::fs::write(&f, json!({ "tips": tips }).to_string()).unwrap();
        let folders: Vec<_> = (0..12).map(|n| d.join(format!("agent-{n}"))).collect();
        let together = std::sync::Barrier::new(folders.len());
        std::thread::scope(|s| {
            for folder in &folders {
                let (f, together) = (&f, &together);
                s.spawn(move || {
                    together.wait();
                    assert!(matches!(trust(f, folder).unwrap(), Outcome::Trusted));
                });
            }
        });
        let lost: Vec<_> = folders.iter().filter(|x| !trusted(&f, x)).collect();
        assert!(lost.is_empty(), "no longer trusted: {lost:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn remote_control_is_consented_to_once_and_nothing_else_changes() {
        let d = std::env::temp_dir().join(format!("githostd-trust-rc-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        assert!(consent_to_remote_control(&f).is_err(), "no file: refused");
        std::fs::write(&f, r#"{"numStartups": 3, "projects": {"/x": {"a": 1}}}"#).unwrap();
        assert!(matches!(
            consent_to_remote_control(&f).unwrap(),
            Outcome::Trusted
        ));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v[REMOTE_DIALOG_SEEN], true);
        assert_eq!(v["numStartups"], 3);
        assert_eq!(v["projects"]["/x"]["a"], 1);
        assert!(matches!(
            consent_to_remote_control(&f).unwrap(),
            Outcome::Already
        ));
        let _ = std::fs::remove_dir_all(&d);
    }
}
