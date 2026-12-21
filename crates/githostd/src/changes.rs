//! What an agent has changed, for the page a person is with it on (program#474): each clone in its folder
//! against where its branch left the default one, so work already committed and pushed on a branch counts as much
//! as what it's typing now.
//!
//! The agent wrote its clones' settings, hooks and attributes, so git never runs here, as in ended.rs: a filter
//! they name would run as githostd. It's all read with gix, which runs none of them. A tracked file is read only
//! when its size or time isn't what the index has, so a look at a large clone costs its index and its folders.

use crate::ended::{RUNNERS_OWN, contained, find_repos};
use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::objs::Kind;
use gix_imara_diff::{Algorithm, BasicLineDiffPrinter, Diff, InternedInput, UnifiedDiffConfig};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path};
use std::time::UNIX_EPOCH;

type Res<T> = Result<T, String>;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// Clones looked at.
const MAX_CLONES: usize = 8;
/// Files and commits answered for each clone.
const MAX_FILES: usize = 300;
const MAX_COMMITS: usize = 50;
/// Commits no remote has, counted before the look stops.
const MAX_UNPUSHED: usize = 1_000;
/// New files git doesn't know, counted before the look stops: a folder of build output nobody ignored.
const MAX_NEW: usize = 5_000;
/// A file bigger than this is listed with no count of its lines, and has no diff.
const MAX_READ: u64 = 4 << 20;
/// One file's diff, at most.
const MAX_DIFF: usize = 512 << 10;

/// What a path holds: a blob git has, or what's in the folder now.
#[derive(Clone, PartialEq)]
enum Held {
    Blob(ObjectId),
    /// Changed on disk since git last looked: its content's own id, read already.
    Read(ObjectId, Vec<u8>),
    /// Too big to read, so it counts as changed.
    Big,
}

impl Held {
    fn id(&self) -> Option<ObjectId> {
        match self {
            Held::Blob(i) | Held::Read(i, _) => Some(*i),
            Held::Big => None,
        }
    }
}

/// A clone as the look needs it.
struct Clone {
    repo: gix::Repository,
    /// The default branch as last fetched, by name, and the tree where this branch left it.
    against: Option<String>,
    fork: Option<ObjectId>,
    base: HashMap<String, ObjectId>,
}

/// Every file in `commit`'s tree, by path. Submodules aren't files.
fn files_of(repo: &gix::Repository, commit: ObjectId) -> Res<HashMap<String, ObjectId>> {
    let tree = repo
        .find_object(commit)
        .map_err(e)?
        .peel_to_tree()
        .map_err(e)?
        .id;
    let mut out = HashMap::new();
    let mut stack = vec![(String::new(), tree)];
    while let Some((at, id)) = stack.pop() {
        let o = repo.find_object(id).map_err(e)?;
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let path = format!("{at}{}", en.filename.to_str_lossy());
            if en.mode.is_tree() {
                stack.push((format!("{path}/"), en.oid.to_owned()));
            } else if !en.mode.is_commit() {
                out.insert(path, en.oid.to_owned());
            }
        }
    }
    Ok(out)
}

fn opened(root: &Path, dir: &Path) -> Res<Clone> {
    contained(root, dir)?;
    let mut repo = gix::open_opts(dir, gix::open::Options::isolated()).map_err(e)?;
    repo.object_cache_size_if_unset(8 << 20);
    let head = repo.head_id().ok().map(|i| i.detach());
    let found = ["origin/HEAD", "origin/main", "origin/master"]
        .iter()
        .find_map(|r| {
            let mut at = repo.find_reference(&format!("refs/remotes/{r}")).ok()?;
            // origin/HEAD says which branch it stands for.
            let name = match at.target() {
                gix::refs::TargetRef::Symbolic(n) => n.shorten().to_string(),
                gix::refs::TargetRef::Object(_) => (*r).to_string(),
            };
            let tip = at.peel_to_id().ok()?.detach();
            let fork = repo.merge_base(head?, tip).ok()??.detach();
            Some((name, fork))
        });
    let (against, fork) = found.map_or((None, None), |(n, f)| (Some(n), Some(f)));
    let base = fork.map_or(Ok(HashMap::new()), |f| files_of(&repo, f))?;
    Ok(Clone {
        repo,
        against,
        fork,
        base,
    })
}

