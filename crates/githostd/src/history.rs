//! The rest of a repository's history, joined to a clone that began with its newest commits alone (program#489).
//!
//! A person's codespace opens on its files in seconds that way, where a whole clone of a large repository takes
//! minutes, nearly all of them for history. The history then comes as a whole clone beside it, which githost streams
//! from the packs it stores, and `join` puts it in. An `--unshallow` would have githost build a pack instead.
//!
//! The person may be working in the clone meanwhile, with git too. So nothing of theirs is changed: only
//! remote-tracking branches and tags that aren't there yet are added, and `.git/shallow` goes, under git's own lock,
//! once every commit it names has its parents.
//!
//! An agent's clone goes through it at every wake on a new machine too (githost#973): what githost has of the history
//! came in packs of its own (`PACKS`), so the rest of the clone is put back first, `cut_short` checks that it's enough
//! to work with and makes it a clone without its history, and `whole_again` undoes that once the packs are back.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use crate::clones::git_to_its_end as git;
use crate::devcontainer::Res;

/// How long git's own lock on `.git/shallow` is waited for: a fetch in the person's terminal may hold it.
const LOCKED: Duration = Duration::from_secs(60);
/// A lock this old was left by something that's gone: git holds it only while it writes one small file.
const STALE: Duration = Duration::from_secs(600);

/// What a first clone fetches after its newest commits: every branch, as a whole clone would. A depth narrows it
/// to the one it was made on.
pub const EVERY_BRANCH: &str = "+refs/heads/*:refs/remotes/origin/*";

/// How `whole` is cloned: git unpacks a download of fewer than a hundred objects into a file each, and `join` takes packs.
pub const IN_PACKS: [&str; 2] = ["-c", "fetch.unpackLimit=1"];

/// In a clone's `.git`: the packs its history came in, a name a line without its ending. githost has all that's in them.
pub const PACKS: &str = "githost-history-packs";
/// In a clone's `.git`, while those packs aren't back: the names that went meanwhile, as `update-ref` takes them.
pub const NAMES: &str = "githost-names-to-come";
/// What git leaves in `.git` while something is halfway, which may need any commit there is.
pub const HALFWAY: [&str; 6] = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
];

/// Put the history in `whole`, a bare clone of the same repository on the same disk, into the clone at `work`. True once
/// `work` has it all; false when its branch was rewritten in between, so what it was made on isn't in `whole`.
///
/// What `alone` returns is held while the packs move in, so no save of the folder is under way then. A save lists the
/// files before it reads them: one that had listed the clone without the packs would find `.git/shallow` gone by the
/// time it came to it, and what it saved would be commits without their parents (githost#1013).
pub fn join<G>(work: &Path, whole: &Path, alone: impl FnOnce() -> G) -> Res<bool> {
    let git_dir = work.join(".git");
    let refs = refs_of(whole)?;
    let held = alone();
    let packs = take_packs(&whole.join("objects/pack"), &git_dir.join("objects/pack"))?;
    // Without it a wake brings the clone back in one, so it isn't worth failing for.
    let _ = fs::write(git_dir.join(PACKS), packs);
    drop(held);
    add_refs(&git_dir, &refs)?;
    name_default(&git_dir, whole);
    let done = let_go(&git_dir)?;
    let _ = fs::remove_dir_all(whole);
    Ok(done)
}

/// Each pack, its index last: git finds a pack by its index, so it never sees one without the other. Their names, a line
/// each.
fn take_packs(from: &Path, to: &Path) -> Res<String> {
    let said = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    fs::create_dir_all(to).map_err(|e| said(to, e))?;
    let mut files: Vec<_> = fs::read_dir(from)
        .map_err(|e| said(from, e))?
        .flatten()
        .map(|e| e.path())
        .collect();
    files.sort_by_key(|p| p.extension().is_some_and(|x| x == "idx"));
    let mut names = String::new();
    for p in files {
        let Some(name) = p.file_name() else { continue };
        if let Some(pack) = name.to_str().and_then(|n| n.strip_suffix(".pack")) {
            names += &format!("{pack}\n");
        }
        fs::rename(&p, to.join(name)).map_err(|e| said(&p, e))?;
    }
    Ok(names)
}

