//! What a retired agent's machine couldn't save to githost, as downloads for its person (githost#780): one ZIP for
//! each repository whose push was refused, and one for the files that were in no repository. The machine is
//! the agent's own on githost, which nobody can open, so without these the work would be out of reach.
//!
//! Made while the machine is still up for the retire, and sent to the agent's saved folder beside its memory
//! (memory.rs), each a single object. So githost sends one with one read, however large the agent's home is.
//!
//! A ZIP for each repository, never one for all: githost gives one only to somebody who may read that repository.
//! The files in none are a ZIP of their own, since they may hold a secret.
//!
//! Written forward only, straight into the upload: nothing is written to a disk that may be full.

use crate::ended::{self, Beside, KEPT_DIR, Reach};
use crate::memory::path_of;
use serde::Serialize;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

type Res<T> = Result<T, String>;

fn e(x: impl std::fmt::Display) -> String {
    x.to_string()
}

/// The answer's `repo` for the files in no repository: a repository's is relative to the agent's folder.
pub const NO_REPOSITORY: &str = "/files";
/// The download of the files in no repository.
const FILES: &str = "left-files.zip";
/// The note in each, first in it.
pub(crate) const NOTE: &str = "About these files.txt";
/// Where a repository's changed files are in its download.
pub(crate) const CHANGED: &str = "files";
/// Where the contents are of the files that its commits have only pointers to: as git-lfs keeps them.
const LARGE: &str = "lfs/objects";
/// What couldn't be read, in the download it would have been in.
pub(crate) const MISSING: &str = "Not here.txt";
/// What [`MISSING`] says of folders, by none of their names.
pub(crate) const NOT_LOOKED_IN: &str = "What's in folders that couldn't be looked in";
/// Of the files a download lacks, how many githost is told by name: [`MISSING`] has them all.
const NAMED: usize = 5;
/// The longest such name, in characters. A longer one is only counted.
const NAME_MAX: usize = 200;
/// Repositories a retire makes a download for.
const REPOSITORIES: usize = 100;

/// One download that was sent: what githost records, and gives by `name`.
#[derive(Debug, Serialize, PartialEq)]
pub struct Left {
    pub name: String,
    pub bytes: u64,
    /// The agent's files in it: not its note, nor the bundle.
    pub files: usize,
    /// What should be in it and isn't; none where it's whole.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<Lacks>,
    /// The clone's folder, as the answer's `kept` names it; none for the files in no repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}

/// What couldn't be read for a download, so that its person hears it before they rely on it (githost#1023).
#[derive(Debug, Serialize, PartialEq)]
pub struct Lacks {
    pub files: usize,
    /// The first of them, as the agent's folder or its clone names them. One known only by its SHA-256 is just counted.
    pub names: Vec<String>,
    /// Some folders couldn't be looked in, so what else is missing isn't known.
    pub folders: bool,
}

impl Lacks {
    /// From what [`Zip::files`] left in `missing`.
    fn of(missing: &[String]) -> Option<Self> {
        if missing.is_empty() {
            return None;
        }
        let files: Vec<_> = missing.iter().filter(|m| *m != NOT_LOOKED_IN).collect();
        Some(Lacks {
            files: files.len(),
            names: files
                .iter()
                .filter(|name| !name.starts_with(&format!("{LARGE}/")))
                .map(|name| {
                    name.strip_prefix(&format!("{CHANGED}/"))
                        .unwrap_or(name.as_str())
                })
                .filter(|name| name.chars().count() <= NAME_MAX)
                .take(NAMED)
                .map(str::to_string)
                .collect(),
            folders: files.len() < missing.len(),
        })
    }
}

/// Something that couldn't be sent, and why; `repo` as in [`Left`].
#[derive(Debug, PartialEq)]
pub struct Unsent {
    pub repo: Option<String>,
    pub why: String,
}

/// A repository's part of a retire whose work is only in the agent's folder.
pub struct Refused<'a> {
    /// The clone's folder, relative to the agent's.
    pub repo: &'a str,
    pub url: Option<&'a str>,
    /// What githost answered.
    pub why: &'a str,
    /// Its bundle, relative to the agent's folder.
    pub bundle: &'a str,
    /// The ref the bundle holds.
    pub ref_name: &'a str,
}

