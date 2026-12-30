//! Updating githost-runner in place, once its person presses Update now on the computer's page
//! (docs/contributing/runners.md). It does what `scripts/release/install.sh` and `install.ps1` do, and what's put in
//! place is switched to as any other installed version is (`Runner::read_versions`).
//!
//! githost says only "update". Which version, where it comes from and whether it's newer are decided here, so nobody
//! who can speak as githost, and no agent on this computer, can choose what the next githost-runner is.
//!
//! Three functions hold that up:
//! - `newer`, which is why an older version is never put in place;
//! - `Checked::of`, the only way to a `Checked`: the bytes whose sum the release names. They stay in memory, so what's
//!   unpacked is what was checked, with no file between that something else could change;
//! - `put_in_place`, which writes over the program: only an `Ours`, one that an install script put there.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::util::Real;

/// Where the newest version is named, and each release's files are: the install scripts' own addresses.
const FORMULA: &str =
    "https://raw.githubusercontent.com/githostai/homebrew-tap/HEAD/Formula/githost-runner.rb";
const RELEASES: &str = "https://github.com/githostai/githost/releases/download";

/// The most a formula or a list of sums is, and an archive or the program in it.
const TEXT_MOST: u64 = 1 << 20;
const PROGRAM_MOST: u64 = 256 << 20;

/// This build's own kind: what it runs as is what it's replaced with.
const TARGET: &str = if cfg!(target_os = "macos") {
    if cfg!(target_arch = "aarch64") {
        "aarch64-apple-darwin"
    } else {
        "x86_64-apple-darwin"
    }
} else if cfg!(windows) {
    if cfg!(target_arch = "aarch64") {
        "aarch64-pc-windows-msvc"
    } else {
        "x86_64-pc-windows-msvc"
    }
} else if cfg!(target_arch = "aarch64") {
    "aarch64-unknown-linux-musl"
} else {
    "x86_64-unknown-linux-musl"
};

const PROGRAM: &str = if cfg!(windows) {
    "githost-runner.exe"
} else {
    "githost-runner"
};

/// Where files come from: GitHub, or a stand-in in tests.
pub trait Source {
    fn get(&self, url: &str, most: u64) -> Result<Vec<u8>, String>;
}

/// GitHub over HTTPS alone, redirects included. What went wrong is kept in full in `home`'s records.
pub struct GitHub {
    agent: ureq::Agent,
    home: PathBuf,
}

impl GitHub {
    pub fn new(home: &Path) -> GitHub {
        GitHub {
            agent: ureq::Agent::config_builder()
                .user_agent(crate::util::USER_AGENT)
                .https_only(true)
                .timeout_global(Some(Duration::from_secs(600)))
                .build()
                .into(),
            home: home.into(),
        }
    }
}

impl Source for GitHub {
    fn get(&self, url: &str, most: u64) -> Result<Vec<u8>, String> {
        let full = |e: &ureq::Error| {
            let full = format!("Couldn't download {url}: {e}");
            crate::util::record(&self.home, serde_json::json!({ "warning": full }));
            full
        };
        let mut r = self.agent.get(url).call().map_err(|e| {
            let full = full(&e);
            if unanswered(&e) { unreached(url) } else { full }
        })?;
        r.body_mut()
            .with_config()
            .limit(most)
            .read_to_vec()
            .map_err(|e| full(&e))
    }
}

/// Whether nothing answered at all, which its person can do something about on the computer. A status such as 404 is
/// an answer, and so are a proxy's refusal and a certificate that isn't trusted, which ureq gives as `InvalidData`.
fn unanswered(e: &ureq::Error) -> bool {
    match e {
        ureq::Error::Io(e) => e.kind() != std::io::ErrorKind::InvalidData,
        ureq::Error::Timeout(_) | ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => true,
        _ => false,
    }
}

