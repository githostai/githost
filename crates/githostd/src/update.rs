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
//! - `put_in_place`, which writes over the program, only where `ours` says an install script put it.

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

/// GitHub over HTTPS alone, redirects included.
pub struct GitHub(ureq::Agent);

impl GitHub {
    pub fn new() -> GitHub {
        GitHub(
            ureq::Agent::config_builder()
                .user_agent(crate::util::USER_AGENT)
                .https_only(true)
                .timeout_global(Some(Duration::from_secs(600)))
                .build()
                .into(),
        )
    }
}

impl Default for GitHub {
    fn default() -> GitHub {
        GitHub::new()
    }
}

impl Source for GitHub {
    fn get(&self, url: &str, most: u64) -> Result<Vec<u8>, String> {
        let failed = |e: ureq::Error| format!("Couldn't download {url}: {e}");
        let mut r = self.0.get(url).call().map_err(failed)?;
        r.body_mut()
            .with_config()
            .limit(most)
            .read_to_vec()
            .map_err(failed)
    }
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

/// An archive whose sum is the one its release names for it.
struct Checked(Vec<u8>);

impl Checked {
    fn of(archive: Vec<u8>, name: &str, sums: &str) -> Result<Checked, String> {
        let mut named = sums.lines().filter_map(|l| {
            let (sum, file) = l.split_once(char::is_whitespace)?;
            (file.trim().trim_start_matches('*') == name).then_some(sum)
        });
        match (named.next(), named.next()) {
            (Some(want), None) if want == crate::util::hex(&Sha256::digest(&archive)) => {
                Ok(Checked(archive))
            }
            _ => Err(format!(
                "The download, {name}, doesn't match the sum its release gives for it, so it wasn't used"
            )),
        }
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

/// The file an install script put at `exe`, for the person whose home is `person`. None for any other copy, such as
/// Homebrew's, whose own command updates it, or a build's.
pub fn ours(exe: &Path, person: &Path) -> Option<PathBuf> {
    let real = exe.real().ok()?;
    let put = if cfg!(windows) {
        PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join("Programs/githost-runner")
            .join(PROGRAM)
    } else {
        person.join(".local/bin").join(PROGRAM)
    };
    // A link there is somebody else's arrangement: what it leads to isn't written over.
    let file = std::fs::symlink_metadata(&put).is_ok_and(|m| m.is_file());
    (file && put.real().is_ok_and(|p| p == real)).then_some(real)
}

/// Write `program` beside `at`, and move it over `at` once `works` has run it. Whatever runs the old one keeps it, and
/// nothing finds half a file. Where any step fails, the old one stays.
fn put_in_place(
    at: &Path,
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
        std::fs::rename(at, &old).map_err(cant)?;
        std::fs::rename(&new, at).map_err(|e| {
            let back = std::fs::rename(&old, at);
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

/// Put the newest githost-runner at `exe`, and say which that is. `installed` is the version there now: where it's
/// the newest already, nothing is fetched or written.
pub fn update(
    from: &impl Source,
    exe: &Path,
    person: &Path,
    installed: &str,
    version_of: impl Fn(&Path) -> Option<String>,
) -> Result<String, String> {
    let at = ours(exe, person)
        .ok_or("This githost-runner wasn't installed by githost's own install command")?;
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
    let packed = if cfg!(windows) { "zip" } else { "tar.gz" };
    let name = format!("githost-runner-{version}-{TARGET}.{packed}");
    let sums = text(&format!("{release}/SHA256SUMS"))?;
    let archive = from.get(&format!("{release}/{name}"), PROGRAM_MOST)?;
    let program = Checked::of(archive, &name, &sums)?.program()?;
    put_in_place(&at, &program, |new| match version_of(new) {
        Some(v) if v == version => Ok(()),
        Some(v) => Err(format!("The download says it's {v}, not {version}")),
        None => Err(format!(
            "githost-runner {version} doesn't run on this computer"
        )),
    })?;
    Ok(version.into())
}

#[cfg(all(test, unix))]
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

    fn tarred(files: &[(&str, &str)]) -> Vec<u8> {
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

    fn says(version: &str) -> String {
        format!("#!/bin/sh\necho githost-runner {version}\n")
    }

    /// GitHub with `version` out, and a home with 0.9.12 where install.sh puts it.
    fn world(version: &str) -> (Files, PathBuf, PathBuf) {
        let archive = tarred(&[("githost-runner", &says(version)), ("LICENSE", "MIT")]);
        let name = format!("githost-runner-{version}-{TARGET}.tar.gz");
        let sums = format!("{}  {name}\n", crate::util::hex(&Sha256::digest(&archive)));
        let at = format!("{RELEASES}/runner-v{version}");
        let files = HashMap::from([
            (
                FORMULA.to_string(),
                format!("class GithostRunner < Formula\n  version \"{version}\"\nend\n").into(),
            ),
            (format!("{at}/SHA256SUMS"), sums.into()),
            (format!("{at}/{name}"), archive),
        ]);
        let person = std::env::temp_dir().join(format!("githostd-update-{}", crate::util::uuid()));
        let exe = person.join(".local/bin/githost-runner");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, says("0.9.12")).unwrap();
        (Files(files, RefCell::default()), person, exe)
    }

    /// What a program written by `says` says, read and not run.
    fn read_version(p: &Path) -> Option<String> {
        let t = std::fs::read_to_string(p).ok()?;
        Some(t.split_whitespace().last()?.to_string())
    }

    fn update_to(files: &Files, person: &Path, exe: &Path) -> Result<String, String> {
        update(files, exe, person, "0.9.12", read_version)
    }

    /// The old one stands, with nothing left beside it.
    fn untouched(person: &Path, exe: &Path) {
        assert_eq!(read_version(exe).as_deref(), Some("0.9.12"));
        assert_eq!(std::fs::read_dir(exe.parent().unwrap()).unwrap().count(), 1);
        std::fs::remove_dir_all(person).unwrap();
    }

    #[test]
    fn puts_the_newest_in_place() {
        let (files, person, exe) = world("0.9.13");
        assert_eq!(update_to(&files, &person, &exe).as_deref(), Ok("0.9.13"));
        assert_eq!(read_version(&exe).as_deref(), Some("0.9.13"));
        assert_eq!(std::fs::read_dir(exe.parent().unwrap()).unwrap().count(), 1);
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&exe).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111);
        std::fs::remove_dir_all(&person).unwrap();
    }

    #[test]
    fn never_an_older_one_nor_the_same() {
        let (files, person, exe) = world("0.9.9");
        assert!(update_to(&files, &person, &exe).is_err());
        assert_eq!(files.1.borrow().len(), 1, "only the formula was read");
        untouched(&person, &exe);
        let (files, person, exe) = world("0.9.12");
        assert_eq!(update_to(&files, &person, &exe).as_deref(), Ok("0.9.12"));
        assert_eq!(files.1.borrow().len(), 1);
        untouched(&person, &exe);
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
    fn a_download_that_isnt_what_its_release_names_changes_nothing() {
        let sums = |f: &mut Files, change: &dyn Fn(String) -> String| {
            let at = format!("{RELEASES}/runner-v0.9.13/SHA256SUMS");
            let was = String::from_utf8(f.0[&at].clone()).unwrap();
            f.0.insert(at, change(was).into());
        };
        // Another archive under the name, a sum for another file, two sums for one, and none.
        let cases: [&dyn Fn(&mut Files); 4] = [
            &|f| {
                let name = format!("githost-runner-0.9.13-{TARGET}.tar.gz");
                f.0.insert(
                    format!("{RELEASES}/runner-v0.9.13/{name}"),
                    tarred(&[("githost-runner", &says("0.9.13")), ("LICENSE", "")]),
                );
            },
            &|f| sums(f, &|s| s.replace("githost-runner-", "other-")),
            &|f| sums(f, &|s| format!("{s}{s}")),
            &|f| sums(f, &|_| String::new()),
        ];
        for change in cases {
            let (mut files, person, exe) = world("0.9.13");
            change(&mut files);
            let said = update_to(&files, &person, &exe).unwrap_err();
            assert!(said.contains("doesn't match the sum"), "{said}");
            untouched(&person, &exe);
        }
    }

    #[test]
    fn one_that_doesnt_run_or_says_its_another_changes_nothing() {
        for said in [None, Some("0.9.14".to_string())] {
            let (files, person, exe) = world("0.9.13");
            assert!(update(&files, &exe, &person, "0.9.12", |_| said.clone()).is_err());
            untouched(&person, &exe);
        }
    }

    #[test]
    fn writes_over_nothing_an_install_script_didnt_put_there() {
        let (files, person, exe) = world("0.9.13");
        // Homebrew's, and a link in ~/.local/bin to a build.
        let cellar = person.join("brew/Cellar/githost-runner/0.9.12/bin/githost-runner");
        std::fs::create_dir_all(cellar.parent().unwrap()).unwrap();
        std::fs::write(&cellar, says("0.9.12")).unwrap();
        assert!(update_to(&files, &person, &cellar).is_err());
        std::fs::remove_file(&exe).unwrap();
        std::os::unix::fs::symlink(&cellar, &exe).unwrap();
        assert!(update_to(&files, &person, &exe).is_err());
        assert_eq!(read_version(&cellar).as_deref(), Some("0.9.12"));
        assert!(files.1.borrow().is_empty(), "nothing was fetched");
        std::fs::remove_dir_all(&person).unwrap();
    }
}
