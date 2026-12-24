//! An ended agent's save, of one clone, to a real githost, for trying what a test's stand-in can't show:
//! `SAVE_TOKEN=… cargo run -p githostd --example save -- <githost> <login> <folder> <clone in it> <branch>`. It pushes
//! what the clone hasn't pushed to `ended/<branch>`, and prints what came of it as JSON. The token is never printed.
use githostd::ended::{self, Ctx, Limits};
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let mut a = std::env::args().skip(1);
    let mut next = |what: &str| {
        a.next().unwrap_or_else(|| {
            panic!("{what} is needed: <githost> <login> <folder> <clone> <branch>")
        })
    };
    let (host, login) = (next("githost"), next("a login"));
    let (folder, clone) = (
        PathBuf::from(next("a folder")),
        PathBuf::from(next("a clone")),
    );
    let branch = format!("ended/{}", next("a branch"));
    let token = std::env::var("SAVE_TOKEN").expect("SAVE_TOKEN");
    // As githost-runner's own (runner.rs, `git_http`).
    let http: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(600)))
        .http_status_as_error(false)
        .build()
        .into();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock");
    let kept = ended::keep(
        &folder,
        &clone,
        &Ctx {
            host: &host,
            login: &login,
            name: &login,
            email: "save@example.invalid",
            token: Some(&token),
            branch: &branch,
            why: "Tried by hand.",
            now: i64::try_from(now.as_secs()).expect("a time"),
            limits: Limits::default(),
            until: Instant::now() + Duration::from_secs(300),
            bundle: true,
            into: None,
            agents_own: false,
            taken: &Default::default(),
            digests_until: None,
            apart: &[],
        },
        &http,
    );
    println!(
        "{}",
        serde_json::json!({ "result": kept.result, "ref": kept.ref_name, "because": kept.because, "notes": kept.notes })
    );
}