/// A file as it is on disk now; none when it isn't one, or isn't there. Never through a link.
fn read(path: &Path) -> Option<Held> {
    use std::io::Read;
    let md = std::fs::symlink_metadata(path).ok()?;
    let data = if md.file_type().is_symlink() {
        std::fs::read_link(path)
            .ok()?
            .as_os_str()
            .as_encoded_bytes()
            .to_vec()
    } else if !md.is_file() {
        return None;
    } else if md.len() > MAX_READ {
        return Some(Held::Big);
    } else {
        let mut o = std::fs::OpenOptions::new();
        o.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.custom_flags(libc::O_NOFOLLOW);
        }
        let mut b = Vec::new();
        o.open(path).ok()?.take(MAX_READ).read_to_end(&mut b).ok()?;
        b
    };
    let id = gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, &data).ok()?;
    Some(Held::Read(id, data))
}

/// The clone's files now: what the index holds, read again only where the disk isn't as the index last saw it, and
/// the files git doesn't know and wasn't told to ignore.
fn now(c: &Clone, dir: &Path, new: &mut HashSet<String>) -> Res<BTreeMap<String, Held>> {
    let index = c.repo.index_or_empty().map_err(e)?;
    // A file written in the same moment as the index may have changed without its time saying so.
    let written = std::fs::metadata(dir.join(".git/index"))
        .and_then(|m| m.modified())
        .ok();
    let mut out = BTreeMap::new();
    let mut known = HashSet::new();
    let mut links = HashSet::new();
    for en in index.entries() {
        let path = en.path(&index).to_str_lossy().into_owned();
        if en.mode == gix::index::entry::Mode::COMMIT {
            links.insert(path);
            continue;
        }
        let at = dir.join(&path);
        known.insert(path.clone());
        let Ok(md) = gix::index::fs::Metadata::from_path_no_follow(&at) else {
            continue;
        };
        let same = gix::index::entry::Stat::from_fs(&md).is_ok_and(|s| {
            s.size == en.stat.size
                && s.mtime == en.stat.mtime
                && md.modified().zip(written).is_some_and(|(m, w)| m < w)
        });
        if same {
            out.insert(path, Held::Blob(en.id));
        } else if let Some(h) = read(&at) {
            out.insert(path, h);
        }
    }
    let mut ignored = c
        .repo
        .excludes(
            &index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .map_err(e)?;
    let mut stack = vec![String::new()];
    while let Some(at) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(dir.join(&at)) else {
            continue;
        };
        for x in rd.flatten() {
            let name = x.file_name().to_string_lossy().into_owned();
            let path = format!("{at}{name}");
            let Ok(t) = x.file_type() else { continue };
            if name == ".git"
                || known.contains(&path)
                || links.contains(&path)
                || path == RUNNERS_OWN
            {
                continue;
            }
            let mode = t.is_dir().then_some(gix::index::entry::Mode::DIR);
            if ignored
                .at_entry(path.as_str(), mode)
                .is_ok_and(|p| p.is_excluded())
            {
                continue;
            }
            if t.is_dir() {
                // A clone inside a clone is its own.
                if std::fs::symlink_metadata(x.path().join(".git")).is_err() {
                    stack.push(format!("{path}/"));
                }
            } else if new.len() < MAX_NEW
                && let Some(h) = read(&x.path())
            {
                new.insert(path.clone());
                out.insert(path, h);
            }
        }
    }
    Ok(out)
}

/// A path's bytes; none for one too big, or not here.
fn bytes(c: &Clone, h: &Held) -> Option<Vec<u8>> {
    match h {
        Held::Read(_, b) => Some(b.clone()),
        Held::Big => None,
        Held::Blob(id) => {
            let size = c.repo.find_header(*id).ok()?.size();
            (size <= MAX_READ).then(|| c.repo.find_object(*id).ok().map(|o| o.data.clone()))?
        }
    }
}

