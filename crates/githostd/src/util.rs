//! Small things: randomness, time, records.

/// What githostd tells githost it is, on every request: so a copy too old for what githost has
/// become can be told so, with the command that updates it. It never updates itself.
///
/// Only a release says a plain version: the release workflow builds it with `GITHOSTD_RELEASE` set
/// to the version it's releasing, which has to be Cargo.toml's or it doesn't compile. Any other
/// build says `-dev` after it, so a copy built from source is never taken for a release.
pub const USER_AGENT: &str = match option_env!("GITHOSTD_RELEASE") {
    Some(v) => {
        assert!(
            same(v, env!("CARGO_PKG_VERSION")),
            "GITHOSTD_RELEASE isn't the version in crates/githostd/Cargo.toml"
        );
        concat!("githost-runner/", env!("CARGO_PKG_VERSION"))
    }
    None => concat!("githost-runner/", env!("CARGO_PKG_VERSION"), "-dev"),
};

/// This program's version, as `USER_AGENT` says it.
pub fn version() -> &'static str {
    USER_AGENT.trim_start_matches("githost-runner/")
}

/// `said` when it reads as a version, as githost takes one: a digit first, then up to 39 of digits,
/// letters, `.`, `+` and `-`.
pub fn a_version(said: &str) -> Option<String> {
    let mut b = said.bytes();
    let ok = said.len() <= 40
        && b.next().is_some_and(|c| c.is_ascii_digit())
        && b.all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c));
    ok.then(|| said.to_string())
}

const fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};

/// The time of day here, as a person reads it beside a line: `14:05`, in this computer's own zone.
pub fn clock() -> String {
    #[cfg(unix)]
    {
        let t = now() as libc::time_t;
        // SAFETY: tm is plain data, which the call fills in.
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // SAFETY: both pointers are to live locals.
        if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
            return String::new();
        }
        format!("{:02}:{:02}", tm.tm_hour, tm.tm_min)
    }
    #[cfg(windows)]
    {
        // SAFETY: SYSTEMTIME is plain data, which the call fills in.
        let mut st: windows_sys::Win32::Foundation::SYSTEMTIME = unsafe { std::mem::zeroed() };
        // SAFETY: a pointer to a live local.
        unsafe { windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut st) };
        format!("{:02}:{:02}", st.wHour, st.wMinute)
    }
}

/// The day and time `at` (Unix seconds) was here, by this computer's own clock: `Friday, December 25, 2026 at 21:10`.
/// None on Windows, where whoever asks gives the time as githost did.
pub fn day_and_time(at: i64) -> Option<String> {
    #[cfg(unix)]
    {
        const DAYS: [&str; 7] = [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ];
        const MONTHS: [&str; 12] = [
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
        ];
        let t = at as libc::time_t;
        // SAFETY: tm is plain data, which the call fills in.
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // SAFETY: both pointers are to live locals.
        if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
            return None;
        }
        Some(format!(
            "{}, {} {}, {} at {:02}:{:02}",
            DAYS.get(usize::try_from(tm.tm_wday).ok()?)?,
            MONTHS.get(usize::try_from(tm.tm_mon).ok()?)?,
            tm.tm_mday,
            tm.tm_year + 1900,
            tm.tm_hour,
            tm.tm_min
        ))
    }
    #[cfg(windows)]
    {
        let _ = at;
        None
    }
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The time in milliseconds, as githost's pages have it.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

pub fn rand_bytes<const N: usize>() -> [u8; N] {
    // The system's own source, as /dev/urandom is on a Mac and Linux, on Windows too.
    let mut b = [0u8; N];
    rand::fill(&mut b);
    b
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A random version-4 UUID, lower case.
pub fn uuid() -> String {
    let mut b = rand_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}

/// UTC `yyyymmddThhmmssZ`: ref-safe, sorts by time.
/// Seconds since 1970 of an RFC 3339 time, as Claude Code writes them ("2026-12-16T01:08:42.886Z"),
/// with any offset; fractions of a second dropped.
pub fn parse_time(s: &str) -> Option<i64> {
    Some(parse_time_ms(s)?.div_euclid(1000))
}

/// `parse_time`, in milliseconds.
pub fn parse_time_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse().ok() };
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let mut worth = 100;
        while let Some(digit) = b.get(i).filter(|c| c.is_ascii_digit()) {
            ms += i64::from(digit - b'0') * worth;
            worth /= 10;
            i += 1;
        }
    }
    let offset = match &s[i..] {
        "Z" | "z" => 0,
        o if o.len() == 6 && matches!(&o[..1], "+" | "-") && &o[3..4] == ":" => {
            let v = o[1..3].parse::<i64>().ok()? * 3600 + o[4..6].parse::<i64>().ok()? * 60;
            if o.starts_with('-') { -v } else { v }
        }
        _ => return None,
    };
    // Howard Hinnant's days_from_civil.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((days * 86_400 + hh * 3600 + mm * 60 + ss - offset) * 1000 + ms)
}