/// Have git leave the packs a clone has as its history joins it as they are: those of the history, and those it began
/// with. A `git gc` would make one pack of them and the agent's own work, or take what the history has too out of the
/// others, and a wake would have to bring it all before anything.
pub fn keep_apart(git_dir: &Path) {
    for p in fs::read_dir(git_dir.join("objects/pack"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "pack"))
    {
        let _ = fs::write(p.with_extension("keep"), "");
    }
}

/// Whether `file`, in a clone's `objects/pack`, may come after the rest: a history's pack by what `PACKS` said, or git's
/// index over several, which would name one that isn't there.
pub fn comes_after(packs: &str, file: &str) -> bool {
    file.starts_with("multi-pack-index")
        || file
            .split_once('.')
            .is_some_and(|(name, _)| packs.lines().any(|p| p == name))
}

/// Make the clone at `work`, back without the packs of its history, one that git takes for a clone without its history.
/// False, with nothing changed, where that isn't enough to work with. Nobody may be working there yet.
///
/// Enough is every branch of its own, stash, worktree and staged file, whole down to where the history stops, with the
/// branch it's based on and the default one. git doesn't keep an object twice, so a file set back to what it once was is
/// only in the history: that's why it's looked at, and not reasoned out. The other remote branches go until the history
/// is back, as at a clone's first start, and so do the tags whose commits aren't there: any other may be the only name of
/// a commit of its agent's.
pub fn cut_short(work: &Path) -> Res<bool> {
    let git_dir = work.join(".git");
    let mut places = vec![git_dir.clone()];
    places.extend(
        fs::read_dir(git_dir.join("worktrees"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path()),
    );
    // Cut short before, by a wake that ended before the history was back: its names are still to come.
    if git_dir.join("shallow").exists()
        || git_dir.join(NAMES).exists()
        || places
            .iter()
            .any(|p| HALFWAY.iter().any(|h| p.join(h).exists()))
    {
        return Ok(false);
    }
    let refs = lines(&git(
        &git_dir,
        &["for-each-ref", "--format=%(objectname) %(refname)"],
        &[],
        None,
    )?);
    let refs: Vec<(&str, &str)> = refs.iter().filter_map(|l| l.split_once(' ')).collect();
    let based_on: Vec<String> = [
        &["rev-parse", "--symbolic-full-name", "@{upstream}"][..],
        &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"],
    ]
    .iter()
    .filter_map(|a| git(&git_dir, a, &[], None).ok())
    .flat_map(|said| lines(&said))
    .collect();
    let tagged = commits_of(
        &git_dir,
        refs.iter()
            .filter(|(_, name)| name.starts_with("refs/tags/"))
            .map(|(id, _)| *id),
    )?;
    let (goes, stays): (Vec<_>, Vec<_>) = refs.into_iter().partition(|(id, name)| {
        (name.starts_with("refs/remotes/")
            || name.starts_with("refs/tags/") && !tagged.contains_key(*id))
            && !based_on.iter().any(|b| b == name)
            // A name for another name.
            && !name.ends_with("/HEAD")
    });
    let mut tips: BTreeSet<String> = stays
        .iter()
        .map(|(id, _)| tagged.get(*id).cloned().unwrap_or((*id).to_string()))
        .collect();
    for p in &places {
        // A branch's is among them.
        let head = fs::read_to_string(p.join("HEAD")).unwrap_or_default();
        let head = head.trim();
        if !head.is_empty() && !head.starts_with("ref: ") {
            tips.insert(head.to_string());
        }
    }
    let Some(stops) = stops_at(&git_dir, &tips)? else {
        return Ok(false);
    };
    let shallow = git_dir.join("shallow");
    let said = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    fs::write(&shallow, stops).map_err(|e| said(&shallow, e))?;
    match is_enough(&git_dir, &tips, &places) {
        Ok(true) => {}
        other => {
            fs::remove_file(&shallow).map_err(|e| said(&shallow, e))?;
            return other;
        }
    }
    let names: String = goes
        .iter()
        .map(|(id, name)| format!("{id} {name}\n"))
        .collect();
    let to_come = git_dir.join(NAMES);
    fs::write(&to_come, names).map_err(|e| said(&to_come, e))?;
    let delete: String = goes
        .iter()
        .map(|(_, name)| format!("delete {name}\n"))
        .collect();
    git(
        &git_dir,
        &["update-ref", "--no-deref", "--stdin"],
        &[],
        Some(delete.as_bytes()),
    )?;
    Ok(true)
}

/// What `whole_again` came to.
#[derive(Debug, Default, PartialEq)]
pub struct Again {
    /// git has all the history.
    pub whole: bool,
    /// Names that went and aren't back: git wouldn't have them, or its agent gave a tag's name to something else.
    pub names_not_back: Vec<String>,
}

/// Undo `cut_short`, once the packs are back: the names that went, unless there's one by now, and all of the history.
/// Nothing where it wasn't cut short. A name git won't have back keeps neither the others away nor the history.
pub fn whole_again(work: &Path) -> Res<Again> {
    let git_dir = work.join(".git");
    let to_come = git_dir.join(NAMES);
    let Ok(names) = fs::read_to_string(&to_come) else {
        return Ok(Again {
            whole: true,
            ..Again::default()
        });
    };
    let refs: Vec<(String, String)> = names
        .lines()
        .filter_map(|l| l.split_once(' '))
        .map(|(id, name)| (name.to_string(), id.to_string()))
        .collect();
    let names_not_back = add_refs(&git_dir, &refs)?;
    let whole = let_go(&git_dir)?;
    if whole {
        fs::remove_file(&to_come).map_err(|e| format!("{}: {e}", to_come.display()))?;
    }
    Ok(Again {
        whole,
        names_not_back,
    })
}

/// The commit each of `ids` is or, for a tag with words of its own, names. Those whose commit is there.
fn commits_of<'a>(
    git_dir: &Path,
    ids: impl Iterator<Item = &'a str>,
) -> Res<BTreeMap<String, String>> {
    let ids: Vec<&str> = ids.collect();
    let ask: String = ids.iter().map(|id| format!("{id}^{{commit}}\n")).collect();
    let said = git(
        git_dir,
        &["cat-file", "--batch-check=%(objectname)"],
        &[],
        Some(ask.as_bytes()),
    )?;
    Ok(ids
        .into_iter()
        .zip(lines(&said))
        .filter(|(_, l)| !l.contains(' '))
        .map(|(id, l)| (id.to_string(), l))
        .collect())
}

