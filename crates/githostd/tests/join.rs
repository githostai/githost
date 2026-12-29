//! `githost-runner join <code>` as a person has it: at a terminal (a pseudo-terminal here), with githost
//! made up. What matters most is when it doesn't join.
#![allow(clippy::disallowed_methods)]
// sys::command is for the programs githostd starts.

// On Windows, only what needs no terminal and no stand-in for Claude Code (shell scripts here):
// tests/claude.rs runs it there with the real one.
#![cfg_attr(windows, allow(dead_code, unused_imports))]

use serde_json::{Value, json};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::fd::{FromRawFd, OwnedFd};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TOKEN: &str = "ghn_made-up-for-these-tests"; // secrets-ok

/// A code of another account's.
const CLIENTS: &str = "HARB0RHARB0R";

/// What the page's person does, once this computer's has said yes.
#[derive(Clone, Copy, PartialEq)]
enum Page {
    Adds,
    Refuses,
}

/// A githost that knows one code, and every call made to it.
struct Githost {
    url: String,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Githost {
    fn start(page: Page) -> Githost {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        std::thread::spawn(move || {
            let mut asked = 0;
            for mut rq in server.incoming_requests() {
                let mut body = String::new();
                rq.as_reader().read_to_string(&mut body).unwrap();
                let body: Value = serde_json::from_str(&body).unwrap_or_default();
                let path = rq.url().to_string();
                seen.lock().unwrap().push((path.clone(), body.clone()));
                let (status, answer) = match path.as_str() {
                    "/api/runner/join"
                        if body["code"] == "7QK2M4XD9TWH" || body["code"] == CLIENTS =>
                    {
                        (
                            200,
                            json!({ "join": "j1", "account": if body["code"] == CLIENTS { "harbor-co" } else { "ada\u{1b}[2K" }, "account_type": "Organization",
                                "words": ["amber", "otter", "field"], "expires_in": 60 }),
                        )
                    }
                    "/api/runner/join/answer" => (204, Value::Null),
                    // A report taken is githost having heard this computer: only then does it stand by.
                    "/api/runner/report" => (200, json!({})),
                    "/api/runner/join/collect" => {
                        asked += 1;
                        match (asked, page) {
                            (1, _) => (200, json!({ "state": "waiting" })),
                            (_, Page::Refuses) => (200, json!({ "state": "refused" })),
                            _ => (
                                200,
                                json!({ "state": "joined", "id": "r1", "token": TOKEN }),
                            ),
                        }
                    }
                    _ => (404, json!({ "message": "Not Found" })),
                };
                let _ = rq.respond(
                    tiny_http::Response::from_string(answer.to_string()).with_status_code(status),
                );
            }
        });
        Githost { url, calls }
    }

    fn calls(&self, path: &str) -> Vec<Value> {
        let calls = self.calls.lock().unwrap();
        calls
            .iter()
            .filter(|c| c.0 == path)
            .map(|c| c.1.clone())
            .collect()
    }
}

/// A computer that can run agents: Claude Code is a stand-in.
struct Computer(PathBuf);

impl Computer {
    fn new(name: &str) -> Computer {
        let d = std::env::temp_dir().join(format!("join-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("bin")).unwrap();
        std::fs::create_dir_all(d.join("claude")).unwrap();
        std::fs::write(d.join("claude/.claude.json"), r#"{"numStartups": 1}"#).unwrap();
        for (name, says) in [
            ("claude", "echo '2.9999.0 (Claude Code)'"),
            // The question about running in the background is the trial's (tests/runner/service.ts).
            ("systemctl", "exit 1"),
            ("launchctl", "exit 1"),
        ] {
            let f = d.join("bin").join(name);
            std::fs::write(&f, format!("#!/bin/sh\n{says}\n")).unwrap();
            #[cfg(unix)]
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Computer(d)
    }

    fn home(&self) -> PathBuf {
        self.0.join(".githost-runner")
    }

    fn join(&self, host: &str, code: &str) -> Command {
        let program = std::env::var_os("GITHOSTD")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_githost-runner").into());
        let path = std::env::var("PATH").unwrap_or_default();
        let mut c = Command::new(program);
        c.args(["join", code, "--host", host])
            // The person's home folder, where join is for their own computer.
            .current_dir(&self.0)
            .env("HOME", &self.0)
            .env("USERPROFILE", &self.0)
            .env(
                "PATH",
                std::env::join_paths(
                    std::iter::once(self.0.join("bin")).chain(std::env::split_paths(&path)),
                )
                .unwrap(),
            )
            // The sandbox check looks only at these stand-ins, never at the machine's own bubblewrap.
            .env("GITHOSTD_BWRAP_PATH", self.0.join("bin"))
            .env("CLAUDE_CONFIG_DIR", self.0.join("claude"))
            .env_remove("GITHOSTD_HOME")
            .env_remove("CLAUDECODE");
        c
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Whether a pseudo-terminal can be opened: an agent's sandbox on a Mac refuses. Elsewhere it's an error.
#[cfg(unix)]
fn no_terminals_here() -> bool {
    let mut fds = (0, 0);
    let none = std::ptr::null_mut();
    if unsafe {
        libc::openpty(
            &mut fds.0,
            &mut fds.1,
            none,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        unsafe { (libc::close(fds.0), libc::close(fds.1)) };
        return false;
    }
    let why = std::io::Error::last_os_error();
    assert!(
        std::env::var_os("CI").is_none() && cfg!(target_os = "macos"),
        "no pseudo-terminal: {why}"
    );
    eprintln!("NOT TRIED: no pseudo-terminal here ({why}). GitHub's machines try it.");
    true
}

/// Run it at a terminal, typing `answer` at the first question and Enter at any after it, and pressing
/// Ctrl-C once githost-runner says it's running (a join goes on running): whether it succeeded, and all
/// it showed.
#[cfg(unix)]
fn at_a_terminal(mut c: Command, answer: &str) -> (bool, String) {
    let (mut ours, mut theirs) = (0, 0);
    let made = unsafe {
        libc::openpty(
            &mut ours,
            &mut theirs,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    assert_eq!(made, 0);
    let (ours, theirs) = unsafe { (OwnedFd::from_raw_fd(ours), OwnedFd::from_raw_fd(theirs)) };
    let mut child = c
        .stdin(Stdio::from(theirs.try_clone().unwrap()))
        .stdout(Stdio::from(theirs.try_clone().unwrap()))
        .stderr(Stdio::from(theirs))
        .spawn()
        .unwrap();
    drop(c); // and with it, this side's hold on their end
    let shown = Arc::new(Mutex::new(Vec::new()));
    let (mut from, into) = (
        std::fs::File::from(ours.try_clone().unwrap()),
        shown.clone(),
    );
    let reads = std::thread::spawn(move || {
        let mut b = [0u8; 1024];
        while let Ok(n) = from.read(&mut b)
            && n > 0
        {
            into.lock().unwrap().extend_from_slice(&b[..n]);
        }
    });
    let mut keys = std::fs::File::from(ours);
    let mut answered = 0;
    let mut stopped = false;
    let until = Instant::now() + Duration::from_secs(120);
    let ok = loop {
        if let Some(s) = child.try_wait().unwrap() {
            break s.success();
        }
        assert!(Instant::now() < until, "it never ended");
        let so_far = String::from_utf8_lossy(&shown.lock().unwrap()).into_owned();
        // Not this test's terminal's own process group, so Ctrl-C is the signal it sends.
        if !stopped && so_far.contains("Standing by for your agents.") {
            unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
            stopped = true;
        }
        let asked = so_far.matches("[y/N]").count();
        if asked > answered {
            let typed = if answered == 0 { answer } else { "" };
            keys.write_all(format!("{typed}\n").as_bytes()).unwrap();
            answered += 1;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    drop(keys);
    reads.join().unwrap();
    let shown = String::from_utf8_lossy(&shown.lock().unwrap()).into_owned();
    (ok, shown)
}

/// What was shown, without where its lines end.
#[cfg(unix)]
fn unwrapped(said: &str) -> String {
    said.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn nothing_changed(c: &Computer) {
    assert!(!c.home().join("runner-token").exists());
    assert!(!c.home().join("config.json").exists());
    // Where Claude Code is installed, the join has asked it whether it starts, and it counts that start here itself.
    let claude = std::fs::read(c.0.join("claude/.claude.json")).unwrap();
    let claude: serde_json::Value = serde_json::from_slice(&claude).unwrap();
    let trusted = claude["projects"]
        .as_object()
        .is_some_and(|p| p.values().any(|x| x["hasTrustDialogAccepted"] == true));
    assert!(!trusted, "{claude}");
}

#[cfg(unix)]
fn mode(f: &Path) -> u32 {
    std::fs::metadata(f).unwrap().permissions().mode() & 0o777
}

/// join, run with what it's given rather than at a terminal: no input is a no, and a "y" is a yes,
/// from a script or the person's own Claude Code alike.
fn given(c: Command, input: &[u8]) -> (bool, String) {
    let mut c = c;
    let mut run = c
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = run.stdin.take().unwrap().write_all(input);
    let o = run.wait_with_output().unwrap();
    let said =
        String::from_utf8_lossy(&o.stderr).into_owned() + &String::from_utf8_lossy(&o.stdout);
    (o.status.success(), said)
}

#[test]
fn its_answer_comes_from_its_input_however_its_run() {
    let (g, c) = (Githost::start(Page::Adds), Computer::new("given"));
    let (ok, said) = given(c.join(&g.url, "7QK2-M4XD-9TWH"), b"");
    assert!(!ok && said.contains("[y/N]"), "{said}");
    assert!(
        said.contains("nothing on this computer has changed"),
        "{said}"
    );
    nothing_changed(&c);

    // A "y" from a script, under the person's own Claude Code: a yes. Without trusting the agents'
    // folder (`--no-trust`) it stops there, rather than going on running.
    let mut theirs = c.join(&g.url, "7QK2-M4XD-9TWH");
    theirs.env("CLAUDECODE", "1").arg("--no-trust");
    let (ok, said) = given(theirs, b"y\n");
    assert!(ok, "{said}");
    assert!(c.home().join("runner-token").exists(), "{said}");
    let answers = g.calls("/api/runner/join/answer");
    assert_eq!(
        answers.iter().map(|a| a["yes"] == true).collect::<Vec<_>>(),
        [false, true]
    );
}

/// Joined in a project's folder, it's a computer of its own, with its own account and credential, beside the
/// person's: each is what githost-runner is, run where it's for.
#[test]
fn a_project_joins_as_a_computer_of_its_own_beside_the_persons() {
    let (g, c) = (Githost::start(Page::Adds), Computer::new("project"));
    let harbor = c.0.join("code/harbor");
    std::fs::create_dir_all(harbor.join("src")).unwrap();
    let joins = |dir: &Path, code: &str| {
        let mut j = c.join(&g.url, code);
        j.current_dir(dir).arg("--no-trust");
        given(j, b"y\n")
    };
    let mine = "7QK2-M4XD-9TWH";
    // The first, pasted in an editor's terminal inside the project: the person's own, for anywhere.
    let (ok, said) = joins(&harbor, mine);
    assert!(
        ok && said.contains("whichever folder you run githost-runner in"),
        "{said}"
    );
    assert!(c.home().join("runner-token").exists(), "{said}");
    let theirs = std::fs::read(c.home().join("config.json")).unwrap();

    // The same account's again: nothing to join, and githost hears a no.
    let (ok, said) = joins(&harbor, mine);
    assert!(
        ok && said.contains("already on") && !said.contains("[y/N]"),
        "{said}"
    );
    let answers = g.calls("/api/runner/join/answer");
    assert_eq!(answers.last().unwrap()["yes"], false);
    assert!(!c.home().join("projects").exists());

    let (ok, said) = joins(&harbor, CLIENTS);
    assert!(
        ok && said
            .replace('\\', "/")
            .contains("It joins for ~/code/harbor")
            && said.contains("still for ada"),
        "{said}"
    );
    let here = githostd::util::Real::real(harbor.as_path()).unwrap();
    let home = githostd::config::project_home(&c.home(), &here);
    assert!(home.join("runner-token").exists(), "{said}");
    let kept: Value =
        serde_json::from_slice(&std::fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(kept["project"], json!(here));
    // Its other settings are the person's, and so not kept again.
    assert!(kept.get("capacity").is_none(), "{kept}");
    let asked = g.calls("/api/runner/join");
    let names: Vec<_> = asked.iter().filter_map(|a| a["name"].as_str()).collect();
    assert_eq!(names[2], format!("{} · harbor", names[0]));
    assert_eq!(std::fs::read(c.home().join("config.json")).unwrap(), theirs);
    assert_eq!(
        std::fs::read_dir(&harbor).unwrap().count(),
        1,
        "nothing put in the project"
    );

    // Joined again from inside it: refused, as that folder's.
    let (ok, said) = joins(&harbor.join("src"), CLIENTS);
    assert!(!ok && said.contains("this folder ("), "{said}");
}

/// Up to 0.9.13, a running githost-runner starts the version installed over it with the words it was started with
/// itself (githost/githost#1202). Given a used `join`, that one runs on where the last one did. Typed later by
/// somebody, the same words still say that this computer has joined.
#[test]
fn handed_a_join_by_the_version_before_it_goes_on_running() {
    let (g, c) = (Githost::start(Page::Adds), Computer::new("onward"));
    let harbor = c.0.join("code/harbor");
    std::fs::create_dir_all(&harbor).unwrap();
    let mine = "7QK2-M4XD-9TWH";
    let join = |dir: &Path, code: &str| {
        let mut j = c.join(&g.url, code);
        j.current_dir(dir);
        j
    };
    let hands_over = |home: &Path, secs_ago: u64| {
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            - secs_ago;
        let said = format!("{}\n", json!({ "stopped": "upgraded", "at": at }));
        std::fs::write(home.join("records.jsonl"), said).unwrap();
    };
    let goes_on = |dir: &Path, home: &Path, code: &str| {
        hands_over(home, 1);
        let (heard, asked) = (
            g.calls("/api/runner/report").len(),
            g.calls("/api/runner/join").len(),
        );
        let log = c.0.join("onward.log");
        let mut run = join(dir, code)
            .stdin(Stdio::null())
            .stdout(std::fs::File::create(&log).unwrap())
            .stderr(std::fs::File::create(c.0.join("onward.err")).unwrap())
            .spawn()
            .unwrap();
        let until = Instant::now() + Duration::from_secs(60);
        while g.calls("/api/runner/report").len() == heard {
            let ended = run.try_wait().unwrap();
            assert!(
                ended.is_none() && Instant::now() < until,
                "{ended:?} {} {}",
                std::fs::read_to_string(&log).unwrap(),
                std::fs::read_to_string(c.0.join("onward.err")).unwrap()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        // It holds the lock of the home it runs with, so nothing else can.
        let lock = std::fs::File::open(home.join("githostd.lock")).unwrap();
        assert!(lock.try_lock().is_err(), "it runs with another home");
        run.kill().unwrap();
        run.wait().unwrap();
        assert_eq!(g.calls("/api/runner/join").len(), asked, "a code was tried");
    };

    // The person's own, its command pasted in a terminal that's open in a project.
    let mut first = join(&harbor, mine);
    first.arg("--no-trust");
    let (ok, said) = given(first, b"y\n");
    assert!(ok && c.home().join("runner-token").exists(), "{said}");
    goes_on(&harbor, &c.home(), mine);
    goes_on(&c.0, &c.home(), mine);

    // The project's own, beside it. The one that went on has ended by now, and its handover with it.
    hands_over(&c.home(), 3600);
    let mut second = join(&harbor, CLIENTS);
    second.arg("--no-trust");
    let (ok, said) = given(second, b"y\n");
    assert!(ok, "{said}");
    let theirs = std::fs::read_dir(c.home().join("projects"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    goes_on(&harbor, &theirs, CLIENTS);
    // The person's own, started there before the project had its own.
    std::fs::remove_file(theirs.join("records.jsonl")).unwrap();
    goes_on(&harbor, &c.home(), mine);

    hands_over(&c.home(), 3600);
    let (ok, said) = given(join(&c.0, mine), b"");
    assert!(!ok && said.contains("is already on"), "{said}");
}

#[cfg(unix)]
#[test]
fn it_names_whose_agents_would_run_here_and_enter_is_a_no() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("no"));
    for answer in ["", "n", "yep"] {
        let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), answer);
        assert!(!ok, "{said}");
        assert!(
            said.contains("Let agents from the ada[2K organization work on this computer"),
            "{said:?}"
        );
        assert!(
            said.contains(g.url.strip_prefix("http://").unwrap()),
            "{said}"
        );
        // What a yes would change, the person's own file included, and how to undo it.
        for change in [
            "It makes ~/.githost-runner",
            "~/claude/.claude.json, Claude Code's own settings, it marks the agents' folders as trusted",
            "`githost-runner leave` takes both back",
        ] {
            assert!(unwrapped(&said).contains(change), "{change}: {said}");
        }
        assert!(
            said.contains("nothing on this computer has changed"),
            "{said}"
        );
    }
    let mut untrusting = c.join(&g.url, "7QK2-M4XD-9TWH");
    untrusting.arg("--no-trust");
    let (_, said) = at_a_terminal(untrusting, "n");
    assert!(
        said.contains("Joining makes") && !said.contains("trusted"),
        "{said}"
    );
    let answers = g.calls("/api/runner/join/answer");
    assert_eq!(answers.len(), 4);
    assert!(answers.iter().all(|a| a["yes"] == false), "{answers:?}");
    assert!(g.calls("/api/runner/join/collect").is_empty());
    nothing_changed(&c);
}

#[cfg(unix)]
#[test]
fn a_code_that_doesnt_work_says_where_to_get_another() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("wrong"));
    let (ok, said) = at_a_terminal(c.join(&g.url, "AAAA-BBBB-CCCC"), "y");
    assert!(!ok && !said.contains("[y/N]"), "{said}");
    assert!(said.contains("that code doesn't work"), "{said}");
    assert!(said.contains("/settings/runners"), "{said}");
    nothing_changed(&c);
}

#[cfg(unix)]
#[test]
fn the_pages_no_changes_nothing_here() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Refuses), Computer::new("refused"));
    let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), "y");
    assert!(!ok, "{said}");
    assert!(said.contains("the page said no"), "{said}");
    nothing_changed(&c);
}

#[cfg(unix)]
#[test]
fn signed_out_of_claude_code_its_sign_in_opens_and_githost_runner_goes_on() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("signed-out"));
    // Claude Code, where `auth login` does `login`, and somebody is signed in once `signed-in` is there.
    let claude = |c: &Computer, login: &str| {
        let text = format!(
            "#!/bin/sh\ncd '{}'\ncase \"$1 $2\" in\n\
             'auth login') echo THE SIGN-IN; {login} ;;\n\
             'auth status') [ -e signed-in ] && echo '{{\"loggedIn\": true}}' || {{ echo '{{\"loggedIn\": false}}'; exit 1; }} ;;\n\
             *) echo '2.9999.0 (Claude Code)' ;;\nesac\n",
            c.0.display()
        );
        std::fs::write(c.0.join("bin/claude"), text).unwrap();
    };
    // Not finished: what's left is said, and it stands by all the same.
    claude(&c, "exit 1");
    let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), "y");
    assert!(ok && c.home().join("runner-token").exists(), "{said}");
    let plain = unwrapped(&said);
    let at = |what: &str| plain.find(what).unwrap_or_else(|| panic!("{what}: {said}"));
    let left = at("Couldn't find a Claude Code sign-in on this computer");
    assert!(at("Sign in to Claude first") < at("THE SIGN-IN"), "{said}");
    assert!(
        at("THE SIGN-IN") < left && left < at("Standing by"),
        "{said}"
    );

    // Finished: it stands by, with nothing left to do.
    let c = Computer::new("signs-in");
    let before = g.calls("/api/runner/report").len();
    claude(&c, "sleep 5; touch signed-in");
    let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), "y");
    assert!(ok && said.contains("THE SIGN-IN"), "{said}");
    assert!(!unwrapped(&said).contains("Couldn't find"), "{said}");
    // githost heard this computer while the sign-in was open, and what it waited for.
    let heard: Vec<_> = g.calls("/api/runner/report")[before..]
        .iter()
        .map(|r| r["cannot_start"].clone())
        .collect();
    assert_eq!(heard.first(), Some(&json!("signing-in")), "{heard:?}");
    assert_eq!(heard.last(), Some(&json!(null)), "{heard:?}");

