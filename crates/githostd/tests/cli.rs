//! Asking `githost-runner` about a command, or giving it something it doesn't know, changes nothing. Tried with
//! the program itself, each time in a home folder of its own, on a computer that hasn't joined and on one
//! whose githost would hear of it.
#![allow(clippy::disallowed_methods)] // sys::command is for the programs githostd starts.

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

    fn command(&self, args: &[&str]) -> Command {
        let mut c = Command::new(env!("CARGO_BIN_EXE_githost-runner"));
        c.args(args)
            .env_clear()
            .env("HOME", &self.0)
            // Windows's name for it, and what a program there needs to start.
            .env("USERPROFILE", &self.0)
            .envs(std::env::var_os("SystemRoot").map(|v| ("SystemRoot", v)))
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .current_dir(&self.0)
            .stdin(Stdio::null());
        c
    }

    fn types(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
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

/// What's typed in a codespace's shell finds the githost-runner running there, though nothing in that shell's
/// environment says it's a codespace's (githost/githost#738).
#[cfg(unix)]
#[test]
fn what_is_typed_in_a_codespace_finds_its_githost_runner() {
    use std::io::{BufRead, BufReader, Write};
    let p = Person::new("own");
    let home = p.0.join(".githost-runner");
    std::fs::create_dir_all(&home).unwrap();
    let l = std::os::unix::net::UnixListener::bind(home.join("standing-by.sock")).unwrap();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let mut asked = String::new();
            let _ = BufReader::new(&s).read_line(&mut asked);
            let _ = match asked.trim() {
                "held" => writeln!(&s, "Two agents wait."),
                "setup" => writeln!(&s, "Setting up\nset up"),
                _ => Ok(()),
            };
        }
    });
    let said = |args: &[&str]| {
        let o = p.types(args);
        assert!(o.status.success(), "{args:?}: {o:?}");
        String::from_utf8_lossy(&o.stdout).into_owned()
    };
    assert_eq!(said(&["held"]), "Two agents wait.\n");
    assert!(said(&["retry-setup"]).contains("Setting up"));
    assert!(said(&["--help"]).contains("retry-setup"));
}

/// Claude's sign-in, left open in a codespace's first terminal, ends once somebody has signed in in another one, and
/// it stands by (githost/githost#870).
#[cfg(unix)]
#[test]
fn a_codespaces_open_sign_in_ends_once_somebody_signs_in_elsewhere() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::PermissionsExt;
    let p = Person::new("2nd");
    let home = p.0.join(".githost-runner");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(p.0.join("bin")).unwrap();
    let claude = p.0.join("bin/claude");
    std::fs::write(&claude, "#!/bin/sh\necho THE SIGN-IN\nexec sleep 60\n").unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    let l = std::os::unix::net::UnixListener::bind(home.join("standing-by.sock")).unwrap();
    let from = std::time::Instant::now();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            std::thread::spawn(move || {
                for asked in BufReader::new(&s).lines().map_while(Result::ok) {
                    let signed_in = from.elapsed() > std::time::Duration::from_secs(2);
                    let _ = match (asked.split(' ').next(), signed_in) {
                        (Some("up"), true) => writeln!(&s, "Standing by.\nstopped, from its page"),
                        (Some("signed-in"), true) => writeln!(&s, "signed in"),
                        _ => writeln!(&s, "sign-in"),
                    };
                }
            });
        }
    });
    let path = std::env::var("PATH").unwrap_or_default();
    let o = p
        .command(&[])
        .env("PATH", format!("{}:{path}", p.0.join("bin").display()))
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&o.stdout);
    assert!(o.status.success(), "{o:?}");
    assert!(
        said.contains("THE SIGN-IN")
            && said.contains("Signed in to Claude from another terminal.")
            && said.contains("Standing by."),
        "{said}"
    );
    assert!(from.elapsed() < std::time::Duration::from_secs(30));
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