/// The commits from `tips` on that have a parent which isn't there, as `.git/shallow` names them. None where one of
/// `tips` isn't there itself.
fn stops_at(git_dir: &Path, tips: &BTreeSet<String>) -> Res<Option<String>> {
    let mut asked = crate::clones::asking(git_dir, &["cat-file", "--batch"])?;
    let (Some(mut ask), Some(answers)) = (asked.stdin.take(), asked.stdout.take()) else {
        return Err("git cat-file: no pipes".into());
    };
    let mut answers = std::io::BufReader::new(answers);
    // A commit's parents; None: it isn't there.
    let mut parents = |id: &str| -> std::io::Result<Option<Vec<String>>> {
        writeln!(ask, "{id}")?;
        let mut head = String::new();
        answers.read_line(&mut head)?;
        let Some(size) = head
            .trim()
            .rsplit_once(' ')
            .and_then(|(_, n)| n.parse::<usize>().ok())
        else {
            return if head.trim().ends_with(" missing") {
                Ok(None)
            } else {
                Err(std::io::Error::other(format!("{id}: {}", head.trim())))
            };
        };
        let mut body = vec![0; size + 1];
        answers.read_exact(&mut body)?;
        Ok(Some(
            lines(&body)
                .iter()
                .take_while(|l| !l.is_empty())
                .filter_map(|l| l.strip_prefix("parent ").map(String::from))
                .collect(),
        ))
    };
    let r = (|| {
        let mut read: Vec<(String, Vec<String>)> = Vec::new();
        let mut seen = tips.clone();
        let mut next: Vec<String> = tips.iter().cloned().collect();
        let mut gone = BTreeSet::new();
        while let Some(id) = next.pop() {
            match parents(&id)? {
                Some(up) => {
                    next.extend(up.iter().filter(|p| seen.insert((*p).clone())).cloned());
                    read.push((id, up));
                }
                None if tips.contains(&id) => return Ok(None),
                None => {
                    gone.insert(id);
                }
            }
        }
        Ok(Some(
            read.iter()
                .filter(|(_, up)| up.iter().any(|p| gone.contains(p)))
                .map(|(id, _)| format!("{id}\n"))
                .collect(),
        ))
    })()
    .map_err(|e: std::io::Error| format!("git cat-file: {e}"));
    drop(ask);
    let _ = asked.kill();
    let _ = asked.wait();
    r
}