/// Both sides as text, for a diff: none where either is too big or isn't text.
fn texts(c: &Clone, was: Option<ObjectId>, is: Option<&Held>) -> Option<(String, String)> {
    let text = |h: Option<&Held>| -> Option<String> {
        let Some(h) = h else {
            return Some(String::new());
        };
        let b = bytes(c, h)?;
        (!b.iter().take(8000).any(|x| *x == 0)).then(|| String::from_utf8_lossy(&b).into_owned())
    };
    Some((text(was.map(Held::Blob).as_ref())?, text(is)?))
}

/// When a file last changed, in milliseconds; null once it's gone.
fn mtime(p: &Path) -> serde_json::Value {
    std::fs::symlink_metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(serde_json::Value::Null, |d| (d.as_millis() as u64).into())
}

/// The commits HEAD has and `hidden` don't, newest first, at most `most`.
fn since(c: &Clone, hidden: Vec<ObjectId>, most: usize) -> Vec<ObjectId> {
    let Ok(head) = c.repo.head_id() else {
        return vec![];
    };
    c.repo
        .rev_walk([head.detach()])
        .with_hidden(hidden)
        .sorting(gix::revision::walk::Sorting::ByCommitTime(
            gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
        ))
        .all()
        .map(|w| w.flatten().take(most).map(|i| i.id).collect())
        .unwrap_or_default()
}

/// The commits here that no remote had when last asked, and the newest one HEAD stands on that a remote has: none
/// where there's no remote, or it has none of this.
fn unpushed(c: &Clone) -> (Vec<ObjectId>, Option<ObjectId>) {
    let mut remote = vec![];
    if let Ok(refs) = c.repo.references()
        && let Ok(iter) = refs.remote_branches()
    {
        remote.extend(
            iter.flatten()
                .filter_map(|mut r| r.peel_to_id().ok().map(|i| i.detach())),
        );
    }
    let here = since(c, remote, MAX_UNPUSHED);
    let had = match here.last() {
        None => c.repo.head_id().ok().map(|i| i.detach()),
        // The first parent of one that isn't pushed, down to one that is.
        Some(_) if here.len() < MAX_UNPUSHED => {
            let set: HashSet<_> = here.iter().copied().collect();
            let mut at = c.repo.head_id().ok().map(|i| i.detach());
            while let Some(id) = at.filter(|i| set.contains(i)) {
                at = c
                    .repo
                    .find_commit(id)
                    .ok()
                    .and_then(|k| k.parent_ids().next().map(|p| p.detach()));
            }
            at
        }
        Some(_) => c.fork,
    };
    (here, had)
}

/// Its commits since it left the default branch, newest first, and whether a remote had each when last asked.
fn commits(c: &Clone, here: &[ObjectId]) -> Vec<serde_json::Value> {
    let Some(fork) = c.fork else {
        return vec![];
    };
    let unpushed: HashSet<&ObjectId> = here.iter().collect();
    since(c, vec![fork], MAX_COMMITS)
        .into_iter()
        .filter_map(|id| {
            let k = c.repo.find_commit(id).ok()?;
            let subject = k.message().ok()?.summary().to_str_lossy().into_owned();
            Some(serde_json::json!({
                "id": id.to_string(), "at": k.time().ok()?.seconds * 1000, "subject": subject,
                "pushed": !unpushed.contains(&id),
            }))
        })
        .collect()
}