pub fn stamp(t: i64) -> String {
    let days = t.div_euclid(86_400);
    let secs = t.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Whether records are echoed to stderr: in a container, where its output is its log. On a person's
/// computer the terminal is theirs, for the lines meant for them, and the record stays in its file.
static ECHO: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Echo records to stderr, or don't (`ECHO`).
pub fn echo_records(on: bool) {
    ECHO.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// Append one JSON line to the runner's record of what it did (`records.jsonl`), and echo
/// [`echo`]'s outline of it to stderr where that's its log (`ECHO`).
pub fn record(home: &Path, v: serde_json::Value) {
    let mut v = v;
    v["at"] = serde_json::json!(now());
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("records.jsonl"))
    {
        let _ = writeln!(f, "{v}");
    }
    if ECHO.load(std::sync::atomic::Ordering::Relaxed) {
        crate::warn!("githost-runner: {}", echo(&v));
    }
}

/// Fields whose values are ids, counts or githostd's own words, and so may be echoed.
const ECHOED: &[&str] = &[
    "job",
    "kind",
    "agent",
    "session",
    "state",
    "try",
    "secs",
    "bytes",
    "saved",
    "capacity",
    "sessions",
    "uncounted_reports",
    "sessions_left_running",
    "stopped",
    "launching",
    "remote_control",
    "restored",
    "ms",
    "packs",
    "files",
    "packs_ms",
    "asked_ms",
    "made_way_ms",
    "claude_read_ms",
    "clones_later",
    "clone_bytes_later",
    "clone_back",
    "clones_back",
    "history_back",
    "ended",
    "seen_up",
    "at",
];

/// What of a record goes to stderr. **githostd's stdout and stderr count as published** (a
/// container's reach Cloudflare's logs), so nothing a session or a person said goes there, and no
/// secret: a record's free text (a failed turn's words, git's stderr, githost's answers, paths in
/// an agent's folder) stays in `records.jsonl`. Echoed: the fields in [`ECHOED`] when their value
/// is a string, number or bool, a result's `ok` and cause, and every other field's name alone.
pub fn echo(v: &serde_json::Value) -> String {
    let Some(o) = v.as_object() else {
        return "(a record)".into();
    };
    o.iter()
        .map(|(k, x)| {
            let scalar = x.is_string() || x.is_number() || x.is_boolean();
            if ECHOED.contains(&k.as_str()) && scalar {
                format!("{k}={x}")
            } else if let Some(ok) = x.get("ok").and_then(serde_json::Value::as_bool) {
                // Which of githostd's own causes a refusal had is a word from its list, never the reason's text.
                match x["cause"].as_str().and_then(crate::cause::Cause::from_name) {
                    Some(cause) => format!("{k}.ok={ok} {k}.cause={}", cause.name()),
                    None => format!("{k}.ok={ok}"),
                }
            } else {
                k.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// A log file that never outgrows `limit`: past it, it starts again from empty (saying so), so it
/// holds the latest at most. For output that mustn't reach stdout and needn't all be kept.
pub struct Bounded {
    file: std::fs::File,
    written: u64,
    limit: u64,
}

impl Bounded {
    pub fn create(path: &Path, limit: u64) -> std::io::Result<Bounded> {
        Ok(Bounded {
            file: std::fs::File::create(path)?,
            written: 0,
            limit,
        })
    }
}

impl Write for Bounded {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        use std::io::Seek;
        if self.written + b.len() as u64 > self.limit {
            self.file.set_len(0)?;
            self.file.seek(std::io::SeekFrom::Start(0))?;
            let said = b"(githost-runner: earlier output dropped at the size limit)\n";
            self.file.write_all(said)?;
            self.written = said.len() as u64;
        }
        let n = self.file.write(&b[..b.len().min(self.limit as usize)])?;
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// This program, by the path it was run as. `current_exe` on Linux is where that path's links lead,
/// which for one Homebrew installed is a folder named for its version, deleted by the next upgrade.
/// Sessions outlive an upgrade and run githostd by the path they were given (git's credential, the
/// `alive` hook), so they're given the one that goes on leading to whichever version is installed.
///
/// `name` is `argv[0]`, which whoever runs a program chooses, so a path is taken only when it leads
/// to this very program.
pub fn run_as(exe: PathBuf, name: &OsStr, cwd: &Path, path: &OsStr) -> PathBuf {
    let Ok(real) = exe.real() else {
        return exe;
    };
    let name = Path::new(name);
    let found = if name.components().count() > 1 {
        Some(cwd.join(name))
    } else {
        std::env::split_paths(path)
            .map(|d| cwd.join(d).join(name))
            .find(|p| p.is_file())
    };
    found
        .filter(|p| p.real().is_ok_and(|r| r == real))
        .unwrap_or(exe)
}

/// A path's real form, every link followed, as `canonicalize` gives it. On Windows without its
/// `\\?\` prefix where the path is an ordinary one (`C:\...` or `\\server\share\...`): Claude Code
/// names folders, and Git Bash takes paths, in that form.
pub trait Real {
    fn real(&self) -> std::io::Result<PathBuf>;
}

impl<P: AsRef<Path> + ?Sized> Real for P {
    fn real(&self) -> std::io::Result<PathBuf> {
        let p = std::fs::canonicalize(self)?;
        #[cfg(windows)]
        {
            let s = p.to_string_lossy();
            if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                return Ok(PathBuf::from(format!(r"\\{rest}")));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\")
                && rest.as_bytes().get(1) == Some(&b':')
            {
                return Ok(PathBuf::from(rest));
            }
        }
        Ok(p)
    }
}

/// The person's home folder: `$HOME` on a Mac and Linux, their profile (`%USERPROFILE%`) on Windows.
/// Empty when there's none, as an unset `HOME` was.
pub fn person_home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

/// The folder this was run in, as the disk has it: links resolved, and on a Mac and Windows in the case
/// it was made with, however it was typed, so one folder is always the same path.
pub fn here() -> PathBuf {
    let here = std::env::current_dir().unwrap_or_default();
    here.real().unwrap_or(here)
}

/// How long after a version handed over the next may begin. It's started at once, but the computer may be busy, or
/// put to sleep just then, and one that comes too late leaves it offline.
const HANDED_OVER_SECS: u64 = 10 * 60;

/// Whether the githost-runner of `home` has just ended to go on as the version installed now (`main`'s `switch`),
/// which is this one, then. Its record says so as it ends, and nothing else in the next one's reach does: every
/// version up to 0.9.13 starts the next with its own arguments, `join` and a used code among them.
pub fn handed_over(home: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let mut last = Vec::new();
    let read = std::fs::File::open(home.join("records.jsonl")).and_then(|mut f| {
        let from = f.metadata()?.len().saturating_sub(64 * 1024);
        f.seek(SeekFrom::Start(from))?;
        f.read_to_end(&mut last)
    });
    // A session's helper may have written after it, and a session's own words aren't this one's. Once the next has
    // started, that handover is over, however that one ended.
    read.is_ok()
        && last
            .split(|b| *b == b'\n')
            .rev()
            .filter_map(|l| serde_json::from_slice::<serde_json::Value>(l).ok())
            .find(|v| {
                v["session"].is_null() && (v["stopped"].is_string() || v["started"].is_string())
            })
            .is_some_and(|v| {
                v["stopped"] == "upgraded"
                    && v["at"]
                        .as_i64()
                        .is_some_and(|at| now().abs_diff(at) <= HANDED_OVER_SECS)
            })
}

/// The lock one githostd holds on its home while it works there (`run`, `leave`): `<home>/githostd.lock`.
/// The system lets go of it when the process ends, however it ends, so a crash leaves nothing held.
pub struct HomeLock(#[allow(dead_code)] std::fs::File);

/// Take the home's lock, or `Ok(None)` when another process holds it (a `githostd run` there).
pub fn lock_home(home: &Path) -> std::io::Result<Option<HomeLock>> {
    std::fs::create_dir_all(home)?;
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("githostd.lock"))?;
    // flock on a Mac and Linux, LockFileEx on Windows.
    match f.try_lock() {
        Ok(()) => Ok(Some(HomeLock(f))),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// Write a file readable only by this user, atomically.
pub fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    // A new file, never one already there or a link's target: private from its first byte.
    let _ = std::fs::remove_file(&tmp);
    {
        let mut o = std::fs::OpenOptions::new();
        o.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        // On Windows a new file takes its folder's permissions: in the person's own profile, theirs,
        // the system's and administrators', and nobody else's. create_new never follows a link.
        let mut f = o.open(&tmp)?;
        f.write_all(data)?;
    }
    std::fs::rename(&tmp, path)
}

/// As `write_private`, but only if nothing is at `path` yet: `AlreadyExists` if something is. Whole
/// from its first appearance, since it's linked in place, never written there.
pub fn create_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("new{}", std::process::id()));
    write_private(&tmp, data)?;
    let linked = std::fs::hard_link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    linked
}

/// A test's own folder under the temporary one, removed when the test is done with it, passed or failed.
/// Its path is canonical, as a door or a watcher reports paths.
#[cfg(test)]
pub struct TestDir(PathBuf);

#[cfg(test)]
impl TestDir {
    pub fn new(name: &str) -> TestDir {
        let d = std::env::temp_dir().join(format!("githostd-{name}-{}", hex(&rand_bytes::<6>())));
        std::fs::create_dir_all(&d).unwrap();
        // Real where a link leads to the temporary folder (a Mac's /var). Not on Windows, where
        // canonical is a `\\?\` path that git, among others, can't take.
        #[cfg(windows)]
        return TestDir(d);
        #[cfg(not(windows))]
        TestDir(d.canonicalize().unwrap())
    }
}

#[cfg(test)]
impl std::ops::Deref for TestDir {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

#[cfg(test)]
impl AsRef<Path> for TestDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

#[cfg(test)]
impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_handover_is_over_once_the_next_has_started() {
        use super::{handed_over, now};
        let home = std::env::temp_dir().join(format!("githostd-handed-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let at = now();
        let over = |lines: &[serde_json::Value]| {
            let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
            std::fs::write(home.join("records.jsonl"), text).unwrap();
            handed_over(&home)
        };
        let handed = serde_json::json!({ "stopped": "upgraded", "at": at - 5 });
        let session = serde_json::json!({ "session": "s1", "stopped": "restarted", "at": at });
        let started = serde_json::json!({ "started": "https://githost.ai", "at": at });
        let ended = serde_json::json!({ "stopped": "signal", "at": at });
        let long_ago = serde_json::json!({ "stopped": "upgraded", "at": at - 3600 });
        assert!(over(std::slice::from_ref(&handed)));
        assert!(over(&[handed.clone(), session]));
        assert!(!over(&[handed.clone(), started]));
        assert!(!over(&[handed, ended]));
        assert!(!over(&[long_ago]));
        assert!(!over(&[]));
        std::fs::remove_dir_all(&home).unwrap();
        assert!(!handed_over(&home));
    }

    #[test]
    fn times_are_read_with_their_offset() {
        use super::parse_time;
        assert_eq!(parse_time("2026-12-13T23:15:12.886Z"), Some(1_797_203_712));
        assert_eq!(parse_time("2026-12-13T23:15:12Z"), Some(1_797_203_712));
        assert_eq!(parse_time("2026-12-13T15:15:12-08:00"), Some(1_797_203_712));
        assert_eq!(
            parse_time("2026-12-14T00:45:12.5+01:30"),
            Some(1_797_203_712)
        );
        assert_eq!(parse_time("2000-02-29T00:00:00Z"), Some(951_782_400));
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        for bad in [
            "",
            "2026-12-13",
            "2026-12-13T23:15:12",
            "2026-13-01T00:00:00Z",
            "soon",
        ] {
            assert_eq!(parse_time(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_record_echoes_ids_and_never_its_free_text() {
        let v = serde_json::json!({
            "job": "j1", "kind": "stop", "agent": "githost/keys-lead", "session": "s1",
            "result": { "ok": false, "error": "its last turn failed: SECRET-WORDS from the session" },
            "warning": "git: fatal: SECRET-STDERR",
            "why": "SECRET-WHY", "cloned": "https://githost.ai/x/SECRET-REPO.git",
            "removed": "/agents/a/SECRET-PATH", "panicked": "SECRET-PANIC",
            "swept": ["SECRET-SWEPT"], "kept": [{ "notes": ["SECRET-NOTE"] }],
            "state": { "nested": "SECRET-NESTED" }, "secs": 12, "at": 1,
        });
        let e = super::echo(&v);
        assert!(!e.contains("SECRET"), "{e}");
        for k in [
            "job=\"j1\"",
            "kind=\"stop\"",
            "agent=\"githost/keys-lead\"",
            "session=\"s1\"",
            "result.ok=false",
            "warning",
            "why",
            "cloned",
            "secs=12",
        ] {
            assert!(e.contains(k), "{k} in {e}");
        }
        assert_eq!(super::echo(&serde_json::json!("SECRET")), "(a record)");
        let caused = |cause: &str| {
            super::echo(&serde_json::json!({ "result": { "ok": false, "cause": cause } }))
        };
        assert_eq!(
            caused("start-failed"),
            "result.ok=false result.cause=start-failed"
        );
        assert_eq!(caused("SECRET-CAUSE"), "result.ok=false");
    }

    #[test]
    fn a_bounded_log_keeps_only_the_latest() {
        use std::io::Write;
        let p = std::env::temp_dir().join(format!("githostd-bounded-{}", std::process::id()));
        let mut b = super::Bounded::create(&p, 100).unwrap();
        for i in 0..50 {
            writeln!(b, "line {i:03}").unwrap();
        }
        b.write_all(&[b'x'; 500]).unwrap();
        writeln!(b, "last").unwrap();
        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.len() <= 100, "{}", text.len());
        assert!(
            text.ends_with("last\n") && !text.contains("line 000"),
            "{text}"
        );
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn a_version_is_what_githost_takes_as_one() {
        use super::a_version;
        for ok in ["0.2.0", "0.2.0-dev", "2.1.348", "1.0.0+build.5"] {
            assert_eq!(a_version(ok).as_deref(), Some(ok));
        }
        for no in ["", "v0.2.0", "(Claude", "0.2 0", "1;rm", &"9".repeat(41)] {
            assert_eq!(a_version(no), None, "{no}");
        }
        assert!(super::version().starts_with(env!("CARGO_PKG_VERSION")));
        assert!(a_version(super::version()).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn it_names_itself_by_the_path_it_was_run_as_when_that_leads_to_it() {
        use super::run_as;
        use std::ffi::OsStr;
        let top = std::env::temp_dir().join(format!("githostd-run-as-{}", super::uuid()));
        let (bin, cellar) = (top.join("bin"), top.join("Cellar/githostd/1/bin"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&cellar).unwrap();
        let exe = cellar.join("githostd");
        std::fs::write(&exe, "").unwrap();
        std::fs::write(cellar.join("other"), "").unwrap();
        let link = bin.join("githostd");
        std::os::unix::fs::symlink(&exe, &link).unwrap();
        let path = std::env::join_paths([&top, &bin]).unwrap();
        let run = |name: &OsStr| run_as(exe.clone(), name, &top, &path);
        assert_eq!(run(link.as_os_str()), link, "by its whole path");
        assert_eq!(run(OsStr::new("bin/githostd")), link, "from a folder");
        assert_eq!(run(OsStr::new("githostd")), link, "found on PATH");
        // A name that leads elsewhere, or nowhere, isn't believed.
        assert_eq!(run(cellar.join("other").as_os_str()), exe);
        assert_eq!(run(OsStr::new("missing")), exe);
        assert_eq!(run(OsStr::new("")), exe);
        std::fs::remove_dir_all(&top).unwrap();
    }

    #[test]
    fn stamps() {
        assert_eq!(super::stamp(0), "19700101T000000Z");
        assert_eq!(super::stamp(1_797_203_712), "20261213T231512Z");
        assert_eq!(super::stamp(951_782_400), "20000229T000000Z");
    }

    #[test]
    fn uuids() {
        let u = super::uuid();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
    }
}
