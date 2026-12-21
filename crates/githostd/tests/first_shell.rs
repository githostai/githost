//! A terminal opened in a person's codespace while its repository is cloned: the program itself, on a real
//! terminal, up to the shell it becomes (first_shell.rs).
#![cfg(unix)]

use githostd::machine_door::Pty;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

/// Read until `what` is on the screen, and all that was read.
fn until(from: &Receiver<Vec<u8>>, seen: &mut String, what: &str) {
    let since = Instant::now();
    while !seen.contains(what) {
        assert!(since.elapsed() < Duration::from_secs(60), "{what}: {seen}");
        if let Ok(b) = from.recv_timeout(Duration::from_millis(100)) {
            seen.push_str(&String::from_utf8_lossy(&b));
        }
    }
}

#[test]
fn a_line_typed_ahead_of_the_clone_is_run_once_by_the_shell() {
    // As its person may type it, or press Ctrl-C and then type.
    for (keys, shown) in [
        ("echo a\"\"b $GITHOST_COMING\r", "ab /workspaces/harbor"),
        ("\u{3}", "$ "),
    ] {
        let d = std::env::temp_dir().join(format!("first-shell-pty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let kept = r#"{"name":"harbor","repository":"heron/harbor","login":"ada","setup":{"state":"cloning"},
            "workspace":null,"devcontainer":null,"phase":null,"feature_env":[],"started_in":""}"#;
        std::fs::write(d.join("own-codespace.json"), kept).unwrap();
        let env = [
            ("HOME", d.to_str().unwrap()),
            ("PATH", "/usr/bin:/bin"),
            ("PS1", "$ "),
            ("TERM", "dumb"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let args = [
            "first-shell",
            "--home",
            d.to_str().unwrap(),
            "--shell",
            "/bin/sh",
        ]
        .map(String::from);
        let program = env!("CARGO_BIN_EXE_githost-runner");
        let mut pty = Pty::spawn(program, &args, Path::new(&d), &env, 200, 30).unwrap();
        let mut reads = pty.master.try_clone().unwrap();
        let (to, from) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut b = [0; 4096];
            while let Ok(n @ 1..) = reads.read(&mut b) {
                let _ = to.send(b[..n].to_vec());
            }
        });
        let mut seen = String::new();
        until(&from, &mut seen, "Cloning heron/harbor.");
        until(&from, &mut seen, "for a shell now.");
        pty.master.write_all(keys.as_bytes()).unwrap();
        until(&from, &mut seen, shown);
        pty.master
            .write_all(b"echo $GITHUB_USER-\"\"is; exit\r")
            .unwrap();
        until(&from, &mut seen, "ada-is");
        pty.wait();
        let _ = std::fs::remove_dir_all(&d);
    }
}