/// A project joined for another account is the computer githost-runner is, run there or in a folder inside
/// it; anywhere else it's the person's own, with no sign of projects for someone who has none.
#[test]
fn the_folder_it_runs_in_chooses_whose_computer_it_is() {
    let (p, _) = Person::joined("projects");
    let in_folder = |dir: &Path, args: &[&str]| -> String {
        let o = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
            .args(args)
            .env_clear()
            .env("HOME", &p.0)
            // Windows's name for it, and what a program there needs to start.
            .env("USERPROFILE", &p.0)
            .envs(std::env::var_os("SystemRoot").map(|v| ("SystemRoot", v)))
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .current_dir(dir)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        String::from_utf8_lossy(&o.stdout).into_owned() + &String::from_utf8_lossy(&o.stderr)
    };
    let harbor = p.0.join("code/harbor");
    std::fs::create_dir_all(harbor.join("src")).unwrap();
    let harbor = githostd::util::Real::real(harbor.as_path()).unwrap();
    let said = in_folder(&harbor, &["status"]);
    assert!(
        said.contains("for ada ·") && !said.contains("harbor"),
        "{said}"
    );

    let own = p.0.join(".githost-runner");
    let home = githostd::config::project_home(&own, &harbor);
    std::fs::create_dir_all(&home).unwrap();
    let cfg = serde_json::json!({ "host": "http://127.0.0.1:9", "account": "harbor-co",
        "project": harbor, "name": "kit's Mac · harbor" });
    std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    std::fs::write(home.join("runner-token"), "ghn_made-up").unwrap(); // secrets-ok
    for dir in [harbor.clone(), harbor.join("src")] {
        let said = in_folder(&dir, &["status"]);
        assert!(
            said.contains("kit's Mac · harbor, for harbor-co, for ") && said.contains("harbor ·"),
            "{said}"
        );
    }
    let said = in_folder(&p.0, &["status"]);
    assert!(said.contains("for ada ·"), "{said}");
    // One folder however it's typed, where the disk takes either case.
    let shouted = harbor.with_file_name("HARBOR");
    if shouted.is_dir() {
        let said = in_folder(&shouted, &["status"]);
        assert!(said.contains("for harbor-co, for "), "{said}");
    }
    // Their home folder is theirs, named by a link too: join there is for their own computer.
    #[cfg(unix)]
    {
        let link = p.0.with_extension("link");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&p.0, &link).unwrap();
        let o = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
            .args(["join", "7QK2-M4XD-9TWH"])
            .env_clear()
            .env("HOME", &link)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .current_dir(&link)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&link);
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(said.contains("this computer is already"), "{said}");
    }
    // join there is for the project, and says so: refused, since it has joined already.
    let said = in_folder(&harbor.join("src"), &["join", "7QK2-M4XD-9TWH"]);
    assert!(
        said.contains("this folder (") || said.contains("that code"),
        "{said}"
    );
}