fn one(root: &Path, dir: &Path) -> Res<serde_json::Value> {
    let c = opened(root, dir)?;
    let mut new = HashSet::new();
    let now = now(&c, dir, &mut new)?;
    let head = match c.repo.head_id() {
        Ok(h) => files_of(&c.repo, h.detach())?,
        Err(_) => HashMap::new(),
    };
    let (here, had) = unpushed(&c);
    // What a remote had of this branch when last asked: a file is pushed when it's the same there, gone included.
    let there = match had {
        Some(h) if Some(h) == c.fork => c.base.clone(),
        Some(h) => files_of(&c.repo, h)?,
        None => HashMap::new(),
    };
    let pushed = |path: &str, is: Option<ObjectId>| had.is_some() && there.get(path).copied() == is;
    // A file moved whole: its old name, for the first new one that holds what it held.
    let mut left: HashMap<ObjectId, &String> = c
        .base
        .iter()
        .filter(|(p, _)| !now.contains_key(*p))
        .map(|(p, i)| (*i, p))
        .collect();
    let mut moved = HashSet::new();
    let mut files = Vec::new();
    for (path, h) in &now {
        let was = c.base.get(path);
        if was.is_some() && was.copied() == h.id() {
            continue;
        }
        let from = if was.is_none() {
            h.id().and_then(|i| left.remove(&i))
        } else {
            None
        };
        moved.extend(from.cloned());
        let count = if from.is_some() {
            Some((0, 0))
        } else {
            lines(&c, was.copied(), Some(h))
        };
        files.push(serde_json::json!({
            "path": path, "was": from, "added": count.map(|n| n.0), "deleted": count.map(|n| n.1),
            "gone": false, "new": new.contains(path),
            "committed": h.id().is_some() && head.get(path).copied() == h.id(),
            "pushed": h.id().is_some() && pushed(path, h.id()),
            "mtime": mtime(&dir.join(path)),
        }));
    }
    for (path, was) in &c.base {
        if !now.contains_key(path) && !moved.contains(path) {
            let count = lines(&c, Some(*was), None);
            files.push(serde_json::json!({
                "path": path, "was": null, "added": count.map(|n| n.0), "deleted": count.map(|n| n.1),
                "gone": true, "new": false, "committed": !head.contains_key(path),
                "pushed": pushed(path, None), "mtime": null,
            }));
        }
    }
    let truncated = files.len() > MAX_FILES || new.len() >= MAX_NEW;
    let unpushed_files = files.iter().filter(|f| f["pushed"] == false).count();
    // Newest first: what it's on now is what someone looking in wants.
    let newest = |a: &serde_json::Value, b: &serde_json::Value| {
        b["mtime"]
            .as_u64()
            .cmp(&a["mtime"].as_u64())
            .then_with(|| a["path"].as_str().cmp(&b["path"].as_str()))
    };
    if files.len() > MAX_FILES {
        // What's only here is what a cut mustn't lose.
        files.sort_by(|a, b| {
            (a["pushed"] == true)
                .cmp(&(b["pushed"] == true))
                .then_with(|| newest(a, b))
        });
        files.truncate(MAX_FILES);
    }
    files.sort_by(newest);
    let rel = dir.strip_prefix(root).unwrap_or(dir);
    Ok(serde_json::json!({
        "path": rel.to_string_lossy(),
        "branch": c.repo.head_name().ok().flatten().map(|n| n.shorten().to_string()),
        "against": c.against,
        "files": files,
        "commits": commits(&c, &here),
        // What only this computer has, however much the lists were cut. A pushed change that's since been undone isn't a
        // file here, as it isn't one above: its commit is counted once it's committed.
        "unpushed": { "files": unpushed_files, "commits": here.len() },
        "truncated": truncated,
    }))
}

/// How many lines a file gained and lost.
fn lines(c: &Clone, was: Option<ObjectId>, is: Option<&Held>) -> Option<(u32, u32)> {
    let (a, b) = texts(c, was, is)?;
    let input = InternedInput::new(a.as_str(), b.as_str());
    let d = Diff::compute(Algorithm::Histogram, &input);
    Some((d.count_additions(), d.count_removals()))
}

/// Every clone in the folder, with its files changed and its commits since it left the default branch: what
/// `GET /changes` answers. One that can't be read (its git folder reaches outside the agent's) is left out.
pub fn changes(folder: &Path) -> serde_json::Value {
    let Ok(root) = folder.canonicalize() else {
        return serde_json::json!({ "clones": [] });
    };
    let clones: Vec<_> = find_repos(&root)
        .iter()
        .take(MAX_CLONES)
        .filter_map(|d| one(&root, d).ok())
        .collect();
    serde_json::json!({ "clones": clones })
}