/// Whether everything from `tips` to where the history stops is there, and every file staged in `places`.
fn is_enough(git_dir: &Path, tips: &BTreeSet<String>, places: &[PathBuf]) -> Res<bool> {
    let from: String = tips.iter().map(|t| format!("{t}\n")).collect();
    let said = git(
        git_dir,
        &["rev-list", "--objects", "--missing=print", "--stdin"],
        &[],
        Some(from.as_bytes()),
    )?;
    if said.starts_with(b"?") || said.windows(2).any(|w| w == b"\n?") {
        return Ok(false);
    }
    let mut staged = String::new();
    for p in places {
        let index = [(
            "GIT_INDEX_FILE".to_string(),
            p.join("index").display().to_string(),
        )];
        for l in lines(&git(git_dir, &["ls-files", "-s"], &index, None)?) {
            let mut parts = l.split_whitespace();
            // A submodule's commit is another repository's.
            if let (Some(mode), Some(id)) = (parts.next(), parts.next())
                && mode != "160000"
            {
                staged += &format!("{id}\n");
            }
        }
    }
    let said = git(
        git_dir,
        &["cat-file", "--batch-check"],
        &[],
        Some(staged.as_bytes()),
    )?;
    Ok(lines(&said).iter().all(|l| !l.ends_with(" missing")))
}

fn lines(b: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(b)
        .lines()
        .map(String::from)
        .collect()
}

/// The branches and tags of the bare clone at `whole`, by the names they have in an ordinary one, each with its id.
fn refs_of(whole: &Path) -> Res<Vec<(String, String)>> {
    let said = git(
        whole,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/heads",
            "refs/tags",
        ],
        &[],
        None,
    )?;
    Ok(lines(&said)
        .iter()
        .filter_map(|l| l.split_once(' '))
        .map(|(id, name)| {
            let to = name.strip_prefix("refs/heads/").map_or_else(
                || name.to_string(),
                |branch| format!("refs/remotes/origin/{branch}"),
            );
            (to, id.to_string())
        })
        .collect())
}

/// Add those of `refs` that `git_dir` doesn't have. One it has stays: its person may have fetched since. Those that
/// aren't there after, and a tag that's something else by now.
fn add_refs(git_dir: &Path, refs: &[(String, String)]) -> Res<Vec<String>> {
    let said = lines(&git(
        git_dir,
        &["for-each-ref", "--format=%(objectname) %(refname)"],
        &[],
        None,
    )?);
    let has: BTreeMap<&str, &str> = said
        .iter()
        .filter_map(|l| l.split_once(' '))
        .map(|(id, name)| (name, id))
        .collect();
    let mut not = Vec::new();
    let mut add = Vec::new();
    for (name, id) in refs {
        match has.get(name.as_str()) {
            None => add.push((name, id)),
            Some(other) if name.starts_with("refs/tags/") && other != id => not.push(name.clone()),
            Some(_) => {}
        }
    }
    if !add.is_empty() {
        create(git_dir, &add, &mut not);
        // One file for them all, as a whole clone has: a repository may have thousands.
        let _ = git(git_dir, &["pack-refs", "--all"], &[], None);
    }
    Ok(not)
}

/// git makes all the names it's given or none, so where it refuses some, each half is tried, down to the ones it won't
/// have: one whose object is gone, or `fix` where there's a `fix/a` by now.
fn create(git_dir: &Path, refs: &[(&String, &String)], not: &mut Vec<String>) {
    let said: String = refs
        .iter()
        .map(|(name, id)| format!("create {name} {id}\n"))
        .collect();
    let args = ["update-ref", "--stdin"];
    if git(git_dir, &args, &[], Some(said.as_bytes())).is_ok() {
        return;
    }
    if let [(name, _)] = refs {
        not.push((*name).clone());
        return;
    }
    let (one, other) = refs.split_at(refs.len() / 2);
    create(git_dir, one, not);
    create(git_dir, other, not);
}