/// Each computer goes by the credential in its own home. One in the environment, as a container of
/// githost's has, would be the same for every project here, and `leave` would remove another's.
#[test]
fn a_credential_in_the_environment_isnt_a_computers() {
    let p = Person::new("token");
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.local_addr().unwrap());
    let (said, heard) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        for mut s in server.incoming().flatten() {
            let mut b = [0u8; 4096];
            let n = s.read(&mut b).unwrap_or(0);
            let _ = said.send(String::from_utf8_lossy(&b[..n]).into_owned());
            let _ = s.write_all(
                b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            );
        }
    });
    let home = p.0.join(".githost-runner");
    std::fs::create_dir_all(&home).unwrap();
    let cfg = serde_json::json!({ "host": url, "account": "ada" });
    std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    std::fs::write(home.join("runner-token"), "ghn_its-own").unwrap(); // secrets-ok
    // Made as it joined, and no agent has worked in it.
    std::fs::create_dir(home.join("agents")).unwrap();
    // githost-runner is still stopping as `leave` is run: it says so, and goes on once that's done.
    let stopping = githostd::util::lock_home(&home).unwrap().unwrap();
    let let_go = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(1));
        drop(stopping);
    });
    let left = p
        .command(&["leave", "--without-saving"])
        .env("GITHOSTD_TOKEN", "ghn_anothers") // secrets-ok
        .output()
        .unwrap();
    let_go.join().unwrap();
    let waited = String::from_utf8_lossy(&left.stderr).into_owned();
    assert_eq!(
        waited
            .matches("Waiting for githost-runner to stop.")
            .count(),
        1,
        "{waited}"
    );
    let left = String::from_utf8_lossy(&left.stdout).into_owned();
    assert!(left.contains("No agent left anything here."), "{left}");
    // Run from a build's own folder, which none of its installers use, it doesn't guess at how to delete it.
    assert!(!left.contains("still installed"), "{left}");
    assert!(!left.contains("agents' folders are"), "{left}");
    assert!(!home.join("agents").exists());
    let calls: Vec<String> = heard.try_iter().collect();
    assert!(calls.iter().any(|c| c.contains("ghn_its-own")), "{calls:?}");
    assert!(
        !calls.iter().any(|c| c.contains("ghn_anothers")),
        "{calls:?}"
    );
}

/// Whoever takes githost off a computer is told that the program is still there, and what deletes it, by the path
/// their terminal finds it at (githost#267). While another computer there is joined, that one needs it.
#[cfg(unix)]
#[test]
fn leaving_ends_with_how_to_delete_the_program() {
    for another in [false, true] {
        let (p, _) = Person::joined(if another { "leaves-one" } else { "leaves-all" });
        let bin = p.0.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let program = bin.join("githost-runner");
        // By a process of its own: a program another test starts just then would inherit the copy while it's open to be
        // written, and Linux runs no file that is (ETXTBSY).
        let copied = Command::new("cp")
            .arg(env!("CARGO_BIN_EXE_githost-runner"))
            .arg(&program)
            .status();
        assert!(copied.unwrap().success());
        if another {
            let project = p.0.join(".githost-runner/projects/40438a6cd9303da5-harbor");
            std::fs::create_dir_all(&project).unwrap();
            std::fs::write(project.join("runner-token"), "ghn_made-up").unwrap(); // secrets-ok
        }
        let left = Command::new(&program)
            .args(["leave", "--without-saving"])
            .env_clear()
            .env("HOME", &p.0)
            .env("PATH", "/usr/bin:/bin")
            .current_dir(&p.0)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&left.stdout).into_owned();
        let last = "githost-runner itself is still installed. To delete it, run: rm ~/.local/bin/githost-runner";
        assert_eq!(said.lines().last() == Some(last), !another, "{said}");
        assert_eq!(said.contains("still installed"), !another, "{said}");
    }
}

/// Its settings lost, a computer that joined was told by `join` that it had, by `leave` that it hadn't, and what to do by
/// neither (githost#997).
#[test]
fn a_computer_whose_settings_are_gone_is_told_the_same_by_every_command() {
    let (p, calls) = Person::joined("settings-gone");
    std::fs::remove_file(p.0.join(".githost-runner/config.json")).unwrap();
    let before = p.files();
    let say = |args: &[&str]| {
        let o = p.types(args);
        assert!(!o.status.success(), "{args:?}");
        String::from_utf8_lossy(&o.stderr).into_owned()
    };
    let leave = say(&["leave"]);
    assert!(leave.contains("its settings are gone"), "{leave}");
    assert!(leave.contains("join with a new code"), "{leave}");
    for args in [&[][..], &["join", "7QK2-M4XD-9TWH"], &["status"]] {
        assert_eq!(say(args), leave, "{args:?}");
    }
    assert_eq!(p.files(), before);
    assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 0);
}
