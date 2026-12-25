//! What only a codespace's disk has, as downloads for its person, made before githost deletes a codespace nobody has
//! used for a month (githost#925): one ZIP for each clone with work that was never pushed, whoever's it is, and one for
//! each folder's files that are in no repository. Nothing is pushed anywhere: only the person can open them.
//!
//! A clone's ZIP has its commits as a git bundle, written straight into it since the disk may be full, its new and changed files as they are, and what git ignores there,
//! less what a build or an install makes again. One git can't read has its files alone. The files in no repository
//! leave out every `.git` folder and the home's hidden ones, where sign-ins are kept: no download ever has one.
//!
//! Each is sent as a retired agent's are (kept_zip.rs), and what can't be read is named in it and passed over: tried
//! again tomorrow, it still couldn't be.

use crate::ended::{self, Beside, Bundle, Kept, LargeFile, Reach};
use crate::kept_zip::{CHANGED, NOT_LOOKED_IN, NOTE, Out, PIECE, Upload, Zip, slashed};
use crate::memory::path_of;
use serde::Serialize;
use std::cell::RefCell;
use std::collections::{HashSet, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

/// Where git's ignored files are in a clone's download.
const IGNORED: &str = "ignored";
/// Where the contents are of the files that a clone's commits have only pointers to, as git-lfs keeps them.
const LARGE: &str = "lfs";
/// The most downloads (auth's codespace.ts MAX_DOWNLOADS).
pub const MOST: usize = 100;
/// Everywhere, with nobody waiting for it.
pub const REACH: Reach = Reach {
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
    /// How far each folder is looked in ([`REACH`]).
    pub reach: Reach,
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
    /// A clone whose commits couldn't be read: all its files are in it, and none of its commits.
    #[serde(rename = "filesOnly", skip_serializing_if = "std::ops::Not::not")]
    pub files_only: bool,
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
        let found = ended::search(folder.path, folder.except, from.reach);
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
        // One in a folder it never got to would be deleted with no word of it.
        if !found.whole {
            failed.push(format!("{}: {}", folder.path.display(), ended::TOO_MANY));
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
        past_unread: true,
        ..ended::Limits::default()
    };
    let at = OneClone {
        from,
        folder,
        repo,
        name,
        out,
    };
    // What came of the download, but where git was what couldn't be read.
    let tried = RefCell::new(None);
    let into = |kept: &Kept, left: &Beside, bundle: Option<Bundle>| {
        let mut unreadable = None;
        let sent = at.with_commits(kept, left, bundle, &mut unreadable);
        if let Some(why) = unreadable {
            return Err(why);
        }
        let said = sent.as_ref().map(|_| ()).map_err(String::clone);
        *tried.borrow_mut() = Some(sent);
        said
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
        into: Some(&into),
        agents_own: true,
        taken: &taken,
        digests_until: None,
        apart: from.apart,
    };
    let kept = ended::keep(folder.path, repo, &ctx, http);
    if let Some(sent) = tried.take() {
        return sent.map(Some);
    }
    if kept.result == "nothing" {
        return Ok(None);
    }
    at.files_only(&kept).map(Some)
}

/// One clone, and the download to be made of it.
struct OneClone<'a> {
    from: &'a From<'a>,
    folder: &'a Folder<'a>,
    repo: &'a Path,
    name: &'a str,
    out: &'a dyn Out,
}