    // Finished in another terminal: the one left open here is ended (#870), and only then does it say so.
    let c = Computer::new("elsewhere");
    claude(
        &c,
        "(sleep 3; touch signed-in; echo '{}' > claude/.claude.json) > /dev/null 2>&1 < /dev/null & exec sleep 600",
    );
    let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), "y");
    assert!(
        ok && said.contains("Signed in to Claude from another terminal."),
        "{said}"
    );
    assert!(!unwrapped(&said).contains("Couldn't find"), "{said}");
}

/// No Claude Code yet: said before the question, once more as it goes on running, and it stands by for agents only
/// once there is one.
#[cfg(unix)]
#[test]
fn without_claude_code_it_says_so_first_and_stands_by_once_its_there() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("no-claude"));
    // Then installed where Claude Code's own installer puts it, which isn't on this terminal's PATH.
    let (ready, bin) = (c.0.join("claude-ready"), c.0.join(".local/bin"));
    std::fs::rename(c.0.join("bin/claude"), &ready).unwrap();
    // githost-runner's installer uses the same folder.
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("githost-runner"), "").unwrap();
    let installs = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        std::fs::rename(ready, bin.join("claude")).unwrap();
    });
    let mut join = c.join(&g.url, "7QK2-M4XD-9TWH");
    // Not the whole of this machine's, which may have a Claude Code.
    join.env(
        "PATH",
        format!("{}:/usr/bin:/bin", c.0.join("bin").display()),
    );
    let (ok, said) = at_a_terminal(join, "y");
    installs.join().unwrap();
    assert!(ok, "{said}");
    let missing = "Claude Code isn't installed on this computer";
    let all: Vec<_> = said.match_indices(missing).map(|(at, _)| at).collect();
    let at = |what: &str| said.find(what).unwrap_or_else(|| panic!("{what}: {said}"));
    assert_eq!(all.len(), 2, "{said}");
    assert!(
        all[0] < at("[y/N]") && at("[y/N]") < all[1] && all[1] < at("Standing by"),
        "{said}"
    );
    assert!(!said.contains("Still connecting"), "{said}");
    // What to type is what this terminal would find.
    let told = unwrapped(&said);
    assert!(
        told.contains("until you run `~/.local/bin/githost-runner` again"),
        "{said}"
    );
    assert!(!told.contains("`githost-runner"), "{said}");
    let heard: Vec<_> = g
        .calls("/api/runner/report")
        .iter()
        .map(|r| r["cannot_start"].clone())
        .collect();
    assert_eq!(heard.first(), Some(&json!("claude-missing")), "{heard:?}");
    // The first report without it says which Claude Code came.
    let reports = g.calls("/api/runner/report");
    let there = reports.iter().find(|r| r["cannot_start"].is_null());
    let version = there.map(|r| r["versions"]["claude"].clone());
    assert_eq!(version, Some(json!("2.9999.0")), "{reports:?}");
    assert_eq!(heard.last(), Some(&json!(null)), "{heard:?}");
}

