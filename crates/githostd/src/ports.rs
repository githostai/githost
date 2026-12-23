//! What's listening in the machine: the ports a person can open from outside it, read from Linux's
//! `/proc` each time (nothing is kept, so nothing can be out of date).
//!
//! A port is listed when something accepts connections on it at the loopback address, or at every address.
//! That's where a person's own browser would find it if the machine were their laptop. githost's own are
//! never among them, and never opened by number either:
//! - every socket of this process (its doors, and the helpers' port where they can't have a Unix socket);
//! - the image's browsers (browsers/browsers.ts) and everything they start;
//! - the sshds a tunnel starts (tunnel_sshd.rs).
//!
//! They're told apart by who holds the socket and never by number, so a new door needs no list kept, and
//! an app may use any number githost isn't using. This keeps a list honest; it isn't a wall between the
//! machine's owner and their machine, where everything runs as the same user.
//!
//! Claude Code listens too (its sandbox's proxy, and each session it keeps ready), and nobody started those as
//! an app: they're left out of what a person is shown. They aren't githost's, so they do open by number, as
//! when Claude Code waits on a port for a browser to finish signing in. They're told by the program that's
//! running, since it renames its processes. What it starts for somebody is another program, and is listed.
//!
//! **On a person's own computer** most of what listens has nothing to do with an agent, so there it's only what
//! listens for the agent's session: started by it, or at work in its folder (sweep.rs `at_work`). The
//! rest still opens by its number, as it would from a terminal there.
//!
//! A program of another user's (one started with `sudo`) holds a socket this process can't look into: it's
//! listed, with no program's name. None of githost's run as another user.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use crate::runner::CommandStopped;
use crate::sweep::Stopped;

/// One port something listens on.
#[derive(Clone, Debug, PartialEq)]
pub struct Listening {
    pub port: u16,
    /// The program, as a person would name it (`name_of`); None for another user's.
    pub program: Option<String>,
    /// When the program started, in milliseconds since the epoch; None for another user's.
    pub since: Option<u64>,
    /// The process that listens; None for another user's.
    pub pid: Option<u32>,
    /// The agent it's running for there, by login; None for a person's own.
    pub agent: Option<String>,
}

/// The ports the tunnels' sshds listen on.
static SSHDS: Mutex<BTreeSet<u16>> = Mutex::new(BTreeSet::new());

/// `port` is one of githost's sshds from now on, or isn't any more.
pub(crate) fn sshd(port: u16, listens: bool) {
    let mut held = SSHDS.lock().unwrap_or_else(|e| e.into_inner());
    if listens {
        held.insert(port);
    } else {
        held.remove(&port);
    }
}

/// A listening socket's port and inode, from a line of `/proc/net/tcp` or `tcp6`; None for any
/// other socket, and one listening only at some other address.
fn listening(line: &str) -> Option<(u16, u64)> {
    let f: Vec<&str> = line.split_whitespace().collect();
    // local_address, state (0A is LISTEN), inode.
    let (local, state, inode) = (f.get(1)?, f.get(3)?, f.get(9)?);
    if *state != "0A" {
        return None;
    }
    let (address, port) = local.split_once(':')?;
    // Each four bytes are in the machine's own order, which is little-endian wherever this runs.
    let here = match address.len() {
        8 => address == "00000000" || address == "0100007F",
        32 => {
            address.bytes().all(|b| b == b'0')
                || address == "00000000000000000000000001000000"
                // An IPv4 loopback address, as an IPv6 socket has it (::ffff:127.0.0.1).
                || address == "0000000000000000FFFF00000100007F"
        }
        _ => false,
    };
    if !here {
        return None;
    }
    Some((u16::from_str_radix(port, 16).ok()?, inode.parse().ok()?))
}

/// Every port listened on here, with its sockets' inodes.
fn sockets() -> BTreeMap<u16, Vec<u64>> {
    let mut out: BTreeMap<u16, Vec<u64>> = BTreeMap::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        for line in std::fs::read_to_string(file)
            .unwrap_or_default()
            .lines()
            .skip(1)
        {
            if let Some((port, inode)) = listening(line) {
                out.entry(port).or_default().push(inode);
            }
        }
    }
    out
}

/// The sockets process `pid` holds, by inode; none where it can't be looked into.
fn held(pid: u32) -> Vec<u64> {
    let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        return Vec::new();
    };
    fds.flatten()
        .filter_map(|fd| {
            let to = std::fs::read_link(fd.path()).ok()?;
            to.to_str()?
                .strip_prefix("socket:[")?
                .strip_suffix(']')?
                .parse()
                .ok()
        })
        .collect()
}

