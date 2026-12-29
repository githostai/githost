//! githostd: githost's local runner. One process on a person's machine that does what githost
//! can't do from a server: start and wake agent sessions on the person's own Claude login, give
//! each a credential that works only here, and clean up after them. Everything else (identity,
//! grants, goals, delivery, the record) stays in githost. It holds no program state, so losing it
//! loses nothing: on restart it reconciles with githost.
//!
//! What a person types is read whole first (`cli`), so asking about a command never does it.
//!
//! Commands:
//! - `githostd join <code> [--host <url>]`: put this computer on githost, for the account whose page made
//!   the code (join.rs). It asks first, reading the answer from its input. Writes `<home>/config.json` and
//!   `<home>/runner-token`.
//! - `githostd --version`: its name and version, as it sends them to githost with every request.
//! - `githostd trust`: mark the agents' folder trusted in the person's Claude Code state file
//!   (`.claude.json`), which `claude --bg` requires; says what it changed and keeps a copy.
//!   `join` does it too, unless given `--no-trust`.
//! - `githostd run`: take jobs and reconcile until it's stopped (SIGINT, SIGTERM or SIGHUP). It's the
//!   person running it, however they run it, that lets githost start agents here, as with
//!   `claude rc` (#164): it installs nothing and depends on no terminal. When it stops, the
//!   agents' sessions stop with it, asleep (`Runner::put_to_sleep`), and the next run carries them on.
//!   `join` goes straight on to it.
//! - `githostd container`: the same, as the main process of a container githost started for one
//!   agent. Configured by its environment; puts the agent's memory back first, saves it as it
//!   works, and exits when there's nothing to do (`config::Container`, `memory`).
//! - `githostd leave [--without-saving]`: take this computer off githost. Ends each agent's session
//!   as a stop does, saving its unpushed work to githost, then removes the computer with its own
//!   credential (`DELETE /api/runner`), then what githostd put here: the credential, its settings
//!   and Claude Code's trust of the agents' folder. The agents' folders stay. Work it can't save
//!   stops it first, with the computer still joined; `--without-saving` only stops the sessions,
//!   and goes on if githost can't be reached. While `githostd run` holds the same home, it waits a
//!   minute for that to stop, then refuses.
//! - `githostd status`: sessions, folders and disk, from the runner's own record.
//! - `githostd credential <get|store|erase> --socket <path>`: git's credential helper for the session
//!   whose nonce is in GITHOST_SESSION (the session's settings name both), or with none, a codespace's
//!   person.
//! - `githostd token --socket <path>`: the session's MCP `headersHelper`, the same way.
//!
//! `--home <dir>` (or `$GITHOSTD_HOME`, default `~/.githost-runner`, and `~/.githostd` in a container)
//! holds config.json, runner-token, state.json, records.jsonl, sessions/<id>/{settings,mcp}.json and, by
//! default, agents/<login>/.

use githostd::cli::{self, Asked, INTERNAL};
use githostd::util::Real;
use githostd::{api, config, helper, runner};
use githostd::{say, warn};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

static STOP: AtomicBool = AtomicBool::new(false);
/// The runner has stopped (`run` returned): what Windows' console handler waits for when the console
/// closes or the person signs out, as the process ends as soon as the handler returns.
#[cfg(windows)]
static DONE: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

/// The terminal closed: what githost-runner says on its way out goes nowhere, rather than failing
/// to write to a terminal that's gone (which would end it before the agents are asleep and githost
/// is told). Only async-signal-safe calls.
#[cfg(unix)]
extern "C" fn on_hangup(_: libc::c_int) {
    // SAFETY: open, dup2 and close are async-signal-safe.
    unsafe {
        let null = libc::open(c"/dev/null".as_ptr(), libc::O_WRONLY);
        if null >= 0 {
            libc::dup2(null, 1);
            libc::dup2(null, 2);
            libc::close(null);
        }
    }
    STOP.store(true, Ordering::Relaxed);
}

/// Stop as on SIGINT or SIGTERM: Ctrl-C, the terminal closing (SIGHUP), or whatever runs it ending it.
#[cfg(unix)]
fn on_stop() {
    // SAFETY: the handlers only store to an atomic, and on_hangup makes async-signal-safe calls.
    unsafe {
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGHUP, on_hangup as *const () as libc::sighandler_t);
    }
}

#[cfg(windows)]
fn on_stop() {
    use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
    use windows_sys::Win32::System::Console::{
        CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT,
    };
    unsafe extern "system" fn handler(event: u32) -> windows_sys::core::BOOL {
        STOP.store(true, Ordering::Relaxed);
        // Ctrl-C and Ctrl-Break: handled, and the runner stops in its own time. The console closing,
        // signing out and shutting down end the process as soon as this returns, whatever it returns,
        // after about 5 seconds (20 for a shutdown) at most: so it returns when the runner has
        // stopped, or just before the system would end it anyway.
        let within = match event {
            CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT => std::time::Duration::from_millis(4500),
            CTRL_SHUTDOWN_EVENT => std::time::Duration::from_secs(19),
            _ => return 1,
        };
        let until = std::time::Instant::now() + within;
        while !DONE.load(Ordering::Relaxed) && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        1
    }
    // SAFETY: a handler that only stores to an atomic, for the process's life.
    unsafe { SetConsoleCtrlHandler(Some(handler), 1) };
}