/// `GET /diff?path=<clone>&file=<path in it>`: one file's changes as a unified diff's hunks, and whether it was
/// cut. Empty for one that isn't text. `None` for a clone the folder doesn't have or a path that leaves it.
pub fn diff(folder: &Path, clone: &str, file: &str) -> Option<(Vec<u8>, bool)> {
    let plain = |p: &str| {
        Path::new(p)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    };
    if file.is_empty() || !plain(file) || !plain(clone) || file.split('/').any(|p| p == ".git") {
        return None;
    }
    let root = folder.canonicalize().ok()?;
    let dir = find_repos(&root)
        .into_iter()
        .find(|d| d.strip_prefix(&root).is_ok_and(|r| r == Path::new(clone)))?;
    let c = opened(&root, &dir).ok()?;
    // A folder on the way that's a link would read somewhere else.
    let at = dir.join(file);
    let is = at
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .is_some_and(|p| p.starts_with(&dir))
        .then(|| read(&at))
        .flatten();
    let Some((a, b)) = texts(&c, c.base.get(file).copied(), is.as_ref()) else {
        return Some((vec![], false));
    };
    let input = InternedInput::new(a.as_str(), b.as_str());
    let mut d = Diff::compute(Algorithm::Histogram, &input);
    d.postprocess_lines(&input);
    let mut out = d
        .unified_diff(
            &BasicLineDiffPrinter(&input.interner),
            UnifiedDiffConfig::default(),
            &input,
        )
        .to_string();
    let cut = out.len() > MAX_DIFF;
    if cut {
        let end = out.floor_char_boundary(MAX_DIFF);
        out.truncate(out[..end].rfind('\n').map_or(0, |i| i + 1));
    }
    Some((out.into_bytes(), cut))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn run(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .args([
                "-c",
                "user.name=a",
                "-c",
                "user.email=a@example.invalid",
                "-c",
                "init.defaultBranch=main",
            ])
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(
            ok.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&ok.stderr)
        );
    }

    /// A folder with one clone, `acme/app`, on a branch of its own with a commit and work not committed.
    fn made(name: &str) -> PathBuf {
        let t =
            std::env::temp_dir().join(format!("githostd-changes-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        // Beside the agent's folder, or it would be one of its clones.
        let origin = t.join("origin");
        let t = t.join("agent");
        std::fs::create_dir_all(&origin).unwrap();
        run(&origin, &["init", "-q"]);
        std::fs::write(origin.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(origin.join("old.txt"), "kept\nas\nit\nwas\n").unwrap();
        run(&origin, &["add", "."]);
        run(&origin, &["commit", "-qm", "First"]);
        std::fs::create_dir_all(t.join("acme")).unwrap();
        run(&t, &["clone", "-q", origin.to_str().unwrap(), "acme/app"]);
        let app = t.join("acme/app");
        run(&app, &["checkout", "-qb", "fix"]);
        run(&app, &["mv", "old.txt", "new.txt"]);
        run(&app, &["commit", "-qm", "Rename it"]);
        std::fs::write(app.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(app.join("héllo.txt"), "hi").unwrap();
        t
    }

    #[test]
    fn a_clones_work_is_all_of_it_since_it_left_the_default_branch() {
        let t = made("since");
        let v = changes(&t);
        let c = &v["clones"][0];
        assert_eq!(
            (c["path"].as_str(), c["branch"].as_str()),
            (Some("acme/app"), Some("fix"))
        );
        assert_eq!(c["against"], "origin/main");
        let file = |p: &str| {
            c["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == p)
                .unwrap_or_else(|| panic!("{p}: {c}"))
                .clone()
        };
        let a = file("a.txt");
        assert_eq!(
            (&a["added"], &a["deleted"], &a["committed"]),
            (&1.into(), &1.into(), &false.into())
        );
        let n = file("new.txt");
        assert_eq!(
            (&n["was"], &n["committed"]),
            (&"old.txt".into(), &true.into())
        );
        let h = file("héllo.txt");
        assert_eq!((&h["new"], &h["added"]), (&true.into(), &1.into()));
        assert_eq!(c["commits"][0]["subject"], "Rename it");
        assert_eq!(c["commits"][0]["pushed"], false);
    }

    #[test]
    fn a_files_diff_is_its_own_and_a_new_one_is_all_added() {
        let t = made("diff");
        let of = |f: &str| diff(&t, "acme/app", f).map(|(b, _)| String::from_utf8(b).unwrap());
        assert!(of("a.txt").unwrap().contains("-two\n+TWO"));
        assert!(of("héllo.txt").unwrap().contains("+hi"));
        for f in ["../../../origin/a.txt", "/etc/passwd", ""] {
            assert!(of(f).is_none(), "{f}");
        }
        assert!(diff(&t, "..", "a.txt").is_none());
        assert!(diff(&t, "acme/none", "a.txt").is_none());
    }

    #[test]
    fn a_look_leaves_the_agents_index_unlocked_and_a_folder_with_no_clone_empty() {
        let t = made("look");
        std::fs::write(t.join("acme/app/.git/index.lock"), "").unwrap();
        assert_eq!(changes(&t)["clones"][0]["branch"], "fix");
        assert_eq!(
            changes(&t.join("acme/app/.git/refs"))["clones"],
            serde_json::json!([])
        );
    }

    #[test]
    fn a_program_the_clones_settings_name_never_runs() {
        let t = made("filter");
        let app = t.join("acme/app");
        let ran = t.with_file_name("ran");
        run(
            &app,
            &[
                "config",
                "filter.x.clean",
                &format!("touch {}; cat", ran.display()),
            ],
        );
        run(
            &app,
            &[
                "config",
                "diff.x.command",
                &format!("touch {}", ran.display()),
            ],
        );
        run(
            &app,
            &[
                "config",
                "core.fsmonitor",
                &format!("touch {}", ran.display()),
            ],
        );
        std::fs::write(app.join(".gitattributes"), "* filter=x diff=x\n").unwrap();
        std::fs::write(app.join("a.txt"), "one\nthree\n").unwrap();
        // git itself ran them just now, so the look starts with no trace of it.
        let _ = std::fs::remove_file(&ran);
        assert_eq!(changes(&t)["clones"].as_array().unwrap().len(), 1);
        assert!(diff(&t, "acme/app", "a.txt").is_some());
        assert!(!ran.exists());
    }

    #[test]
    fn whats_ignored_isnt_new_and_whats_deleted_is_gone() {
        let t = made("ignored");
        let app = t.join("acme/app");
        std::fs::write(app.join(".gitignore"), "out/\n").unwrap();
        std::fs::create_dir_all(app.join("out")).unwrap();
        std::fs::write(app.join("out/big.js"), "x").unwrap();
        std::fs::remove_file(app.join("a.txt")).unwrap();
        let v = changes(&t);
        let paths: Vec<_> = v["clones"][0]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["path"].as_str().unwrap(), f["gone"].as_bool().unwrap()))
            .collect();
        assert!(paths.contains(&("a.txt", true)), "{paths:?}");
        assert!(!paths.iter().any(|p| p.0.starts_with("out")), "{paths:?}");
    }

    #[test]
    fn a_file_is_pushed_only_when_a_remote_has_it_as_it_is() {
        let t = made("pushed");
        let app = t.join("acme/app");
        let of = |p: &str| {
            let v = changes(&t);
            let c = v["clones"][0].clone();
            let f = c["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == p)
                .cloned();
            (f.map(|f| f["pushed"].clone()), c["unpushed"].clone())
        };
        // Never pushed: the commit's file, the edit and the new one are only here.
        let (new, all) = of("new.txt");
        assert_eq!(new, Some(false.into()));
        assert_eq!(all, serde_json::json!({ "files": 3, "commits": 1 }));
        run(&app, &["push", "-q", "origin", "fix"]);
        let (new, all) = of("new.txt");
        assert_eq!(new, Some(true.into()));
        assert_eq!(all, serde_json::json!({ "files": 2, "commits": 0 }));
        // Committed after the push, and one taken out: both only here again.
        run(&app, &["rm", "-q", "new.txt"]);
        run(&app, &["commit", "-qam", "Take it out"]);
        let (old, all) = of("old.txt");
        assert_eq!(old, Some(true.into()), "a remote has it gone already");
        assert_eq!(all, serde_json::json!({ "files": 2, "commits": 1 }));
        // With no remote, nothing is pushed.
        run(&app, &["remote", "remove", "origin"]);
        let (a, _) = of("a.txt");
        assert_eq!(a, Some(false.into()));
    }
}