/// Which branch is the default, where the clone wasn't told, as one of another branch isn't: what changed is said since it.
fn name_default(git_dir: &Path, whole: &Path) {
    let name = "refs/remotes/origin/HEAD";
    if git(git_dir, &["symbolic-ref", "-q", name], &[], None).is_ok() {
        return;
    }
    if let Ok(head) = fs::read_to_string(whole.join("HEAD"))
        && let Some(branch) = head.trim().strip_prefix("ref: refs/heads/")
    {
        let to = format!("refs/remotes/origin/{branch}");
        let _ = git(git_dir, &["symbolic-ref", name, &to], &[], None);
    }
}

/// Whether the clone has all its history though it was made without it, as a wake brings it: from here on git goes by
/// all of it.
pub fn is_whole(git_dir: &Path) -> bool {
    let_go(git_dir).unwrap_or(false)
}

/// Take `.git/shallow` away, if every commit it names has its parents now. git's own lock is held meanwhile, since a
/// fetch rewrites the same file.
fn let_go(git_dir: &Path) -> Res<bool> {
    let shallow = git_dir.join("shallow");
    let lock = git_dir.join("shallow.lock");
    let since = Instant::now();
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock)
        {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let old = fs::metadata(&lock)
                    .and_then(|m| m.modified())
                    .is_ok_and(|at| {
                        SystemTime::now().duration_since(at).unwrap_or_default() > STALE
                    });
                if old {
                    let _ = fs::remove_file(&lock);
                } else if since.elapsed() > LOCKED {
                    return Err(format!("{} is held by another git command", lock.display()));
                } else {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
            Err(e) => return Err(format!("{}: {e}", lock.display())),
        }
    }
    let done = has_parents(git_dir, &shallow).and_then(|whole| {
        if whole {
            match fs::remove_file(&shallow) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(format!("{}: {e}", shallow.display()));
                }
                _ => {}
            }
        }
        Ok(whole)
    });
    let _ = fs::remove_file(&lock);
    done
}