/// What `/proc/<pid>/stat` says of a process, past its name.
struct Stat {
    name: String,
    parent: u32,
    session: u32,
    /// It has ended, and its parent hasn't looked yet.
    dead: bool,
    /// Clock ticks from the machine's boot to its start.
    started: u64,
}

fn stat_of(text: &str) -> Option<Stat> {
    // The name is in parentheses, and may hold any character, parentheses too.
    let (open, close) = (text.find('(')?, text.rfind(')')?);
    let rest: Vec<&str> = text.get(close + 1..)?.split_whitespace().collect();
    Some(Stat {
        name: text.get(open + 1..close)?.to_string(),
        parent: rest.get(1)?.parse().ok()?,
        session: rest.get(3)?.parse().ok()?,
        dead: *rest.first()? == "Z",
        started: rest.get(19)?.parse().ok()?,
    })
}

fn stat(pid: u32) -> Option<Stat> {
    stat_of(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// The processes `pid` started that haven't ended, each with its program's name.
pub fn started_by(pid: u32) -> Vec<(u32, String)> {
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .filter_map(|p| Some((p, stat(p)?)))
        .filter(|(_, s)| s.parent == pid && !s.dead)
        .map(|(p, s)| (p, s.name))
        .collect()
}

/// Runtimes that run a script, which is what a person knows the program by.
const RUNTIMES: &[&str] = &[
    "node", "nodejs", "bun", "deno", "python", "python3", "ruby", "php", "perl", "bash", "sh",
];

/// A process's name as a person would say it, from its command line: the program it ran, and for a runtime
/// the script it runs (`node vite`, `python3 http.server`). The kernel's own name (`comm`) is the fallback:
/// Node renames its main thread `MainThread`, which names nothing anyone started. Code given inline (`-c`,
/// `-e`) isn't a name, so it's the runtime alone.
fn name_of(args: &[&[u8]], comm: &str) -> String {
    let base = |a: &[u8]| -> String {
        let a = String::from_utf8_lossy(a);
        a.rsplit('/').next().unwrap_or_default().to_string()
    };
    let Some(first) = args.first().filter(|a| !a.is_empty()) else {
        return comm.to_string();
    };
    let program = base(first);
    let runtime = RUNTIMES.contains(&program.as_str())
        || program
            .strip_prefix("python3.")
            .is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit()));
    if !runtime {
        return program;
    }
    let mut rest = args.iter().skip(1);
    while let Some(arg) = rest.next() {
        let script = match *arg {
            b"-c" | b"-e" | b"--eval" | b"-p" | b"--print" => return program,
            b"-m" => rest.next().map(|m| String::from_utf8_lossy(m).into_owned()),
            b"run" | b"x" | b"exec" => continue,
            a if a.starts_with(b"-") => continue,
            a => Some(base(a)),
        };
        return match script {
            Some(s) if !s.is_empty() && s.len() <= 64 && !s.contains(char::is_whitespace) => {
                format!("{program} {s}")
            }
            _ => program,
        };
    }
    program
}

/// Servers a person knows by name: a script called one of these says what the app is, and nothing about its project.
const KNOWN_SERVERS: &[&str] = &[
    "angular",
    "astro",
    "esbuild",
    "expo",
    "flask",
    "gunicorn",
    "http-server",
    "http.server",
    "jupyter-lab",
    "jupyter-notebook",
    "metro",
    "next",
    "ng",
    "nodemon",
    "nuxt",
    "parcel",
    "puma",
    "rails",
    "react-router",
    "react-scripts",
    "remix",
    "rollup",
    "serve",
    "storybook",
    "streamlit",
    "svelte-kit",
    "uvicorn",
    "vite",
    "webpack",
    "webpack-dev-server",
    "workerd",
    "wrangler",
];

/// The most apps githost is told of in one session, and the longest name (auth's session-apps.ts).
const MAX_TOLD: usize = 20;
const MAX_TOLD_NAME: usize = 64;

/// A program's name as githost keeps it: a runtime's script only where it's a server anybody knows, since a file's
/// own name can say what somebody's project is. None where there's nothing to call it.
fn told_name(program: &str) -> Option<String> {
    let (first, script) = match program.split_once(' ') {
        Some((first, script)) => (first, Some(script)),
        None => (program, None),
    };
    let sayable = |s: &str| {
        !s.is_empty()
            && !s.contains(|c: char| c.is_whitespace() || c.is_control() || "/\\".contains(c))
    };
    if !sayable(first) || first.len() > MAX_TOLD_NAME {
        return None;
    }
    let known = script
        .map(|s| {
            [".js", ".mjs", ".cjs", ".py"]
                .iter()
                .find_map(|end| s.strip_suffix(end))
                .unwrap_or(s)
        })
        .filter(|s| KNOWN_SERVERS.contains(s));
    Some(match known {
        Some(script) => format!("{first} {script}"),
        None => first.to_string(),
    })
}