/// A clone whose work is on githost but for some files, which an end can't save with it.
pub struct Beyond {
    /// The clone's folder, relative to the agent's.
    pub repo: String,
    pub url: Option<String>,
    /// By where each is in the clone.
    pub files: Vec<PathBuf>,
}

/// Where a download goes, by name: whole, or in pieces that become one object. Each call is asked again by whoever
/// implements it, so an error here is one that stayed.
pub trait Out {
    fn whole(&self, name: &str, bytes: &[u8]) -> Res<()>;
    /// → the upload's id.
    fn start(&self, name: &str) -> Res<String>;
    /// Piece `n`, from 1 → its tag, which `complete` takes.
    fn piece(&self, name: &str, upload: &str, n: usize, bytes: &[u8]) -> Res<String>;
    /// `bytes`: the size of the whole.
    fn complete(&self, name: &str, upload: &str, tags: &[String], bytes: u64) -> Res<()>;
    fn abort(&self, name: &str, upload: &str);
}

/// Each piece but the last: R2 takes them all of one size, at least 5 MiB.
pub(crate) const PIECE: usize = 16 << 20;

/// One object on its way: at most a piece of it in memory.
pub(crate) struct Upload<'a> {
    out: &'a dyn Out,
    name: String,
    piece: usize,
    held: Vec<u8>,
    /// Once there's more than a piece.
    id: Option<String>,
    tags: Vec<String>,
    bytes: u64,
}

impl<'a> Upload<'a> {
    pub(crate) fn new(out: &'a dyn Out, name: &str, piece: usize) -> Self {
        Upload {
            out,
            name: name.into(),
            piece,
            held: Vec::new(),
            id: None,
            tags: Vec::new(),
            bytes: 0,
        }
    }

    fn send(&mut self) -> Res<()> {
        let id = match &self.id {
            Some(id) => id.clone(),
            None => {
                let id = self.out.start(&self.name)?;
                self.id = Some(id.clone());
                id
            }
        };
        let n = self.tags.len() + 1;
        self.tags
            .push(self.out.piece(&self.name, &id, n, &self.held)?);
        self.held.clear();
        Ok(())
    }

    /// Stored: its size.
    fn finish(mut self) -> Res<u64> {
        if self.id.is_none() {
            self.out.whole(&self.name, &self.held)?;
            return Ok(self.bytes);
        }
        if !self.held.is_empty() {
            self.send()?;
        }
        let id = self.id.take().ok_or("no upload")?;
        if let Err(why) = self.out.complete(&self.name, &id, &self.tags, self.bytes) {
            self.id = Some(id);
            return Err(why);
        }
        Ok(self.bytes)
    }
}

/// One that isn't finished leaves no pieces behind.
impl Drop for Upload<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.out.abort(&self.name, &id);
        }
    }
}

impl Write for Upload<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.held.len() == self.piece {
            self.send().map_err(std::io::Error::other)?;
        }
        let n = data.len().min(self.piece - self.held.len());
        self.held.extend_from_slice(&data[..n]);
        self.bytes += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Everything in `workdir` that isn't on githost, sent: each download, and why there isn't one of the rest. The next