/// Whether the clone holds every parent of the commits in its `shallow` file, as the commits themselves name them.
fn has_parents(git_dir: &Path, shallow: &Path) -> Res<bool> {
    let Ok(text) = fs::read_to_string(shallow) else {
        return Ok(true);
    };
    let mut parents = String::new();
    for id in text.lines() {
        for l in lines(&git(git_dir, &["cat-file", "commit", id], &[], None)?)
            .iter()
            .take_while(|l| !l.is_empty())
        {
            if let Some(p) = l.strip_prefix("parent ") {
                parents.push_str(p);
                parents.push('\n');
            }
        }
    }
    if parents.is_empty() {
        return Ok(true);
    }
    let said = git(
        git_dir,
        &["cat-file", "--batch-check"],
        &[],
        Some(parents.as_bytes()),
    )?;
    Ok(lines(&said).iter().all(|l| !l.ends_with(" missing")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn is_cut_short(work: &Path) -> bool {
        work.join(".git/shallow").is_file()
    }

    fn run(at: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(["-c", "protocol.file.allow=always"])
            .arg("-C")
            .arg(at)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A repository with three commits on `main`, a tag, and a branch; a clone of `branch`'s newest commit.
    fn begun(name: &str, branch: &str) -> (PathBuf, PathBuf, PathBuf) {
        let t =
            std::env::temp_dir().join(format!("githostd-history-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let (seed, origin) = (t.join("seed"), t.join("origin.git"));
        fs::create_dir_all(&seed).unwrap();
        run(&seed, &["init", "-q", "-b", "main"]);
        for n in ["one", "two", "three"] {
            fs::write(seed.join("a.txt"), n).unwrap();
            run(&seed, &["add", "."]);
            run(&seed, &["commit", "-qm", n]);
        }
        run(&seed, &["tag", "v1", "HEAD~1"]);
        run(&seed, &["checkout", "-qb", "fix", "HEAD~1"]);
        fs::write(seed.join("b.txt"), "b").unwrap();
        run(&seed, &["add", "."]);
        run(&seed, &["commit", "-qm", "fix"]);
        run(&seed, &["checkout", "-q", "main"]);
        run(&t, &["clone", "-q", "--bare", "seed", "origin.git"]);
        let work = t.join("work");
        let url = format!("file://{}", origin.display());
        let on = format!("--branch={branch}");
        // In a pack, as one of any size comes.
        let [set, packs] = IN_PACKS;
        run(
            &t,
            &[set, packs, "clone", "-q", "--depth=1", &on, &url, "work"],
        );
        run(&work, &["config", "remote.origin.fetch", EVERY_BRANCH]);
        assert!(is_cut_short(&work));
        (t, origin, work)
    }

    fn whole(t: &Path, origin: &Path) -> PathBuf {
        let url = format!("file://{}", origin.display());
        let [set, packs] = IN_PACKS;
        run(t, &[set, packs, "clone", "-q", "--bare", &url, "whole.git"]);
        t.join("whole.git")
    }

    #[test]
    fn history_joins_a_clone_its_person_is_working_in() {
        let (t, origin, work) = begun("working", "main");
        fs::write(work.join("a.txt"), "mine").unwrap();
        run(&work, &["commit", "-qam", "mine"]);
        fs::write(work.join("a.txt"), "not committed").unwrap();
        // Pushed too, before the history is there.
        run(&work, &["push", "-q", "origin", "HEAD:mine"]);
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w, || ()), Ok(true));
        assert!(!is_cut_short(&work));
        assert_eq!(run(&work, &["log", "--format=%s"]), "mine\nthree\ntwo\none");
        assert_eq!(
            fs::read_to_string(work.join("a.txt")).unwrap(),
            "not committed"
        );
        assert_eq!(
            run(&work, &["rev-parse", "v1"]),
            run(&origin, &["rev-parse", "v1"])
        );
        assert_eq!(
            run(&work, &["log", "-1", "--format=%s", "origin/fix"]),
            "fix"
        );
        // The merge that a clone cut short has no base for.
        run(&work, &["checkout", "-q", "a.txt"]);
        run(&work, &["merge", "-q", "-m", "merged", "origin/fix"]);
        run(&work, &["fsck", "--connectivity-only"]);
        assert!(!w.exists() && !work.join(".git/shallow.lock").exists());
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn what_its_person_fetched_meanwhile_stays_and_the_default_branch_is_told() {
        let (t, origin, work) = begun("fetched", "fix");
        let w = whole(&t, &origin);
        // Somebody pushes after the whole clone was made, and the person fetches it.
        let seed = t.join("seed");
        fs::write(seed.join("a.txt"), "four").unwrap();
        run(&seed, &["commit", "-qam", "four"]);
        run(&seed, &["push", "-q", origin.to_str().unwrap(), "main"]);
        run(&work, &["fetch", "-q", "--depth=1", "origin"]);
        assert_eq!(join(&work, &w, || ()), Ok(true));
        assert_eq!(
            run(&work, &["log", "--format=%s", "origin/main"]),
            "four\nthree\ntwo\none"
        );
        assert_eq!(
            run(&work, &["rev-parse", "--abbrev-ref", "origin/HEAD"]),
            "origin/main"
        );
        run(&work, &["fsck", "--connectivity-only"]);
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn a_branch_rewritten_in_between_leaves_the_clone_cut_short_and_says_so() {
        let (t, origin, work) = begun("rewritten", "main");
        let seed = t.join("seed");
        run(&seed, &["checkout", "-q", "--orphan", "new"]);
        run(&seed, &["commit", "-qm", "all new"]);
        for old in ["main", "fix"] {
            run(
                &seed,
                &[
                    "push",
                    "-qf",
                    origin.to_str().unwrap(),
                    &format!("new:{old}"),
                ],
            );
        }
        run(&origin, &["tag", "-d", "v1"]);
        run(&origin, &["gc", "-q", "--prune=now"]);
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w, || ()), Ok(false));
        assert!(is_cut_short(&work));
        run(&work, &["fsck", "--connectivity-only"]);
        fs::remove_dir_all(&t).unwrap();
    }

    /// A clone with its history and work of its agent's, and what it's like without the packs its history came in.
    fn slept(name: &str, work_on: impl Fn(&Path, &Path)) -> (PathBuf, PathBuf, Vec<PathBuf>) {
        let (t, origin, work) = begun(name, "main");
        assert_eq!(join(&work, &whole(&t, &origin), || ()), Ok(true));
        keep_apart(&work.join(".git"));
        work_on(&work, &t);
        run(&work, &["gc", "-q"]);
        let packs = fs::read_to_string(work.join(".git").join(PACKS)).unwrap();
        let away = t.join("away");
        fs::create_dir_all(&away).unwrap();
        let mut went = Vec::new();
        for e in fs::read_dir(work.join(".git/objects/pack")).unwrap() {
            let from = e.unwrap().path();
            let name = from.file_name().unwrap().to_str().unwrap().to_string();
            if comes_after(&packs, &name) {
                fs::rename(&from, away.join(&name)).unwrap();
                went.push(away.join(&name));
            }
        }
        assert!(went.len() >= 3, "{went:?}");
        (t, work, went)
    }

    fn all_back() -> Again {
        Again {
            whole: true,
            names_not_back: Vec::new(),
        }
    }

    #[test]
    fn a_name_git_wont_have_back_keeps_no_other_away() {
        let (t, work, went) = slept("names", |work, _| {
            // The agent's own, on a commit nothing else names.
            run(work, &["checkout", "-q", "--detach"]);
            run(work, &["commit", "-q", "--allow-empty", "-m", "tagged"]);
            run(work, &["tag", "-m", "words", "own"]);
            run(work, &["checkout", "-q", "main"]);
            run(
                work,
                &["update-ref", "refs/remotes/extra/one", "origin/fix"],
            );
        });
        assert_eq!(cut_short(&work), Ok(true));
        assert_eq!(run(&work, &["tag"]), "own");
        assert_eq!(run(&work, &["log", "-1", "--format=%s", "own"]), "tagged");
        // A second time, as by a wake after its agent fetched the history itself: what's to come stays as it was.
        let names = work.join(".git").join(NAMES);
        let to_come = fs::read_to_string(&names).unwrap();
        assert!(to_come.contains("refs/tags/v1") && to_come.contains("refs/remotes/extra/one"));
        assert_eq!(cut_short(&work), Ok(false));
        assert_eq!(fs::read_to_string(&names).unwrap(), to_come);
        // `fix` was deleted on githost, `fix/a` made, and the agent fetched it. And it gave a tag's name to its own.
        run(&work, &["update-ref", "refs/remotes/origin/fix/a", "HEAD"]);
        run(&work, &["tag", "v1", "HEAD"]);
        packs_back(&work, &went);
        assert_eq!(
            whole_again(&work),
            Ok(Again {
                whole: true,
                names_not_back: vec!["refs/tags/v1".into(), "refs/remotes/origin/fix".into()],
            })
        );
        assert!(!is_cut_short(&work) && !names.exists());
        assert_eq!(
            run(&work, &["log", "-1", "--format=%s", "extra/one"]),
            "fix"
        );
        assert_eq!(
            run(&work, &["rev-parse", "v1"]),
            run(&work, &["rev-parse", "HEAD"])
        );
        run(&work, &["fsck", "--full"]);
        fs::remove_dir_all(&t).unwrap();
    }

    fn packs_back(work: &Path, went: &[PathBuf]) {
        for p in went {
            fs::rename(
                p,
                work.join(".git/objects/pack").join(p.file_name().unwrap()),
            )
            .unwrap();
        }
    }

    #[test]
    fn a_wake_works_without_the_history_and_has_all_of_it_after() {
        let (t, work, went) = slept("wake", |work, _| {
            for n in ["mine", "and more"] {
                fs::write(work.join("c.txt"), n).unwrap();
                run(work, &["add", "."]);
                run(work, &["commit", "-qm", n]);
            }
            run(work, &["checkout", "-qb", "other"]);
            fs::write(work.join("d.txt"), "d").unwrap();
            run(work, &["add", "."]);
            run(work, &["stash", "-q"]);
            fs::write(work.join("e.txt"), "staged").unwrap();
            run(work, &["add", "."]);
            fs::write(work.join("a.txt"), "not staged").unwrap();
        });
        assert_eq!(cut_short(&work), Ok(true));
        assert_eq!(run(&work, &["log", "--format=%s"]), "and more\nmine\nthree");
        assert_eq!(
            run(&work, &["status", "--porcelain"]),
            "M a.txt\nA  e.txt",
            "as it was left"
        );
        // git goes by its commit-graph only in a clone with its history, but fsck looks at it here too.
        let graph = ["-c", "core.commitGraph=false"];
        run(
            &work,
            &[&graph[..], &["fsck", "--connectivity-only"]].concat(),
        );
        assert_eq!(run(&work, &["tag"]), "");
        // Its agent goes on meanwhile.
        run(&work, &["commit", "-qam", "meanwhile"]);
        packs_back(&work, &went);
        assert_eq!(whole_again(&work), Ok(all_back()));
        assert!(!is_cut_short(&work));
        assert_eq!(
            run(&work, &["log", "--format=%s"]),
            "meanwhile\nand more\nmine\nthree\ntwo\none"
        );
        assert_eq!(
            run(&work, &["log", "-1", "--format=%s", "origin/fix"]),
            "fix"
        );
        assert_eq!(run(&work, &["tag"]), "v1");
        run(&work, &["stash", "pop"]);
        run(&work, &["fsck", "--full"]);
        // Said again, as by a wake that finds nothing to do.
        assert_eq!(whole_again(&work), Ok(all_back()));
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn work_that_needs_the_history_waits_for_it() {
        type Work = fn(&Path, &Path);
        let needs: [(&str, Work); 5] = [
            // git has "one" already, in the history, and doesn't keep it again.
            ("back-to-old", |work, _| {
                fs::write(work.join("a.txt"), "one").unwrap();
                run(work, &["commit", "-qam", "back"]);
                fs::write(work.join("a.txt"), "new").unwrap();
                run(work, &["commit", "-qam", "on"]);
            }),
            ("staged-old", |work, _| {
                fs::write(work.join("a.txt"), "one").unwrap();
                run(work, &["add", "."]);
            }),
            ("an-older-branch", |work, _| {
                run(work, &["branch", "older", "origin/fix"]);
            }),
            ("a-worktree", |work, t| {
                let at = t.join("beside");
                run(
                    work,
                    &[
                        "worktree",
                        "add",
                        "-q",
                        "--detach",
                        at.to_str().unwrap(),
                        "v1",
                    ],
                );
            }),
            ("a-merge-halfway", |work, _| {
                run(
                    work,
                    &["merge", "-q", "--no-commit", "--no-ff", "origin/fix"],
                );
            }),
        ];
        for (name, work_on) in needs {
            let (t, work, went) = slept(name, work_on);
            assert_eq!(cut_short(&work), Ok(false), "{name}");
            packs_back(&work, &went);
            assert!(!is_cut_short(&work), "{name}");
            assert_eq!(run(&work, &["tag"]), "v1", "{name}");
            run(&work, &["fsck", "--full"]);
            fs::remove_dir_all(&t).unwrap();
        }
    }

    #[test]
    fn it_waits_for_a_fetch_of_the_persons() {
        let (t, origin, work) = begun("locked", "main");
        let w = whole(&t, &origin);
        let lock = work.join(".git/shallow.lock");
        fs::write(&lock, "").unwrap();
        let held = lock.clone();
        let freed = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            fs::remove_file(held).unwrap();
        });
        assert_eq!(join(&work, &w, || ()), Ok(true));
        freed.join().unwrap();
        assert!(!is_cut_short(&work) && !lock.exists());
        fs::remove_dir_all(&t).unwrap();
    }

    // A codespace's: none is on Windows.
    #[cfg(unix)]
    #[test]
    fn one_stopped_once_its_packs_were_in_is_finished_by_the_next() {
        let (t, origin, work) = begun("stopped", "main");
        let w = whole(&t, &origin);
        take_packs(&w.join("objects/pack"), &work.join(".git/objects/pack")).unwrap();
        assert!(is_cut_short(&work));
        fs::remove_dir_all(&w).unwrap();
        // The same packs come again, over the ones that are there.
        let w = whole(&t, &origin);
        assert_eq!(join(&work, &w, || ()), Ok(true));
        assert!(!is_cut_short(&work));
        assert_eq!(run(&work, &["log", "--format=%s"]), "three\ntwo\none");
        run(&work, &["fsck", "--full"]);
        fs::remove_dir_all(&t).unwrap();
    }

    /// A stop sweeps the agent's folder while the clone in it is still being set right.
    #[cfg(unix)]
    #[test]
    fn a_stop_doesnt_cut_off_the_git_that_sets_a_clone_right() {
        let (t, _, work) = begun("swept", "main");
        let mut asked =
            crate::clones::asking(&work.join(".git"), &["cat-file", "--batch"]).unwrap();
        let swept = crate::sweep::sweep("none", &t, &[], Duration::from_millis(100));
        assert!(swept.is_empty(), "{swept:?}");
        assert!(asked.try_wait().unwrap().is_none());
        drop(asked.stdin.take());
        assert!(asked.wait().unwrap().success());
        fs::remove_dir_all(&t).unwrap();
    }
}