impl OneClone<'_> {
    /// Its commits, written straight into the download, and its files. `unreadable`: why, where the commits can't be read.
    fn with_commits(
        &self,
        kept: &Kept,
        left: &Beside,
        bundle: Option<Bundle>,
        unreadable: &mut Option<String>,
    ) -> Res<Sent> {
        let mut files = Files::default();
        for path in &left.changed {
            files.add(CHANGED, self.repo, &path_of(path));
        }
        for path in &left.ignored {
            let path = path_of(path.trim_end_matches('/'));
            files.walk(IGNORED, self.repo, &path, self.from);
        }
        for path in &kept.unread {
            let path = path_of(path);
            files.missing.push(if path.starts_with(".git") {
                format!("{} (git's own)", slashed(&path))
            } else {
                format!("{CHANGED}/{}", slashed(&path))
            });
        }
        let large = bundle.as_ref().map_or(&[][..], |b| b.large);
        let (mut there, mut never) = (false, Vec::new());
        for file in large {
            match contents_of(file, self.from.apart) {
                Contents::At(path) => {
                    there = true;
                    let name = format!("{LARGE}/{}", slashed(&file.is.within()));
                    files.found.push((name, path));
                }
                Contents::Unread => files
                    .missing
                    .push(format!("{} (kept in Git LFS)", slashed(&file.path))),
                Contents::Nowhere => never.push(slashed(&file.path)),
            }
        }
        let mut text = self.first_words(kept);
        if let Some(lost) = &kept.lost {
            text += &format!(
                "\nNot all the commits of {lost} could be read, so the newest aren't here. The files are, as they were \
                 in the folder.\n"
            );
        }
        if !left.changed.is_empty() {
            text += &format!("\n{CHANGED}/\n  Each file that was new or changed.\n");
        }
        if !left.ignored.is_empty() {
            text += &format!("\n{IGNORED}/\n  What git ignores there, such as .env files.\n");
        }
        if let Some(bundle) = &bundle {
            // With no remote there's nothing to clone, and the bundle has every commit.
            let begin = if remote_in(kept).is_some() {
                "In a clone of the repository:\n\n"
            } else {
                "The repository had no remote, so there's nothing to clone. In a new, empty folder:\n\n  git init\n"
            };
            text += &format!(
                "\ncommits.bundle\n  The same work as git commits. {begin}  git fetch /path/to/commits.bundle {}\n  \
                 git switch -c from-codespace FETCH_HEAD\n",
                bundle.refname
            );
        }
        if there {
            text += &format!(
                "\n{LARGE}/\n  The files those commits keep in Git LFS. Copy `{LARGE}` into that repository's `.git` folder, \
                 and git-lfs finds them:\n  `git lfs checkout` puts them in place, and `git push` sends them.\n"
            );
        }
        if !never.is_empty() {
            text += &format!(
                "\nThe commits also have these, kept in Git LFS. githost didn't find them in the codespace, only \
                 their pointers, so they aren't here:\n\n  {}\n",
                never.join("\n  ")
            );
        }
        let commits = if bundle.is_some() { kept.commits } else { 0 };
        let mut zip = Zip::new(Upload::new(self.out, self.name, PIECE));
        zip.text(NOTE, &text)?;
        if let Some(bundle) = bundle {
            zip.written("commits.bundle", 0o644, self.from.now, &mut |out| {
                let mut out = Watched { out, failed: false };
                let wrote = (bundle.write)(&mut out);
                if let Err(why) = &wrote
                    && !out.failed
                {
                    *unreadable = Some(why.clone());
                }
                wrote
            })?;
        }
        self.finish(kept, zip, files, commits, false)
    }

    /// Every file there, where its commits can't be read.
    fn files_only(&self, kept: &Kept) -> Res<Sent> {
        let mut files = Files::default();
        files.walk(CHANGED, self.repo, Path::new(""), self.from);
        let text = format!(
            "{}\n{CHANGED}/\n  Every file there. Its commits aren't here, as they couldn't be read: {}\n",
            self.first_words(kept),
            kept.notes.first().map_or("", String::as_str)
        );
        let mut zip = Zip::new(Upload::new(self.out, self.name, PIECE));
        zip.text(NOTE, &text)?;
        self.finish(kept, zip, files, 0, true)
    }

    fn first_words(&self, kept: &Kept) -> String {
        let what = match remote_in(kept) {
            Some(remote) => format!("what {} hadn't pushed to {remote}", self.folder.login),
            None if kept.repo == "." => {
                format!(
                    "what {} had in the repository in their own folder",
                    self.folder.login
                )
            }
            None => format!(
                "what {} had in the repository in the folder `{}`",
                self.folder.login, kept.repo
            ),
        };
        format!(
            "This is {what} in the codespace {}, as it was when githost saved it, before deleting the codespace.\n",
            self.from.codespace
        )
    }

    fn finish(
        &self,
        kept: &Kept,
        mut zip: Zip,
        mut files: Files,
        commits: usize,
        files_only: bool,
    ) -> Res<Sent> {
        let in_it = files.write(&mut zip)?;
        Ok(Sent {
            name: self.name.into(),
            bytes: zip.finish()?,
            files: in_it,
            commits,
            missing: files.missing.len(),
            files_only,
            path: Some(self.repo.display().to_string()),
            agent: self.folder.agent.map(str::to_string),
            repository: kept
                .url
                .as_deref()
                .and_then(|u| on_githost(self.from.host, u)),
        })
    }
}

