//! The image's browsers.ts (browsers/browsers.test.ts, with Node's test runner): its door to
//! Playwright's server passes the browsers the image has and refuses the rest with what to do.
#![allow(clippy::disallowed_methods)]
// sys::command is for the programs githostd starts.

// The browsers are githost's container image's, which is Linux.
#![cfg(unix)]

use std::path::Path;
use std::process::Command;

#[test]
fn browsers_door() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("browsers");
    let out = Command::new("node")
        .arg("--test")
        .arg(dir.join("browsers.test.ts"))
        .output()
        .expect("node runs");
    assert!(
        out.status.success(),
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}
