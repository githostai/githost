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

fn gh(home: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    let out = Command::new(home.join("gh"))
        .args(args)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", home)
        .env("GIT_CONFIG_GLOBAL", home.join("gitconfig"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GITHOST_URL", "https://githost.example")
        .envs(env.iter().copied())
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_string()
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

#[test]
fn signing_in_and_out_is_left_to_gh() {
    let home = home("login");
    for act in ["login", "logout", "refresh", "switch", "setup-git"] {
        assert_eq!(
            gh(&home, &["auth", act], &[]),
            format!("auth {act} | token=none host=none")
        );
    }
    // Asking who it is isn't changing it.
    assert_eq!(
        gh(&home, &["auth", "status"], &[]),
        "auth status | token=ours host=githost.example"
    );
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn a_sign_in_saved_by_the_person_is_used() {
    let home = home("saved");
    fs::write(home.join("saved"), "").unwrap();
    assert_eq!(
        gh(&home, &["pr", "list"], &[]),
        "pr list | token=none host=githost.example"
    );
    // A GitHub token saved as a key still says the session means GitHub.
    assert_eq!(
        gh(&home, &["pr", "list"], &[("GH_TOKEN", "github")]),
        "pr list | token=none host=none"
    );
    fs::remove_dir_all(home).unwrap();
}