/// No Git yet: said before the question, with how to install it.
#[cfg(unix)]
#[test]
fn without_git_it_says_so_before_the_question() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("no-git"));
    let mut join = c.join(&g.url, "7QK2-M4XD-9TWH");
    // Not this machine's own, which has a Git.
    join.env("PATH", c.0.join("bin"));
    let (_, said) = at_a_terminal(join, "n");
    let at = |what: &str| said.find(what).unwrap_or_else(|| panic!("{what}: {said}"));
    assert!(
        at("Git isn't installed on this computer") < at("[y/N]"),
        "{said}"
    );
    assert!(!said.contains("Claude Code isn't installed"), "{said}");
}

#[cfg(unix)]
#[test]
fn its_yes_joins_and_it_goes_on_running_until_ctrl_c() {
    if no_terminals_here() {
        return;
    }
    let (g, c) = (Githost::start(Page::Adds), Computer::new("joins"));
    let (ok, said) = at_a_terminal(c.join(&g.url, "7qk2m4xd9twh"), "y");
    assert!(ok, "{said}");
    assert!(said.contains("amber otter field"), "{said}");
    assert_eq!(said.matches("[y/N]").count(), 1, "{said}");
    assert!(!said.contains("Git isn't"), "{said}");
    assert!(said.contains("Standing by for your agents."), "{said}");
    assert!(said.contains("githost-runner stopped."), "{said}");
    assert!(!said.contains(TOKEN), "{said}");

    // One secret, 32 random bytes of it, from the offer to the credential. It's never shown.
    let offer = &g.calls("/api/runner/join")[0];
    let secret = offer["secret"].as_str().unwrap();
    assert!(
        secret.len() == 64 && secret.bytes().all(|b| b.is_ascii_hexdigit()),
        "{offer}"
    );
    assert!(!said.contains(secret));
    assert!(
        offer["name"].as_str().is_some_and(|n| !n.is_empty()),
        "{offer}"
    );
    assert!(
        offer["system"].as_str().is_some_and(|s| s.contains('(')),
        "{offer}"
    );
    let answer = &g.calls("/api/runner/join/answer")[0];
    assert_eq!(
        *answer,
        json!({ "join": "j1", "secret": secret, "yes": true })
    );
    let collects = g.calls("/api/runner/join/collect");
    assert_eq!(collects.len(), 2);
    assert!(
        collects
            .iter()
            .all(|a| a["secret"] == secret && a["join"] == "j1")
    );

    let token = c.home().join("runner-token");
    assert_eq!(std::fs::read_to_string(&token).unwrap(), TOKEN);
    assert_eq!(mode(&token), 0o600);
    let cfg: Value =
        serde_json::from_slice(&std::fs::read(c.home().join("config.json")).unwrap()).unwrap();
    assert_eq!((&cfg["host"], &cfg["capacity"]), (&json!(g.url), &json!(4)));
    assert_eq!(cfg["organization"], true, "{cfg}");
    // Its sandbox runs, so nothing was said of working without it.
    assert!(!said.contains("without it"), "{said}");
    // The stand-in says nothing of a sign-in, which isn't a no.
    assert!(!said.contains("signed in to Claude Code"), "{said}");

    // Again, with another code: refused before githost hears of it.
    let before = g.calls.lock().unwrap().len();
    let (ok, said) = at_a_terminal(c.join(&g.url, "7QK2-M4XD-9TWH"), "y");
    assert!(!ok, "{said}");
    assert!(said.contains("for ada"), "{said}");
    assert!(said.contains("githost-runner leave"), "{said}");
    assert_eq!(g.calls.lock().unwrap().len(), before);
}
