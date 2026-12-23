//! A shell over `gh codespace ssh`, as its person has it (githost/githost#738): the real program in a terminal of
//! its own, as sshd's login shell runs it, against the shells githostd keeps.
#![cfg(unix)]

use githostd::machine_door::Pty;
use githostd::ssh_shell::Connection;
use githostd::terminals::Terminals;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_githost-runner");
/// How the login shell here ends when it was left to go on by itself.
const BY_ITSELF: i32 = 99;

/// A person's terminal, connected.
struct Ssh {
    pty: Pty,
    seen: Arc<Mutex<Vec<u8>>>,
}

impl Ssh {
    fn connect(home: &Path, by: &str, more: &[(&str, &str)]) -> Ssh {
        let mut env: Vec<(String, String)> = [
            ("PATH", "/usr/bin:/bin"),
            ("HOME", home.to_str().unwrap()),
            ("SHELL", "/bin/bash"),
            ("TERM", "xterm-256color"),
            ("PS1", "ready> "),
            ("GITHOST_SSH_BY", by),
            ("GITHOST_SSH_HOME", home.to_str().unwrap()),
        ]
        .iter()
        .chain(more)
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        env.push(("BASH_SILENCE_DEPRECATION_WARNING".into(), "1".into()));
        // As ssh-env.sh runs it.
        let login = format!(
            "ended=$({BIN} ssh-shell 3>&1 >/dev/tty 2>/dev/null); exit ${{ended:-{BY_ITSELF}}}"
        );
        let args = ["-c".to_string(), login];
        let pty = Pty::spawn("/bin/bash", &args, home, &env, 90, 30).unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (mut from, to) = (pty.master.try_clone().unwrap(), seen.clone());
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n @ 1..) = from.read(&mut buf) {
                to.lock().unwrap().extend_from_slice(&buf[..n]);
            }
        });
        Ssh { pty, seen }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.seen.lock().unwrap()).into_owned()
    }

    fn until(&self, what: &str) {
        let since = Instant::now();
        while !self.text().contains(what) {
            assert!(
                since.elapsed() < Duration::from_secs(20),
                "no {what:?} in {:?}",
                self.text()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn types(&self, what: &str) {
        (&self.pty.master).write_all(what.as_bytes()).unwrap();
    }

    /// The connection drops: sshd hangs up on what it started.
    fn drops(self) {
        // As a terminal that's gone does it: everything in its session hears.
        self.pty.signal(libc::SIGHUP);
        self.pty.wait();
        self.pty.reap();
    }

    fn ends(self) -> i32 {
        let code = self.pty.wait();
        self.pty.reap();
        code
    }
}

fn machine(name: &str) -> (PathBuf, Arc<Terminals>) {
    let home = std::env::temp_dir().join(format!("gs-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join(".bash_profile"), "PS1='ready> '\n").unwrap();
    let terminals = Arc::new(Terminals::new(|_| {}));
    githostd::ssh_shell::serve(&terminals, &home).unwrap();
    (home, terminals)
}

#[test]
fn a_shell_goes_on_without_its_connection_and_is_offered_back() {
    let (home, _terminals) = machine("back");
    let ssh = Ssh::connect(&home, "7", &[]);
    ssh.until("ready> ");
    assert!(!ssh.text().contains("connection dropped"));
    ssh.types("echo be''fore; sleep 3; echo $((40+2))after > done; sleep 600\r");
    ssh.until("before");
    ssh.drops();
    std::thread::sleep(Duration::from_millis(300));

    // Somebody else is told nothing of it.
    let other = Ssh::connect(&home, "8", &[]);
    other.until("ready> ");
    assert!(!other.text().contains("connection dropped"));

    let back = Ssh::connect(&home, "7", &[]);
    back.until("is still running.");
    back.until("new shell: ");
    back.types("\r");
    // Its screen as it was.
    back.until("before");
    // What ran went on meanwhile.
    let since = Instant::now();
    while !std::fs::read_to_string(home.join("done")).is_ok_and(|t| t == "42after\n") {
        assert!(since.elapsed() < Duration::from_secs(20));
        std::thread::sleep(Duration::from_millis(50));
    }
    back.types("\x03");
    back.types("exit 3\r");
    assert_eq!(back.ends(), 3);
}

#[test]
fn a_connection_githost_ends_says_why_and_shows_nothing_more() {
    let (home, terminals) = machine("ending");
    let (its, others) = (Connection::open(), Connection::open());
    let (name, id) = its.env();
    let ssh = Ssh::connect(&home, "7", &[(&name, &id)]);
    let (name, id) = others.env();
    let other = Ssh::connect(&home, "7", &[(&name, &id)]);
    other.until("ready> ");
    ssh.until("ready> ");
    // As a full-screen program does, and then it goes on printing.
    ssh.types("printf '\\033[?1049h\\033[?1003h'; while :; do echo go''ing; sleep 0.02; done\r");
    ssh.until("going");
    assert!(!terminals.end_ssh(u64::MAX, "Not this one."));
    assert!(terminals.end_ssh(its.id(), "This is no longer yours to open."));
    ssh.until("yours to open.");
    std::thread::sleep(Duration::from_millis(300));
    let text = ssh.text();
    let (before, after) = text.split_once("\x1b[?1003l").unwrap();
    assert!(before.contains("going"), "{text:?}");
    assert!(after.starts_with("\x1b[?1049l"), "{text:?}");
    assert!(!after.contains("going"), "{text:?}");
    assert_eq!(ssh.ends(), 255);
    others.heard();

    // What ran goes on, for whoever comes back to it.
    let back = Ssh::connect(&home, "7", &[]);
    back.until("is still running.");
    // Another connection is as it was.
    other.types("echo st''ill\r");
    other.until("still");
}

#[test]
fn one_left_at_its_prompt_is_ended_and_one_in_use_is_left_alone() {
    let (home, terminals) = machine("prompt");
    let idle = Ssh::connect(&home, "7", &[]);
    idle.until("ready> ");
    idle.types("trap 'echo x > ended' HUP EXIT; echo s''et\r");
    idle.until("set");
    std::thread::sleep(Duration::from_millis(300));
    idle.drops();
    std::thread::sleep(Duration::from_millis(300));
    let busy = Ssh::connect(&home, "7", &[]);
    busy.until("ready> ");
    assert!(!busy.text().contains("connection dropped"));
    let since = Instant::now();
    while !home.join("ended").exists() {
        assert!(since.elapsed() < Duration::from_secs(20));
        std::thread::sleep(Duration::from_millis(50));
    }
    busy.types("sleep 600\r");
    std::thread::sleep(Duration::from_millis(500));
    let second = Ssh::connect(&home, "7", &[]);
    second.until("ready> ");
    assert!(!second.text().contains("connection dropped"));
    // Neither is a page's to open on.
    assert!(terminals.people().is_empty());
}

#[test]
fn its_persons_terminal_answers_and_gets_everything_printed() {
    let (home, _terminals) = machine("plain");
    let ssh = Ssh::connect(&home, "7", &[]);
    ssh.until("ready> ");
    // A question reaches them, and nothing answers for them.
    ssh.types("printf '\\033[6n'; read -rsd R at; echo \"got ${at#*[}\"\r");
    ssh.until("\x1b[6n");
    ssh.types("\x1b[12;34R");
    ssh.until("got 12;34");
    // Far more than a window may fall behind, and none of it is skipped.
    ssh.types("seq 1 300000; echo do''ne\r");
    ssh.until("done");
    let text = ssh.text();
    // Counted from the second: a newer bash writes on the first one's line as a command begins, and a Mac's doesn't.
    let numbers: Vec<u32> = text
        .lines()
        .filter_map(|l| l.trim().parse().ok())
        .filter(|n| *n > 1)
        .collect();
    assert!(
        numbers.iter().copied().eq(2..=300_000),
        "{} of them",
        numbers.len()
    );
}

#[test]
fn one_whose_laptop_lost_its_network_is_offered_back_and_never_stops_meanwhile() {
    let (home, _terminals) = machine("quiet");
    // Nobody closes it, and nothing comes over it again.
    let lost = githostd::ssh_shell::Connection::open();
    let (name, id) = lost.env();
    let ssh = Ssh::connect(&home, "7", &[(&name, &id)]);
    ssh.until("ready> ");
    ssh.types("sleep 600\r");
    std::thread::sleep(Duration::from_millis(500));
    // At once, it may still be there.
    let soon = Ssh::connect(&home, "7", &[]);
    soon.until("ready> ");
    assert!(!soon.text().contains("connection dropped"));
    std::thread::sleep(Duration::from_secs(9));
    let back = Ssh::connect(&home, "7", &[]);
    back.until("Your connection dropped");
    back.until("new shell: ");
    back.types("\r");
    back.until("ready> ");
    // It's theirs here now, and the old window is let go.
    ssh.ends();
    back.types("\x03exit 4\r");
    assert_eq!(back.ends(), 4);
}

#[test]
fn ctrl_c_at_the_question_is_a_new_shell() {
    let (home, _terminals) = machine("no");
    let ssh = Ssh::connect(&home, "7", &[]);
    ssh.until("ready> ");
    ssh.types("sleep 600\r");
    std::thread::sleep(Duration::from_millis(500));
    ssh.drops();
    std::thread::sleep(Duration::from_millis(300));
    let next = Ssh::connect(&home, "7", &[]);
    next.until("new shell: ");
    next.types("\x03");
    next.until("ready> ");
    next.types("exit 5\r");
    assert_eq!(next.ends(), 5);
}

#[test]
fn a_forwarded_agent_is_the_new_connections() {
    let (home, _terminals) = machine("agent");
    let one = home.join("one");
    let two = home.join("two");
    let ssh = Ssh::connect(&home, "7", &[("SSH_AUTH_SOCK", one.to_str().unwrap())]);
    ssh.until("ready> ");
    ssh.types("readlink $SSH_AUTH_SOCK; sleep 600\r");
    ssh.until(one.to_str().unwrap());
    ssh.drops();
    std::thread::sleep(Duration::from_millis(300));
    let back = Ssh::connect(&home, "7", &[("SSH_AUTH_SOCK", two.to_str().unwrap())]);
    back.until("new shell: ");
    back.types("\r");
    back.until("ready> ");
    back.types("\x03readlink $SSH_AUTH_SOCK\r");
    back.until(two.to_str().unwrap());
}

#[test]
fn with_no_githostd_the_login_shell_goes_on() {
    let home = std::env::temp_dir().join(format!("gs-none-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    let ssh = Ssh::connect(&home, "7", &[]);
    assert_eq!(ssh.ends(), BY_ITSELF);
}