/// The image's browsers (browsers/browsers.ts, where the image has it at GITHOSTD_BROWSERS), started
/// and kept running for the container's life. They have none of githostd's environment but what they
/// need, so nothing of the runner's reaches a page. What they print (Playwright's and Chrome's
/// output, a page's errors and console) is from the pages agents open, so it goes to
/// `<home>/browsers.log`, bounded, and never to githostd's own stdout and stderr, which count as
/// published.
fn browsers(home: &std::path::Path) {
    /// The most browsers.log holds.
    const LOG_LIMIT: u64 = 8 << 20;
    let Some(script) = std::env::var_os("GITHOSTD_BROWSERS") else {
        return;
    };
    let keep: Vec<(String, String)> = [
        "PATH",
        "HOME",
        "USER",
        "LANG",
        "TMPDIR",
        "PLAYWRIGHT_BROWSERS_PATH",
    ]
    .iter()
    .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v)))
    .collect();
    let log_path = home.join("browsers.log");
    std::thread::spawn(move || {
        loop {
            let started = std::time::Instant::now();
            let log = githostd::util::Bounded::create(&log_path, LOG_LIMIT)
                .map(|b| std::sync::Arc::new(std::sync::Mutex::new(b)));
            let piped = |on: bool| {
                if on {
                    std::process::Stdio::piped()
                } else {
                    std::process::Stdio::null()
                }
            };
            let child = githostd::sys::command("node")
                .arg(&script)
                .env_clear()
                .envs(keep.iter().cloned())
                .stdin(std::process::Stdio::null())
                .stdout(piped(log.is_ok()))
                .stderr(piped(log.is_ok()))
                .spawn();
            let ended = child.and_then(|mut c| {
                if let Ok(log) = &log {
                    let outs: [Option<Box<dyn std::io::Read + Send>>; 2] = [
                        c.stdout
                            .take()
                            .map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
                        c.stderr
                            .take()
                            .map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
                    ];
                    for mut out in outs.into_iter().flatten() {
                        let log = log.clone();
                        std::thread::spawn(move || {
                            let mut buf = [0u8; 8192];
                            while let Ok(n) = out.read(&mut buf)
                                && n > 0
                            {
                                let mut l = log
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                let _ = std::io::Write::write_all(&mut *l, &buf[..n]);
                            }
                        });
                    }
                }
                c.wait()
            });
            eprintln!("githost-runner: the browsers ended ({ended:?}); starting them again");
            // One that ends at once (a broken image) is tried each minute, not in a loop.
            if started.elapsed() < std::time::Duration::from_secs(10) {
                std::thread::sleep(std::time::Duration::from_secs(60));
            } else {
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
        }
    });
}

fn die(m: impl std::fmt::Display) -> ! {
    // Said as a sentence, which ends with a period, however the message was put together.
    let m = m.to_string();
    let end = if m.trim_end().ends_with(['.', '?', '!']) {
        ""
    } else {
        "."
    };
    warn!("githost-runner: {}{end}", m.trim_end());
    std::process::exit(2)
}

/// `githostd leave [--without-saving]`: end the agents' sessions here, saving their unpushed work to
/// githost, take this computer off githost, then take off what githostd put on it. The agents'
/// folders stay. With unsaved work it stops before taking anything off, names the work and where it
/// is, and leaves the computer joined. `--without-saving` only stops the sessions, and goes on when
/// githost can't be reached, saying that githost still lists the computer.
/// How long `leave` waits for githost-runner to stop. Ctrl-C and then `leave` is how somebody goes, and stopping puts
/// the agents to sleep first, which takes a while.
const STOPS_WITHIN: std::time::Duration = std::time::Duration::from_secs(60);