/// What githost is told a session has listening: `{"apps": [{port, program}]}`, by port.
pub fn told(there: &[Listening]) -> serde_json::Value {
    let mut apps: Vec<_> = there
        .iter()
        .map(|l| (l.port, l.program.as_deref().and_then(told_name)))
        .collect();
    apps.sort();
    apps.truncate(MAX_TOLD);
    let apps: Vec<_> = apps
        .into_iter()
        .map(|(port, program)| serde_json::json!({ "port": port, "program": program }))
        .collect();
    serde_json::json!({ "apps": apps })
}

/// What a process ran, its arguments split, or nothing for a process that's gone or isn't ours.
fn command_line(pid: u32) -> Vec<u8> {
    std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default()
}

/// What runs in the session `shell` leads, besides that shell: what's in front, or else what's been running
/// longest. Jobs in the background and stopped ones count.
pub fn running_in(shell: u32, front: Option<u32>) -> Option<String> {
    let found = std::fs::read_dir("/proc")
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| *pid != shell)
        .filter_map(|pid| Some((pid, stat(pid)?)))
        .filter(|(_, s)| s.session == shell && !s.dead)
        .min_by_key(|(pid, s)| (Some(*pid) != front, s.started));
    let (pid, s) = found?;
    let line = command_line(pid);
    let args: Vec<&[u8]> = line
        .strip_suffix(b"\0")
        .unwrap_or(&line)
        .split(|b| *b == 0)
        .collect();
    Some(name_of(&args, &s.name))
}

/// Whether `pid` runs `script`, or something that does started it.
fn under(pid: u32, script: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let mut at = pid;
    // A process's line up is short; a bound, so a loop made as processes end can't hold this.
    for _ in 0..32 {
        if at <= 1 {
            return false;
        }
        let line = command_line(at);
        if line
            .split(|b| *b == 0)
            .any(|arg| arg == script.as_os_str().as_bytes())
        {
            return true;
        }
        let Some(s) = stat(at) else { return false };
        at = s.parent;
    }
    false
}

/// The kernel's clock: ticks a second, and when the machine booted in seconds since the epoch.
fn clock() -> Option<(u64, u64)> {
    // SAFETY: sysconf only reads a constant.
    let ticks = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
    let booted = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix("btime ")?.trim().parse().ok())?;
    (ticks > 0).then_some((ticks, booted))
}

/// Whether the program at `exe` (`/proc/<pid>/exe`) is Claude Code, installed by npm or by its own installer,
/// which names it by its version (`~/.local/share/claude/versions/2.1.348`).
fn is_claude_code(exe: &Path) -> bool {
    let exe = exe.to_string_lossy();
    // The kernel's word for a file replaced since, as an update does while a session runs.
    let exe = exe.strip_suffix(" (deleted)").unwrap_or(&exe);
    let mut parts = exe.rsplit('/');
    let (file, folder, above) = (parts.next(), parts.next(), parts.next());
    matches!(file, Some("claude" | "claude.exe"))
        || (folder == Some("versions") && above == Some("claude"))
}

/// Who holds a port.
enum Holder {
    Githost,
    ClaudeCode,
    Someone(Listening),
}

/// Each port of `sockets`, and who holds it.
fn holders(sockets: &BTreeMap<u16, Vec<u64>>) -> BTreeMap<u16, Holder> {
    let wanted: HashSet<u64> = sockets.values().flatten().copied().collect();
    let mut by: HashMap<u64, u32> = HashMap::new();
    let me = std::process::id();
    if !wanted.is_empty() {
        let pids = std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok());
        for pid in pids {
            for inode in held(pid) {
                if wanted.contains(&inode) {
                    // A socket passed on to a child is held by both: the one that made it is asked for,
                    // which is the older, except that this process's own is always its own.
                    let first = by.entry(inode).or_insert(pid);
                    if pid == me || (*first != me && pid < *first) {
                        *first = pid;
                    }
                }
            }
        }
    }
    let browsers = std::env::var_os("GITHOSTD_BROWSERS");
    let sshds = SSHDS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let clock = clock();
    sockets
        .iter()
        .map(|(port, inodes)| {
            let pids: Vec<u32> = inodes.iter().filter_map(|i| by.get(i).copied()).collect();
            let githosts = sshds.contains(port)
                || pids.iter().any(|p| {
                    *p == me || browsers.as_ref().is_some_and(|b| under(*p, Path::new(b)))
                });
            let holder = if githosts {
                Holder::Githost
            } else if pids.iter().any(|p| {
                std::fs::read_link(format!("/proc/{p}/exe")).is_ok_and(|e| is_claude_code(&e))
            }) {
                Holder::ClaudeCode
            } else {
                let s = pids.first().and_then(|p| stat(*p));
                let line = pids.first().map(|p| command_line(*p)).unwrap_or_default();
                let args: Vec<&[u8]> = line.split(|b| *b == 0).filter(|a| !a.is_empty()).collect();
                Holder::Someone(Listening {
                    port: *port,
                    since: s
                        .as_ref()
                        .zip(clock)
                        .map(|(s, (ticks, booted))| booted * 1000 + s.started * 1000 / ticks),
                    program: s.map(|s| name_of(&args, &s.name)),
                    pid: pids.first().copied(),
                    agent: None,
                })
            };
            (*port, holder)
        })
        .collect()
}

