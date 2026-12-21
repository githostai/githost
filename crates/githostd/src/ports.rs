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
//! A program of another user's (one started with `sudo`) holds a socket this process can't look into: it's
//! listed, with no program's name. None of githost's run as another user.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

/// One port something listens on.
#[derive(Clone, Debug, PartialEq)]
pub struct Listening {
    pub port: u16,
    /// The program, as a person would name it (`name_of`); None for another user's.
    pub program: Option<String>,
    /// When the program started, in milliseconds since the epoch; None for another user's.
    pub since: Option<u64>,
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
        started: rest.get(19)?.parse().ok()?,
    })
}

fn stat(pid: u32) -> Option<Stat> {
    stat_of(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// Runtimes that run a script, which is what a person knows the program by.
const RUNTIMES: &[&str] = &[
    "node", "nodejs", "bun", "deno", "python", "python3", "ruby", "php", "perl",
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

/// What a process ran, its arguments split, or nothing for a process that's gone or isn't ours.
fn command_line(pid: u32) -> Vec<u8> {
    std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default()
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

/// Who holds a port.
enum Holder {
    Githost,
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
                })
            };
            (*port, holder)
        })
        .collect()
}

/// The ports open in the machine, lowest first, without githost's own.
pub fn list() -> Vec<Listening> {
    holders(&sockets())
        .into_values()
        .filter_map(|h| match h {
            Holder::Githost => None,
            Holder::Someone(l) => Some(l),
        })
        .collect()
}

/// Whether `port` is one of githost's own, which nobody opens from outside by its number.
pub fn is_githosts(port: u16) -> bool {
    let mut only = sockets();
    only.retain(|p, _| *p == port);
    matches!(holders(&only).get(&port), Some(Holder::Githost))
}

/// The ports as the door says them: `{ports: [{port, program, since}]}`.
pub fn json() -> serde_json::Value {
    let ports: Vec<serde_json::Value> = list()
        .into_iter()
        .map(|l| serde_json::json!({ "port": l.port, "program": l.program, "since": l.since }))
        .collect();
    serde_json::json!({ "ports": ports })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(local: &str, state: &str) -> String {
        format!(
            "   0: {local} 00000000:0000 {state} 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0"
        )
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
    fn a_program_is_named_as_a_person_started_it() {
        let named = |line: &[&str], comm: &str| {
            let args: Vec<&[u8]> = line.iter().map(|a| a.as_bytes()).collect();
            name_of(&args, comm)
        };
        assert_eq!(
            named(
                &[
                    "/usr/bin/node",
                    "/home/agent/app/node_modules/.bin/vite",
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