/// The home's lock, once no githost-runner runs with it.
fn once_stopped(home: &std::path::Path) -> githostd::util::HomeLock {
    let began = std::time::Instant::now();
    let mut said = false;
    loop {
        match githostd::util::lock_home(home) {
            Ok(Some(l)) => return l,
            Ok(None) if began.elapsed() >= STOPS_WITHIN => die(format!(
                "githost-runner is still running with {}. Stop it (Ctrl-C where it runs), then run {} again",
                home.display(),
                config::command(home, "leave")
            )),
            Ok(None) => {}
            Err(e) => die(format!("{}: {e}", home.join("githostd.lock").display())),
        }
        if !said {
            warn!(
                "Waiting for githost-runner to stop. If you haven't stopped it, press Ctrl-C where it runs."
            );
            said = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

fn leave(home: &std::path::Path, without_saving: bool) {
    let cfg = joined(home);
    let token = config::runner_token(home, false).unwrap_or_else(|e| die(e));
    let lock = once_stopped(home);
    // Still on githost, so it goes on as it was.
    let stay = |lock: githostd::util::HomeLock| -> ! {
        drop(lock);
        std::process::exit(1)
    };
    let host = cfg.host().to_string();
    let root = cfg.root(home);
    // The default root is the runner's own folder, made by it; one set in config.json may be the person's.
    let ours = cfg.root.is_none();
    let computers = cfg.computers();

    let r = runner::Runner::new(home.to_path_buf(), cfg, &token, None);
    let left = r.leave(!without_saving);
    for (agent, v) in &left.ended {
        let saved: Vec<String> = v["kept"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|k| k["result"] == "kept")
            .map(|k| {
                // By its name on githost: an agent's own repository is its whole folder, which is just "." here.
                let repo = k["url"]
                    .as_str()
                    .and_then(|u| u.strip_prefix(&host))
                    .map(|p| p.trim_matches('/').trim_end_matches(".git"));
                format!(
                    "{}, on the branch {}",
                    repo.or(k["repo"].as_str()).unwrap_or("."),
                    k["ref"]
                        .as_str()
                        .map_or("it ended with", |r| r.trim_start_matches("refs/heads/"))
                )
            })
            .collect();
        match (without_saving, saved.is_empty()) {
            (true, _) => say!("stopped {agent}'s session"),
            (false, true) => {
                say!("ended {agent}'s session: its repositories had nothing left to push")
            }
            (false, false) => say!(
                "ended {agent}'s session, and saved its unpushed work: {}",
                saved.join("; ")
            ),
        }
    }
    if !without_saving && !left.unsaved.is_empty() {
        warn!("\nNot leaving: some of the agents' work isn't saved to githost.");
        for u in &left.unsaved {
            warn!("  - {u}");
        }
        warn!(
            "\nThis computer is still on githost, and nothing of githost-runner's was taken off it. Push \
             that work to githost from each folder above, then run {} again. Or run \
             {} to leave it where it is and go anyway.",
            config::command(home, "leave"),
            config::command(home, "leave --without-saving")
        );
        stay(lock);
    }
    if let Err(e) = &left.told {
        warn!(
            "githost-runner: githost didn't hear that these sessions ended ({e}); taking the computer \
             off ends them there too"
        );
    }

    let off = api::Client::new(&host, &token).leave();
    match &off {
        Ok(true) => say!("took this computer off {host}"),
        Ok(false) => {
            say!("this computer was already off {host}")
        }
        Err(e) if !without_saving => {
            let leave = config::command(home, "leave");
            let without = config::command(home, "leave --without-saving");
            warn!(
                "\nNot leaving: couldn't take this computer off githost ({e}).\nIts sessions are \
                 ended, and nothing of githost-runner's was taken off it. Run {leave} again once \
                 {host} can be reached. Or run {without}, which leaves \
                 without telling githost, then remove the computer at {computers}."
            );
            stay(lock);
        }
        Err(e) => warn!("githost-runner: couldn't take this computer off githost ({e})"),
    }

    // What githostd put on the computer, but the agents' folders.
    let state = githostd::trust::state_file();
    match githostd::trust::forget_for_good(
        &state,
        &root,
        ours,
        std::time::Duration::from_secs(5),
        std::time::Duration::from_secs(30),
    ) {
        Ok(githostd::trust::Forgotten::Gone) if ours => say!(
            "Claude Code no longer trusts {} or keeps anything about the folders in it (in {})",
            root.display(),
            state.display()
        ),
        Ok(githostd::trust::Forgotten::Gone) => say!(
            "Claude Code no longer trusts {} or the folders in it (in {})",
            root.display(),
            state.display()
        ),
        Ok(githostd::trust::Forgotten::PutBack) => warn!(
            "githost-runner: Claude Code still trusts {}: another Claude Code open here keeps putting that \
             back. To take it out, close every Claude Code, then delete the folder's entry, and any for \
             folders in it, from `projects` in {}",
            root.display(),
            state.display()
        ),
        Ok(githostd::trust::Forgotten::Nothing) => {}
        Err(e) => warn!(
            "githost-runner: couldn't take {} out of Claude Code's settings: {e}",
            root.display()
        ),
    }
    let _ = std::fs::remove_file(githostd::trust::old_copy(&state));
    // All it kept here but the agents' folders and its log: its settings and credential, what helpers
    // found it by, its copy of the plugin, its scratch space and its lock.
    for f in [
        "runner-token",
        "config.json",
        "state.json",
        "helper-addr",
        "helper-tcp",
        "githostd.lock",
    ] {
        let _ = std::fs::remove_file(home.join(f));
    }
    for d in ["sessions", "plugin"] {
        let _ = std::fs::remove_dir_all(home.join(d));
    }
    // A deep home's socket is elsewhere, in a folder that goes with the last of them.
    let socket = config::short_socket(home);
    if std::fs::remove_file(&socket).is_ok()
        && let Some(d) = socket.parent()
    {
        let _ = std::fs::remove_dir(d);
    }
    // Every computer's sessions here have their temporary folders in one place, so the last to leave
    // takes it.
    if config::beside(home).is_empty() {
        let _ = std::fs::remove_dir_all(config::everyones(home).join("tmp"));
    }
    say!(
        "removed this computer's githost credential and settings from {}",
        home.display()
    );

    if off.is_err() {
        say!(
            "\ngithost still lists this computer, and its credential works until it's removed \
             there: remove it at {computers}."
        );
    }
    // Where, never a command: the agents' folder is the person's to set, and may be one of their own.
    if !left.only_here.is_empty() {
        say!("\nNot saved to githost, so only this computer has:");
        for l in &left.only_here {
            say!("  - {l}");
        }
    }
    // No agent ever worked here: `remove_dir` takes only an empty folder, and one the person set stays.
    let none = if ours {
        !root.exists() || std::fs::remove_dir(&root).is_ok()
    } else {
        std::fs::read_dir(&root).is_ok_and(|mut d| d.next().is_none())
    };
    if none {
        say!(
            "\nNo agent left anything here. githost-runner's log is still in {}, for you to delete.",
            home.display()
        );
        say_how_to_delete(home);
        return;
    }
    say!(
        "\nThe agents' folders are still in {}, and githost-runner's log in {}. {} Delete them once you've \
         kept what you want.",
        root.display(),
        home.display(),
        if without_saving {
            "Nothing was saved to githost, so work the agents hadn't pushed is only there."
        } else {
            "They may hold more that isn't on githost, such as files that git ignores."
        }
    );
    say!(
        "\nClaude Code keeps its conversations with the agents where it keeps yours, in {}. Theirs are in the folders \
         there named after the agents' folders.",
        githostd::trust::shown(&runner::claude_dir().join("projects"))
    );
    say_how_to_delete(home);
}

/// The last a person hears as they take githost off this computer: the program is still on it, and what deletes that
/// (githost#267). Nothing where another computer here is still joined, as a project's is, since that one needs it.
fn say_how_to_delete(left: &std::path::Path) {
    let person = githostd::util::person_home();
    if config::joined_too(left, &person) {
        return;
    }
    let program = githostd::claude_code::this_program();
    if let Some(how) = githostd::uninstall::how(&program, &person) {
        say!("\ngithost-runner itself is still installed. {how}");
    }
}

/// What githost-runner says as it starts. The first line is the same on every computer, a codespace too.
/// Under it, which computer this is on githost, for which account, and for which folder, so whoever has
/// several knows which one runs; how many agents it takes, and where to change that; and, run in a folder
/// of no computer of its own while there are some, how to give it one.
fn running_as(home: &std::path::Path, cfg: &config::Config) -> String {
    let site = cfg
        .host()
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let account = cfg.account.as_deref().unwrap_or("its account");
    let computer = cfg
        .name
        .as_deref()
        .map(|n| format!(", and this computer is {n}"))
        .unwrap_or_default();
    let whose = if cfg.organization {
        format!("They're {account}'s, on {site}")
    } else {
        format!("You're {account} on {site}")
    };
    // Someone with one account never sees a project.
    let projects = std::fs::read_dir(home.join("projects")).is_ok_and(|mut d| d.next().is_some());
    let for_where = match &cfg.project {
        Some(p) => format!(" It's for {}.", githostd::trust::shown(p)),
        None if projects => " It's for anywhere without a computer of its own.".to_string(),
        None => String::new(),
    };
    let mut said = format!(
        "{}\n{whose}{computer}.{for_where}\nUp to {} at once (`capacity` in {}).",
        githostd::sign_in::STANDS_BY,
        cfg.capacity,
        githostd::trust::shown(&home.join("config.json"))
    );
    let person = githostd::util::person_home();
    let at_home = githostd::util::here() == person.real().unwrap_or(person);
    if cfg.project.is_none() && projects && !at_home {
        said += "\nThis folder has no computer of its own. `githost-runner join <code>` here makes \
                 one, for the account the code is from.";
    }
    said
}

/// This computer's settings, if it has joined: said plainly if it hasn't.
fn joined(home: &std::path::Path) -> config::Config {
    if let Some(gone) = config::settings_gone(home) {
        die(gone);
    }
    if !home.join("config.json").exists() {
        die(format!(
            "this computer hasn't joined a githost yet ({} has no settings). {HOW_TO_JOIN}",
            githostd::trust::shown(home)
        ));
    }
    config::Config::load(home).unwrap_or_else(|e| die(e))
}

const HOW_TO_JOIN: &str = "Choose Add a computer at https://githost.ai/settings/runners, or in an \
                           organization's settings. The page gives you the command to run here: \
                           `githost-runner join <code>`";

/// What's left before an agent can work here, said once, however many things it is.
fn say_whats_left(left: &[String]) {
    match left {
        [] => {}
        [one] => say!("\nOne thing left before an agent can work here: {one}."),
        more => {
            say!("\nBefore an agent can work here:");
            for l in more {
                say!("- {l}.");
            }
        }
    }
}

/// Begins as the computer's page does. It isn't sure: `claude auth status` can be wrong, such as on a Mac
/// reached over SSH.
const NO_SIGN_IN_FOUND: &str = "Couldn't find a Claude Code sign-in on this computer. If agents don't work \
                                here, run `claude auth login`. A key set only in your shell doesn't count, \
                                since agents don't get it.";

fn signed_out(cfg: &config::Config) -> bool {
    githostd::claude_code::signed_out(&cfg.claude, &runner::env_kept(&cfg.pass_env))
}

/// Nobody is signed in to Claude Code: its own sign-in, opened here at the person's terminal, while githost
/// hears that this computer waits for it. Skipped (Ctrl-C), not finished, or with no terminal to open it at,
/// it says it found none and goes on all the same: they may sign in while it runs.
fn sign_in(r: &std::sync::Arc<runner::Runner>, cfg: &config::Config) {
    use std::io::IsTerminal;
    if !signed_out(cfg) {
        return;
    }
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        say!("{NO_SIGN_IN_FOUND}\n");
        return;
    }
    let cfg = cfg.clone();
    r.signs_in(move |r| {
        let over = || r.ending() || STOP.load(Ordering::Relaxed);
        if let Err(e) = githostd::sign_in::open(&cfg.claude, over, || r.signed_in()) {
            warn!("githost-runner: running {}: {e}", cfg.claude);
        }
        if !over() && signed_out(&cfg) {
            say!("{NO_SIGN_IN_FOUND}\n");
        }
    });
}

/// `githostd run`, and `githostd container` in the container githost started for one agent.
fn run(home: PathBuf, in_container: bool) {
    // Before the lock, which makes the folder.
    let joined = (!in_container).then(|| joined(&home));
    // One githostd per home: `leave` takes the same lock, so it never works beside this.
    let _lock = match githostd::util::lock_home(&home) {
        Ok(Some(l)) => l,
        Ok(None) => die(format!(
            "another githost-runner is already running with {}",
            home.display()
        )),
        Err(e) => die(format!("{}: {e}", home.join("githostd.lock").display())),
    };
    let token = config::runner_token(&home, in_container).unwrap_or_else(|e| die(e));
    let said_as = joined.clone();
    let (cfg, memory) = if let Some(mut cfg) = joined {
        if let Some(w) = githostd::agents_settings::moved(&home) {
            warn!("githost-runner: {w}");
        }
        if let Some(dir) = &cfg.plugin_dir {
            // Someone who set it before githostd carried a plugin would go on with an old one.
            warn!(
                "githost-runner: using githost's plugin in {}, which config.json names, not the one githost-runner carries",
                dir.display()
            );
        } else {
            let dir = githostd::plugin::put(&home)
                .unwrap_or_else(|e| die(format!("writing githost's plugin: {e}")));
            cfg.plugin_dir = Some(dir);
        }
        (cfg, None)
    } else {
        let cfg =
            config::Config::in_container(|k| std::env::var(k).ok()).unwrap_or_else(|e| die(e));
        let memory = if cfg.codespace() {
            runner::wake_codespace(&home, &cfg, &token)
        } else {
            runner::remember(&home, &cfg, &token)
        }
        .unwrap_or_else(|e| die(e));
        browsers(&home);
        (cfg, Some(memory))
    };
    let r = runner::Runner::new(home.clone(), cfg, &token, memory);
    if let Some(w) = r.agents_open() {
        warn!("githost-runner: {w}.");
    }
    r.restore_behind();
    on_stop();
    if let Some(cfg) = &said_as {
        sign_in(&r, cfg);
    }
    // Said once githost has heard this computer, so the page says the same as soon as it's said here.
    if let Some(cfg) = &said_as {
        let said = std::sync::Arc::new(AtomicBool::new(false));
        let (lines, s) = (running_as(&home, cfg), said.clone());
        r.when_heard(move || {
            s.store(true, Ordering::SeqCst);
            say!("{lines}");
        });
        let site = cfg.host().trim_start_matches("https://").to_string();
        let r = r.clone();
        std::thread::spawn(move || {
            // Neither is a slow connection, and what it waits for has been said.
            let waits = || r.signing_in() || r.wants_claude();
            loop {
                while waits() {
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
                std::thread::sleep(std::time::Duration::from_secs(15));
                if !waits() {
                    break;
                }
            }
            if !said.load(Ordering::SeqCst) && !STOP.load(Ordering::Relaxed) {
                say!("Still connecting to {site}. Your agents can work here once it says so.");
            }
        });
    }
    let r2 = r.clone();
    std::thread::spawn(move || {
        while !STOP.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        if !in_container {
            say!("Stopping githost-runner, and the agents at work here with it…");
        }
        r2.stop_by_signal();
    });
    let ran = r.run();
    #[cfg(windows)]
    DONE.store(true, Ordering::Relaxed);
    ran.unwrap_or_else(|e| die(e));
    if let Some(exe) = r.switch_to() {
        drop(_lock);
        // This process stays on Windows, waiting for the new version: it lets go of the helpers' port,
        // which sessions go on asking at, for the new one to bind.
        #[cfg(windows)]
        githostd::helper::close();
        switch(&exe, r.installed(), &home);
    }
    // Taken off githost, it has said how to add this computer again: running it wouldn't.
    if !in_container && !r.was_removed() {
        said_stopped(&home);
    }
}

/// Run the version now installed at `exe` in this one's place, with the `home` this one ran with, as the same
/// process: whatever runs it (a terminal, tmux, a service of the person's own) goes on with that one,
/// and it adopts the sessions this one left running. If it can't be run, this ends as having failed,
/// saying why.
///
/// Windows can't run another program as the same process, so there this one starts it, with the same
/// console, and waits for it, ending as it ends. Whatever runs it sees one program running throughout.
/// A stop reaches both (the console's Ctrl-C goes to every process on it).
///
/// Never with this one's own arguments: a `join` is over by then, and from the same folder another home may be found
/// than when this one began (githost/githost#1202).
fn switch(exe: &std::path::Path, to: Option<String>, home: &std::path::Path) -> ! {
    say!(
        "{} Upgraded from {} to {}, and going on.",
        githostd::util::clock(),
        githostd::util::version(),
        to.as_deref().unwrap_or("the version installed now"),
    );
    let mut c = githostd::sys::command(exe);
    c.arg("--home").arg(home);
    // The terminal's, not this one's longer one: the next version tells the person what to type there too.
    c.env("PATH", githostd::claude_code::terminals_path());
    #[cfg(unix)]
    let e = {
        use std::os::unix::process::CommandExt;
        c.exec()
    };
    #[cfg(windows)]
    let e = match c.status() {
        Ok(s) => std::process::exit(s.code().unwrap_or(1)),
        Err(e) => e,
    };
    die(format!("running {}: {e}", exe.display()))
}

/// The commands a session's settings or the container's image name (`cli::INTERNAL`). An argument they
/// don't know is passed over: whoever wrote it may be of another version.
fn internal(cmd: &str, mut args: Vec<String>) {
    // Before any option is read: they're the dev container CLI's, and those of whatever it's asked to run.
    #[cfg(unix)]
    if cmd == "devcontainer" {
        std::process::exit(githostd::devcontainer_up::run(args.get(1..).unwrap_or(&[])));
    }
    let mut opt = |name: &str| -> Option<String> {
        let i = args.iter().position(|a| a == name)?;
        let v = args.get(i + 1).cloned();
        args.drain(i..(i + 2).min(args.len()));
        v
    };
    let home = opt("--home").map(PathBuf::from);
    let socket = opt("--socket");
    let word = opt("--word").map(PathBuf::from);
    let apart = opt("--apart").map(PathBuf::from);
    let nonce = std::env::var("GITHOST_SESSION").ok();
    #[cfg(unix)]
    let shell = opt("--shell");
    match cmd {
        "credential" => {
            // With no session, it asks as none: in a codespace, its person's.
            let Some(s) = socket else {
                die("credential needs --socket")
            };
            let n = nonce.unwrap_or_default();
            std::process::exit(helper::credential(
                args.get(1).map(String::as_str).unwrap_or("get"),
                &s,
                &n,
            ));
        }
        "lfs-clean" => std::process::exit(githostd::lfs::clean(
            args.get(1).map_or("a file", String::as_str),
            std::io::stdin().lock(),
            std::io::stdout().lock(),
        )),
        "token" => {
            let (Some(s), Some(n)) = (socket, nonce) else {
                die("token needs --socket and GITHOST_SESSION")
            };
            std::process::exit(helper::token(&s, &n));
        }
        // Docker on a machine of githost's, as root, until it ends (docker.sh). Its user is 1000 in
        // every image (Dockerfile).
        #[cfg(unix)]
        "docker" => {
            if let Err(e) = githost_job_runner::dockerd::serve(1000) {
                die(format!("docker: {e}"))
            }
        }
        "alive" => {
            let Some(s) = socket else {
                die("alive needs --socket")
            };
            if !githostd::helper::answers(&s, std::time::Duration::from_secs(10)) {
                // What the agent reads, and tells its person: no prefix to say who's speaking.
                warn!(
                    "githost-runner has stopped on this computer, so this session can't do anything until \
                     someone runs `githost-runner` there again. End your turn here."
                );
                std::process::exit(2);
            }
            if apart.is_none() && word.is_none() {
                return;
            }
            let asked = serde_json::from_reader(std::io::stdin().lock());
            if let Some(f) = apart
                && let Some(why) = githostd::apart::refused(&f, asked.as_ref().ok())
            {
                warn!("{why}");
                std::process::exit(2);
            }
            if let (Some(w), Ok(asked)) = (word, asked)
                && let Some(said) = [&w, &w.with_file_name(runner::CLONE_WORD)]
                    .into_iter()
                    .find_map(|w| helper::left_word(w, &asked))
            {
                println!("{said}");
            }
        }
        #[cfg(unix)]
        "held" => githostd::standing_by::say_held(&config::codespaces_home()),
        #[cfg(unix)]
        "ssh-shell" => {
            if githostd::ssh_shell::show().is_err() {
                std::process::exit(1);
            }
        }
        #[cfg(unix)]
        "before-command" => {
            githostd::first_shell::before_command(&config::codespaces_home(), &runner::workspaces())
        }
        #[cfg(unix)]
        "first-shell" => {
            let (Some(home), Some(shell)) = (home, shell) else {
                die("first-shell needs --home and --shell")
            };
            let at_once = args.iter().any(|a| a == "--at-once");
            die(
                githostd::first_shell::run(&home, &runner::workspaces(), at_once, &shell)
                    .to_string(),
            )
        }
        _ => run(whole(config::home(home, true)), true),
    }
}

fn whole(home: PathBuf) -> PathBuf {
    std::path::absolute(&home).unwrap_or(home)
}

fn join(
    home: &std::path::Path,
    here: &std::path::Path,
    code: Option<String>,
    host: Option<String>,
    trust: bool,
) {
    let Some(code) = code else {
        die(format!("join needs a code from githost. {HOW_TO_JOIN}"))
    };
    // A codespace is on githost from the start, as its person's, with its githost-runner at this home.
    #[cfg(unix)]
    if githostd::standing_by::answers(&config::codespaces_home()) {
        say!("This codespace is already on githost, for you. Run githost-runner.");
        return;
    }
    let host = host.unwrap_or_else(|| "https://githost.ai".into());
    // Claude Code missing, too old or refusing to start doesn't stop the join: it's said before the question, and again by the
    // githost-runner that goes on running, or at the end where none does.
    let env: Vec<_> = std::env::vars().collect();
    let claude = config::Config::load(home).unwrap_or_default().claude;
    // One left from before, which `leave` keeps. Unreadable, it's said once githost-runner runs.
    let agents = githostd::agents_settings::read(home).ok().flatten();
    let ready = githostd::claude_code::claude_ready(&claude, &env).and_then(|()| {
        githostd::claude_code::wont_start(&claude, &env, agents.as_ref()).map_or(Ok(()), Err)
    });
    let git = githostd::clones::git_ready();
    let wanting: Vec<_> = [ready.as_ref().err(), git.as_ref().err()]
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let wanting = (!wanting.is_empty()).then(|| wanting.join("\n"));
    // A project's own home is for the folder it was joined in, which may be above this one
    // (config::joins_for).
    let project = config::person_of(home).map(|_| {
        config::Config::load(home)
            .ok()
            .and_then(|c| c.project)
            .unwrap_or_else(|| here.to_path_buf())
    });
    // The person's own, which has joined, or this would be theirs.
    let theirs = config::person_of(home).and_then(|own| config::Config::load(own).ok());
    let project = project.as_ref().map(|folder| githostd::join::Project {
        folder,
        theirs: theirs.as_ref(),
    });
    let joined = githostd::join::join(
        home,
        &host,
        &code,
        trust,
        project.as_ref(),
        wanting.as_deref(),
    )
    .unwrap_or_else(|e| die(e));
    let Some(cfg) = joined else {
        return;
    };
    let mut left = Vec::new();
    if !trust {
        left.push(format!(
            "run {}, or `claude` once in {} and accept its trust prompt (you joined with --no-trust)",
            config::command(home, "trust"),
            cfg.root(home).display()
        ));
    } else if let Err(e) = githostd::trust::trust_root(&cfg.root(home)) {
        left.push(format!(
            "Claude Code has to trust the agents' folder, which didn't work ({e}): run {} once that's put right",
            config::command(home, "trust")
        ));
    }
    let checked = ready.is_ok();
    left.extend(ready.err().into_iter().chain(git.err()).filter(|_| !trust));
    say_whats_left(&left);
    // Going on running, below, opens Claude's sign-in itself.
    if checked && !trust && signed_out(&cfg) {
        say!("\n{NO_SIGN_IN_FOUND}");
    }
    if trust {
        println!();
        run(home.to_path_buf(), false);
    } else {
        say!("Then run it: githost-runner");
    }
}

/// The home to go on with, where a version up to 0.9.13 has just handed over to this one with the `join` it was
/// started with itself (githost/githost#1202). It's the one a plain run finds here, or else the person's own, which
/// that one may have run with before the folder had one. Never one that's still running.
fn left_to_run(home: Option<PathBuf>, here: &std::path::Path) -> Option<PathBuf> {
    let found = whole(config::chosen(home, here, false));
    let own = config::person_of(&found).map(std::path::Path::to_path_buf);
    std::iter::once(found).chain(own).find(|h| {
        githostd::util::handed_over(h) && matches!(githostd::util::lock_home(h), Ok(Some(_)))
    })
}

fn status(home: &std::path::Path) {
    let cfg = joined(home);
    let st = runner::State::saved(home);
    let root = cfg.root(home);
    let account = cfg.account.as_deref().unwrap_or("its account");
    let name = cfg
        .name
        .as_deref()
        .map(|n| format!("{n}, "))
        .unwrap_or_default();
    match &cfg.project {
        Some(p) => say!(
            "{name}for {account}, for {} · its settings in {}",
            githostd::trust::shown(p),
            githostd::trust::shown(home)
        ),
        None => say!(
            "{name}for {account} · its settings in {}",
            githostd::trust::shown(home)
        ),
    }
    say!(
        "githost {} · capacity {} · {} free under {}",
        cfg.host(),
        cfg.capacity,
        githostd::disk::gib(githostd::disk::free(&root)),
        root.display()
    );
    for s in st.sessions.values() {
        say!(
            "  {:<24} {:<8} session {} · {} · {}",
            s.agent.login,
            s.state,
            s.session,
            s.workdir.display(),
            githostd::disk::gib(githostd::disk::size(&s.workdir))
        );
    }
    for (login, f) in &st.ended {
        say!(
            "  {:<24} ended    {} · {} · work {}",
            login,
            f.workdir.display(),
            githostd::disk::gib(githostd::disk::size(&f.workdir)),
            if f.kept { "kept" } else { "NOT all kept" }
        );
    }
}

/// What a person who stopped it is told: that its agents stopped with it, or which didn't.
fn said_stopped(home: &std::path::Path) {
    match runner::State::saved(home).still_running(home) {
        Some(said) => say!("\n{said}"),
        None => say!(
            "githost-runner stopped. Agents can't work on this computer until you run \
             {} again; those that were at work here carry on then.",
            config::command(home, "")
        ),
    }
}

fn main() {
    // Before anything else, and before any thread: no child of githostd may inherit the door's key.
    githostd::machine_door::take_key();
    githostd::secrets::take();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(cmd) = args
        .first()
        .filter(|a| INTERNAL.contains(&a.as_str()))
        .cloned()
    {
        if args.len() == 2 && (args[1] == "--help" || args[1] == "-h") {
            say!(
                "githost-runner {cmd}: githost-runner runs this itself. `githost-runner --help` has yours"
            );
            return;
        }
        return internal(&cmd, args);
    }
    #[cfg(unix)]
    let codespace = githostd::standing_by::here(&config::codespaces_home());
    #[cfg(not(unix))]
    let codespace = false;
    let typed = cli::read(&args, codespace).unwrap_or_else(|e| die(e));
    if !codespace {
        githostd::claude_code::look_where_its_installed();
    }
    // A person's terminal: what githost-runner does goes to records.jsonl, not among their lines.
    githostd::util::echo_records(false);
    let here = githostd::util::here();
    let joining = matches!(typed.asked, Asked::Join { .. });
    if joining && let Some(home) = left_to_run(typed.home.clone(), &here) {
        return run(home, false);
    }
    let home = whole(config::chosen(typed.home, &here, joining));
    match typed.asked {
        Asked::Help(text) => say!("{text}"),
        Asked::Version => say!("{}", githostd::util::USER_AGENT.replace('/', " ")),
        Asked::Join { code, host, trust } => join(&home, &here, code, host, trust),
        Asked::Run => {
            // In a codespace one is running already: this one stands by in front of it.
            #[cfg(unix)]
            if let Some(stood) = githostd::standing_by::front(
                &config::codespaces_home(),
                &config::Config::default().claude,
            ) {
                return stood.unwrap_or_else(|e| die(e));
            }
            run(home, false)
        }
        Asked::RetrySetup => {
            #[cfg(unix)]
            if let Some(ran) = githostd::standing_by::retry_setup(&config::codespaces_home()) {
                return ran.unwrap_or_else(|e| die(e));
            }
            // On a computer, whoever types this wants to set the computer up.
            let cfg = joined(&home);
            say!(
                "This computer is already set up{}. Run {}.",
                cfg.account
                    .map(|a| format!(", for {a}"))
                    .unwrap_or_default(),
                config::command(&home, "")
            );
        }
        Asked::Status => status(&home),
        Asked::Leave { saving } => leave(&home, !saving),
        Asked::Trust => {
            let cfg = config::Config::load(&home).unwrap_or_default();
            githostd::trust::trust_root(&cfg.root(&home)).unwrap_or_else(|e| die(e));
        }
    }
}
