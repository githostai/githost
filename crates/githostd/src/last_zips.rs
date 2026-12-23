//! What only a codespace's disk has, as downloads for its person, made before githost deletes a codespace nobody has
//! used for a month (githost#925): one ZIP for each clone with work that was never pushed, whoever's it is, and one for
//! each folder's files that are in no repository. Nothing is pushed anywhere: only the person can open them.
//!
//! A clone's ZIP has its commits as a git bundle, its new and changed files as they are, and what git ignores there,
//! less what a build or an install makes again. One git can't read has its files alone. The files in no repository
//! leave out every `.git` folder and the home's hidden ones, where sign-ins are kept: no download ever has one.
//!
//! Each is sent as a retired agent's are (kept_zip.rs), and what can't be read is named in it and passed over: tried
//! again tomorrow, it still couldn't be.

use crate::ended::{self, Beside, KEPT_DIR, Kept, Reach};
use crate::kept_zip::{CHANGED, NOTE, Out, PIECE, Upload, Zip, slashed};
use crate::memory::path_of;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

/// Where git's ignored files are in a clone's download.
const IGNORED: &str = "ignored";
/// What couldn't be read, in the download it would have been in.
const MISSING: &str = "Not here.txt";
/// The most downloads (auth's codespace.ts MAX_DOWNLOADS).
pub const MOST: usize = 100;
/// Everywhere, with nobody waiting for it.
const REACH: Reach = Reach {
    folders: 2_000_000,
    time: Duration::from_secs(5 * 60),
    ..Reach::FAR
};
/// Folders in no repository that a tool makes again.
const MADE_AGAIN: &[&str] = &["node_modules", "__pycache__", ".venv", "venv"];

/// One folder of the codespace's: its person's, or an agent's.
pub struct Folder<'a> {
    /// Whose it is.
    pub login: &'a str,
    /// The agent whose it is; none for its person's.
    pub agent: Option<&'a str>,
    pub path: &'a Path,
    /// What in it is another's.
    pub except: &'a [PathBuf],
    /// It's the person's home, whose hidden files and folders aren't looked in for files in no repository.
    pub home: bool,
}

pub struct From<'a> {
    /// What its person calls the codespace.
    pub codespace: &'a str,
    /// githost's base URL.
    pub host: &'a str,
    pub folders: &'a [Folder<'a>],
    /// Clones an agent's end saved to githost, which nobody has changed since.
    pub saved: &'a [PathBuf],
    /// Files and folders nothing here reads (`ended::Ctx::apart`).
    pub apart: &'a [PathBuf],
    /// Seconds since the epoch.
    pub now: i64,
    /// `<yyyymmddThhmmssZ>`, for the bundles' names.
    pub stamp: &'a str,
}

/// One download that was sent, as githost reads it.
#[derive(Debug, Serialize, PartialEq)]
pub struct Sent {
    pub name: String,
    pub bytes: u64,
    /// The files in it, whether new, changed, ignored or in no repository: not its note, nor the bundle.
    pub files: usize,
    /// The commits in its bundle.
    pub commits: usize,
    /// Files that couldn't be read, or that are in folders nobody could look in.
    pub missing: usize,
    /// The clone; none for the files in no repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// `owner/name`, where the clone's remote is on githost.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
}

/// Every download, sent, and why there isn't one of the rest. The next try writes over what this one sent.
pub fn send(from: &From, http: &ureq::Agent, out: &dyn Out) -> (Vec<Sent>, Vec<String>) {
    let (mut sent, mut failed) = (Vec::new(), Vec::new());
    for (i, folder) in from.folders.iter().enumerate() {
        let found = ended::search(folder.path, folder.except, REACH);
        let clones = found.repos.iter().filter(|r| !from.saved.contains(r));
        for (n, repo) in clones.enumerate() {
            if sent.len() == MOST {
                failed.push(format!("more than {MOST} downloads"));
                return (sent, failed);
            }
            let name = format!("left-{}x{}.zip", i + 1, n + 1);
            match clone(from, folder, repo, &name, http, out) {
                Ok(one) => sent.extend(one),
                Err(why) => failed.push(format!("{}: {why}", repo.display())),
            }
        }
        match loose(from, folder, &format!("left-{}files.zip", i + 1), out) {
            Ok(one) => sent.extend(one),
            Err(why) => failed.push(format!("{}: {why}", folder.path.display())),
        }
    }
    (sent, failed)
}