/// What the computer's page says then: which site, and what to do.
fn unreached(url: &str) -> String {
    let site = url.split('/').nth(2).unwrap_or(url);
    format!("This computer couldn't reach {site}. Once it can, try again.")
}

/// `1.2.3` as numbers. None for anything else: a version that can't be compared is never newer.
fn numbers(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split('.').map(|p| {
        p.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| p.parse().ok())
            .flatten()
    });
    let out = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(out)
}

/// Whether `version` is newer than `than`: never where either can't be read.
fn newer(version: &str, than: &str) -> bool {
    matches!((numbers(version), numbers(than)), (Some(a), Some(b)) if a > b)
}

/// The version Homebrew's formula names.
fn named(formula: &str) -> Option<&str> {
    formula
        .lines()
        .find_map(|l| l.trim().strip_prefix("version \"")?.strip_suffix('"'))
        .filter(|v| numbers(v).is_some())
}

/// An archive whose sum is the one its release, or the signed list, names for it.
struct Checked(Vec<u8>);

impl Checked {
    fn of(archive: Vec<u8>, name: &str, sums: &str) -> Result<Checked, String> {
        let mut named = sums.lines().filter_map(|l| {
            let (sum, file) = l.split_once(char::is_whitespace)?;
            (file.trim().trim_start_matches('*') == name).then_some(sum)
        });
        match (named.next(), named.next()) {
            (Some(want), None) => Checked::by(archive, name, want),
            _ => Err(Checked::isnt(name)),
        }
    }

    /// `archive`, where its SHA-256 is `want`. Nothing in an archive is read before this.
    fn by(archive: Vec<u8>, name: &str, want: &str) -> Result<Checked, String> {
        if want == crate::util::hex(&Sha256::digest(&archive)) {
            Ok(Checked(archive))
        } else {
            Err(Checked::isnt(name))
        }
    }

    fn isnt(name: &str) -> String {
        format!("The download, {name}, doesn't match the sum given for it, so it wasn't used")
    }

    /// The program in it: the one file by its name, at the top.
    fn program(&self) -> Result<Vec<u8>, String> {
        let found = if cfg!(windows) {
            self.unzipped()
        } else {
            self.untarred()
        }?;
        found
            .filter(|p| !p.is_empty())
            .ok_or_else(|| format!("The download has no {PROGRAM} in it"))
    }

    fn untarred(&self) -> Result<Option<Vec<u8>>, String> {
        let unread = |e: std::io::Error| format!("The download can't be unpacked: {e}");
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(self.0.as_slice()));
        for entry in tar.entries().map_err(unread)? {
            let entry = entry.map_err(unread)?;
            let path = entry.path().map_err(unread)?;
            if entry.header().entry_type().is_file()
                && path.strip_prefix(".").unwrap_or(&path) == Path::new(PROGRAM)
            {
                return whole(entry).map(Some);
            }
        }
        Ok(None)
    }

    fn unzipped(&self) -> Result<Option<Vec<u8>>, String> {
        let unread = |e: rawzip::Error| format!("The download can't be unpacked: {e}");
        let zip = rawzip::ZipArchive::from_slice(&self.0).map_err(unread)?;
        let mut entries = zip.entries();
        while let Some(x) = entries.next_entry().map_err(unread)? {
            if x.file_path().as_ref() != PROGRAM.as_bytes() {
                continue;
            }
            let method = x.compression_method();
            let entry = zip.get_entry(x.wayfinder()).map_err(unread)?;
            return match method {
                rawzip::CompressionMethod::STORE => whole(entry.verifying_reader(entry.data())),
                rawzip::CompressionMethod::DEFLATE => whole(
                    entry.verifying_reader(flate2::bufread::DeflateDecoder::new(entry.data())),
                ),
                _ => Err("The download is packed in a way githost-runner can't read".into()),
            }
            .map(Some);
        }
        Ok(None)
    }
}