/// The ports a person is shown, lowest first: neither githost's own nor Claude Code's.
pub fn list() -> Vec<Listening> {
    holders(&sockets())
        .into_values()
        .filter_map(|h| match h {
            Holder::Githost | Holder::ClaudeCode => None,
            Holder::Someone(l) => Some(l),
        })
        .collect()
}

/// Every port that opens by its number, lowest first: all but githost's own.
#[cfg(not(target_os = "linux"))]
pub fn open() -> Vec<u16> {
    let me = std::process::id();
    let ports: BTreeSet<u16> = lsof(None)
        .into_iter()
        .filter(|(pid, _)| u32::try_from(*pid) != Ok(me))
        .map(|(_, port)| port)
        .collect();
    ports.into_iter().collect()
}

/// Every port that opens by its number, lowest first: all but githost's own.
#[cfg(target_os = "linux")]
pub fn open() -> Vec<u16> {
    holders(&sockets())
        .into_iter()
        .filter(|(_, h)| !matches!(h, Holder::Githost))
        .map(|(port, _)| port)
        .collect()
}

/// The ports the agent's session has open on a person's own computer, lowest first.
pub fn of_session(nonce: &str, folder: &Path) -> Vec<Listening> {
    let at_work = crate::sweep::at_work(nonce, folder);
    let mut out: BTreeMap<u16, Listening> = BTreeMap::new();
    for (pid, port) in listeners(&at_work.iter().map(|(pid, _)| *pid).collect::<Vec<_>>()) {
        let Some((_, args)) = at_work.iter().find(|(p, _)| *p == pid) else {
            continue;
        };
        let args: Vec<&[u8]> = args.iter().map(String::as_bytes).collect();
        let program = name_of(&args, "");
        // Its Claude Code: named so whatever it renames its processes to.
        if program.split(' ').next() == Some("claude")
            || args
                .first()
                .is_some_and(|a| is_claude_code(Path::new(&*String::from_utf8_lossy(a))))
        {
            continue;
        }
        out.entry(port).or_insert(Listening {
            port,
            program: Some(program).filter(|p| !p.is_empty()),
            since: None,
            pid: u32::try_from(pid).ok(),
            agent: None,
        });
    }
    out.into_values().collect()
}