fn clone(
    from: &From,
    folder: &Folder,
    repo: &Path,
    name: &str,
    http: &ureq::Agent,
    out: &dyn Out,
) -> Res<Option<Sent>> {
    let taken = Mutex::new(HashSet::new());
    let branch = format!("ended/{}/{}", folder.login, from.stamp);
    let limits = ended::Limits {
        ignored: usize::MAX,
        ..ended::Limits::default()
    };
    // No token, so nothing is asked of githost: what the clone last fetched is what counts as pushed.
    let ctx = ended::Ctx {
        host: from.host,
        login: folder.login,
        name: folder.login,
        email: "",
        token: None,
        branch: &branch,
        why: "Saved before githost deleted the codespace.",
        now: from.now,
        limits,
        until: Instant::now(),
        bundle: true,
        agents_own: true,
        taken: &taken,
        digests_until: None,
        apart: from.apart,
    };
    let kept = ended::keep(folder.path, repo, &ctx, http);
    if kept.result == "nothing" && kept.left_out.is_empty() {
        return Ok(None);
    }
    let sent = clone_zip(from, folder, repo, &kept, name, out);
    if let Some(bundle) = &kept.bundle {
        let bundle = folder.path.join(bundle);
        let _ = std::fs::remove_file(ended::beside(&bundle));
        let _ = std::fs::remove_file(bundle);
        // Only once it's empty.
        let _ = std::fs::remove_dir(folder.path.join(KEPT_DIR));
    }
    sent.map(Some)
}

fn clone_zip(
    from: &From,
    folder: &Folder,
    repo: &Path,
    kept: &Kept,
    name: &str,
    out: &dyn Out,
) -> Res<Sent> {
    let of = kept
        .url
        .as_deref()
        .or(kept.remote.as_deref())
        .unwrap_or(&kept.repo);
    let mut files = Files::default();
    let bundle = kept.bundle.as_ref().map(|b| folder.path.join(b));
    let mut text = format!(
        "This is what {} hadn't pushed to {of} in the codespace {}, as it was when githost saved it, before deleting \
         the codespace.\n",
        folder.login, from.codespace
    );
    if let Some(bundle) = &bundle {
        let beside: Beside = std::fs::read(ended::beside(bundle))
            .map_err(|e| e.to_string())
            .and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string()))
            .map_err(|why| format!("what it left out couldn't be read: {why}"))?;
        for path in &beside.changed {
            files.add(CHANGED, repo, &path_of(path));
        }
        for path in &beside.ignored {
            files.walk(IGNORED, repo, Path::new(path.trim_end_matches('/')), from);
        }
        if !beside.changed.is_empty() {
            text += &format!("\n{CHANGED}/\n  Each file that was new or changed.\n");
        }
        if !beside.ignored.is_empty() {
            text += &format!("\n{IGNORED}/\n  What git ignores there, such as .env files.\n");
        }
        text += &format!(
            "\ncommits.bundle\n  The same work as git commits. In a clone of the repository:\n\n  \
             git fetch /path/to/commits.bundle {}\n  git switch -c from-codespace FETCH_HEAD\n",
            kept.ref_name
                .as_ref()
                .map_or_else(String::new, |r| format!("refs/heads/{r}"))
        );
    } else if kept.result == "nothing" {
        for path in &kept.left_out {
            files.add(CHANGED, repo, Path::new(path));
        }
        text += &format!("\n{CHANGED}/\n  Each file that was new or changed.\n");
    } else {
        files.walk(CHANGED, repo, Path::new(""), from);
        text += &format!(
            "\n{CHANGED}/\n  Every file there. Its commits aren't here, as they couldn't be read: {}\n",
            kept.notes.first().map_or("", String::as_str)
        );
    }
    let mut zip = Zip::new(Upload::new(out, name, PIECE));
    zip.text(NOTE, &text)?;
    if let Some(bundle) = &bundle {
        zip.file("commits.bundle", bundle)?;
    }
    let in_it = files.write(&mut zip)?;
    Ok(Sent {
        name: name.into(),
        bytes: zip.finish()?,
        files: in_it,
        commits: if bundle.is_some() { kept.commits } else { 0 },
        missing: files.missing,
        path: Some(repo.display().to_string()),
        agent: folder.agent.map(str::to_string),
        repository: kept.url.as_deref().and_then(|u| on_githost(from.host, u)),
    })
}