/// try writes over what this one sent.
pub fn send(
    login: &str,
    workdir: &Path,
    refused: &[Refused],
    beyond: &[Beyond],
    out: &dyn Out,
) -> (Vec<Left>, Vec<Unsent>) {
    let (mut sent, mut failed) = (Vec::new(), Vec::new());
    for (i, r) in refused.iter().take(REPOSITORIES).enumerate() {
        match repository(login, workdir, r, &format!("left-{}.zip", i + 1), out) {
            Ok(left) => sent.push(left),
            Err(why) => failed.push(Unsent {
                repo: Some(r.repo.into()),
                why,
            }),
        }
    }
    let room = REPOSITORIES.saturating_sub(refused.len());
    for (i, b) in beyond.iter().take(room).enumerate() {
        let name = format!("left-{}.zip", refused.len() + i + 1);
        match too_large(login, workdir, b, &name, out) {
            Ok(left) => sent.push(left),
            Err(why) => failed.push(Unsent {
                repo: Some(b.repo.clone()),
                why,
            }),
        }
    }
    let all = refused.len() + beyond.len();
    if all > REPOSITORIES {
        failed.push(Unsent {
            repo: None,
            why: format!("{} more repositories", all - REPOSITORIES),
        });
    }
    match loose(login, workdir, out) {
        Ok(files) => sent.extend(files),
        Err(why) => failed.push(Unsent { repo: None, why }),
    }
    (sent, failed)
}

fn repository(login: &str, workdir: &Path, r: &Refused, name: &str, out: &dyn Out) -> Res<Left> {
    let bundle = workdir.join(r.bundle);
    let beside: Beside = std::fs::read(ended::beside(&bundle))
        .map_err(e)
        .and_then(|b| serde_json::from_slice(&b).map_err(e))
        .map_err(|why| format!("what {} left out couldn't be read: {why}", r.repo))?;
    let clone = workdir.join(r.repo);
    let mut zip = Zip::new(Upload::new(out, name, PIECE));
    zip.text(NOTE, &note(login, r, &beside))?;
    zip.file("commits.bundle", &bundle)?;
    let mut from = Vec::new();
    for path in &beside.changed {
        let path = path_of(path);
        from.push((format!("{CHANGED}/{}", slashed(&path)), clone.join(&path)));
    }
    for path in &beside.large {
        let path = path_of(path);
        // git-lfs's own folders for it: `aa/bb/<its SHA-256>`.
        let parts: Vec<_> = path.iter().collect();
        let own: PathBuf = parts[parts.len().saturating_sub(3)..].iter().collect();
        from.push((format!("{LARGE}/{}", slashed(&own)), workdir.join(&path)));
    }
    let mut missing = Vec::new();
    let files = zip.files(&from, &mut missing)?;
    Ok(Left {
        name: name.into(),
        bytes: zip.finish()?,
        files,
        missing: Lacks::of(&missing),
        repo: Some(r.repo.into()),
    })
}

fn too_large(login: &str, workdir: &Path, b: &Beyond, name: &str, out: &dyn Out) -> Res<Left> {
    let clone = workdir.join(&b.repo);
    let mut zip = Zip::new(Upload::new(out, name, PIECE));
    zip.text(
        NOTE,
        &format!(
            "These files in {login}'s clone of {} were too large to save to githost with the rest of its work, as \
             they were when {login} was retired. The rest is on githost.\n",
            b.url.as_deref().unwrap_or(&b.repo)
        ),
    )?;
    let from: Vec<_> = b
        .files
        .iter()
        .map(|path| (format!("{CHANGED}/{}", slashed(path)), clone.join(path)))
        .collect();
    let mut missing = Vec::new();
    let files = zip.files(&from, &mut missing)?;
    Ok(Left {
        name: name.into(),
        bytes: zip.finish()?,
        files,
        missing: Lacks::of(&missing),
        repo: Some(b.repo.clone()),
    })
}

fn loose(login: &str, workdir: &Path, out: &dyn Out) -> Res<Option<Left>> {
    let mut found = Vec::new();
    let whole = ended::each_loose(workdir, Instant::now() + Reach::FAR.time, |at| {
        // The bundles are in the repositories' own downloads. A link holds nothing itself.
        if !at.starts_with(KEPT_DIR)
            && std::fs::symlink_metadata(workdir.join(at)).is_ok_and(|m| m.is_file())
        {
            found.push((slashed(at), workdir.join(at)));
        }
    });
    let mut missing = if whole {
        Vec::new()
    } else {
        vec![NOT_LOOKED_IN.into()]
    };
    if found.is_empty() && missing.is_empty() {
        return Ok(None);
    }
    let mut zip = Zip::new(Upload::new(out, FILES, PIECE));
    zip.text(
        NOTE,
        &format!(
            "These are the files {login} kept in its folder outside any repository, as they were when it was \
             retired. githost saves only what's in a repository, so they're nowhere else.\n\n\
             They may hold a password or a key the agent was using.\n"
        ),
    )?;
    let files = zip.files(&found, &mut missing)?;
    Ok(Some(Left {
        name: FILES.into(),
        bytes: zip.finish()?,
        files,
        missing: Lacks::of(&missing),
        repo: None,
    }))
}

