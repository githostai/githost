//! Asking `githost-runner` about a command, or giving it something it doesn't know, changes nothing. Tried with
//! the program itself, each time in a home folder of its own, on a computer that hasn't joined and on one
//! whose githost would hear of it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const COMMANDS: [&str; 4] = ["join", "status", "leave", "trust"];

struct Person(PathBuf);

impl Person {
    fn new(name: &str) -> Person {
        let d = std::env::temp_dir().join(format!("cli-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join(".claude.json"), r#"{"numStartups": 1}"#).unwrap();
        Person(d)
    }

    /// On a githost that hangs up on every call, counting them.
    fn joined(name: &str) -> (Person, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let p = Person::new(name);
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let heard = calls.clone();
        std::thread::spawn(move || {
            for _ in server.incoming() {
                heard.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        });
        let home = p.0.join(".githost-runner");
        std::fs::create_dir_all(home.join("agents/ada")).unwrap();
        let cfg = serde_json::json!({ "host": url, "account": "ada" });
        std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
        std::fs::write(home.join("runner-token"), "ghn_made-up").unwrap(); // secrets-ok
        (p, calls)
    }

    fn types(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_githost-runner"))
            .args(args)
            .env_clear()
            .env("HOME", &self.0)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .current_dir(&self.0)
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    /// Every file in their home folder, and what's in it.
    fn files(&self) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
        fn walk(d: &Path, into: &mut BTreeMap<PathBuf, Option<Vec<u8>>>) {
            for e in std::fs::read_dir(d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    walk(&p, into);
                    into.insert(p, None);
                } else {
                    let text = std::fs::read(&p).unwrap();
                    into.insert(p, Some(text));
                }
            }
        }
        let mut all = BTreeMap::new();
        walk(&self.0, &mut all);
        all
    }
}

impl Drop for Person {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn asking_or_mistyping_changes_nothing() {
    let (joined, calls) = Person::joined("joined");
    for p in [&Person::new("new"), &joined] {
        let before = p.files();
        let mut asks: Vec<Vec<&str>> = vec![vec!["--help"], vec!["-h"], vec!["--version"]];
        let mut wrong: Vec<Vec<&str>> = vec![
            vec!["no-such-command"],
            vec!["leave", "--home"],
            vec!["leave", "--home", "--without-saving"],
            vec!["join", "7QK2-M4XD-9TWH", "--yes"],
        ];
        for c in COMMANDS {
            asks.extend([
                vec![c, "--help"],
                vec![c, "-h"],
                vec![c, "--home", "--help"],
            ]);
            wrong.push(vec![c, "--no-such-option"]);
            if c != "join" {
                wrong.push(vec![c, "no-such-word"]);
            }
        }
        for a in &asks {
            let o = p.types(a);
            let said = String::from_utf8_lossy(&o.stdout);
            assert!(
                o.status.success() && said.contains("githost-runner"),
                "{a:?}: {o:?}"
            );
        }
        for a in &wrong {
            let o = p.types(a);
            assert!(!o.status.success() && o.stdout.is_empty(), "{a:?}: {o:?}");
        }
        assert_eq!(p.files(), before);
    }
    assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 0);
}

#[test]
fn a_codespaces_command_on_a_computer_says_how_to_set_the_computer_up() {
    let p = Person::new("retry");
    let o = p.types(&["retry-setup"]);
    let said = String::from_utf8_lossy(&o.stderr);
    assert!(
        !o.status.success() && said.contains("githost-runner join <code>"),
        "{said}"
    );
    let (joined, _) = Person::joined("retry-joined");
    let o = joined.types(&["retry-setup"]);
    let said = String::from_utf8_lossy(&o.stdout);
    assert!(said.contains("already set up, for ada"), "{said}");
    let help = joined.types(&["--help"]);
    assert!(!String::from_utf8_lossy(&help.stdout).contains("retry-setup"));
}

#[test]
fn before_joining_it_says_how_to() {
    let p = Person::new("before");
    let before = p.files();
    for c in [&["status"][..], &[], &["leave"], &["join"]] {
        let o = p.types(c);
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(!o.status.success(), "{c:?}: {o:?}");
        assert!(said.contains("githost-runner join <code>"), "{c:?}: {said}");
        assert!(!said.contains("os error"), "{c:?}: {said}");
    }
    assert_eq!(p.files(), before);
}