/// Each port these processes listen on at this computer's own address, with whose it is.
#[cfg(target_os = "linux")]
fn listeners(pids: &[i32]) -> Vec<(i32, u16)> {
    let sockets = sockets();
    pids.iter()
        .filter_map(|p| u32::try_from(*p).ok().map(|u| (*p, held(u))))
        .flat_map(|(pid, held)| {
            sockets
                .iter()
                .filter(|(_, inodes)| inodes.iter().any(|i| held.contains(i)))
                .map(|(port, _)| (pid, *port))
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The same on a Mac, which has no `/proc`: its own `lsof` says.
#[cfg(not(target_os = "linux"))]
fn listeners(pids: &[i32]) -> Vec<(i32, u16)> {
    if pids.is_empty() {
        return Vec::new();
    }
    lsof(Some(pids))
}

/// What these processes listen on, or every one this user may look into.
#[cfg(not(target_os = "linux"))]
fn lsof(pids: Option<&[i32]>) -> Vec<(i32, u16)> {
    let mut lsof = std::process::Command::new("/usr/sbin/lsof");
    lsof.args(["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fpn"]);
    if let Some(pids) = pids {
        let these: Vec<String> = pids.iter().map(ToString::to_string).collect();
        lsof.arg("-p").arg(these.join(","));
    }
    // Its status says whether every one of these listens, which few do, so only what it prints counts.
    let said = lsof
        .stdin(std::process::Stdio::null())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    said_by_lsof(&said)
}

/// `lsof -Fpn`: a process's `p<pid>`, then an `n<address>:<port>` for each of its sockets.
#[cfg(any(test, not(target_os = "linux")))]
fn said_by_lsof(said: &str) -> Vec<(i32, u16)> {
    let mut pid = None;
    let mut out = Vec::new();
    for line in said.lines() {
        if let Some(p) = line.strip_prefix('p') {
            pid = p.parse().ok();
        } else if let Some((address, port)) =
            line.strip_prefix('n').and_then(|n| n.rsplit_once(':'))
            && matches!(address, "*" | "127.0.0.1" | "[::1]" | "[::ffff:127.0.0.1]")
            && let (Some(pid), Ok(port)) = (pid, port.parse())
        {
            out.push((pid, port));
        }
    }
    out
}

/// Whether `port` is one of githost's own, which nobody opens from outside by its number.
pub fn is_githosts(port: u16) -> bool {
    let mut only = sockets();
    only.retain(|p, _| *p == port);
    matches!(holders(&only).get(&port), Some(Holder::Githost))
}

/// The ports as the door says them: `{ports: [{port, program, since, agent}], stopped: [{port, program, crashed,
/// agent}], commands: [{command, started, stopped, agent}]}`. An app that stopped is left out once anything listens on
/// its port again, and a command that was stopped at its limit once its agent is woken (runner.rs).
pub fn json(
    ports: Vec<Listening>,
    stopped: Vec<(String, Stopped)>,
    commands: Vec<(String, CommandStopped)>,
) -> serde_json::Value {
    let commands: Vec<serde_json::Value> = commands
        .into_iter()
        .map(|(agent, c)| {
            serde_json::json!({
                "command": c.command.as_deref().map(crate::runner::command_said),
                "started": c.started, "stopped": c.stopped, "agent": agent
            })
        })
        .collect();
    let stopped: Vec<serde_json::Value> = stopped
        .into_iter()
        .filter(|(_, s)| !ports.iter().any(|l| l.port == s.port))
        .map(|(agent, s)| {
            serde_json::json!({
                "port": s.port, "program": s.program, "crashed": s.crashed, "agent": agent
            })
        })
        .collect();
    let ports: Vec<serde_json::Value> = ports
        .into_iter()
        .map(|l| {
            serde_json::json!({
                "port": l.port, "program": l.program, "since": l.since, "agent": l.agent
            })
        })
        .collect();
    serde_json::json!({ "ports": ports, "stopped": stopped, "commands": commands })
}

/// Said once less than this is left, so a page can go on saying it until there's room again. Typing in a terminal
/// slows once under about 100 MB is left, measured on the smallest codespace (githost/githost#947).
pub const LITTLE_LEFT_MB: u64 = 600;

/// The machine's memory while less than `under` MB is left: `{total, left, most: {agent, program, used}}`, in MB. `most` is what uses
/// the most: everything at work for one agent, or what a person has running in one terminal, by its largest program.
/// None while there's room, and where there's no `/proc`.
pub fn memory(
    under: u64,
    sessions: &[(String, String, std::path::PathBuf)],
) -> Option<serde_json::Value> {
    let (total, left) = memory_of(&std::fs::read_to_string("/proc/meminfo").ok()?)?;
    if left >= under {
        return None;
    }
    let me = std::process::id();
    let there: Vec<(u32, Stat, u64)> = std::fs::read_dir("/proc")
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| *pid != me)
        .filter_map(|pid| Some((pid, stat(pid).filter(|s| !s.dead)?, own_memory(pid)?)))
        .collect();
    let pids: Vec<u32> = there.iter().map(|(pid, ..)| *pid).collect();
    let whose = crate::sweep::whose(&pids, sessions);
    let used = there
        .iter()
        .map(|(pid, s, bytes)| (*pid, whose.get(pid).cloned().ok_or(s.session), *bytes));
    let most = most_of(used).map(|(who, pid, bytes)| {
        let line = command_line(pid);
        let args: Vec<&[u8]> = line.split(|b| *b == 0).filter(|a| !a.is_empty()).collect();
        let name = there.iter().find(|(p, ..)| *p == pid).map(|(_, s, _)| s.name.as_str());
        serde_json::json!({
            "agent": who.ok(), "program": name_of(&args, name.unwrap_or_default()), "used": bytes >> 20
        })
    });
    Some(serde_json::json!({ "total": total, "left": left, "most": most }))
}

/// All there is and what's left, in MB, from `/proc/meminfo`. What's left counts what only keeps files at hand, since
/// Linux gives that up as soon as a program needs it.
fn memory_of(meminfo: &str) -> Option<(u64, u64)> {
    let mb = |name: &str| -> Option<u64> {
        let line = meminfo.lines().find_map(|l| l.strip_prefix(name))?;
        Some(line.split_whitespace().next()?.parse::<u64>().ok()? / 1024)
    };
    Some((mb("MemTotal:")?, mb("MemAvailable:")?))
}

/// What a process holds that it shares with no other, in bytes: what ending it gives back.
fn own_memory(pid: u32) -> Option<u64> {
    let statm = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
    let mut pages = statm
        .split_whitespace()
        .skip(1)
        .map(|n| n.parse::<u64>().ok());
    let (resident, shared) = (pages.next()??, pages.next()??);
    // SAFETY: sysconf only reads a constant.
    let page = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    Some(resident.saturating_sub(shared) * page)
}

/// An agent's login, or the kernel's session of what runs for none.
type Who = Result<String, u32>;

/// Who uses the most of these, by process, with the largest of its processes and how much it uses in all.
fn most_of(used: impl Iterator<Item = (u32, Who, u64)>) -> Option<(Who, u32, u64)> {
    let mut by: BTreeMap<Who, (u64, u64, u32)> = BTreeMap::new();
    for (pid, who, bytes) in used {
        let (all, largest, at) = by.entry(who).or_insert((0, 0, pid));
        *all += bytes;
        if bytes > *largest {
            (*largest, *at) = (bytes, pid);
        }
    }
    by.into_iter()
        .max_by_key(|(_, (all, ..))| *all)
        .map(|(who, (all, _, pid))| (who, pid, all))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_left_counts_what_only_keeps_files_at_hand() {
        let said = "MemTotal:        4423680 kB\nMemFree:           51200 kB\nMemAvailable:     409600 kB\n";
        assert_eq!(memory_of(said), Some((4320, 400)));
        assert_eq!(memory_of("MemTotal: 4423680 kB\n"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_machine_says_what_uses_the_most_of_its_memory() {
        // Something to find, whatever else runs here.
        let mut held = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let said = memory(u64::MAX, &[]);
        held.kill().unwrap();
        held.wait().unwrap();
        let said = said.unwrap();
        assert!(said["left"].as_u64().unwrap() <= said["total"].as_u64().unwrap());
        assert!(!said["most"]["program"].as_str().unwrap().is_empty());
        assert!(said["most"]["agent"].is_null());
        assert_eq!(memory(0, &[]), None);
    }

    #[test]
    fn the_most_is_an_agents_work_together_by_its_largest_program() {
        let of = |login: &str| Ok(login.to_string());
        let used = [
            (10, of("o/harbor"), 300),
            (11, of("o/harbor"), 500),
            (12, Err(7), 600),
            (13, of("o/words"), 100),
        ];
        assert_eq!(most_of(used.into_iter()), Some((of("o/harbor"), 11, 800)));
        assert_eq!(most_of(std::iter::empty()), None);
    }

    fn line(local: &str, state: &str) -> String {
        format!(
            "   0: {local} 00000000:0000 {state} 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0"
        )
    }

    #[test]
    fn githost_is_told_a_server_anybody_knows_by_name_and_no_other_script() {
        let on = |port, program: Option<&str>| Listening {
            port,
            program: program.map(Into::into),
            since: Some(1),
            pid: None,
            agent: None,
        };
        let named = |p: &str| told(&[on(1, Some(p))])["apps"][0]["program"].clone();
        for (program, said) in [
            ("node vite", "node vite"),
            ("node vite.js", "node vite"),
            ("python3 http.server", "python3 http.server"),
            ("node acme-payroll.js", "node"),
            ("bash", "bash"),
            ("caddy", "caddy"),
        ] {
            assert_eq!(named(program), said, "{program}");
        }
        assert!(named(&"x".repeat(MAX_TOLD_NAME + 1)).is_null());
        assert_eq!(
            told(&[on(8000, None), on(4321, Some("node vite"))]),
            serde_json::json!({ "apps": [
                { "port": 4321, "program": "node vite" },
                { "port": 8000, "program": null },
            ] })
        );
        let many: Vec<_> = (1..=30).map(|p| on(p, None)).collect();
        assert_eq!(told(&many)["apps"].as_array().unwrap().len(), MAX_TOLD);
    }

    #[test]
    fn a_port_counts_where_a_browser_on_the_machine_would_find_it() {
        let at = |l: &str| listening(&line(l, "0A")).map(|(p, _)| p);
        assert_eq!(listening(&line("0100007F:1435", "0A")), Some((5173, 4242)));
        assert_eq!(at("00000000:1F90"), Some(8080));
        assert_eq!(at("00000000000000000000000000000000:0BB8"), Some(3000));
        assert_eq!(at("00000000000000000000000001000000:0BB8"), Some(3000));
        assert_eq!(at("0000000000000000FFFF00000100007F:0BB8"), Some(3000));
        // Another loopback address, the machine's own on its network, and a connection that isn't a listener.
        assert_eq!(at("3500007F:0035"), None);
        assert_eq!(at("020011AC:1435"), None);
        assert_eq!(listening(&line("0100007F:1435", "01")), None);
        assert_eq!(listening("nonsense"), None);
    }

    #[test]
    fn a_mac_says_which_process_listens_where() {
        let said = "p812\nf3\nn127.0.0.1:5199\nf4\nn[::1]:5199\np900\nf7\nn*:3000\nf9\nn192.168.1.4:8080\n";
        assert_eq!(
            said_by_lsof(said),
            vec![(812, 5199), (812, 5199), (900, 3000)]
        );
        assert_eq!(said_by_lsof(""), vec![]);
    }

    /// Run on whichever this is: a Mac, or Linux.
    #[test]
    fn on_a_computer_only_the_agents_own_apps_are_listed() {
        let d = std::env::temp_dir().join(format!("ports-session-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let app = |folder: &Path| {
            let mut app = std::process::Command::new("python3")
                .args([
                    "-u",
                    "-c",
                    "import socket,time\ns=socket.socket();s.bind(('127.0.0.1',0));s.listen()\nprint(s.getsockname()[1]);time.sleep(60)",
                ])
                .current_dir(folder)
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut said = String::new();
            std::io::BufRead::read_line(
                &mut std::io::BufReader::new(app.stdout.take().unwrap()),
                &mut said,
            )
            .unwrap();
            (app, said.trim().parse::<u16>().unwrap())
        };
        let (mut theirs, port) = app(&d);
        let (mut other, elsewhere) = app(Path::new("/"));
        let listed: Vec<u16> = of_session("no-such-nonce", &d)
            .iter()
            .map(|l| l.port)
            .collect();
        for p in [&mut theirs, &mut other] {
            let _ = p.kill();
            let _ = p.wait();
        }
        let _ = std::fs::remove_dir_all(&d);
        assert_eq!(listed, vec![port], "and not {elsewhere}");
    }

    #[test]
    fn an_app_that_stopped_is_said_until_its_port_is_open_again() {
        let app = |port: u16, program: Option<&str>| Listening {
            port,
            program: program.map(String::from),
            since: None,
            pid: None,
            agent: (port == 5174).then(|| "ada/scout".into()),
        };
        let gone = [Stopped {
            port: 5173,
            program: "node vite".into(),
            crashed: false,
        }];
        let whose = |g: &[Stopped]| -> Vec<(String, Stopped)> {
            g.iter().map(|s| ("ada/scout".into(), s.clone())).collect()
        };
        let two = json(vec![app(5174, None), app(8080, None)], vec![], vec![]);
        assert_eq!(two["ports"][0]["agent"], "ada/scout");
        assert!(two["ports"][1]["agent"].is_null(), "a person's own");
        let said = json(vec![app(8080, Some("node"))], whose(&gone), vec![]);
        assert_eq!(
            said["stopped"],
            serde_json::json!([{ "port": 5173, "program": "node vite", "crashed": false, "agent": "ada/scout" }])
        );
        let said = json(vec![app(5173, Some("node vite"))], whose(&gone), vec![]);
        assert_eq!(said["stopped"], serde_json::json!([]));
    }

    #[test]
    fn a_command_stopped_at_its_limit_is_said_with_whose_it_was() {
        let one = |command: Option<String>| {
            let c = CommandStopped {
                command,
                started: 100,
                stopped: 7300,
            };
            json(vec![], vec![], vec![("ada/scout".into(), c)])["commands"][0].clone()
        };
        assert_eq!(
            one(Some("make world".into())),
            serde_json::json!({ "command": "make world", "started": 100, "stopped": 7300, "agent": "ada/scout" })
        );
        assert!(one(None)["command"].is_null());
        let long = one(Some("é".repeat(5000)));
        assert_eq!(long["command"].as_str().unwrap().chars().count(), 301);
    }

    #[test]
    fn a_process_is_read_whatever_its_name_holds() {
        let s =
            stat_of("77 (a) b (c) S 12 77 77 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 9876 1 2 3 4")
                .unwrap();
        assert_eq!(
            (s.name.as_str(), s.parent, s.started),
            ("a) b (c", 12, 9876)
        );
        assert!(stat_of("77").is_none());
    }

    #[test]
    fn claude_code_is_told_by_the_program_that_runs() {
        let is = |exe: &str| is_claude_code(Path::new(exe));
        assert!(is(
            "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
        ));
        assert!(is("/opt/.local/share/claude/versions/2.1.348"));
        assert!(is("/opt/.local/share/claude/versions/2.1.348 (deleted)"));
        assert!(!is("/usr/bin/node"));
        // An app that only lives near something of that name.
        assert!(!is("/opt/claude/server"));
        assert!(!is("/srv/app/versions/2.1.348"));
    }

    /// A copy of Python stands for Claude Code, at the path its installer uses.
    #[cfg(target_os = "linux")]
    #[test]
    fn claude_codes_ports_are_not_shown_and_still_open() {
        let dir = std::env::temp_dir().join(format!("ports-claude-{}", std::process::id()));
        let versions = dir.join("claude/versions");
        std::fs::create_dir_all(&versions).unwrap();
        let python = std::fs::canonicalize("/usr/bin/python3").unwrap();
        let claude = versions.join("2.1.348");
        // By `cp`, never a copy of our own: another test's process may start while we'd have it open to write, hold it
        // open, and make it too busy to run.
        let copied = std::process::Command::new("cp")
            .args([&python, &claude])
            .status()
            .unwrap();
        assert!(copied.success());
        let mut it = std::process::Command::new(&claude)
            .args([
                "-u",
                "-c",
                "import socket,time\ns=socket.socket();s.bind(('127.0.0.1',0));s.listen()\nprint(s.getsockname()[1]);time.sleep(60)",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut said = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(it.stdout.take().unwrap()),
            &mut said,
        )
        .unwrap();
        let port: u16 = said.trim().parse().unwrap();
        let (shown, opens, githosts) = (list(), open(), is_githosts(port));
        let _ = it.kill();
        let _ = it.wait();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(shown.iter().all(|l| l.port != port));
        assert!(opens.contains(&port) && !githosts);
    }

    #[test]
    fn a_program_is_named_as_a_person_started_it() {
        let named = |line: &[&str], comm: &str| {
            let args: Vec<&[u8]> = line.iter().map(|a| a.as_bytes()).collect();
            name_of(&args, comm)
        };
        assert_eq!(
            named(
                &[
                    "/usr/bin/node",
                    "/srv/app/node_modules/.bin/vite",
                    "--port",
                    "5173"
                ],
                "MainThread"
            ),
            "node vite"
        );
        assert_eq!(
            named(&["python3", "-m", "http.server", "8000"], "python3"),
            "python3 http.server"
        );
        assert_eq!(
            named(&["/usr/bin/python3.12", "-u", "app.py"], "python3.12"),
            "python3.12 app.py"
        );
        assert_eq!(
            named(&["python3", "-u", "-c", "import socket\ns=1"], "python3"),
            "python3"
        );
        assert_eq!(
            named(&["node", "-e", "require('http')"], "MainThread"),
            "node"
        );
        assert_eq!(
            named(&["deno", "run", "-A", "main.ts"], "deno"),
            "deno main.ts"
        );
        assert_eq!(
            named(&["/usr/sbin/nginx", "-g", "daemon off;"], "nginx"),
            "nginx"
        );
        assert_eq!(named(&[], "postgres"), "postgres");
        assert_eq!(named(&["node", "a b.js"], "node"), "node");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn someone_elses_is_listed_and_githosts_is_not() {
        // This process stands for githost-runner, and one it starts for an app.
        let own = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let own = own.local_addr().map(|a| (own, a.port())).unwrap();
        let before = u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap();
        let mut app = std::process::Command::new("python3")
            .args([
                "-u",
                "-c",
                "import socket,time\ns=socket.socket();s.bind(('127.0.0.1',0));s.listen()\nprint(s.getsockname()[1]);time.sleep(60)",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut said = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(app.stdout.take().unwrap()),
            &mut said,
        )
        .unwrap();
        let port: u16 = said.trim().parse().unwrap();
        let listed = list();
        let theirs = is_githosts(port);
        sshd(port, true);
        let as_sshd = is_githosts(port);
        sshd(port, false);
        let _ = app.kill();
        let _ = app.wait();
        let it = listed
            .iter()
            .find(|l| l.port == port)
            .expect("the app's port");
        assert!(it.program.as_deref().unwrap_or("").starts_with("python3"));
        // To the second, as the kernel tells its boot.
        assert!(it.since.unwrap().abs_diff(before) < 30_000, "{it:?}");
        assert!(!theirs && as_sshd);
        assert!(listed.iter().all(|l| l.port != own.1));
        assert!(is_githosts(own.1));
    }
}