fn note(login: &str, r: &Refused, beside: &Beside) -> String {
    let from = r.url.unwrap_or(r.repo);
    let mut s = format!(
        "This is what {login} hadn't pushed to {from} when it was retired. githost couldn't save all of it there:\n\n  {}\n\n",
        r.why
    );
    if !beside.changed.is_empty() {
        s += &format!("{CHANGED}/\n  Each file that was new or changed, as {login} left it.\n\n");
    }
    s += &format!(
        "commits.bundle\n  The same work as git commits, with what was deleted or renamed. In a clone of the repository:\n\n  \
         git fetch /path/to/commits.bundle {}\n  git switch -c from-{} FETCH_HEAD\n",
        r.ref_name,
        login.rsplit('/').next().unwrap_or(login)
    );
    if !beside.large.is_empty() {
        s += &format!(
            "\n{LARGE}/\n  The files its commits keep in Git LFS. Copy `lfs` into that clone's `.git` folder, and git-lfs \
             finds them:\n  `git lfs checkout` puts them in place, and `git push` sends them.\n"
        );
    }
    if !beside.ignored.is_empty() {
        s += "\nNot here, because git ignores them there:\n\n";
        for i in &beside.ignored {
            s += &format!("  {i}\n");
        }
    }
    s
}

/// A path as a ZIP names it.
pub(crate) fn slashed(at: &Path) -> String {
    at.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// A file as far as it can be read.
struct AsFar {
    f: File,
    /// Why it couldn't be read further.
    stopped: Option<std::io::Error>,
}

impl AsFar {
    fn new(f: File) -> Self {
        AsFar { f, stopped: None }
    }
}

impl Read for AsFar {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        self.f.read(into).or_else(|x| {
            if x.kind() == std::io::ErrorKind::Interrupted {
                return Err(x);
            }
            self.stopped = Some(x);
            Ok(0)
        })
    }
}

/// A ZIP written forward only: each entry deflated as it's read, its sizes after its data.
pub(crate) struct Zip<'a> {
    ar: rawzip::ZipArchiveWriter<Upload<'a>>,
    names: HashSet<String>,
    entries: usize,
}

impl<'a> Zip<'a> {
    pub(crate) fn new(out: Upload<'a>) -> Self {
        Zip {
            ar: rawzip::ZipArchiveWriter::new(out),
            names: HashSet::new(),
            entries: 0,
        }
    }

    pub(crate) fn text(&mut self, name: &str, text: &str) -> Res<()> {
        self.add(name, 0o644, 0, &mut text.as_bytes())
    }

    /// The file at `path`. Not through a link put there since it was listed.
    fn file(&mut self, name: &str, path: &Path) -> Res<()> {
        let said = |x: std::io::Error| format!("{}: {x}", path.display());
        let mut f = AsFar::new(Zip::open(path).map_err(said)?);
        self.opened(name, path, &mut f)?;
        f.stopped.map_or(Ok(()), |x| Err(said(x)))
    }

    /// [`Zip::file`], but one that can't be opened is passed over, and one that can't be read to its end stops where it
    /// does: whether all of it is in.
    fn file_if_read(&mut self, name: &str, path: &Path) -> Res<bool> {
        let Ok(f) = Zip::open(path) else {
            return Ok(false);
        };
        let mut f = AsFar::new(f);
        self.opened(name, path, &mut f)?;
        Ok(f.stopped.is_none())
    }

