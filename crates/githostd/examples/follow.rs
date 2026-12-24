//! follow <folder> <Claude Code's file of the session> <the plugin's GITHOST_NOW file>: says what a page following the
//! agent would be told (follow.rs), a line each as `{"after_ms", "message"}`, until it's stopped. For recording
//! a real session on a computer, with no githost and no container. A file that isn't there yet is waited for.
use githostd::machine_door::Following;
use std::io::Write;
use std::path::PathBuf;

fn main() {
    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(folder), Some(record), Some(now)) = (args.next(), args.next(), args.next()) else {
        eprintln!("follow <folder> <session file> <now file>");
        std::process::exit(2);
    };
    let began = std::time::Instant::now();
    githostd::follow::run(
        &std::sync::atomic::AtomicBool::new(false),
        || {
            Ok(Following {
                folder: folder.clone(),
                record: record.exists().then(|| record.clone()),
                now: now.clone(),
                asking: None,
                session: String::new(),
                away: None,
            })
        },
        |_, _| false,
        |message| {
            let line = serde_json::json!({
                "after_ms": began.elapsed().as_millis() as u64,
                "message": message,
            });
            writeln!(std::io::stdout(), "{line}").is_ok()
        },
    );
}