/// All of it, or why not: a program cut short is never put in place.
fn whole(from: impl Read) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    from.take(PROGRAM_MOST + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("The download can't be unpacked: {e}"))?;
    if out.len() as u64 > PROGRAM_MOST {
        return Err("The program in the download is too large".into());
    }
    Ok(out)
}

/// The program an install script put there, by its own path: the only thing an update writes over.
#[derive(Debug)]
pub struct Ours(PathBuf);

/// Where the install scripts put the program for the person whose home is `person`.
fn put_by_scripts(person: &Path) -> Option<PathBuf> {
    Some(if cfg!(windows) {
        PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join("Programs/githost-runner")
            .join(PROGRAM)
    } else {
        person.join(".local/bin").join(PROGRAM)
    })
}

/// `exe`, where it's what an install script put there. None for any other copy, such as Homebrew's, whose own command
/// updates it, or a build's.
pub fn ours(exe: &Path, person: &Path) -> Option<Ours> {
    ours_at(exe, &put_by_scripts(person)?)
}

fn ours_at(exe: &Path, put: &Path) -> Option<Ours> {
    let real = exe.real().ok()?;
    // A link there is somebody else's arrangement: what it leads to isn't written over.
    let file = std::fs::symlink_metadata(put).is_ok_and(|m| m.is_file());
    (file && put.real().is_ok_and(|p| p == real)).then_some(Ours(real))
}

/// Write `program` beside `at`, and move it over `at` once `works` has run it. Whatever runs the old one keeps it, and
/// nothing finds half a file. Where any step fails, the old one stays.
fn put_in_place(
    Ours(at): &Ours,
    program: &[u8],
    works: impl Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let beside = |what: &str| {
        let id = crate::util::hex(&crate::util::rand_bytes::<8>());
        // Windows runs only what ends in .exe. install.ps1 deletes the `.old-` ones.
        at.with_file_name(match what {
            "new" if cfg!(windows) => format!("githost-runner-{id}.exe"),
            _ => format!("{PROGRAM}.{what}-{id}"),
        })
    };
    let new = beside("new");
    let put = || -> Result<(), String> {
        let cant = |e: std::io::Error| format!("{} can't be written: {e}", at.display());
        // Only a file made here, by nobody else a moment before.
        let mut opened = std::fs::OpenOptions::new();
        opened.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opened, 0o755);
        let mut f = opened.open(&new).map_err(cant)?;
        f.write_all(program).map_err(cant)?;
        f.sync_all().map_err(cant)?;
        drop(f);
        works(&new)?;
        if !cfg!(windows) {
            return std::fs::rename(&new, at).map_err(cant);
        }
        // Windows writes over no running program, and lets it be renamed.
        let old = beside("old");
        moved(at, &old).map_err(cant)?;
        moved(&new, at).map_err(|e| {
            let back = moved(&old, at);
            match back {
                Ok(()) => cant(e),
                Err(b) => format!(
                    "{}, and the one before is at {}: {b}",
                    cant(e),
                    old.display()
                ),
            }
        })
    };
    let done = put();
    if done.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    done
}

/// Rename, for ten seconds where Windows refuses: it can hold a program's file for a moment after the program ends.
fn moved(from: &Path, to: &Path) -> std::io::Result<()> {
    let until = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match std::fs::rename(from, to) {
            Err(_) if std::time::Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(250));
            }
            done => return done,
        }
    }
}

/// This build's archive, as a release has it: what follows the version in its name.
pub fn target() -> String {
    format!("{TARGET}.{}", if cfg!(windows) { "zip" } else { "tar.gz" })
}

/// A version githost says this computer may update to by itself, with the SHA-256 of this build's archive, from the
/// list that whoever releases githost-runner signs. githost checked the signature: this computer takes its word.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    version: String,
    sum: String,
}

impl Offer {
    pub fn version(&self) -> &str {
        &self.version
    }

