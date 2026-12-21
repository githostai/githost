//! gh.sh, the image's `gh`: whose sign-in GitHub's own gh is given. A stand-in for that gh says what it
//! was run with, and has a sign-in saved when a file says so.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const GH: &str = r#"#!/bin/sh
if [ "$1 $2 $3" = "auth token --hostname" ]; then [ -f "$HOME/saved" ]; exit; fi
echo "$* | token=${GH_ENTERPRISE_TOKEN:-none} host=${GH_HOST:-none}"
"#;

fn script(path: &Path, text: &str) {
    fs::write(path, text).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A home whose git hands out `ours` for githost, and the image's gh over the stand-in.
fn home(name: &str) -> PathBuf {
    let home = std::env::temp_dir().join(format!("githost-gh-{}-{name}", std::process::id()));
    fs::create_dir_all(&home).unwrap();
    script(&home.join("real-gh"), GH);
    let real = home.join("real-gh");
    let ours = include_str!("../gh.sh").replace("/usr/bin/gh", real.to_str().unwrap());
    script(&home.join("gh"), &ours);
    fs::write(
        home.join("gitconfig"),
        "[credential]\n\thelper = \"!echo username=a; echo password=ours; :\"\n",
    )
    .unwrap();
    home
}

/// What githostd marks a person's own terminal in their codespace with.
const OWN: (&str, &str) = ("GITHOST_OWN_TERMINAL", "1");

fn gh(home: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    String::from_utf8(run_gh(home, args, env).stdout)
        .unwrap()
        .trim()
        .to_string()
}

fn run_gh(home: &Path, args: &[&str], env: &[(&str, &str)]) -> std::process::Output {
    let run = || {
        Command::new(home.join("gh"))
            .args(args)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", home)
            .env("GIT_CONFIG_GLOBAL", home.join("gitconfig"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GITHOST_URL", "https://githost.example")
            .envs(env.iter().copied())
            .output()
    };
    // On Linux a script just written can't be run while any process holds it open for writing, and a
    // process another test starts meanwhile holds this one's until it has started its own program.
    // That's over in moments, so it's tried again.
    let mut tries = 0;
    loop {
        match run() {
            Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && tries < 50 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            done => break done.unwrap(),
        }
    }
}

#[test]
fn gh_is_signed_in_as_git_is() {
    let home = home("git");
    assert_eq!(
        gh(&home, &["pr", "list"], &[]),
        "pr list | token=ours host=githost.example"
    );
    fs::remove_dir_all(home).unwrap();
}

/// A person's own terminal in their codespace: while agents there run unwalled as the same user, nothing
/// the person saves is used, and signing in says why, for GitHub too (githost/program#474, 1282).
#[test]
fn their_own_terminal_signs_in_as_nobody_yet() {
    let home = home("own");
    fs::write(home.join("saved"), "").unwrap();
    assert_eq!(
        gh(&home, &["pr", "list"], &[OWN]),
        "pr list | token=ours host=githost.example"
    );
    for args in [
        &["auth", "login"][..],
        &["auth", "login", "--hostname", "github.com"],
        &["auth", "refresh"],
    ] {
        let out = run_gh(&home, args, &[OWN]);
        assert!(!out.status.success());
        assert_eq!(out.stdout, b"", "gh itself never ran for {args:?}");
        assert!(
            String::from_utf8(out.stderr)
                .unwrap()
                .starts_with("Signing in to gh isn't available")
        );
    }
    // Asking who it is isn't signing in.
    assert_eq!(
        gh(&home, &["auth", "status"], &[OWN]),
        "auth status | token=ours host=githost.example"
    );
    fs::remove_dir_all(home).unwrap();
}

/// A person's own terminal whose credential githost-runner can't give hears why, in githost-runner's words.
#[test]
fn their_own_terminal_hears_why_it_has_no_credential() {
    let home = home("why");
    fs::write(
        home.join("gitconfig"),
        "[credential]\n\thelper = \"!echo 'githost-runner credential: you no longer have access' >&2; exit 1\"\n",
    )
    .unwrap();
    let out = run_gh(&home, &["pr", "list"], &[OWN]);
    assert_eq!(
        String::from_utf8(out.stdout).unwrap().trim(),
        "pr list | token=no-credential-from-githost host=none"
    );
    assert_eq!(
        String::from_utf8(out.stderr).unwrap(),
        "githost: you no longer have access\n"
    );
    // An agent's session isn't told githost-runner's words for its person.
    let out = run_gh(&home, &["pr", "list"], &[]);
    assert_eq!(out.stderr, b"");
    fs::remove_dir_all(home).unwrap();
}

/// An agent's session, and a person's terminal in an agent's machine, which shares the agent's folders.
#[test]
fn without_the_mark_a_saved_sign_in_is_never_used_and_signing_in_is_refused() {
    let home = home("agents");
    fs::write(home.join("saved"), "").unwrap();
    for env in [&[][..], &[("GITHOST_OWN_TERMINAL", "")]] {
        assert_eq!(
            gh(&home, &["pr", "list"], env),
            "pr list | token=ours host=githost.example"
        );
        // gh itself refuses to sign in to a host whose token it's given.
        assert_eq!(
            gh(&home, &["auth", "login"], env),
            "auth login | token=ours host=githost.example"
        );
    }
    // Nor when git has none to give, as while the agent is asleep. What gh means by itself doesn't change.
    fs::write(home.join("gitconfig"), "").unwrap();
    for args in [&["auth", "login"][..], &["pr", "list"]] {
        assert_eq!(
            gh(&home, args, &[]),
            format!(
                "{} | token=no-credential-from-githost host=none",
                args.join(" ")
            )
        );
    }
    // Nor in their own terminal: a sign-in they saved stays unused.
    assert_eq!(
        gh(&home, &["pr", "list"], &[OWN]),
        "pr list | token=no-credential-from-githost host=none"
    );
    fs::remove_dir_all(home).unwrap();
}