/// Where a file kept in Git LFS was found.
enum Contents {
    At(PathBuf),
    /// There's one here that can't be read, or isn't what it's said to be.
    Unread,
    /// Nobody brought it here, or it's where no setting of the clone's says.
    Nowhere,
}

/// Where a clone's work would be pushed, on githost or elsewhere. None for a repository with no remote, and for one git
/// can't read.
fn remote_in(kept: &Kept) -> Option<&str> {
    kept.url.as_deref().or(kept.remote.as_deref())
}

/// Read to the end to know it's the file: git-lfs takes its copy at its name.
fn contents_of(file: &LargeFile, apart: &[PathBuf]) -> Contents {
    let mut found = Contents::Nowhere;
    for (i, at) in file.at.iter().enumerate() {
        if apart.contains(at) {
            continue;
        }
        match std::fs::symlink_metadata(at) {
            Ok(m) if m.is_file() && m.len() == file.is.bytes => {
                match ended::open_itself(at) {
                    Ok(f) if crate::lfs::is_file_of(&file.is, &f) => {
                        return Contents::At(at.clone());
                    }
                    // Another file of its size at its path in the clone is only a later one.
                    Ok(_) if i > 0 => {}
                    _ => found = Contents::Unread,
                }
            }
            // git-lfs's own copy cut short.
            Ok(m) if m.is_file() && i == 0 => found = Contents::Unread,
            Err(x) if x.kind() != std::io::ErrorKind::NotFound && i == 0 => {
                found = Contents::Unread
            }
            _ => {}
        }
    }
    found
}

/// Tells an error in what's written to from one in what's read.
struct Watched<'a> {
    out: &'a mut dyn Write,
    failed: bool,
}

impl Write for Watched<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.out.write(data).inspect_err(|_| self.failed = true)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.out.flush().inspect_err(|_| self.failed = true)
    }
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
        Instant::now() + from.reach.time,
        |at| {
            hidden(at)
                || folder.except.iter().any(|x| x == at)
                || from.apart.iter().any(|x| x == at)
                || never(at)
        },
        |at| files.add("", folder.path, at),
    );
    if !whole {
        files.missing.push(NOT_LOOKED_IN.into());
    }
    // What an end here couldn't push, where its clone may be gone.
    for (bundle, _) in ended::bundles(folder.path) {
        files.add("", folder.path, Path::new(&bundle));
    }
    if files.found.is_empty() && files.missing.is_empty() {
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
        missing: files.missing.len(),
        files_only: false,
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
    /// Those that couldn't be read, and the folders.
    missing: Vec<String>,
}

impl Files {
    /// The file `at` in `root`. A link holds nothing itself.
    fn add(&mut self, under: &str, root: &Path, at: &Path) {
        let path = root.join(at);
        let name = slashed(at);
        let name = if under.is_empty() {
            name
        } else {
            format!("{under}/{name}")
        };
        match std::fs::symlink_metadata(&path) {
            Ok(m) if !m.is_file() => {}
            Ok(_) => self.found.push((name, path)),
            Err(_) => self.missing.push(name),
        }
    }

    /// The file `at` in `root`, or all that's in the folder, but another clone's, and what a build makes again.
    fn walk(&mut self, under: &str, root: &Path, at: &Path, from: &From) {
        let mut next = VecDeque::from([at.to_path_buf()]);
        while let Some(at) = next.pop_front() {
            let path = root.join(&at);
            if path != root && from.apart.contains(&path) {
                continue;
            }
            if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                self.add(under, root, &at);
                continue;
            }
            if path != root && std::fs::symlink_metadata(path.join(".git")).is_ok() {
                continue;
            }
            let entries = std::fs::read_dir(&path).and_then(Iterator::collect::<Result<Vec<_>, _>>);
            let Ok(entries) = entries else {
                self.missing.push(format!("{under}/{}", slashed(&at)));
                continue;
            };
            let mut names: Vec<_> = entries.iter().map(|x| x.file_name()).collect();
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
        zip.files(&self.found, &mut self.missing)
    }
}