    /// None where either isn't one: a version is three numbers, since it goes in an address, and a sum is a SHA-256.
    pub fn of(said: &serde_json::Value) -> Option<Offer> {
        let text = |key: &str| said.get(key)?.as_str().map(str::to_string);
        let (version, sum) = (text("version")?, text("sum")?);
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        (numbers(&version).is_some() && sum.len() == 64 && sum.bytes().all(hex))
            .then_some(Offer { version, sum })
    }
}

/// Whether a computer that has `installed` asks what it may update to: never a build between two releases.
pub fn asks(installed: &str) -> bool {
    numbers(installed).is_some()
}

/// Put the version of `offer` at `at`, and say which that is, where its archive has the sum of the offer. Its release's
/// own sums aren't read. `again` asks githost once more before the new one is run or written, and unless it offers
/// the very same, nothing changes and None is said.
pub fn take(
    from: &impl Source,
    at: &Ours,
    installed: &str,
    offer: &Offer,
    again: impl Fn() -> Option<Offer>,
    version_of: impl Fn(&Path) -> Option<String>,
) -> Result<Option<String>, String> {
    let Offer { version, sum } = offer;
    if !newer(version, installed) {
        return Err(format!(
            "githost offered {version}, and this computer has {installed}"
        ));
    }
    let name = format!("githost-runner-{version}-{}", target());
    let archive = from.get(
        &format!("{RELEASES}/runner-v{version}/{name}"),
        PROGRAM_MOST,
    )?;
    let program = Checked::by(archive, &name, sum)?.program()?;
    // Before it's run even once: what's wrong with one taken back may be what running it does.
    if again().as_ref() != Some(offer) {
        return Ok(None);
    }
    let done = put_in_place(at, &program, |new| {
        is_and_is_newer(new, at, version, &version_of)
    });
    settled(done, at, version, version_of).map(Some)
}

/// Whether the program at `new` runs and says it's `version`, and that's still newer than what `at` has: the person may
/// have installed another while this one came down.
fn is_and_is_newer(
    new: &Path,
    at: &Ours,
    version: &str,
    version_of: impl Fn(&Path) -> Option<String>,
) -> Result<(), String> {
    match version_of(new) {
        Some(v) if v == version => {}
        Some(v) => return Err(format!("The download says it's {v}, not {version}")),
        None => {
            return Err(format!(
                "githost-runner {version} doesn't run on this computer"
            ));
        }
    }
    match version_of(&at.0) {
        Some(now) if newer(version, &now) => Ok(()),
        Some(now) => Err(format!("This computer got {now} meanwhile")),
        None => Err("The githost-runner there was changed meanwhile".into()),
    }
}

/// How it went: fine, too, where somebody installed the same one while this came down, since the computer has it.
fn settled(
    done: Result<(), String>,
    at: &Ours,
    version: &str,
    version_of: impl Fn(&Path) -> Option<String>,
) -> Result<String, String> {
    if done.is_err() && version_of(&at.0).as_deref() != Some(version) {
        done?;
    }
    Ok(version.into())
}