    /// Each file of `from`, by its name here and where it is, and [`MISSING`] with those that couldn't be read and
    /// what's in `missing` already, which takes them: one that can't be read costs nobody the rest. → how many are
    /// whole.
    pub(crate) fn files(
        &mut self,
        from: &[(String, PathBuf)],
        missing: &mut Vec<String>,
    ) -> Res<usize> {
        let mut whole = 0;
        for (name, path) in from {
            if self.file_if_read(name, path)? {
                whole += 1;
            } else {
                missing.push(name.clone());
            }
        }
        if !missing.is_empty() {
            self.text(
                MISSING,
                &format!(
                    "These couldn't be read, or not to their end, so they aren't whole here:\n\n  {}\n",
                    missing.join("\n  ")
                ),
            )?;
        }
        Ok(whole)
    }

    fn open(path: &Path) -> std::io::Result<File> {
        let mut o = File::options();
        o.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.custom_flags(libc::O_NOFOLLOW);
        }
        o.open(path)
    }

    fn opened(&mut self, name: &str, path: &Path, f: &mut AsFar) -> Res<()> {
        let said = |x: std::io::Error| format!("{}: {x}", path.display());
        let m = f.f.metadata().map_err(said)?;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            if m.permissions().mode() & 0o111 != 0 {
                0o755
            } else {
                0o644
            }
        };
        #[cfg(windows)]
        let mode = 0o644;
        let at = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs() as i64);
        self.add(name, mode, at, f)
            .map_err(|x| format!("{}: {x}", path.display()))
    }

    fn add(&mut self, name: &str, mode: u32, at: i64, data: &mut dyn Read) -> Res<()> {
        self.written(name, mode, at, &mut |out| {
            std::io::copy(data, out).map(|_| ()).map_err(e)
        })
    }

    /// An entry of what `write` writes. After an error, the ZIP is no more use.
    pub(crate) fn written(
        &mut self,
        name: &str,
        mode: u32,
        at: i64,
        write: &mut dyn FnMut(&mut dyn Write) -> Res<()>,
    ) -> Res<()> {
        // Two names that read the same once made text would be a ZIP most tools refuse.
        let mut name = name.to_string();
        while !self.names.insert(name.clone()) {
            name.push('_');
        }
        let (mut entry, config) = self
            .ar
            .new_file(&name)
            .compression_method(rawzip::CompressionMethod::DEFLATE)
            .last_modified(rawzip::time::UtcDateTime::from_unix(at))
            .unix_permissions(mode)
            .start()
            .map_err(e)?;
        let encoder =
            flate2::write::DeflateEncoder::new(&mut entry, flate2::Compression::default());
        let mut writer = config.wrap(encoder);
        write(&mut writer)?;
        let (encoder, descriptor) = writer.finish().map_err(e)?;
        encoder.finish().map_err(e)?;
        entry.finish(descriptor).map_err(e)?;
        self.entries += 1;
        Ok(())
    }

    /// Its directory written and the upload finished: its size.
    pub(crate) fn finish(self) -> Res<u64> {
        self.ar.finish().map_err(e)?.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    /// Keeps each object, and what an upload was told.
    #[derive(Default)]
    struct Kept {
        objects: RefCell<BTreeMap<String, Vec<u8>>>,
        pieces: RefCell<Vec<Vec<u8>>>,
        aborted: RefCell<usize>,
        refuse_piece: Option<usize>,
    }

    impl Out for Kept {
        fn whole(&self, name: &str, bytes: &[u8]) -> Res<()> {
            self.objects.borrow_mut().insert(name.into(), bytes.into());
            Ok(())
        }
        fn start(&self, _name: &str) -> Res<String> {
            Ok("up".into())
        }
        fn piece(&self, _name: &str, _upload: &str, n: usize, bytes: &[u8]) -> Res<String> {
            if self.refuse_piece == Some(n) {
                return Err("githost is away".into());
            }
            self.pieces.borrow_mut().push(bytes.into());
            Ok(n.to_string())
        }
        fn complete(&self, name: &str, _upload: &str, tags: &[String], bytes: u64) -> Res<()> {
            let pieces = self.pieces.borrow();
            assert_eq!(tags.len(), pieces.len());
            assert_eq!(bytes as usize, pieces.concat().len());
            self.objects
                .borrow_mut()
                .insert(name.into(), pieces.concat());
            Ok(())
        }
        fn abort(&self, _name: &str, _upload: &str) {
            *self.aborted.borrow_mut() += 1;
        }
    }

    fn folder(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("githost-kept-zip-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn put(at: &Path, text: &str) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }

    fn read(zip: &[u8]) -> BTreeMap<String, String> {
        let archive = rawzip::ZipArchive::from_slice(zip).unwrap();
        let mut entries = archive.entries();
        let mut out = BTreeMap::new();
        while let Some(x) = entries.next_entry().unwrap() {
            let name = x.file_path().try_normalize().unwrap().as_ref().to_owned();
            let local = archive.get_entry(x.wayfinder()).unwrap();
            let mut text = String::new();
            local
                .verifying_reader(flate2::bufread::DeflateDecoder::new(local.data()))
                .read_to_string(&mut text)
                .unwrap();
            out.insert(name, text);
        }
        out
    }

    #[test]
    fn each_repository_and_the_files_in_none_are_downloads_of_their_own() {
        let wd = folder("each");
        put(&wd.join("harbor/.git/HEAD"), "ref: refs/heads/main");
        put(&wd.join("harbor/src/dock.rs"), "dock");
        put(&wd.join("harbor/same.rs"), "pushed long ago");
        put(&wd.join(".githost-kept/t-harbor.bundle"), "the bundle");
        put(
            &wd.join(".githost-kept/t-harbor.json"),
            r#"{"changed":["src/dock.rs"],"ignored":[".env"],"large":["harbor/.git/lfs/objects/ab/cd/abcd12","harbor/.git/lfs/objects/ef/01/ef0134"]}"#,
        );
        put(
            &wd.join("harbor/.git/lfs/objects/ab/cd/abcd12"),
            "a picture",
        );
        put(&wd.join("notes/plan.md"), "the plan");
        put(&wd.join(".xdg/token"), "githost-runner's own");
        let out = Kept::default();
        let refused = [Refused {
            repo: "harbor",
            url: Some("https://githost.ai/acme/harbor.git"),
            why: "repository not found",
            bundle: ".githost-kept/t-harbor.bundle",
            ref_name: "refs/heads/ended/ada/scout/t",
        }];
        let (left, failed) = send("ada/scout", &wd, &refused, &[], &out);
        let _ = std::fs::remove_dir_all(&wd);

        let objects = out.objects.borrow();
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(
            left.iter()
                .map(|l| (l.name.as_str(), l.repo.as_deref(), l.files))
                .collect::<Vec<_>>(),
            [
                ("left-1.zip", Some("harbor"), 2),
                ("left-files.zip", None, 1)
            ]
        );
        for l in &left {
            assert_eq!(l.bytes, objects[&l.name].len() as u64, "{}", l.name);
        }
        // A large file is known only by its SHA-256 there, so it's counted and not named.
        let one = Lacks {
            files: 1,
            names: vec![],
            folders: false,
        };
        assert_eq!(left[0].missing.as_ref(), Some(&one));
        assert_eq!(left[1].missing, None);
        let harbor = read(&objects["left-1.zip"]);
        assert_eq!(
            harbor.keys().collect::<Vec<_>>(),
            [
                NOTE,
                MISSING,
                "commits.bundle",
                "files/src/dock.rs",
                "lfs/objects/ab/cd/abcd12"
            ]
        );
        // One that can't be opened is named, and costs nobody the rest.
        assert!(harbor[MISSING].contains("lfs/objects/ef/01/ef0134"));
        assert_eq!(harbor["lfs/objects/ab/cd/abcd12"], "a picture");
        assert_eq!(harbor["files/src/dock.rs"], "dock");
        for said in [
            "acme/harbor",
            "repository not found",
            ".env",
            "git fetch /path/to/commits.bundle refs/heads/ended/ada/scout/t",
            "git switch -c from-scout",
            "git lfs checkout",
        ] {
            assert!(harbor[NOTE].contains(said), "{said}: {}", harbor[NOTE]);
        }
        let files = read(&objects["left-files.zip"]);
        assert_eq!(
            files.keys().collect::<Vec<_>>(),
            [NOTE, "notes/plan.md"],
            "neither the bundle nor githost-runner's own"
        );
    }

    /// githost/githost#985
    #[cfg(unix)]
    #[test]
    fn what_cant_be_read_is_named_and_costs_nobody_the_rest() {
        use std::os::unix::fs::PermissionsExt;
        let shut = |at: &Path, mode| {
            std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let wd = folder("unread");
        put(&wd.join("harbor/.git/HEAD"), "ref: refs/heads/main");
        put(&wd.join("harbor/tides.bin"), "every tide");
        put(&wd.join("notes/key.pem"), "root's own");
        put(&wd.join("notes/plan.md"), "the plan");
        put(&wd.join("private/diary.md"), "nobody's to read");
        shut(&wd.join("notes/key.pem"), 0);
        shut(&wd.join("private"), 0);
        if File::open(wd.join("notes/key.pem")).is_ok() {
            // Root reads it whatever its mode.
            return;
        }
        let out = Kept::default();
        let beyond = [Beyond {
            repo: "harbor".into(),
            url: None,
            // One went since it was listed.
            files: vec!["charts.bin".into(), "tides.bin".into()],
        }];
        let (left, failed) = send("ada/scout", &wd, &[], &beyond, &out);
        shut(&wd.join("private"), 0o755);
        let _ = std::fs::remove_dir_all(&wd);

        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(left.iter().map(|l| l.files).collect::<Vec<_>>(), [1, 1]);
        let lacks = |name: &str, folders| Lacks {
            files: 1,
            names: vec![name.into()],
            folders,
        };
        assert_eq!(left[0].missing, Some(lacks("charts.bin", false)));
        assert_eq!(left[1].missing, Some(lacks("notes/key.pem", true)));
        let objects = out.objects.borrow();
        let harbor = read(&objects["left-1.zip"]);
        assert_eq!(harbor["files/tides.bin"], "every tide");
        assert!(harbor[MISSING].contains("files/charts.bin"));
        let files = read(&objects["left-files.zip"]);
        assert_eq!(files["notes/plan.md"], "the plan");
        for said in ["notes/key.pem", NOT_LOOKED_IN] {
            assert!(files[MISSING].contains(said), "{said}: {}", files[MISSING]);
        }
    }

    #[test]
    fn nothing_left_is_no_download() {
        let wd = folder("nothing");
        put(&wd.join("harbor/.git/HEAD"), "ref: refs/heads/main");
        let out = Kept::default();
        assert_eq!(send("ada/scout", &wd, &[], &[], &out), (vec![], vec![]));
        assert!(out.objects.borrow().is_empty());
        let _ = std::fs::remove_dir_all(&wd);
    }

    #[test]
    fn a_large_one_goes_in_pieces_of_one_size_and_a_failed_one_leaves_none() {
        let sent = |out: &Kept| {
            let mut up = Upload::new(out, "a", 4);
            up.write_all(b"0123456789").map_err(e)?;
            up.finish()
        };
        let out = Kept::default();
        assert_eq!(sent(&out), Ok(10));
        assert_eq!(out.objects.borrow()["a"], b"0123456789");
        assert_eq!(
            out.pieces.borrow().iter().map(Vec::len).collect::<Vec<_>>(),
            [4, 4, 2]
        );
        assert_eq!(*out.aborted.borrow(), 0);

        let out = Kept {
            refuse_piece: Some(2),
            ..Kept::default()
        };
        assert!(sent(&out).is_err());
        assert!(out.objects.borrow().is_empty());
        assert_eq!(*out.aborted.borrow(), 1);
    }
}