/// Where a clone's URL points on this githost, `owner/name` as a rule, whatever sign-in or scheme the URL has; None where
/// it's somewhere else.
pub fn on_githost(host: &str, url: &str) -> Option<String> {
    let parts = |url: &str| -> (String, String) {
        let (whole, rest) = match url.split_once("://") {
            Some((_, rest)) => (true, rest),
            None => (false, url),
        };
        // `git@githost.ai:owner/name`, as ssh writes it, has no scheme and a colon before its path.
        let cut = rest.find(|c| c == '/' || (!whole && c == ':'));
        let (at, path) = cut.map_or((rest, ""), |i| (&rest[..i], &rest[i + 1..]));
        let at = at.rsplit_once('@').map_or(at, |(_, host)| host);
        (at.to_ascii_lowercase(), path.to_string())
    };
    let (here, _) = parts(host);
    let (there, path) = parts(url);
    let path: Vec<_> = path.split('/').filter(|p| !p.is_empty()).collect();
    let path = path.join("/");
    (there == here).then(|| path.strip_suffix(".git").unwrap_or(&path).to_string())
}

fn loose(from: &From, folder: &Folder, name: &str, out: &dyn Out) -> Res<Option<Sent>> {
    let mut files = Files::default();
    let hidden = |at: &Path| {
        folder.home
            && at.parent() == Some(folder.path)
            && at
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with('.'))
    };
    let whole = ended::each_loose_but(
        folder.path,
        Instant::now() + REACH.time,
        |at| {
            hidden(at)
                || folder.except.iter().any(|x| x == at)
                || from.apart.iter().any(|x| x == at)
                || never(at)
        },
        |at| files.add("", folder.path, at),
    );
    if !whole {
        files.missing += 1;
    }
    // What an end here couldn't push, where its clone may be gone.
    for (bundle, _) in ended::bundles(folder.path) {
        files.add("", folder.path, Path::new(&bundle));
    }
    if files.found.is_empty() {
        return Ok(None);
    }
    let mut zip = Zip::new(Upload::new(out, name, PIECE));
    zip.text(
        NOTE,
        &format!(
            "These are the files in {} that were in no repository in the codespace {}, as they were when githost \
             saved them, before deleting the codespace.\n",
            folder.path.display(),
            from.codespace
        ),
    )?;
    let in_it = files.write(&mut zip)?;
    Ok(Some(Sent {
        name: name.into(),
        bytes: zip.finish()?,
        files: in_it,
        commits: 0,
        missing: files.missing,
        path: None,
        agent: folder.agent.map(str::to_string),
        repository: None,
    }))
}

/// Whether no download has it: a repository's own folder, or one a tool makes again.
fn never(at: &Path) -> bool {
    let name = at.file_name().unwrap_or_default().to_string_lossy();
    name == ".git" || (MADE_AGAIN.contains(&&*name) && at.is_dir())
}

/// The files of one download: each by its name there, and where it is.
#[derive(Default)]
struct Files {
    found: Vec<(String, PathBuf)>,
    missing: usize,
}

impl Files {
    /// The file `at` in `root`. A link holds nothing itself.
    fn add(&mut self, under: &str, root: &Path, at: &Path) {
        let path = root.join(at);
        if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            let name = slashed(at);
            let name = if under.is_empty() {
                name
            } else {
                format!("{under}/{name}")
            };
            self.found.push((name, path));
        }
    }

    /// The file `at` in `root`, or all that's in the folder, but another clone's, and what a build makes again.
    fn walk(&mut self, under: &str, root: &Path, at: &Path, from: &From) {
        let mut next = VecDeque::from([at.to_path_buf()]);
        while let Some(at) = next.pop_front() {
            let path = root.join(&at);
            if from.apart.contains(&path) {
                continue;
            }
            if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                self.add(under, root, &at);
                continue;
            }
            if path != root && std::fs::symlink_metadata(path.join(".git")).is_ok() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&path) else {
                self.missing += 1;
                continue;
            };
            let mut names: Vec<_> = entries.flatten().map(|x| x.file_name()).collect();
            names.sort();
            next.extend(
                names
                    .into_iter()
                    .filter(|n| {
                        let n = n.to_string_lossy();
                        n != ".git" && !ended::made_again(&n)
                    })
                    .map(|n| at.join(n)),
            );
        }
    }

    /// All of them into `zip`, then the names of those that couldn't be read: how many are in.
    fn write(&mut self, zip: &mut Zip) -> Res<usize> {
        let mut missing = String::new();
        let mut written = 0;
        for (name, path) in &self.found {
            if zip.file_if_read(name, path)? {
                written += 1;
            } else {
                self.missing += 1;
                missing += &format!("{name}\n");
            }
        }
        if !missing.is_empty() {
            zip.text(
                MISSING,
                &format!("These files couldn't be read:\n\n{missing}"),
            )?;
        }
        Ok(written)
    }
}