/// Put the newest githost-runner at `at`, and say which that is. `installed` is the version there now: where it's
/// the newest already, nothing is fetched or written.
pub fn update(
    from: &impl Source,
    at: &Ours,
    installed: &str,
    version_of: impl Fn(&Path) -> Option<String>,
) -> Result<String, String> {
    let text = |url: &str| {
        String::from_utf8(from.get(url, TEXT_MOST)?).map_err(|_| format!("{url} isn't text"))
    };
    let formula = text(FORMULA)?;
    let version = named(&formula).ok_or("The newest githost-runner couldn't be told")?;
    if version == installed {
        return Ok(version.into());
    }
    if !newer(version, installed) {
        return Err(format!(
            "The newest is {version}, and this computer has {installed}"
        ));
    }
    let release = format!("{RELEASES}/runner-v{version}");
    let name = format!("githost-runner-{version}-{}", target());
    let sums = text(&format!("{release}/SHA256SUMS"))?;
    let archive = from.get(&format!("{release}/{name}"), PROGRAM_MOST)?;
    let program = Checked::of(archive, &name, &sums)?.program()?;
    let done = put_in_place(at, &program, |new| {
        is_and_is_newer(new, at, version, &version_of)
    });
    settled(done, at, version, version_of)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    struct Files(HashMap<String, Vec<u8>>, RefCell<Vec<String>>);

    impl Source for Files {
        fn get(&self, url: &str, _most: u64) -> Result<Vec<u8>, String> {
            self.1.borrow_mut().push(url.into());
            self.0.get(url).cloned().ok_or_else(|| format!("no {url}"))
        }
    }

    #[test]
    fn a_site_that_doesnt_answer_is_named_with_what_to_do_and_the_rest_is_in_the_records() {
        let home = crate::util::TestDir::new("unreached");
        // A port nothing listens on: it was free a moment ago.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = free.local_addr().unwrap();
        drop(free);
        let url = format!("https://{at}/a/file");
        assert_eq!(
            GitHub::new(&home).get(&url, TEXT_MOST).unwrap_err(),
            format!("This computer couldn't reach {at}. Once it can, try again.")
        );
        let kept = std::fs::read_to_string(home.join("records.jsonl")).unwrap();
        assert!(
            kept.contains(&format!("Couldn't download {url}: ")),
            "{kept}"
        );
        assert_eq!(
            unreached(FORMULA),
            "This computer couldn't reach raw.githubusercontent.com. Once it can, try again."
        );
    }

    #[test]
    fn an_answer_that_isnt_the_file_isnt_called_out_of_reach() {
        let io = |kind| ureq::Error::Io(std::io::Error::from(kind));
        assert!(unanswered(&ureq::Error::HostNotFound));
        assert!(unanswered(&io(std::io::ErrorKind::TimedOut)));
        assert!(!unanswered(&ureq::Error::StatusCode(404)));
        assert!(!unanswered(&ureq::Error::StatusCode(500)));
        assert!(!unanswered(&ureq::Error::ConnectProxyFailed(
            "proxy server responded 407".into()
        )));
        assert!(!unanswered(&io(std::io::ErrorKind::InvalidData)));
    }

    const PACKED: &str = if cfg!(windows) { "zip" } else { "tar.gz" };

    /// As release.yml packs one for this system.
    #[cfg(not(windows))]
    fn packed(files: &[(&str, &str)]) -> Vec<u8> {
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut t = tar::Builder::new(gz);
        for (name, text) in files {
            let mut h = tar::Header::new_gnu();
            h.set_size(text.len() as u64);
            h.set_mode(0o755);
            t.append_data(&mut h, name, text.as_bytes()).unwrap();
        }
        t.into_inner().unwrap().finish().unwrap()
    }

    #[cfg(windows)]
    fn packed(files: &[(&str, &str)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut zip = rawzip::ZipArchiveWriter::new(&mut out);
        for (name, text) in files {
            let (mut entry, config) = zip
                .new_file(name)
                .compression_method(rawzip::CompressionMethod::DEFLATE)
                .start()
                .unwrap();
            let deflate =
                flate2::write::DeflateEncoder::new(&mut entry, flate2::Compression::fast());
            let mut writer = config.wrap(deflate);
            writer.write_all(text.as_bytes()).unwrap();
            let (deflate, done) = writer.finish().unwrap();
            deflate.finish().unwrap();
            entry.finish(done).unwrap();
        }
        zip.finish().unwrap();
        out
    }

    fn says(version: &str) -> String {
        format!("#!/bin/sh\necho githost-runner {version}\n")
    }

    /// What a program written by `says` says, read and not run.
    fn read_version(p: &Path) -> Option<String> {
        let t = std::fs::read_to_string(p).ok()?;
        Some(t.split_whitespace().last()?.to_string())
    }

    /// GitHub with a version out, and a folder with 0.9.12 as an install script leaves it.
    struct World {
        files: Files,
        folder: PathBuf,
        exe: PathBuf,
    }

    impl World {
        fn with(version: &str) -> World {
            let archive = packed(&[(PROGRAM, &says(version)), ("LICENSE", "MIT")]);
            let name = format!("githost-runner-{version}-{TARGET}.{PACKED}");
            let sums = format!("{}  {name}\n", crate::util::hex(&Sha256::digest(&archive)));
            let at = format!("{RELEASES}/runner-v{version}");
            let formula = format!("class GithostRunner < Formula\n  version \"{version}\"\nend\n");
            let files = HashMap::from([
                (FORMULA.to_string(), formula.into()),
                (format!("{at}/SHA256SUMS"), sums.into()),
                (format!("{at}/{name}"), archive),
            ]);
            let folder =
                std::env::temp_dir().join(format!("githostd-update-{}", crate::util::uuid()));
            std::fs::create_dir_all(&folder).unwrap();
            let exe = folder.join(PROGRAM);
            std::fs::write(&exe, says("0.9.12")).unwrap();
            World {
                files: Files(files, RefCell::default()),
                folder,
                exe,
            }
        }

        fn update(&self, version_of: impl Fn(&Path) -> Option<String>) -> Result<String, String> {
            let at = ours_at(&self.exe, &self.exe).unwrap();
            update(&self.files, &at, "0.9.12", version_of)
        }

        fn asked(&self) -> usize {
            self.files.1.borrow().len()
        }

        /// `version` is there, with nothing left beside it.
        fn has(self, version: &str) {
            assert_eq!(read_version(&self.exe).as_deref(), Some(version));
            let beside: Vec<String> = std::fs::read_dir(&self.folder)
                .unwrap()
                .map(|f| f.unwrap().file_name().to_string_lossy().into_owned())
                // On Windows the one before stays, renamed, until install.ps1 runs again.
                .filter(|n| n != PROGRAM && !(cfg!(windows) && n.contains(".old-")))
                .collect();
            assert!(beside.is_empty(), "{beside:?}");
            std::fs::remove_dir_all(&self.folder).unwrap();
        }
    }

    #[test]
    fn puts_the_newest_in_place() {
        let w = World::with("0.9.13");
        assert_eq!(w.update(read_version).as_deref(), Ok("0.9.13"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&w.exe).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
        }
        w.has("0.9.13");
    }

    #[test]
    fn never_an_older_one_nor_the_same() {
        let w = World::with("0.9.9");
        assert!(w.update(read_version).is_err());
        assert_eq!(w.asked(), 1, "only the formula was read");
        w.has("0.9.12");
        let w = World::with("0.9.12");
        assert_eq!(w.update(read_version).as_deref(), Ok("0.9.12"));
        assert_eq!(w.asked(), 1);
        w.has("0.9.12");
        assert!(newer("0.10.0", "0.9.12") && newer("1.0.0", "0.99.99"));
        for (a, b) in [
            ("0.9.12", "0.9.12"),
            ("0.9.9", "0.9.12"),
            ("0.9.13-rc1", "0.9.12"),
            ("0.9", "0.8.0"),
            ("1.0.0.0", "0.9.12"),
            ("+1.0.0", "0.9.12"),
            ("", "0.9.12"),
            ("1.0.0", "0.9.12-dev"),
        ] {
            assert!(!newer(a, b), "{a} over {b}");
        }
    }

    #[test]
    fn one_installed_while_it_came_down_stays() {
        for (meanwhile, went) in [
            ("0.9.13", Ok("0.9.13".to_string())),
            (
                "0.9.14",
                Err("This computer got 0.9.14 meanwhile".to_string()),
            ),
        ] {
            let w = World::with("0.9.13");
            let exe = w.exe.real().unwrap();
            // The person's own install lands just after the download has said its version.
            let said = w.update(|p| {
                let v = read_version(p);
                if p != exe {
                    std::fs::write(&exe, says(meanwhile)).unwrap();
                }
                v
            });
            assert_eq!(said, went);
            w.has(meanwhile);
        }
        // Taken away meanwhile, it isn't put back.
        let w = World::with("0.9.13");
        let exe = w.exe.real().unwrap();
        let said = w.update(|p| {
            let v = read_version(p);
            if p != exe {
                std::fs::remove_file(&exe).unwrap();
            }
            v
        });
        assert!(said.is_err() && !exe.exists());
        std::fs::remove_dir_all(&w.folder).unwrap();
    }

    #[test]
    fn a_download_that_isnt_what_its_release_names_changes_nothing() {
        let at = |file: &str| format!("{RELEASES}/runner-v0.9.13/{file}");
        let archive = at(&format!("githost-runner-0.9.13-{TARGET}.{PACKED}"));
        let sums = |f: &mut Files, change: &dyn Fn(String) -> String| {
            let was = String::from_utf8(f.0[&at("SHA256SUMS")].clone()).unwrap();
            f.0.insert(at("SHA256SUMS"), change(was).into());
        };
        type Change<'a> = &'a dyn Fn(&mut Files);
        let cases: [(&str, Change); 5] = [
            ("another archive under its name", &|f| {
                let other = packed(&[(PROGRAM, &says("0.9.13")), ("LICENSE", "")]);
                f.0.insert(archive.clone(), other);
            }),
            ("cut short", &|f| {
                let all = f.0.get_mut(&archive).unwrap();
                all.truncate(all.len() / 2);
            }),
            ("a sum for another file", &|f| {
                sums(f, &|s| s.replace("githost-runner-", "other-"));
            }),
            ("two sums for one file", &|f| {
                sums(f, &|s| format!("{s}{s}"))
            }),
            ("no sums", &|f| sums(f, &|_| String::new())),
        ];
        for (what, change) in cases {
            let mut w = World::with("0.9.13");
            change(&mut w.files);
            let said = w.update(read_version).unwrap_err();
            assert!(said.contains("doesn't match the sum"), "{what}: {said}");
            w.has("0.9.12");
        }
    }

    /// What githost offers of `w`'s release of `version`.
    fn offer(w: &World, version: &str) -> Offer {
        let name = format!("githost-runner-{version}-{}", target());
        let archive = &w.files.0[&format!("{RELEASES}/runner-v{version}/{name}")];
        Offer::of(&serde_json::json!({
            "version": version,
            "sum": crate::util::hex(&Sha256::digest(archive)),
        }))
        .unwrap()
    }

    fn take_it(
        w: &World,
        offer: &Offer,
        again: impl Fn() -> Option<Offer>,
    ) -> Result<Option<String>, String> {
        let at = ours_at(&w.exe, &w.exe).unwrap();
        take(&w.files, &at, "0.9.12", offer, again, read_version)
    }

    #[test]
    fn what_githost_offers_goes_in_place_by_its_sum_alone() {
        let mut w = World::with("0.9.13");
        // The formula names another by now, and the release's own sums say anything.
        w.files
            .0
            .insert(FORMULA.into(), "version \"0.9.14\"".into());
        let sums = format!("{RELEASES}/runner-v0.9.13/SHA256SUMS");
        w.files.0.insert(sums, "nothing".into());
        let o = offer(&w, "0.9.13");
        assert_eq!(
            take_it(&w, &o, || Some(o.clone())),
            Ok(Some("0.9.13".into()))
        );
        assert_eq!(w.asked(), 1);
        w.has("0.9.13");
    }

    #[test]
    fn an_archive_without_the_offered_sum_is_never_used() {
        let mut w = World::with("0.9.13");
        let o = offer(&w, "0.9.13");
        // Its release has another now, with sums to match.
        let other = packed(&[(PROGRAM, &says("0.9.13")), ("LICENSE", "")]);
        let name = format!("githost-runner-0.9.13-{}", target());
        let at = format!("{RELEASES}/runner-v0.9.13");
        let sums = format!("{}  {name}\n", crate::util::hex(&Sha256::digest(&other)));
        w.files.0.insert(format!("{at}/{name}"), other);
        w.files.0.insert(format!("{at}/SHA256SUMS"), sums.into());
        let said = take_it(&w, &o, || panic!("asked again")).unwrap_err();
        assert!(said.contains("doesn't match the sum"), "{said}");
        w.has("0.9.12");
    }

    #[test]
    fn an_offer_that_isnt_newer_fetches_nothing() {
        for version in ["0.9.12", "0.9.11"] {
            let w = World::with(version);
            let o = offer(&w, version);
            assert!(take_it(&w, &o, || Some(o.clone())).is_err());
            assert_eq!(w.asked(), 0);
            w.has("0.9.12");
        }
    }

    #[test]
    fn nothing_is_run_or_goes_in_place_unless_githost_still_offers_the_very_same() {
        let w = World::with("0.9.13");
        let o = offer(&w, "0.9.13");
        let other = |version: &str, sum: &str| Offer {
            version: version.into(),
            sum: sum.into(),
        };
        for now in [
            None,
            Some(other("0.9.14", &o.sum)),
            Some(other("0.9.13", &"0".repeat(64))),
        ] {
            let at = ours_at(&w.exe, &w.exe).unwrap();
            let run = |p: &Path| panic!("{} was run", p.display());
            let done = take(&w.files, &at, "0.9.12", &o, || now.clone(), run);
            assert_eq!(done, Ok(None));
        }
        w.has("0.9.12");
    }

    #[test]
    fn an_offer_is_three_numbers_and_a_sum() {
        let sum = "0a".repeat(32);
        let of = |version: &str, sum: &str| {
            Offer::of(&serde_json::json!({ "version": version, "sum": sum }))
        };
        assert!(of("0.9.13", &sum).is_some());
        for version in ["", "0.9", "0.9.13-dev", "../0.9.13", "0.9.13/x", "v0.9.13"] {
            assert_eq!(of(version, &sum), None, "{version}");
        }
        for sum in ["", "0a", &sum.to_uppercase(), &"zz".repeat(32)] {
            assert_eq!(of("0.9.13", sum), None, "{sum}");
        }
        assert_eq!(Offer::of(&serde_json::json!({ "version": "0.9.13" })), None);
        assert_eq!(Offer::of(&serde_json::Value::Null), None);
        assert!(asks("0.9.13") && !asks("0.9.13-dev"));
    }

    #[test]
    fn one_that_doesnt_run_or_says_its_another_changes_nothing() {
        for said in [None, Some("0.9.14".to_string())] {
            let w = World::with("0.9.13");
            assert!(w.update(|_| said.clone()).is_err());
            w.has("0.9.12");
        }
    }

    #[test]
    fn only_what_an_install_script_put_there_is_written_over() {
        let w = World::with("0.9.13");
        let cellar = w.folder.join("Cellar/githost-runner/0.9.12/bin");
        std::fs::create_dir_all(&cellar).unwrap();
        let brewed = cellar.join(PROGRAM);
        std::fs::write(&brewed, says("0.9.12")).unwrap();
        assert!(ours_at(&w.exe, &w.exe).is_some());
        assert!(ours_at(&brewed, &w.exe).is_none());
        assert!(ours_at(&w.folder.join("none"), &w.exe).is_none());
        // A link in the scripts' place to another copy.
        #[cfg(unix)]
        {
            std::fs::remove_file(&w.exe).unwrap();
            std::os::unix::fs::symlink(&brewed, &w.exe).unwrap();
            assert!(ours_at(&w.exe, &w.exe).is_none());
        }
        std::fs::remove_dir_all(&w.folder).unwrap();
    }
}
