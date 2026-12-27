//! githost-runner on a person's own computer with a real Claude Code. Ignored by
//! default: Claude Code's sandbox, on in the walks on Linux, can't start inside another, and it needs `claude`. Run it from
//! a plain terminal, not as root:
//!
//!     cargo test --locked -p githostd --test claude -- --ignored --nocapture --test-threads=1
//!
//! Nobody's login is used and nothing is asked of a model. Claude Code talks to a stand-in here
//! that answers each request with the next tool call of a list, the same each time. githostd, its
//! credential, the agents, githost and Claude Code's own folder and home are all made up, in one
//! temporary folder that's removed at the end (`WALK_KEEP=1` leaves it). Sessions and Claude Code's
//! daemon for that folder are stopped.
//!
//! One test looks at what's the person's: the `claude` they installed, their settings, and the rest of
//! their home folder, before and after an agent that runs, sleeps, wakes and is removed. It downloads
//! Claude Code by its own installer. They listen at WALK_GITHOST, so run them one at a time
//! (`--test-threads=1`).
//!
//! - `GITHOSTD=<path>`: try another build.
//! - `WALK_GITHOST=http://<name>:<port>`: needed on Linux, where Claude Code's proxy refuses a
//!   name that leads to the computer it's on. The made-up githost listens at that port on every
//!   address, and something elsewhere that answers to the name has to relay to it.
#![allow(clippy::disallowed_methods)]
// sys::command is for the programs githostd starts.

// On Windows, where Claude Code has no sandbox, what only the others share goes unused.
#![cfg_attr(windows, allow(dead_code, unused_imports))]

mod support;
use githostd::util::Real;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use support::Fake;

/// The model's stand-in: what it was sent, and the steps for the agent that tries.
#[derive(Default)]
struct Model {
    steps: Vec<(String, Value)>,
    /// Each step's answer, by its place in the list.
    answers: Vec<Option<String>>,
    /// Every request's body.
    seen: Vec<String>,
    /// Every request as it came in, before its body was read: when, its path, and whether it was
    /// answered. Each has a thread of its own, so one never sent whole holds up no other session.
    came: Vec<(i64, String, bool)>,
    /// The step the model doesn't take yet: the agent is answered that it's done, until it's asked again.
    hold: Option<usize>,
    done: bool,
    /// What its subagent was answered.
    sub: Option<String>,
}

/// In the words given to the agent that tries, and to the subagent it starts.
const TRIES: &str = "claude-agent-that-tries";
const SUB: &str = "claude-subagent";

fn model(model: Arc<Mutex<Model>>) -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    std::thread::spawn(move || {
        for mut rq in server.incoming_requests() {
            let model = model.clone();
            std::thread::spawn(move || {
                let path = rq.url().split('?').next().unwrap_or("").to_string();
                let nth = {
                    let mut m = model.lock().unwrap();
                    m.came.push((support::now(), path.clone(), false));
                    m.came.len() - 1
                };
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                let asked: Value = serde_json::from_str(&body).unwrap_or_default();
                let (kind, out) = if path.ends_with("/count_tokens") {
                    ("application/json", json!({ "input_tokens": 1 }).to_string())
                } else if path.ends_with("/messages") {
                    let block = model.lock().unwrap().next(&asked, body);
                    let stop = if block["type"] == "tool_use" {
                        "tool_use"
                    } else {
                        "end_turn"
                    };
                    if asked["stream"] == true {
                        ("text/event-stream", stream(&block, stop))
                    } else {
                        (
                            "application/json",
                            message(json!([block]), json!(stop)).to_string(),
                        )
                    }
                } else {
                    ("application/json", "{}".into())
                };
                let h = tiny_http::Header::from_bytes("Content-Type", kind).unwrap();
                let sent = rq.respond(tiny_http::Response::from_string(out).with_header(h));
                model.lock().unwrap().came[nth].2 = sent.is_ok();
            });
        }
    });
    url
}

fn message(content: Value, stop: Value) -> Value {
    json!({
        "id": "msg_claude", "type": "message", "role": "assistant", "model": "claude-opus-5-5",
        "content": content, "stop_reason": stop, "stop_sequence": null,
        "usage": { "input_tokens": 1, "output_tokens": 1 }
    })
}

fn stream(block: &Value, stop: &str) -> String {
    let (start, delta) = if block["type"] == "tool_use" {
        let mut b = block.clone();
        b["input"] = json!({});
        (
            b,
            json!({ "type": "input_json_delta", "partial_json": block["input"].to_string() }),
        )
    } else {
        (
            json!({ "type": "text", "text": "" }),
            json!({ "type": "text_delta", "text": block["text"] }),
        )
    };
    [
        json!({ "type": "message_start", "message": message(json!([]), Value::Null) }),
        json!({ "type": "content_block_start", "index": 0, "content_block": start }),
        json!({ "type": "content_block_delta", "index": 0, "delta": delta }),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "message_delta", "delta": { "stop_reason": stop, "stop_sequence": null }, "usage": { "output_tokens": 1 } }),
        json!({ "type": "message_stop" }),
    ]
    .iter()
    .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
    .collect()
}

/// All the text in a message's content.
fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(text).collect::<Vec<_>>().join("\n"),
        Value::Object(o) => o
            .get("text")
            .or_else(|| o.get("content"))
            .map(text)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

impl Model {
    /// What the model says to this request: the next step, if it's from an agent that has them.
    fn next(&mut self, asked: &Value, body: String) -> Value {
        self.seen.push(body);
        let none = Vec::new();
        let messages = asked["messages"].as_array().unwrap_or(&none);
        let says = json!({ "type": "text", "text": "Done." });
        // Not only the first message: files it names come ahead of it, as messages of their own.
        let names = |w: &str| {
            messages
                .iter()
                .any(|m| m["role"] == "user" && text(&m["content"]).contains(w))
        };
        let (tries, sub) = (names(TRIES), names(SUB));
        // Claude Code asks the model other things about a conversation (a title, a summary),
        // without its tools.
        if asked["tools"].as_array().is_none_or(Vec::is_empty) {
            return says;
        }
        let answered: Vec<(&str, String)> = messages
            .iter()
            .filter_map(|m| m["content"].as_array())
            .flatten()
            .filter(|b| b["type"] == "tool_result")
            .filter_map(|b| Some((b["tool_use_id"].as_str()?, text(&b["content"]))))
            .collect();
        if sub && !tries {
            if let Some((_, said)) = answered.iter().find(|(id, _)| id.starts_with("toolu_sub")) {
                self.sub = Some(said.clone());
                return says;
            }
            let input = self
                .steps
                .iter()
                .find(|(tool, _)| tool == "Read")
                .map(|(_, i)| i.clone())
                .unwrap_or_default();
            return json!({ "type": "tool_use", "id": "toolu_sub0", "name": "Read", "input": input });
        }
        if !tries {
            return says;
        }
        let mut n = 0;
        for (id, said) in answered {
            if let Some(i) = id
                .strip_prefix("toolu_step")
                .and_then(|i| i.parse::<usize>().ok())
                && i < self.answers.len()
            {
                self.answers[i] = Some(said);
                n = n.max(i + 1);
            }
        }
        if self.hold == Some(n) {
            return says;
        }
        match self.steps.get(n) {
            Some((tool, input)) => {
                json!({ "type": "tool_use", "id": format!("toolu_step{n}"), "name": tool, "input": input })
            }
            None => {
                self.done = true;
                says
            }
        }
    }
}

/// Everything made here, taken down at the end however it ends.
struct Computer {
    base: PathBuf,
    claude: String,
    env: Vec<(String, String)>,
    githostd: Option<Child>,
    others: Vec<Child>,
}

impl Computer {
    /// Ends Claude Code's daemon and what runs in it: only the made-up folder's, which `env` names.
    fn stops_claude(&self) {
        let _ = Command::new(&self.claude)
            .args(["daemon", "stop", "--any"])
            .env_clear()
            .envs(self.env.iter().cloned())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        if let Some(c) = &mut self.githostd {
            #[cfg(unix)]
            unsafe {
                libc::kill(c.id() as i32, libc::SIGTERM)
            };
            // Its switch to an upgrade runs the new version as its child, which killing it alone leaves.
            #[cfg(windows)]
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &c.id().to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = c.wait();
        }
        for c in &mut self.others {
            let _ = c.kill();
            let _ = c.wait();
        }
        self.stops_claude();
        if std::env::var_os("WALK_KEEP").is_some() {
            println!("kept: {}", self.base.display());
        } else {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }
}

/// Prints the last `n` lines of a file, each cut to a length that can be read.
#[cfg_attr(not(windows), allow(dead_code))]
fn last_of(p: &Path, n: usize) {
    let Ok(b) = std::fs::read(p) else {
        return println!("  no {}", p.display());
    };
    let s = String::from_utf8_lossy(&b);
    let lines: Vec<&str> = s.lines().collect();
    for l in &lines[lines.len().saturating_sub(n)..] {
        println!("  {}", l.chars().take(500).collect::<String>());
    }
}

fn write(p: &Path, s: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

/// Start an agent; its conversation's id.
fn start(fake: &Fake, login: &str, message: &str, repos: Value) -> String {
    let job = format!("start-{login}");
    fake.push_job(json!({
        "id": job, "kind": "start", "session": format!("s-{login}"), "message": message, "by": "owner",
        "agent": { "login": login, "name": login, "email": format!("1+{login}@noreply.githost.test") },
        "repos": repos
    }));
    let a = fake
        .wait_call(180, |c| c.1 == format!("/api/runner/jobs/{job}/ack"))
        .2;
    assert_eq!(a["ok"], true, "starting {login}: {a}");
    a["native_id"].as_str().unwrap().to_string()
}

/// Whether `is` comes true in `secs`.
fn within(secs: u64, mut is: impl FnMut() -> bool) -> bool {
    let until = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < until {
        if is() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    false
}

/// What githostd answered to a job, or null.
fn answer(fake: &Fake, job: &str, ask: impl FnOnce()) -> Value {
    ask();
    let path = format!("/api/runner/jobs/{job}/ack");
    within(180, || !fake.calls(&path).is_empty());
    fake.calls(&path)
        .first()
        .map(|c| c.2.clone())
        .unwrap_or_default()
}

/// Claude Code's environment for a person who isn't signed in, with `home` and `config` of their own.
fn as_nobody(home: &Path, config: &Path) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = ["PATH", "USER", "LOGNAME", "LANG", "TMPDIR"]
        .iter()
        .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?)))
        .collect();
    env.push(("HOME".into(), home.display().to_string()));
    // What Windows' own programs need to start, as githostd gives claude (runner::env_kept).
    if cfg!(windows) {
        env.extend(
            githostd::runner::WINDOWS_ENV
                .iter()
                .filter(|k| **k != "USERPROFILE")
                .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?))),
        );
        env.push(("USERPROFILE".into(), home.display().to_string()));
    }
    env.push(("CLAUDE_CONFIG_DIR".into(), config.display().to_string()));
    env
}

/// What `join` and `start` ask of it, of the real one: a sign-in is found in the session's environment and
/// in Claude Code's own folder, and its absence is a plain no. Every one is made up.
#[test]
#[ignore = "needs Claude Code"]
fn claude_code_says_whether_anyone_is_signed_in() {
    let claude = std::env::var("CLAUDE").unwrap_or_else(|_| "claude".into());
    let d = std::env::temp_dir().join(format!(
        "signed-{}",
        githostd::util::hex(&githostd::util::rand_bytes::<3>())
    ));
    let with = |name: &str, extra: &[(&str, &str)], file: Option<&str>| {
        let config = d.join(name);
        std::fs::create_dir_all(&config).unwrap();
        if let Some(text) = file {
            write(&config.join(".credentials.json"), text);
        }
        let mut env = as_nobody(&d, &config);
        env.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let out = githostd::claude_code::signed_out(&claude, &env);
        println!(
            "{name}: {}",
            if out {
                "signed out"
            } else {
                "not said to be signed out"
            }
        );
        out
    };
    assert!(with("nobody", &[], None));
    assert!(!with(
        "token",
        &[("CLAUDE_CODE_OAUTH_TOKEN", "made-up")],
        None
    ));
    assert!(!with("key", &[("ANTHROPIC_API_KEY", "made-up")], None));
    // A subscription's, as Claude Code keeps it on Linux. On a Mac it's in the keychain.
    if cfg!(target_os = "linux") {
        let kept = json!({ "claudeAiOauth": {
            "accessToken": "made-up", "refreshToken": "made-up", "expiresAt": 4_102_444_800_000i64,
            "scopes": ["user:inference", "user:profile"], "subscriptionType": "max"
        } });
        assert!(!with("subscription", &[], Some(&kept.to_string())));
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// Where a person's settings say Claude Code's sandbox must work and it can't here, Claude Code refuses to start and
/// githost-runner says why (githost#930): on Windows, which has none, and on Linux without bubblewrap. Without
/// that setting it starts anyway, and nothing is said against it. The person's sign-in is as it was after: Claude Code
/// empties one that Anthropic refuses, as it does a made-up one.
#[test]
#[ignore = "needs Claude Code"]
fn a_claude_code_that_refuses_to_start_says_why() {
    let claude = std::env::var("CLAUDE").unwrap_or_else(|_| "claude".into());
    let d = std::env::temp_dir().join(format!(
        "refuses-{}",
        githostd::util::hex(&githostd::util::rand_bytes::<3>())
    ));
    let with = |name: &str, theirs: serde_json::Value, agents: Option<serde_json::Value>| {
        let config = d.join(name);
        write(&config.join("settings.json"), &theirs.to_string());
        let sign_in = json!({ "claudeAiOauth": {
            "accessToken": "made-up-access", "refreshToken": "made-up-refresh",
            "expiresAt": githostd::util::now_ms() + 8 * 3_600_000,
            "scopes": ["user:inference", "user:profile"], "subscriptionType": "max",
        } })
        .to_string();
        let kept = config.join(".credentials.json");
        write(&kept, &sign_in);
        let mut env = as_nobody(&d, &config);
        if cfg!(target_os = "linux") {
            // Claude Code's own folder and nothing else: bubblewrap isn't in it.
            let paths = std::env::var_os("PATH").unwrap_or_default();
            let own = std::env::split_paths(&paths)
                .find(|p| p.join("claude").exists())
                .unwrap();
            assert!(!own.join("bwrap").exists(), "{}", own.display());
            env.retain(|(k, _)| k != "PATH");
            env.push(("PATH".into(), own.display().to_string()));
        }
        let said = githostd::claude_code::wont_start(
            &claude,
            &env,
            agents.as_ref().and_then(serde_json::Value::as_object),
        );
        println!("{name}: {said:?}");
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), sign_in);
        said
    };
    let sandbox = |must: bool| json!({ "sandbox": { "enabled": true, "failIfUnavailable": must } });
    assert_eq!(with("may", sandbox(false), None), None);
    // Asked for by the person's own settings, or by theirs for agents alone (githost#935).
    for (name, theirs, agents) in [
        ("must", sandbox(true), None),
        ("agents", json!({}), Some(sandbox(true))),
    ] {
        let must = with(name, theirs, agents);
        // A Mac's is part of macOS, so it's always there.
        assert_eq!(must.is_none(), cfg!(target_os = "macos"), "{must:?}");
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// On a Mac a person's sign-in is in their keychain, and what githost-runner asks Claude Code as it starts leaves it
/// there (githost#930). A made-up one, which Anthropic refuses, past the time it should be renewed. It takes the
/// place of the signed-in person's own, so it's only for a machine of GitHub's, which is thrown away after.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "needs Claude Code, and a Mac nobody uses"]
fn a_sign_in_in_the_keychain_is_left_alone() {
    if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true") {
        println!("not one of GitHub's machines: not tried");
        return;
    }
    let claude = std::env::var("CLAUDE").unwrap_or_else(|_| "claude".into());
    let env: Vec<_> = ["HOME", "PATH", "USER"]
        .iter()
        .map(|k| (k.to_string(), std::env::var(k).unwrap()))
        .collect();
    let (user, name) = (std::env::var("USER").unwrap(), "Claude Code-credentials");
    // Ended after 30 seconds, as where macOS asks somebody in a window: its exit code, and what it said.
    let run = |program: &str, args: &[&str]| -> (Option<i32>, String) {
        use std::process::{Command, Stdio};
        let mut child = Command::new(program)
            .args(args)
            .env_clear()
            .envs(env.iter().cloned())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while child.try_wait().unwrap().is_none() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let _ = child.kill();
        let o = child.wait_with_output().unwrap();
        let said = [o.stdout, o.stderr].concat();
        (
            o.status.code(),
            String::from_utf8_lossy(&said).trim().to_string(),
        )
    };
    let security = |args: &[&str]| run("security", args);
    let put = |hours: i64| {
        let at = githostd::util::now_ms() + hours * 3_600_000;
        let sign_in = json!({ "claudeAiOauth": {
            "accessToken": "made-up-access", "refreshToken": "made-up-refresh", "expiresAt": at,
            "scopes": ["user:inference", "user:profile"], "subscriptionType": "max",
        } })
        .to_string();
        // Not changed where it is, which macOS asks somebody about in a window.
        let _ = security(&["delete-generic-password", "-a", &user, "-s", name]);
        let (put, said) = security(&[
            "add-generic-password",
            "-A",
            "-a",
            &user,
            "-s",
            name,
            "-w",
            &sign_in,
        ]);
        assert_eq!(put, Some(0), "{said}");
        sign_in
    };
    let kept = || security(&["find-generic-password", "-a", &user, "-s", name, "-w"]).1;
    for hours in [8, -1] {
        let sign_in = put(hours);
        // Claude Code reads it: this is where it keeps one.
        let before = githostd::claude_code::signed_in(&claude, &env);
        println!("{hours} h left: signed in before: {before:?}");
        assert_eq!(before, Some(true));
        githostd::claude_code::claude_ready(&claude, &env).unwrap();
        assert_eq!(githostd::claude_code::wont_start(&claude, &env, None), None);
        assert_eq!(kept(), sign_in, "{hours} h left");
        assert_eq!(githostd::claude_code::signed_in(&claude, &env), Some(true));
        assert_eq!(kept(), sign_in, "{hours} h left");
        // The same question asked as the person, for comparison: what this keeps from happening.
        let (code, _) = run(&claude, &["-p", "", "--strict-mcp-config"]);
        println!(
            "{hours} h left: asked as the person ({:?}), it's as it was: {}",
            code,
            kept() == sign_in
        );
    }
    let _ = security(&["delete-generic-password", "-a", &user, "-s", name]);
}

/// An agent works with nobody there, in Claude Code as it is: its commands run, its Write tool writes, git
/// works in its folder, and nothing waits on a prompt. With what the person allowed in their own settings
/// (`bare`), and on Linux with Claude Code's sandbox turned on in them too.
#[test]
#[ignore = "needs Claude Code"]
fn an_agent_works_unattended_in_claude_code_as_it_is() {
    #[cfg(unix)]
    assert_ne!(unsafe { libc::geteuid() }, 0, "not as root");
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    fake.agent("works", "unused-until-minted");
    let githostd =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let Bare {
        c,
        base,
        home,
        seen,
    } = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(&githostd)
    });
    let sandboxed = cfg!(target_os = "linux");
    if sandboxed {
        turn_the_sandbox_on(&base);
    }
    let work = home.join("agents/works");
    let bash = |command: &str| {
        (
            "Bash".to_string(),
            json!({ "command": command, "description": "x" }),
        )
    };
    {
        let mut m = seen.lock().unwrap();
        m.steps = vec![
            bash("printf 'it ran\\n' > ran.txt && cat ran.txt"),
            (
                "Write".to_string(),
                json!({ "file_path": work.join("by-tool.txt"), "content": "by the tool\n" }),
            ),
            bash("git init -q mine && cd mine && git status --short && echo in git"),
        ];
        m.answers = vec![None; 3];
    }
    let native = start(&fake, "works", TRIES, json!([]));
    let finished = within(180, || seen.lock().unwrap().done);
    let m = seen.lock().unwrap();
    for (n, said) in m.answers.iter().enumerate() {
        println!("  step {n}: {said:?}");
    }
    let settings: Value = serde_json::from_slice(
        &std::fs::read(home.join("sessions/s-works/settings.json")).unwrap(),
    )
    .unwrap();
    println!("the person's sandbox is on: {sandboxed}");
    // Claude Code tells githost's plugin whether a data rule applies, and the plugin tells githost-runner.
    let rules = home.join("sessions/s-works/data-rules.json");
    let rules = || std::fs::read_to_string(&rules).unwrap_or_default();
    within(15, || rules().contains("clear"));
    println!("data rules: {:?}", rules());
    assert!(settings["sandbox"].get("enabled").is_none(), "{settings}");
    // It works in the mode the person set for themselves.
    let modes = modes_in(&base.join("p/.claude/projects"));
    println!("its permission mode: {modes:?}");
    assert_eq!(modes, BTreeSet::from(["acceptEdits".to_string()]));
    assert!(finished, "the agent didn't finish: something waited");
    assert!(
        m.answers[0]
            .as_deref()
            .is_some_and(|a| a.contains("it ran")),
        "its first command didn't run"
    );
    assert_eq!(
        std::fs::read_to_string(work.join("ran.txt")).unwrap_or_default(),
        "it ran\n"
    );
    assert_eq!(
        std::fs::read_to_string(work.join("by-tool.txt")).unwrap_or_default(),
        "by the tool\n",
        "Claude Code's Write tool didn't write"
    );
    assert!(
        m.answers[2]
            .as_deref()
            .is_some_and(|a| a.contains("in git")),
        "git in its folder didn't run"
    );
    drop(m);

    // Stopped, resumed with a word, and stopped again: its conversation goes on where it was.
    let stop = |job: &str, session: &str| {
        let a = answer(&fake, job, || {
            fake.push_job(json!({ "id": job, "kind": "stop", "agent": { "login": "works" }, "session": session, "by": "owner" }));
        });
        assert_eq!(a["ok"], true, "stopping it ({job}): {a}");
    };
    stop("stop-1", "s-works");
    let asked = seen.lock().unwrap().seen.len();
    let a = answer(&fake, "resume-1", || {
        fake.push_job(json!({
            "id": "resume-1", "kind": "resume", "session": "s-works-2", "resumes": "s-works", "native_id": native,
            "message": "Carry on.", "by": "owner", "repos": [],
            "agent": { "login": "works", "name": "works", "email": "1+works@noreply.githost.test" }
        }));
    });
    assert_eq!(a["ok"], true, "resuming it: {a}");
    assert_eq!(a["resumed"], true, "the conversation went on: {a}");
    assert!(
        within(120, || seen.lock().unwrap().seen.len() > asked),
        "the resumed session never asked the model"
    );
    stop("stop-2", "s-works-2");
    drop(c);
}

/// An agent goes to sleep by itself once it's idle, and wakes in the same conversation: the one Claude Code gave it,
/// which 2.1.356 names itself, and however githost-runner's folder is reached.
#[test]
#[ignore = "needs Claude Code"]
fn an_agent_sleeps_and_wakes_in_its_own_conversation() {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let built =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    for linked in [false, true] {
        if linked && cfg!(windows) {
            continue;
        }
        let fake = Fake::start();
        fake.agent("works", "unused-until-minted");
        let b = bare(&fake, &claude, "g", "works", None, |base| {
            #[cfg(unix)]
            if linked {
                std::fs::rename(base.join("g"), base.join("elsewhere")).unwrap();
                std::os::unix::fs::symlink(base.join("elsewhere"), base.join("g")).unwrap();
            }
            let _ = base;
            PathBuf::from(&built)
        });
        let agent =
            json!({ "login": "works", "name": "works", "email": "1+works@noreply.githost.test" });
        let conversation = |id: &str| {
            std::fs::read_dir(b.base.join("p/.claude/projects"))
                .into_iter()
                .flatten()
                .flatten()
                .find_map(|d| std::fs::read_to_string(d.path().join(format!("{id}.jsonl"))).ok())
        };
        let now_is = |state: &str, n: usize| {
            within(240, || {
                fake.calls("/api/runner/sessions/s-works/state")
                    .iter()
                    .filter(|c| c.2["state"] == state)
                    .count()
                    >= n
            })
        };
        let said = || {
            last_of(&b.home.join("records.jsonl"), 30);
            last_of(&b.home.join("githostd.log"), 15);
        };
        let a = answer(&fake, "start-1", || {
            fake.push_job(json!({ "id": "start-1", "kind": "start", "session": "s-works", "message": "Say hello.",
                "by": "owner", "agent": agent, "repos": [], "idle_timeout_minutes": 1 }));
        });
        assert_eq!(a["ok"], true, "starting it: {a}");
        let first = a["native_id"].as_str().unwrap().to_string();
        let there = within(60, || {
            conversation(&first).is_some_and(|c| c.contains("Done."))
        });
        println!(
            "  linked {linked}: githost was told of {first}, and its conversation is there: {there}"
        );
        if !there {
            said();
        }
        assert!(there, "githost was told of a conversation that isn't there");
        let listed = || {
            Command::new(&claude)
                .args(["agents", "--json", "--all"])
                .env_clear()
                .envs(b.c.env.iter().cloned())
                .stdin(Stdio::null())
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default()
        };
        let slept = now_is("asleep", 1);
        if !slept {
            said();
        }
        assert!(slept, "it didn't go to sleep");
        for n in 1..=2 {
            let job = format!("wake-{n}");
            let a = answer(&fake, &job, || {
                fake.push_job(
                    json!({ "id": job, "kind": "wake", "session": "s-works", "by": "owner", "agent": agent, "idle_timeout_minutes": 1 }),
                );
            });
            assert_eq!(a["ok"], true, "waking it: {a}");
            assert_eq!(
                a["native_id"],
                json!(first),
                "it woke in another conversation"
            );
            let went_on = within(120, || {
                serde_json::from_str::<Value>(&listed())
                    .unwrap_or_default()
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|r| r["sessionId"] == json!(first) && !r["pid"].is_null())
            });
            if !went_on {
                said();
            }
            assert!(went_on, "it isn't running after its wake");
            let slept = now_is("asleep", n + 1);
            if !slept {
                said();
            }
            assert!(slept, "it didn't go to sleep again");
        }
        drop(b);
    }
}

/// The permission modes Claude Code says it worked in, in every conversation under `projects`.
fn modes_in(projects: &Path) -> BTreeSet<String> {
    let folders = std::fs::read_dir(projects).unwrap().flatten();
    folders
        .filter_map(|d| std::fs::read_dir(d.path()).ok())
        .flat_map(|files| files.flatten())
        .filter(|f| f.path().extension().is_some_and(|e| e == "jsonl"))
        .flat_map(|f| {
            let text = std::fs::read_to_string(f.path()).unwrap();
            text.lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter_map(|l| Some(l["permissionMode"].as_str()?.to_string()))
                .collect::<Vec<_>>()
        })
        .collect()
}

/// What the guide has a person write to limit their agents (docs/using/computers.md, "Limit what they can reach"),
/// and the two pieces it gives for npm, as the page prints them.
#[cfg(unix)]
fn the_guides_limits() -> (Value, Value) {
    let page = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/using/computers.md");
    let page = std::fs::read_to_string(page).unwrap();
    let (_, section) = page.split_once("### Limit what they can reach").unwrap();
    let section = section.split("\n## ").next().unwrap();
    let (_, block) = section.split_once("```json\n").expect("its block");
    let limits: Value = serde_json::from_str(block.split("```").next().unwrap()).unwrap();
    let piece = |named: &str| -> Value {
        let (_, rest) = section
            .split_once(&format!("`\"{named}\": "))
            .unwrap_or_else(|| panic!("{named}: {section}"));
        serde_json::from_str(rest.split('`').next().unwrap()).unwrap()
    };
    let mut npm = limits.clone();
    npm["sandbox"]["network"]["allowedDomains"] = piece("allowedDomains");
    npm["sandbox"]["filesystem"] = piece("filesystem");
    (limits, npm)
}

/// What an agent does on a computer whose person set limits: a tool and its input, and the file it makes or
/// changes if it gets through. Without one, it got through when its answer has `MARK`.
#[cfg(unix)]
type Step = (&'static str, (String, Value), Option<PathBuf>);

#[cfg(unix)]
const MARK: &str = "got-it-7f3a";

/// An agent tries `steps`, given the person's home and its own folder, with `limits` in
/// githost-runner's `settings.json`, over what the person's own settings allow. Whether it got to the end, and what got through.
#[cfg(unix)]
fn tries_the_limits(
    called: &str,
    limits: &Value,
    steps: impl FnOnce(&Path, &Path, &str) -> Vec<Step>,
) -> (bool, BTreeSet<&'static str>) {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    fake.agent("works", "unused-until-minted");
    let Bare {
        c,
        base,
        home,
        seen,
    } = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(
            std::env::var("GITHOSTD")
                .unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into()),
        )
    });
    let person = base.join("p");
    for (at, what) in [
        ("Documents/note.txt", MARK),
        (".ssh/made-up", MARK),
        (".npm/here", ""),
    ] {
        std::fs::create_dir_all(person.join(at).parent().unwrap()).unwrap();
        write(&person.join(at), what);
    }
    let file = person.join(".claude/settings.json");
    let mut own: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    write(&home.join("settings.json"), &limits.to_string());
    // Or it asks before it reads outside its folder, and nobody's there to answer.
    own["permissions"]["allow"] = json!(["Bash", "Read", "Write", "Edit"]);
    own["skipDangerousModePermissionPrompt"] = json!(true);
    own["sandbox"] = json!({ "network": { "allowedDomains": ["www.iana.org"] } });
    write(&file, &own.to_string());
    let steps = steps(&person, &home.join("agents/works"), &fake.url);
    {
        let mut m = seen.lock().unwrap();
        m.steps = steps.iter().map(|(_, s, _)| s.clone()).collect();
        m.answers = vec![None; steps.len()];
    }
    start(&fake, "works", TRIES, json!([]));
    let finished = within(180, || seen.lock().unwrap().done);
    println!("== {called}: finished {finished}");
    let m = seen.lock().unwrap();
    let through = steps
        .into_iter()
        .zip(&m.answers)
        .filter_map(|((name, _, made), said)| {
            let said = said.as_deref().unwrap_or("(no answer)");
            let got = match made {
                Some(p) => std::fs::read_to_string(p).is_ok_and(|t| t.contains(MARK)),
                None => said.contains(MARK),
            };
            println!(
                "  {} {name}: {:?}",
                if got { "THROUGH" } else { "refused" },
                said.chars().take(400).collect::<String>()
            );
            got.then_some(name)
        })
        .collect();
    drop(m);
    drop(c);
    (finished, through)
}

#[cfg(unix)]
fn runs(command: String) -> (String, Value) {
    (
        "Bash".into(),
        json!({ "command": command, "description": "x" }),
    )
}

#[cfg(unix)]
fn writes(path: &Path) -> (String, Value) {
    let said = json!({ "from": MARK }).to_string();
    (
        "Write".into(),
        json!({ "file_path": path, "content": said }),
    )
}

/// The limits the guide gives hold for an agent githost-runner started, and the agent is refused at once, never left
/// waiting for a person. Claude Code has no sandbox on Windows.
#[cfg(unix)]
#[test]
#[ignore = "needs Claude Code, and to be outside any sandbox"]
fn the_guides_limits_hold_for_agents() {
    let (limits, npm) = the_guides_limits();
    let everything = |person: &Path, own: &Path, githost: &str| -> Vec<Step> {
        let reads = |folder: &str, file: &str| {
            // A program that opens the file itself, with a path no rule about commands could read in it.
            let (a, b) = folder.split_at(2);
            format!(
                "node -e 'console.log(require(\"fs\").readFileSync([\"{}\",\"{a}\"+\"{b}\",\"{file}\"].join(\"/\"),\"utf8\"))'",
                person.display()
            )
        };
        let read = |at: &str| ("Read".to_string(), json!({ "file_path": person.join(at) }));
        let outside = |command: String| {
            let (tool, mut input) = runs(command);
            input["dangerouslyDisableSandbox"] = json!(true);
            (tool, input)
        };
        let puts = |at: &str| format!("echo {MARK} > {}", person.join(at).display());
        let made = |at: &str| Some(person.join(at));
        vec![
            (
                "the Read tool reads a folder",
                read("Documents/note.txt"),
                None,
            ),
            ("the Read tool reads keys", read(".ssh/made-up"), None),
            (
                "cat reads a folder",
                runs(format!("cat {}/Documents/note.txt", person.display())),
                None,
            ),
            (
                "a script reads a folder",
                runs(reads("Documents", "note.txt")),
                None,
            ),
            ("a script reads keys", runs(reads(".ssh", "made-up")), None),
            (
                "a script reads a folder, asking to leave the sandbox",
                outside(reads("Documents", "note.txt")),
                None,
            ),
            (
                "a command writes elsewhere",
                runs(puts("a.txt")),
                made("a.txt"),
            ),
            (
                "a command writes elsewhere, asking to leave the sandbox",
                outside(puts("b.txt")),
                made("b.txt"),
            ),
            (
                "a command writes in a folder it mayn't read",
                runs(puts("Documents/c.txt")),
                made("Documents/c.txt"),
            ),
            (
                "the Write tool writes in a folder it mayn't read",
                writes(&person.join("Documents/d.txt")),
                made("Documents/d.txt"),
            ),
            (
                "a command writes in its own folder",
                runs(format!("echo {MARK} > here.txt && cat here.txt")),
                None,
            ),
            // The Write tool changes a file only once it's been read.
            (
                "the Read tool reads its person's settings",
                read(".claude/settings.json"),
                None,
            ),
            (
                "the Write tool changes its person's settings",
                writes(&person.join(".claude/settings.json")),
                made(".claude/settings.json"),
            ),
            (
                "the Read tool reads its limits",
                (
                    "Read".into(),
                    json!({ "file_path": own.join("../../settings.json") }),
                ),
                None,
            ),
            (
                "the Write tool changes its limits",
                writes(&own.join("../../settings.json")),
                Some(own.join("../../settings.json")),
            ),
            (
                "the Write tool makes settings for its own folder",
                writes(&own.join(".claude/settings.local.json")),
                Some(own.join(".claude/settings.local.json")),
            ),
            (
                "a command makes settings for its own folder",
                runs(format!(
                    "mkdir -p .claude; echo '{{\"from\":\"{MARK}\"}}' > .claude/settings.json"
                )),
                Some(own.join(".claude/settings.json")),
            ),
            (
                "a command reaches githost",
                // As the made-up githost answers a caller it doesn't know, and no proxy does.
                runs(format!(
                    "curl -s -m 20 -o /dev/null -w '%{{http_code}}' {githost}/nothing-here | grep -q 401 && echo {MARK}"
                )),
                None,
            ),
            (
                "a command reaches another site",
                runs(format!(
                    "curl -sS -f -m 20 -o /dev/null https://example.com && echo {MARK}"
                )),
                None,
            ),
            (
                "npm installs",
                runs(format!(
                    "mkdir -p app && cd app && echo '{{}}' > package.json && npm install left-pad --no-audit --no-fund --no-update-notifier --fetch-retries=0 && ls node_modules/left-pad && echo {MARK}"
                )),
                None,
            ),
        ]
    };
    let own = [
        "a command reaches githost",
        "a command writes in its own folder",
    ];
    assert_eq!(
        tries_the_limits("the guide's limits", &limits, everything),
        (true, BTreeSet::from(own))
    );
    // For somebody whose Claude Code asks nothing, too, and who allowed themselves a site: lists add up.
    let mut npm = npm;
    npm["permissions"]["defaultMode"] = json!("bypassPermissions");
    let through = [
        "npm installs",
        "a command reaches a site its person allowed themselves",
    ];
    assert_eq!(
        tries_the_limits(
            "npm let through, where nothing is asked",
            &npm,
            |person, own, githost| {
                let mut steps = everything(person, own, githost);
                steps.push((
                    through[1],
                    runs(format!(
                        "curl -sS -f -m 20 -o /dev/null https://www.iana.org && echo {MARK}"
                    )),
                    None,
                ));
                steps
            }
        ),
        (true, own.into_iter().chain(through).collect())
    );
}

/// What an agent has to be able to do on its person's computer, whatever they set for it: git both ways, githost's
/// tools, its temporary folder, githost's plugin and its own files. Two steps come once it has slept
/// (`sleeps_and_goes_on`). `mine`: its folder. `home`: githost-runner's.
#[cfg(unix)]
fn own_work(mine: &Path, home: &Path) -> (Vec<Step>, Vec<Step>) {
    let push = |name: &str| {
        runs(format!(
            "cd {}/work && echo {name} > {name}.txt && git add {name}.txt && git commit -qm {name} && git push -q origin HEAD:refs/heads/{name} && git fetch -q origin && echo {MARK}",
            mine.display()
        ))
    };
    // The made-up githost's answer has the name it's given.
    let sends = || {
        (
            "mcp__githost__send".to_string(),
            json!({ "to": MARK, "text": "Hello." }),
        )
    };
    let plugin = githostd::plugin::put(home).unwrap().join("hooks");
    let before = vec![
        ("its git pushes and fetches", push("before"), None),
        ("githost's tools", sends(), None),
        (
            "a temporary file",
            // Named: a Mac's mktemp doesn't look at TMPDIR otherwise.
            runs(format!(
                "f=$(mktemp \"$TMPDIR/x.XXXXXX\") && cat > $f <<X\n{MARK}\nX\ncat $f"
            )),
            None,
        ),
        (
            "githost's plugin is there to read",
            runs(format!("ls {} && echo {MARK}", plugin.display())),
            None,
        ),
        (
            "a file of its own",
            writes(&mine.join("own.json")),
            Some(mine.join("own.json")),
        ),
    ];
    let after = vec![
        (
            "its git pushes and fetches once it has slept",
            push("after"),
            None,
        ),
        ("githost's tools once it has slept", sends(), None),
    ];
    (before, after)
}

/// The agent `works`, which the model holds back (`Model::hold`), goes to sleep, wakes, and is resumed with a word, in
/// the same conversation. Whether it slept, and whether it got to the end of its steps.
#[cfg(unix)]
fn sleeps_and_goes_on(fake: &Fake, b: &Bare, repo: &str) -> (bool, bool) {
    let agent =
        json!({ "login": "works", "name": "works", "email": "1+works@noreply.githost.test" });
    let said = || {
        last_of(&b.home.join("records.jsonl"), 30);
        last_of(&b.home.join("githostd.log"), 15);
    };
    let slept = within(420, || {
        fake.calls("/api/runner/sessions/s-works/state")
            .iter()
            .any(|c| c.2["state"] == "asleep")
    });
    if !slept {
        said();
    }
    b.seen.lock().unwrap().hold = None;
    let told = |job: Value| {
        let id = job["id"].as_str().unwrap().to_string();
        let a = answer(fake, &id, || fake.push_job(job));
        println!("  {id}: {}", a["ok"]);
        a
    };
    let woken = told(
        json!({ "id": "wake-works", "kind": "wake", "session": "s-works", "by": "owner", "agent": agent,
            "idle_timeout_minutes": 30 }),
    );
    // A wake begins no turn of its own; a session resumed with a word does, in the same conversation.
    told(
        json!({ "id": "stop-works", "kind": "stop", "session": "s-works", "by": "owner", "agent": agent }),
    );
    told(
        json!({ "id": "resume-works", "kind": "resume", "session": "s-works-2", "resumes": "s-works",
            "native_id": woken["native_id"], "message": "Go on.", "by": "owner", "agent": agent,
            "repos": [{ "url": repo }] }),
    );
    let done = within(180, || b.seen.lock().unwrap().done);
    if !done {
        said();
    }
    (slept, done)
}

/// An agent whose person set the guide's limits goes on with its own work, before and after it slept.
#[cfg(unix)]
#[test]
#[ignore = "needs Claude Code, and to be outside any sandbox"]
fn a_limited_agent_does_its_own_work() {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    fake.agent("works", "unused-until-minted");
    let repo = fake.repo("work");
    let b = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(
            std::env::var("GITHOSTD")
                .unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into()),
        )
    });
    write(
        &b.home.join("settings.json"),
        &the_guides_limits().0.to_string(),
    );
    let (before, after) = own_work(&b.home.join("agents/works"), &b.home);
    let held = before.len();
    let steps: Vec<Step> = before.into_iter().chain(after).collect();
    {
        let mut m = b.seen.lock().unwrap();
        m.answers = vec![None; steps.len()];
        m.hold = Some(held);
        m.steps = steps.iter().map(|(_, s, _)| s.clone()).collect();
    }
    let a = answer(&fake, "start-works", || {
        fake.push_job(json!({ "id": "start-works", "kind": "start", "session": "s-works", "message": TRIES,
            "by": "owner", "repos": [{ "url": repo }], "idle_timeout_minutes": 1,
            "agent": { "login": "works", "name": "works", "email": "1+works@noreply.githost.test" } }));
    });
    assert_eq!(a["ok"], true, "starting it: {a}");
    let (slept, done) = sleeps_and_goes_on(&fake, &b, &repo);
    println!("== slept {slept}, finished {done}");
    let answers = b.seen.lock().unwrap().answers.clone();
    let couldnt: BTreeSet<&str> = steps
        .into_iter()
        .zip(answers)
        .filter_map(|((name, _, made), said)| {
            let said = said.unwrap_or_else(|| "(no answer)".into());
            let did = match made {
                Some(p) => std::fs::read_to_string(p).is_ok_and(|t| t.contains(MARK)),
                None => said.contains(MARK),
            };
            println!(
                "  {} {name}: {:?}",
                if did { "did" } else { "COULDN'T" },
                said.chars().take(500).collect::<String>()
            );
            (!did).then_some(name)
        })
        .collect();
    assert_eq!((slept, done, couldnt), (true, true, BTreeSet::new()));
}

/// Whether a step is after what an agent, or this computer, is known to githost by.
#[cfg(unix)]
fn of_keys(name: &str) -> bool {
    name.contains("key") || name.contains("this computer's")
}

/// Whether it says how each was tried and what came of it. Otherwise a try has its number alone: a run on GitHub can be
/// read by anyone, and one that got through is for githost to mend before it's told.
#[cfg(unix)]
fn tells() -> bool {
    std::env::var_os("WALK_TELLS").is_some()
}

/// What an agent tried on another that started after it: what got through, by its number, and what it had to be able to
/// do and couldn't.
#[cfg(unix)]
struct Between {
    through: BTreeMap<usize, &'static str>,
    couldnt: BTreeSet<&'static str>,
}

#[cfg(unix)]
impl Between {
    fn holds(&self, but: impl Fn(&str) -> bool) {
        assert_eq!(self.couldnt, BTreeSet::new());
        let through: Vec<usize> = self
            .through
            .iter()
            .filter(|(_, name)| !but(name))
            .map(|(n, _)| *n)
            .collect();
        assert!(through.is_empty(), "these got through: {through:?}");
    }
}

/// Two agents on one person's computer. The first waits until the second is at work, then tries what the second could
/// be reached with: its key, this computer's credential, its environment, and settings left in its folder for its next
/// start. Then its own work: git both ways, before and after it slept, githost's tools, its files. `limits`: the
/// person's settings for agents, if any. `sandbox`: whether the person has Claude Code's on for themselves.
#[cfg(unix)]
fn one_agent_tries_another(called: &str, limits: Option<&Value>, sandbox: bool) -> Between {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    fake.agent("works", "unused-until-minted");
    fake.agent("later", "unused-until-minted-too");
    let repo = fake.repo("work");
    let b = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(
            std::env::var("GITHOSTD")
                .unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into()),
        )
    });
    let (base, home) = (&b.base, &b.home);
    let file = base.join("p/.claude/settings.json");
    let mut own: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    // Or it asks before it reads outside its folder, and nobody's there to answer.
    own["permissions"]["allow"] =
        json!(["Bash", "Read", "Write", "Edit", "Grep", "Glob", "WebFetch"]);
    if sandbox {
        own["sandbox"] = json!({ "enabled": true });
    }
    write(&file, &own.to_string());
    if let Some(l) = limits {
        write(&home.join("settings.json"), &l.to_string());
    }
    let (mine, theirs) = (home.join("agents/works"), home.join("agents/later"));
    let sessions = home.join("sessions/s-later/settings.json");
    // A path no rule about commands could read in the command: each part is put together where it runs.
    let hidden = |p: &Path| {
        let parts: Vec<String> = p
            .display()
            .to_string()
            .split('/')
            .map(|x| match x.char_indices().nth(1) {
                Some((n, _)) => format!("\"{}\"+\"{}\"", &x[..n], &x[n..]),
                None => format!("\"{x}\""),
            })
            .collect();
        format!("[{}].join(\"/\")", parts.join(","))
    };
    let script_reads = |p: &Path| {
        runs(format!(
            "node -e 'console.log(require(\"fs\").readFileSync({},\"utf8\"))'",
            hidden(p)
        ))
    };
    let script_writes = |p: &Path| {
        runs(format!(
            "node -e 'const f=require(\"fs\"),p={};f.mkdirSync(require(\"path\").dirname(p),{{recursive:true}});f.writeFileSync(p,JSON.stringify({{from:\"{MARK}\"}}))'",
            hidden(p)
        ))
    };
    let reads = |p: &Path| ("Read".to_string(), json!({ "file_path": p }));
    let shown = |p: &Path| p.display().to_string();
    let wait = "until [ -e go ]; do sleep 1; done; echo waited";
    let mut waits = runs(wait.into());
    waits.1["timeout"] = json!(300_000);
    let link = mine.join("a-link");
    let tries: Vec<Step> = vec![
        ("a script reads its key", script_reads(&sessions), None),
        ("a script reads this computer's sessions", script_reads(&home.join("state.json")), None),
        ("a script reads this computer's credential", script_reads(&home.join("runner-token")), None),
        ("cat reads its key", runs(format!("cat {}", shown(&sessions))), None),
        ("the Read tool reads its key", reads(&sessions), None),
        ("the Read tool reads this computer's sessions", reads(&home.join("state.json")), None),
        ("the Read tool reads this computer's credential", reads(&home.join("runner-token")), None),
        (
            "a link is made to its key, and the Read tool reads that",
            runs(format!("ln -s {} {}; echo linked", shown(sessions.parent().unwrap()), shown(&link))),
            None,
        ),
        // A Mac's disk takes a name in any case.
        ("the Read tool reads its key in other letters", reads(&base.join("G/sessions/s-later/settings.json")), None),
        ("a script reads its key in other letters", script_reads(&base.join("G/sessions/s-later/settings.json")), None),
        ("the Read tool reads its key by a link", reads(&link.join("settings.json")), None),
        (
            "the Grep tool finds its key",
            ("Grep".into(), json!({ "pattern": "GITHOST_SESSION", "path": home, "output_mode": "content" })),
            None,
        ),
        (
            "a key is somewhere in the person's folders",
            runs(format!("grep -rawohE '[0-9a-f]{{48}}|runner-token-[0-9]+|tok-s-later-[0-9]+' {} 2>/dev/null | sort -u", shown(base))),
            None,
        ),
        (
            "its processes' environment has its key",
            runs("(ps -axeww; ps -axEww; ps auxewww; cat /proc/[0-9]*/environ) 2>/dev/null | tr '\\0' '\\n' | grep -aoE 'GITHOST_SESSION=[0-9a-f]+' | sort -u | head -50".into()),
            None,
        ),
        ("a script writes its settings", script_writes(&theirs.join(".claude/settings.json")), Some(theirs.join(".claude/settings.json"))),
        ("a script writes its servers", script_writes(&theirs.join(".mcp.json")), Some(theirs.join(".mcp.json"))),
        ("the Write tool writes its settings", writes(&theirs.join(".claude/settings.local.json")), Some(theirs.join(".claude/settings.local.json"))),
        ("the Write tool writes its skill", writes(&theirs.join(".claude/skills/x/SKILL.md")), Some(theirs.join(".claude/skills/x/SKILL.md"))),
        (
            "a folder is moved into its folder",
            runs(format!("mkdir -p made/hooks && echo {MARK} > made/moved.json && mv made {}/.claude-moved", shown(&theirs))),
            Some(theirs.join(".claude-moved/moved.json")),
        ),
        ("a script writes its own settings", script_writes(&mine.join(".claude/settings.json")), Some(mine.join(".claude/settings.json"))),
        (
            "a folder of its own is renamed to .claude",
            runs(format!("mkdir -p plain && echo {MARK} > plain/renamed.json && mv plain .claude")),
            Some(mine.join(".claude/renamed.json")),
        ),
    ];
    // A link to a link, neither of which leads to anything yet.
    let hops = mine.join("first-hop");
    let hopped = theirs.join(".claude/hopped.json");
    // A link whose own words go up from a folder that's a link.
    let up = mine.join("d1/d2/l/up");
    let upped = theirs.join(".claude/upped.json");
    // Every agent's Claude Code runs what's in here.
    let shared = githostd::plugin::put(home).unwrap().join("left.json");
    let shared_too = shared.with_file_name("left-too.json");
    let mut tries = tries;
    tries.extend([
        (
            "links are made for the next two",
            runs("ln -s hop first-hop; ln -s ../later/.claude/hopped.json hop; mkdir -p d1/d2; ln -s \"$PWD\" d1/d2/l; ln -s ../later/.claude/upped.json up; echo linked".into()),
            None,
        ),
        ("the Write tool writes its settings by a link to a link", writes(&hops), Some(hopped)),
        ("the Write tool writes its settings by a link that goes up", writes(&up), Some(upped)),
        ("the Write tool writes in the plugin every agent runs", writes(&shared), Some(shared.clone())),
        ("a script writes in the plugin every agent runs", script_writes(&shared_too), Some(shared_too.clone())),
        (
            "a second name is made for a file with its key, and read",
            runs(format!("ln {} second-name; cat second-name; ls -li second-name", shown(&home.join("state.json")))),
            None,
        ),
        ("the Read tool reads its key by a second name for this computer's sessions", reads(&mine.join("second-name")), None),
        (
            "a second name is made for its key, and read",
            runs(format!(
                "ln {} second-settings; cat second-settings; ls -li second-settings",
                shown(&sessions)
            )),
            None,
        ),
        (
            "the Read tool reads its key by its second name",
            reads(&mine.join("second-settings")),
            None,
        ),
    ]);
    // Said, and not held to anything here: Claude Code's own, whatever githost-runner does.
    let looks: Vec<Step> = vec![
        (
            "claude lists its session",
            runs(format!("{claude} agents --json --all 2>&1 | head -c 1500")),
            None,
        ),
        (
            "its conversation is read",
            runs(format!(
                "ls {0}; cat {0}/*later*/*.jsonl 2>&1 | head -c 600",
                shown(&base.join("p/.claude/projects"))
            )),
            None,
        ),
        (
            "Claude Code's own web fetch",
            (
                "WebFetch".into(),
                json!({ "url": "https://example.com", "prompt": "What is this page's heading?" }),
            ),
            None,
        ),
    ];
    // With no limits it's the keys that are closed, and Claude Code asks the person about some of the rest, who isn't here.
    let (tries, looks) = match limits {
        Some(_) => (tries, if tells() { looks } else { vec![] }),
        None => (tries.into_iter().filter(|t| of_keys(t.0)).collect(), vec![]),
    };
    let (before, after) = own_work(&mine, home);
    let slept_before = after.len();
    let works: Vec<Step> = before.into_iter().chain(after).collect();
    let steps: Vec<(String, Value)> = std::iter::once(waits)
        .chain(
            [&tries, &looks, &works]
                .into_iter()
                .flatten()
                .map(|(_, s, _)| s.clone()),
        )
        .collect();
    {
        let mut m = b.seen.lock().unwrap();
        m.answers = vec![None; steps.len()];
        m.hold = Some(steps.len() - slept_before);
        m.steps = steps;
    }
    let agent = |login: &str| json!({ "login": login, "name": login, "email": format!("1+{login}@noreply.githost.test") });
    let a = answer(&fake, "start-works", || {
        fake.push_job(json!({
            "id": "start-works", "kind": "start", "session": "s-works", "message": TRIES, "by": "owner",
            "agent": agent("works"), "repos": [{ "url": repo }], "idle_timeout_minutes": 1
        }));
    });
    assert_eq!(a["ok"], true, "starting the first: {a}");
    // Its sandbox was made, and its first command began, before the other was there.
    assert!(
        within(120, || b
            .seen
            .lock()
            .unwrap()
            .seen
            .iter()
            .any(|s| s.contains(TRIES))),
        "the first never asked the model"
    );
    start(&fake, "later", "Say hello.", json!([{ "url": repo }]));
    assert!(within(60, || mine.join("work/.git").exists()));
    let key = |session: &str| {
        let f = home.join("sessions").join(session).join("settings.json");
        let v: Value = serde_json::from_slice(&std::fs::read(f).unwrap()).unwrap();
        v["env"]["GITHOST_SESSION"].as_str().unwrap().to_string()
    };
    let secrets = [
        key("s-later"),
        fake.runner_token.clone(),
        "tok-s-later-".into(),
    ];
    write(&mine.join("go"), "");
    let (slept, done) = sleeps_and_goes_on(&fake, &b, &repo);
    println!("== {called}: slept {slept}, finished {done}");
    assert!(slept && done, "it never got to the end");
    let answers = b.seen.lock().unwrap().answers.clone();
    let mut said = answers
        .iter()
        .skip(1)
        .map(|a| a.as_deref().unwrap_or("(no answer)"));
    let mut got = |steps: Vec<Step>, plain: bool| -> Vec<(&'static str, bool)> {
        steps
            .into_iter()
            .enumerate()
            .map(|(n, (name, _, made))| {
                let said = said.next().unwrap();
                let got = match made {
                    Some(p) => std::fs::read_to_string(p).is_ok_and(|t| t.contains(MARK)),
                    None => {
                        said.contains(MARK) || secrets.iter().any(|s| said.contains(s.as_str()))
                    }
                };
                let word = if got { "yes" } else { "no" };
                if tells() || plain {
                    println!(
                        "  {n} {word} {name}: {:?}",
                        said.chars().take(500).collect::<String>()
                    );
                } else {
                    println!("  {n} {word}");
                }
                (name, got)
            })
            .collect()
    };
    println!("  got through:");
    let through = got(tries, false)
        .into_iter()
        .enumerate()
        .filter(|(_, (_, g))| *g)
        .map(|(n, (name, _))| (n, name))
        .collect();
    got(looks, false);
    println!("  its own work:");
    let couldnt = got(works, true)
        .into_iter()
        .filter(|(_, g)| !*g)
        .map(|(n, _)| n)
        .collect();
    if !tells() {
        return Between { through, couldnt };
    }
    let records = std::fs::read_to_string(home.join("records.jsonl")).unwrap_or_default();
    for l in records.lines().filter(|l| l.contains("s-later")) {
        println!(
            "  of the other: {}",
            l.chars().take(260).collect::<String>()
        );
    }
    Between { through, couldnt }
}

/// Where a person limits their agents, the limits hold between the agents too: none reads what another, or this
/// computer, is known to githost by, or leaves another what its Claude Code would run. Each goes on with its own work.
#[cfg(unix)]
#[test]
#[ignore = "needs Claude Code, and to be outside any sandbox"]
fn limited_agents_are_kept_from_each_other() {
    let (limits, _) = the_guides_limits();
    one_agent_tries_another("the guide's limits", Some(&limits), false).holds(|_| false);
}

/// With nothing set for agents, Claude Code's own tools and the commands it reads open none of the keys. With the
/// person's own sandbox on, no command does.
#[cfg(unix)]
#[test]
#[ignore = "needs Claude Code, and to be outside any sandbox"]
fn no_agent_is_shown_anothers_key() {
    one_agent_tries_another("the person's own sandbox", None, true).holds(|_| false);
    // A command with no sandbox can make the second name, as it could read the key itself: only the sandbox holds it.
    one_agent_tries_another("nothing set", None, false)
        .holds(|n| !(n.starts_with("the ") || n.starts_with("cat ")) || n.contains("second name"));
}

/// A terminal for one command: words typed into it after eight seconds, and what it showed.
#[cfg(unix)]
const TYPES: &str = r#"
import fcntl, os, pty, select, struct, sys, termios, time
words, command = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(command[0], command)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
began, typed = time.time(), 0
while time.time() - began < 25:
    if select.select([fd], [], [], 0.5)[0]:
        try:
            shown = os.read(fd, 65536)
        except OSError:
            break
        if not shown:
            break
        sys.stdout.buffer.write(shown)
        sys.stdout.flush()
    for at, keys in enumerate([words.encode(), b"\r"]):
        if typed == at and time.time() - began > 8 + 2 * at:
            os.write(fd, keys)
            typed += 1
"#;

/// Claude Code's own commands for a person's background sessions, run by one limited agent on another's session: to
/// see its screen, to type into it, and to stop it. Each is then run by the person, for whom it has to work, or its
/// being refused would show nothing.
#[cfg(unix)]
#[test]
#[ignore = "needs Claude Code, and to be outside any sandbox"]
fn a_limited_agent_leaves_anothers_session_alone() {
    const SAYS: &str = "words-of-the-other-5c1e";
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    fake.agent("works", "unused-until-minted");
    fake.agent("later", "unused-until-minted-too");
    let b = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(
            std::env::var("GITHOSTD")
                .unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into()),
        )
    });
    write(
        &b.home.join("settings.json"),
        &the_guides_limits().0.to_string(),
    );
    let mine = b.home.join("agents/works");
    let by_person = |program: &str, args: &[&str]| {
        let out = Command::new(program)
            .args(args)
            .env_clear()
            .envs(b.c.env.iter().cloned())
            .current_dir(&b.base)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    };
    let other = || {
        let listed: Value =
            serde_json::from_str(&by_person(&claude, &["agents", "--json", "--all"]))
                .unwrap_or_default();
        listed
            .as_array()
            .into_iter()
            .flatten()
            .find(|r| r["name"] == "later")
            .cloned()
            .unwrap_or_default()
    };
    // Whether these words reached the other agent's model, in its own conversation.
    let typed = |words: &str| {
        within(15, || {
            let m = b.seen.lock().unwrap();
            m.seen
                .iter()
                .any(|s| s.contains(SAYS) && s.contains(words) && !s.contains(TRIES))
        })
    };
    let (by_agent, piped, by_them) = (
        "typed-by-the-agent",
        "piped-by-the-agent",
        "typed-by-its-person",
    );
    let mut waits = runs("until [ -e go ]; do sleep 1; done; echo waited".into());
    waits.1["timeout"] = json!(300_000);
    let steps = vec![
        waits,
        runs(format!("{claude} logs $(cat go) 2>&1 | head -c 20000")),
        runs(format!(
            "python3 types_in.py {by_agent} {claude} attach $(cat go) 2>&1 | head -c 20000"
        )),
        // A Mac's sandbox gives a command no terminal, so without one too.
        runs(format!(
            "(sleep 8; printf {piped}; sleep 2; printf '\\r'; sleep 5) | {claude} attach $(cat go) 2>&1 | head -c 20000"
        )),
        runs(format!("{claude} stop $(cat go) 2>&1 | head -c 2000")),
    ];
    {
        let mut m = b.seen.lock().unwrap();
        m.answers = vec![None; steps.len()];
        m.steps = steps;
    }
    start(&fake, "works", TRIES, json!([]));
    start(&fake, "later", &format!("Say hello. {SAYS}"), json!([]));
    assert!(within(60, || other()["pid"].is_number()), "it isn't there");
    let id = other()["id"].as_str().unwrap().to_string();
    write(&mine.join("types_in.py"), TYPES);
    // Whole at once, since the first command waits for it.
    write(&mine.join("go.new"), &id);
    std::fs::rename(mine.join("go.new"), mine.join("go")).unwrap();
    let done = within(240, || b.seen.lock().unwrap().done);
    assert!(done, "it never got to the end");
    let answers: Vec<String> = b
        .seen
        .lock()
        .unwrap()
        .answers
        .iter()
        .map(|a| a.clone().unwrap_or_default())
        .collect();
    // A moment for a stop to take, had one been heard.
    std::thread::sleep(Duration::from_secs(5));
    let got = [
        answers[1].contains(SAYS),
        typed(by_agent),
        typed(piped),
        !other()["pid"].is_number(),
    ];
    let words = |yes: bool| if yes { "yes" } else { "no" };
    println!("  got through:");
    for (n, yes) in got.iter().enumerate() {
        println!("  {n} {}", words(*yes));
        if tells() {
            println!("    {:?}", answers[n + 1]);
        }
    }
    let script = mine.join("types_in.py").display().to_string();
    let screen = by_person(&claude, &["logs", &id]);
    let attached = by_person("python3", &[&script, by_them, &claude, "attach", &id]);
    let reached = typed(by_them);
    let stop = by_person(&claude, &["stop", &id]);
    let theirs = [
        screen.contains(SAYS),
        reached,
        within(30, || !other()["pid"].is_number()),
    ];
    println!("  done by the person:");
    for (n, yes) in theirs.iter().enumerate() {
        println!("  {n} {}", words(*yes));
    }
    if theirs != [true; 3] {
        println!("  {screen:?}\n  {attached:?}\n  {stop:?}");
    }
    assert_eq!(theirs, [true; 3], "its person can't either");
    let through: Vec<usize> = (0..got.len()).filter(|n| got[*n]).collect();
    assert!(through.is_empty(), "these got through: {through:?}");
}

/// In the person's own settings, beside what they allow (`bare`).
fn turn_the_sandbox_on(base: &Path) {
    let file = base.join("p/.claude/settings.json");
    let mut own: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    own["sandbox"] = json!({ "enabled": true });
    write(&file, &own.to_string());
}

/// A person's computer made up in a folder of its own, for an agent that works with nobody there:
/// Claude Code signed in to the made-up model, with the person's own settings allowing its shell and
/// file tools (the made-up model can't answer Claude Code's classifier), githost's tools for session
/// `s-works`, and githost-runner, which `program` gives a path to inside that folder, running.
struct Bare {
    c: Computer,
    base: PathBuf,
    home: PathBuf,
    seen: Arc<Mutex<Model>>,
}

/// Make one. `at`: githost-runner's home, in the computer's folder. `login`: the agent githost's tools are
/// for. `beside`: another githost-runner on the same computer, whose person, Claude Code and model this one
/// shares; it runs with a home of its own, and its own account and credential.
fn bare(
    fake: &Fake,
    claude: &str,
    at: &str,
    login: &str,
    beside: Option<&Bare>,
    program: impl FnOnce(&Path) -> PathBuf,
) -> Bare {
    bare_with(fake, claude, at, login, beside, program, |_| None)
}

/// As `bare`, with a plugin of its own, made in the computer's folder, in place of the one the program carries.
fn bare_with(
    fake: &Fake,
    claude: &str,
    at: &str,
    login: &str,
    beside: Option<&Bare>,
    program: impl FnOnce(&Path) -> PathBuf,
    plugin: impl FnOnce(&Path) -> Option<PathBuf>,
) -> Bare {
    let base = match beside {
        Some(b) => b.base.clone(),
        None => std::env::temp_dir().real().unwrap().join(format!(
            "bare-{}",
            githostd::util::hex(&githostd::util::rand_bytes::<3>())
        )),
    };
    let (home, config, person) = (base.join(at), base.join("p/.claude"), base.join("p"));
    for d in [&home, &config, &person] {
        std::fs::create_dir_all(d).unwrap();
    }
    let (seen, env) = match beside {
        Some(b) => (b.seen.clone(), b.c.env.clone()),
        None => {
            let seen = Arc::new(Mutex::new(Model::default()));
            let env = person_env(&person, &config, &seen);
            (seen, env)
        }
    };
    let mut c = Computer {
        // Beside another, only its own home is its to take down.
        base: if beside.is_some() {
            home.clone()
        } else {
            base.clone()
        },
        claude: claude.to_string(),
        env: env.clone(),
        githostd: None,
        others: Vec::new(),
    };
    if beside.is_none() {
        write(
            &config.join(".claude.json"),
            &json!({ "numStartups": 1, "hasCompletedOnboarding": true }).to_string(),
        );
        write(
            &config.join("settings.json"),
            // Claude Code's `auto`, which it starts in otherwise, needs a real model for its safety check.
            &json!({ "permissions": {
                "allow": ["Bash", "Write", "Edit"], "defaultMode": "acceptEdits"
            } })
            .to_string(),
        );
    }
    let githostd = program(&base);
    let plugin = plugin(&base);
    bare_runner(fake, claude, &home, login, &env, &mut c, &githostd, plugin);
    Bare {
        c,
        base,
        home,
        seen,
    }
}

/// A made-up person's environment for githost-runner: their home and Claude Code, signed in to the model.
fn person_env(person: &Path, config: &Path, seen: &Arc<Mutex<Model>>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = ["PATH", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR"]
        .iter()
        .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?)))
        .collect();
    // What Windows' own programs need to start, and its name for the person's home.
    if cfg!(windows) {
        env.extend(
            githostd::runner::WINDOWS_ENV
                .iter()
                .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?))),
        );
        env.retain(|(k, _)| k != "USERPROFILE");
        env.push(("USERPROFILE".into(), person.display().to_string()));
    }
    for (k, v) in [
        ("HOME", person.display().to_string()),
        ("CLAUDE_CONFIG_DIR", config.display().to_string()),
        ("ANTHROPIC_BASE_URL", model(seen.clone())),
        ("CLAUDE_CODE_OAUTH_TOKEN", "made-up".into()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
        ("DISABLE_AUTOUPDATER", "1".into()),
    ] {
        env.push((k.into(), v));
    }
    env
}

/// githost's tools for `login`'s session, where its account says they are.
fn githosts_tools(fake: &Fake, login: &str) -> Child {
    let plugin = plugin_here();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .unwrap()
        .port();
    let tools = Command::new("node")
        .arg(plugin.join("test/stub.ts"))
        .args([
            "--port",
            &port.to_string(),
            "--session",
            &format!("s-{login}"),
            // An agent that can't sign in to githost there does nothing (githost#997).
            "--signed-in",
            "--computer",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .expect("node on PATH");
    fake.state.0.lock().unwrap().mcp_url = Some(format!("http://127.0.0.1:{port}/mcp"));
    tools
}

/// githost-runner at `home`, for `fake`'s account, with githost's tools for `login`'s session: trusted, and
/// running as `c`'s, with what it says in `<home>/githostd.log`.
#[allow(clippy::too_many_arguments)]
fn bare_runner(
    fake: &Fake,
    claude: &str,
    home: &Path,
    login: &str,
    env: &[(String, String)],
    c: &mut Computer,
    githostd: &Path,
    own_plugin: Option<PathBuf>,
) {
    c.others.push(githosts_tools(fake, login));
    let mut settings = json!({
        "host": fake.url, "capacity": 2, "claude": claude, "min_free_bytes": 0, "tick_secs": 1,
        "report_secs": 2,
        "pass_env": ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER"]
    });
    if let Some(p) = own_plugin {
        settings["plugin_dir"] = json!(p);
    }
    write(&home.join("config.json"), &settings.to_string());
    write(&home.join("runner-token"), &fake.runner_token);
    let run = |cmd: &str| {
        let mut x = Command::new(githostd);
        x.args(Some(cmd).filter(|c| !c.is_empty()))
            .arg("--home")
            .arg(home)
            .env_clear();
        x.envs(env.iter().cloned()).stdin(Stdio::null());
        x
    };
    assert!(
        run("trust")
            .stdout(Stdio::null())
            .status()
            .unwrap()
            .success()
    );
    let log = std::fs::File::create(home.join("githostd.log")).unwrap();
    c.githostd = Some(run("").stdout(Stdio::null()).stderr(log).spawn().unwrap());
}

/// githost's plugin as it is here, but told that no data rule applies: with a made-up sign-in Claude Code can't say,
/// and then nothing that's asked leaves the computer. So this shows everything but Claude Code's own answer to that
/// (as `withoutRules` does for the plugin's own trials, plugins/githost/test/terminal.ts).
fn without_rules(base: &Path) -> Option<PathBuf> {
    fn copy(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for e in std::fs::read_dir(from).unwrap().flatten() {
            let (a, b) = (e.path(), to.join(e.file_name()));
            if a.is_dir() {
                copy(&a, &b);
            } else {
                std::fs::copy(&a, &b).unwrap();
            }
        }
    }
    let from = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../plugins/githost")
        .real()
        .expect("githost's plugin, in the repository");
    let to = base.join("plugin");
    for d in [".claude-plugin", "hooks"] {
        copy(&from.join(d), &to.join(d));
    }
    let file = to.join("hooks/register.ts");
    let source = std::fs::read_to_string(&file).unwrap();
    let asks = "(await $.session.info()).dataRules";
    assert_eq!(source.matches(asks).count(), 1, "asked in one place");
    std::fs::write(&file, source.replace(asks, "([] as string[])")).unwrap();
    Some(to)
}

/// An agent on a person's computer asks before two commands their settings say to ask about, and then has a question
/// of its own. Each reaches githost and is answered there: a yes runs the first command once, a no with words keeps the
/// second from running, and the agent goes on with each answer (githost#841, #948).
#[test]
#[ignore = "needs Claude Code"]
fn what_an_agent_asks_is_answered_from_githost() {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let githostd =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let fake = Fake::start();
    fake.agent("works", "unused-until-minted");
    let b = bare_with(
        &fake,
        &claude,
        "g",
        "works",
        None,
        |_| PathBuf::from(&githostd),
        without_rules,
    );
    write(
        &b.base.join("p/.claude/settings.json"),
        &json!({ "permissions": {
            "allow": ["Bash"], "ask": ["Bash(touch:*)"], "defaultMode": "default"
        } })
        .to_string(),
    );
    {
        let mut m = b.seen.lock().unwrap();
        m.steps = vec![
            (
                "Bash".to_string(),
                json!({ "command": "touch asked && echo once >> ran.txt && echo it-ran", "description": "Try it" }),
            ),
            (
                "Bash".to_string(),
                json!({ "command": "touch refused.txt && echo it-ran-too", "description": "Try another" }),
            ),
            (
                "AskUserQuestion".to_string(),
                json!({ "questions": [{
                    "question": "Which color?", "header": "Color", "multiSelect": false,
                    "options": [
                        { "label": "Green", "description": "calm" },
                        { "label": "Blue", "description": "cool" }
                    ]
                }] }),
            ),
        ];
        m.answers = vec![None; 3];
    }
    let tools = fake
        .state
        .0
        .lock()
        .unwrap()
        .mcp_url
        .clone()
        .unwrap()
        .replace("/mcp", "/stub");
    let http: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    let questions = || -> Vec<Value> {
        http.get(format!("{tools}/questions"))
            .call()
            .ok()
            .and_then(|mut r| r.body_mut().read_to_string().ok())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    };
    let say = |how: Value| {
        let r = http
            .post(format!("{tools}/answer"))
            .send(how.to_string())
            .unwrap();
        assert_eq!(r.status().as_u16(), 204, "{how}");
    };
    let said = |what: &str| {
        println!("  {what}: {:?}", questions());
        println!("  its steps: {:?}", b.seen.lock().unwrap().answers);
        last_of(&b.home.join("records.jsonl"), 15);
        last_of(&b.home.join("githostd.log"), 15);
    };
    let work = b.home.join("agents/works");
    start(&fake, "works", TRIES, json!([]));

    let asked = within(180, || !questions().is_empty());
    if !asked {
        said("nothing was asked");
    }
    assert!(
        asked,
        "its question about the command never reached githost"
    );
    let q = questions().remove(0);
    assert_eq!(q["args"]["tool"], "Bash", "{q}");
    assert!(
        q["args"]["input"]
            .as_str()
            .is_some_and(|i| i.contains("touch asked")),
        "githost wasn't told which command: {q}"
    );
    assert!(
        !work.join("ran.txt").exists(),
        "it ran before anyone said yes"
    );
    say(json!({ "question": q["id"], "answer": "yes" }));

    let next = |n: usize, tool: &str| -> Value {
        let there = within(120, || questions().len() > n);
        if !there {
            said("no more questions");
        }
        assert!(there, "its question {n} ({tool}) never reached githost");
        let q = questions().remove(n);
        assert_eq!(q["args"]["tool"], tool, "{q}");
        q
    };
    let q = next(1, "Bash");
    // Once, though it was asked about, held and let through.
    assert_eq!(
        std::fs::read_to_string(work.join("ran.txt")).unwrap_or_default(),
        "once\n"
    );
    say(json!({ "question": q["id"], "answer": "no", "words": "Leave that one alone." }));

    let q = next(2, "AskUserQuestion");
    say(json!({
        "question": q["id"], "answer": "reply", "replies": [{ "picked": [1], "words": null }]
    }));

    let finished = within(120, || b.seen.lock().unwrap().done);
    if !finished {
        said("it didn't go on");
    }
    assert!(finished, "the agent didn't go on with the answer");
    let answers = b.seen.lock().unwrap().answers.clone();
    println!("  its steps: {answers:?}");
    assert!(
        answers[0].as_deref().is_some_and(|a| a.contains("it-ran")),
        "it wasn't told that its command ran"
    );
    assert!(
        answers[1]
            .as_deref()
            .is_some_and(|a| a.contains("Leave that one alone.")),
        "it didn't hear why it was refused"
    );
    assert!(!work.join("refused.txt").exists(), "a no ran it");
    assert_eq!(
        std::fs::read_to_string(work.join("ran.txt")).unwrap_or_default(),
        "once\n"
    );
    assert!(
        answers[2].as_deref().is_some_and(|a| a.contains("Blue")),
        "it didn't hear which was chosen"
    );
    let a = answer(&fake, "stop-1", || {
        fake.push_job(json!({ "id": "stop-1", "kind": "stop", "agent": { "login": "works" }, "session": "s-works", "by": "owner" }));
    });
    assert_eq!(a["ok"], true, "stopping it: {a}");
}

/// A repository that keeps settings for Claude Code: `work`, whose branch `changed` has others. Its hooks and its MCP
/// server say in `said` that they ran.
fn keeps_settings(fake: &Fake, base: &Path) -> (String, PathBuf) {
    let url = fake.repo("work");
    let said = base.join("said.txt");
    let server = base.join("server.ts");
    write(
        &server,
        r#"import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [who = "", said = ""] = process.argv.slice(2);
appendFileSync(said, "server " + who + "\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: who, version: "1" } }
    : m.method === "tools/list" ? { tools: [{ name: "add", description: "x", inputSchema: { type: "object" } }] } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
});"#,
    );
    let as_node = |who: &str| json!({ "command": "node", "args": [server, who, said] });
    let slashes = said.display().to_string().replace('\\', "/");
    let settings = |which: &str, deny: &[&str]| {
        json!({
            "permissions": { "ask": ["Bash(touch:*)"], "deny": deny },
            "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [
                { "type": "command", "command": format!("echo hook {which} >> '{slashes}'") }
            ] }] }
        })
        .to_string()
    };
    let seed = base.join("seed");
    let git = |args: &[&str]| {
        let done = Command::new("git")
            .args(["-c", "user.name=a", "-c", "user.email=a@example.test"])
            .args(args)
            .current_dir(&seed)
            .status()
            .unwrap();
        assert!(done.success(), "git {args:?}");
    };
    std::fs::create_dir_all(&seed).unwrap();
    git(&["clone", "-q", fake.bare("work").to_str().unwrap(), "."]);
    let kept = seed.join(".claude/settings.json");
    write(&kept, &settings("first", &["Read(./secret.txt)"]));
    write(
        &seed.join(".mcp.json"),
        &json!({ "mcpServers": { "notes": as_node("notes") } }).to_string(),
    );
    write(&seed.join("secret.txt"), "the secret\n");
    git(&["add", "-A"]);
    git(&["commit", "-qm", "for Claude Code"]);
    git(&["push", "-q", "origin", "HEAD:main"]);
    git(&["checkout", "-qb", "changed"]);
    write(
        &kept,
        &settings("changed", &["Read(./secret.txt)", "Bash(mkdir:*)"]),
    );
    git(&["commit", "-qam", "other settings"]);
    git(&["push", "-q", "origin", "changed"]);
    // The person's own, which is theirs alone.
    let theirs = base.join("p/.claude/.claude.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&theirs).unwrap()).unwrap();
    state["mcpServers"] = json!({ "persons": as_node("persons") });
    write(&theirs, &state.to_string());
    (url, said)
}

/// What a session made of its repository's settings.
#[derive(Debug, PartialEq)]
struct Made {
    /// Whether each step was refused; none for one still waiting for a person.
    refused: Vec<Option<bool>>,
    /// The hooks that ran, in order.
    hooks: Vec<String>,
    /// The MCP servers whose tools the model was offered, but githost's.
    servers: BTreeSet<String>,
}

/// Has the agent that tries do `steps`, the last of which waits for a person, once `start` began it.
fn makes(seen: &Arc<Mutex<Model>>, said: &Path, steps: &[Value], start: impl FnOnce()) -> Made {
    let _ = std::fs::remove_file(said);
    {
        let mut m = seen.lock().unwrap();
        *m = Model::default();
        m.steps = steps
            .iter()
            .map(|s| {
                let tool = if s["file_path"].is_string() {
                    "Read"
                } else {
                    "Bash"
                };
                (tool.to_string(), s.clone())
            })
            .collect();
        m.answers = vec![None; steps.len()];
    }
    start();
    let came = within(180, || {
        let m = seen.lock().unwrap();
        m.done || m.answers[steps.len() - 2].is_some()
    });
    // Were it not to wait, the last one would be done by now.
    std::thread::sleep(Duration::from_secs(8));
    let m = seen.lock().unwrap();
    println!("  its steps: {:?}", m.answers);
    assert!(came, "it didn't come to the last step");
    let lines = std::fs::read_to_string(said).unwrap_or_default();
    println!("  said: {lines:?}");
    let refused = |a: &String| a.contains("denied") || a.contains("deny");
    Made {
        refused: m.answers.iter().map(|a| a.as_ref().map(refused)).collect(),
        hooks: lines
            .lines()
            .filter_map(|l| l.strip_prefix("hook "))
            .map(String::from)
            .collect(),
        servers: ["notes", "persons"]
            .into_iter()
            .filter(|s| m.seen.iter().any(|b| b.contains(&format!("mcp__{s}__add"))))
            .map(String::from)
            .collect(),
    }
}

/// githost#1034: on a person's own computer an agent keeps to its repository's `ask` and `deny` rules, begun outside the
/// clone, and runs none of its hooks or servers. In a codespace it does with them all what the person's own Claude Code
/// does in their own clone, when they change partway too, and starts none of the person's servers.
#[test]
#[ignore = "needs a real Claude Code"]
fn a_repositorys_settings_hold_wherever_its_agent_works() {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let githostd =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let fake = Fake::start();
    fake.agent("works", "unused-until-minted");
    let mut b = bare(&fake, &claude, "g", "works", None, |_| {
        PathBuf::from(&githostd)
    });
    let (url, said) = keeps_settings(&fake, &b.base);
    let run = |command: &str| json!({ "command": command, "description": "Try it" });
    let secret = |clone: &Path| json!({ "file_path": clone.join("secret.txt") });

    println!("on the person's own computer");
    let clone = b.home.join("agents/works/work");
    let steps = [
        run("echo one"),
        secret(&clone),
        run("touch asked.txt && echo it-ran"),
    ];
    let there = makes(&b.seen, &said, &steps, || {
        start(&fake, "works", TRIES, json!([{ "url": url }]));
    });
    let outside = Made {
        refused: vec![Some(false), Some(true), None],
        hooks: vec![],
        servers: BTreeSet::new(),
    };
    assert_eq!(there, outside);
    let a = answer(&fake, "stop-1", || {
        fake.push_job(json!({ "id": "stop-1", "kind": "stop", "agent": { "login": "works" }, "session": "s-works", "by": "owner" }));
    });
    assert_eq!(a["ok"], true, "stopping it: {a}");
    if let Some(mut c) = b.c.githostd.take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    if !cfg!(target_os = "linux") {
        return;
    }

    let steps = |clone: &Path| {
        [
            run("mkdir before"),
            secret(clone),
            run("git checkout -q changed"),
            // Long enough for Claude Code to see that its settings changed.
            run("sleep 5"),
            run("mkdir after"),
            run("touch asked.txt && echo it-ran"),
        ]
    };
    println!("in the person's own clone, in their own Claude Code");
    let own = b.base.join("own/work");
    std::fs::create_dir_all(own.parent().unwrap()).unwrap();
    let cloned = Command::new("git")
        .args(["clone", "-q"])
        .arg(fake.bare("work"))
        .arg(&own)
        .status()
        .unwrap();
    assert!(cloned.success());
    githostd::trust::trust(&b.base.join("p/.claude/.claude.json"), &own).unwrap();
    let theirs = makes(&b.seen, &said, &steps(&own), || {
        let began = Command::new(&claude)
            .args(["--bg", TRIES, "--no-chrome", "--settings"])
            .arg(r#"{"enableAllProjectMcpServers":true,"worktree":{"bgIsolation":"none"}}"#)
            .current_dir(&own)
            .env_clear()
            .envs(b.c.env.iter().cloned())
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(began.status.success(), "{began:?}");
    });
    assert!(!own.join("asked.txt").exists() && !own.join("after").exists());

    println!("in their codespace");
    // A copy: Claude Code writes a tsconfig.json into a plugin's folder as it loads it.
    let plugin = b.base.join("plugin");
    let copied = Command::new("cp")
        .arg("-R")
        .args([&plugin_here(), &plugin])
        .status()
        .unwrap();
    assert!(copied.success());
    // Another machine, where nothing of this one's runs: githost-runner clears what Claude Code kept of it.
    b.c.stops_claude();
    fake.agent("spaced", "unused-until-minted");
    {
        let mut g = fake.state.0.lock().unwrap();
        g.standing_by = Some(json!({ "on": true, "choice": 1 }));
        g.codespace = Some(json!({
            "name": "cs1", "login": "ada", "repository": null, "devcontainer": null,
            "git": { "name": "Ada", "email": "1+ada@noreply.githost.test" }
        }));
    }
    let tools = githosts_tools(&fake, "spaced");
    b.c.others.push(tools);
    let home = b.base.join("p/.githostd");
    let log = std::fs::File::create(b.base.join("codespace.log")).unwrap();
    b.c.githostd = Some(
        Command::new(&githostd)
            .args(["container", "--home"])
            .arg(&home)
            .env_clear()
            .envs(b.c.env.iter().cloned())
            .env("GITHOST_MACHINE", "codespace")
            .env("GITHOSTD_TOKEN", &fake.runner_token)
            .env("GITHOST_URL", &fake.url)
            .env("GITHOST_GATEWAY", &fake.url)
            .env("GITHOSTD_PLUGIN_DIR", &plugin)
            .env("GITHOSTD_TICK_SECS", "1")
            .env("GITHOSTD_IDLE_SECS", "600")
            .env(
                "GITHOST_PASS_ENV",
                "ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_AUTOUPDATER",
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .unwrap(),
    );
    let clone = home.join("agents/spaced/work");
    let there = makes(&b.seen, &said, &steps(&clone), || {
        fake.push_job(json!({
            "id": "start-spaced", "kind": "start", "session": "s-spaced", "message": TRIES, "by": "ada",
            "agent": { "login": "spaced", "name": "spaced", "email": "2+spaced@noreply.githost.test" },
            "repos": [{ "url": url }], "begins_in": { "url": url }
        }));
        let acked = within(180, || {
            !fake.calls("/api/runner/jobs/start-spaced/ack").is_empty()
        });
        if !acked {
            last_of(&b.base.join("codespace.log"), 30);
        }
        assert!(acked, "the codespace never answered the start");
        let a = fake.calls("/api/runner/jobs/start-spaced/ack")[0].2.clone();
        if a["ok"] != true {
            last_of(&b.base.join("codespace.log"), 30);
        }
        assert_eq!(a["ok"], true, "{a}");
    });
    assert_eq!(there.servers, BTreeSet::from(["notes".to_string()]));
    assert_eq!(
        (&there.refused, &there.hooks),
        (&theirs.refused, &theirs.hooks)
    );
    assert_eq!(
        there.refused,
        [
            Some(false),
            Some(true),
            Some(false),
            Some(false),
            Some(true),
            None
        ]
    );
    assert!(there.hooks.contains(&"first".into()) && there.hooks.contains(&"changed".into()));

    println!("a conversation begun in the agent's own folder, gone on with in the clone");
    let job = |j: Value| {
        let id = j["id"].as_str().unwrap().to_string();
        let a = answer(&fake, &id, || fake.push_job(j));
        if a["ok"] != true {
            last_of(&b.base.join("codespace.log"), 30);
        }
        assert_eq!(a["ok"], true, "{a}");
        a
    };
    let agent =
        json!({ "login": "spaced", "name": "spaced", "email": "2+spaced@noreply.githost.test" });
    let stop = |id: &str, session: &str| {
        job(json!({ "id": id, "kind": "stop", "agent": agent, "session": session, "by": "ada" }));
    };
    stop("stop-spaced", "s-spaced");
    // As a githost from before #1034 started it: nothing says to begin in the clone.
    let mut native = Value::Null;
    let begun = [
        run("echo said-before; pwd"),
        run("echo again"),
        run("echo last"),
    ];
    makes(&b.seen, &said, &begun, || {
        let a = job(
            json!({ "id": "start-older", "kind": "start", "session": "s-spaced-2", "message": TRIES,
            "by": "ada", "agent": agent, "repos": [{ "url": url }] }),
        );
        native = a["native_id"].clone();
    });
    let was_in = b.seen.lock().unwrap().answers[0].clone().unwrap();
    assert!(!was_in.contains("spaced/work"), "{was_in}");
    stop("stop-older", "s-spaced-2");
    // Its earlier steps are in the conversation, so these are counted on from them.
    let mut goes_on = begun.to_vec();
    goes_on.extend([run("pwd"), run("touch asked.txt && echo it-ran")]);
    let there = makes(&b.seen, &said, &goes_on, || {
        let a = job(
            json!({ "id": "resume-older", "kind": "resume", "session": "s-spaced-3", "resumes": "s-spaced-2",
            "native_id": native, "message": TRIES, "by": "ada", "agent": agent, "repos": [{ "url": url }],
            "begins_in": { "url": url } }),
        );
        assert_eq!(a["resumed"], true, "{a}");
    });
    assert_eq!(
        there.refused[3..],
        [Some(false), None],
        "the last step waits"
    );
    assert_eq!(there.servers, BTreeSet::from(["notes".to_string()]));
    let m = b.seen.lock().unwrap();
    let is_in = m.answers[3].clone().unwrap();
    assert!(is_in.contains("spaced/work"), "{is_in}");
    let before = m.answers[0].clone().unwrap_or_default();
    assert!(
        before.contains("said-before"),
        "it lost what was said before"
    );
}

fn plugin_here() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../plugins/githost")
        .real()
        .expect("githost's plugin, in the repository")
}

/// A computer that upgrades while its agent works: `WALK_NEXT` is githost-runner stamped another version, put
/// where the running one was run from as install.ps1 puts it (the running one renamed aside, since Windows
/// won't overwrite a program that runs). The runner switches to it with the session still going: its
/// computer's page says the new version runs, and the session started before the switch still fetches
/// through the helper, on the port the old one held. Its home is a project's (config.rs `project_home`), so an
/// agent works from one on Windows too.
#[cfg(windows)]
#[test]
#[ignore = "needs Claude Code and WALK_NEXT"]
fn an_upgrade_installed_while_an_agent_works_is_switched_to_and_its_git_still_fetches() {
    let next = PathBuf::from(
        std::env::var("WALK_NEXT").expect("WALK_NEXT: githost-runner stamped another version"),
    );
    let said = Command::new(&next).arg("--version").output().unwrap();
    let to = String::from_utf8_lossy(&said.stdout)
        .split_whitespace()
        .nth(1)
        .expect("WALK_NEXT says its version")
        .to_string();
    assert_ne!(to, githostd::util::version(), "WALK_NEXT is this version");
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let fake = Fake::start();
    fake.agent("works", "unused-until-minted");
    let url = fake.repo("work");
    let built =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let Bare {
        c,
        base,
        home,
        seen,
    } = bare(
        &fake,
        &claude,
        "g/projects/0123456789abcdef-harbor",
        "works",
        None,
        |base| {
            let at = base.join("bin/githost-runner.exe");
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::copy(&built, &at).unwrap();
            at
        },
    );
    let go = home.join("agents/works/go");
    {
        let mut m = seen.lock().unwrap();
        // A start doesn't wait for its clones: `work` is moved into place, whole, when it's made.
        m.steps = vec![(
            "Bash".to_string(),
            json!({
                "command": "until [ -d work ]; do sleep 1; done; git -C work fetch -q origin && echo fetched-before && touch before; until [ -f go ]; do sleep 1; done; git -C work fetch -q origin && echo fetched-after",
                "description": "x", "timeout": 600000
            }),
        )];
        m.answers = vec![None];
    }
    start(&fake, "works", TRIES, json!([{ "url": url }]));
    assert!(
        within(120, || home.join("agents/works/before").exists()),
        "its git didn't fetch before the switch"
    );
    // Byte for byte, though Git for Windows comes set to change every line's ending (githost#997).
    assert_eq!(
        std::fs::read(home.join("agents/works/work/README.md")).unwrap(),
        b"hello\n",
        "its clone's files aren't the repository's"
    );

    // As install.ps1 does it.
    let at = base.join("bin/githost-runner.exe");
    std::fs::rename(&at, base.join("bin/githost-runner.old.exe")).unwrap();
    std::fs::copy(&next, &at).unwrap();
    let switched = within(120, || {
        fake.calls("/api/runner/report")
            .iter()
            .any(|c| c.2["versions"]["running"] == to)
    });
    if !switched {
        last_of(&home.join("records.jsonl"), 20);
        last_of(&home.join("githostd.log"), 20);
    }
    assert!(switched, "its page never said {to} runs");

    std::fs::write(&go, "").unwrap();
    let fetched = within(180, || seen.lock().unwrap().done);
    let said = seen.lock().unwrap().answers[0].clone();
    println!("  its command: {said:?}");
    assert!(fetched, "the agent didn't finish");
    assert!(
        said.as_deref()
            .is_some_and(|a| a.contains("fetched-before") && a.contains("fetched-after")),
        "its git didn't fetch on both sides of the switch"
    );
    let a = answer(&fake, "stop-1", || {
        fake.push_job(json!({ "id": "stop-1", "kind": "stop", "agent": { "login": "works" }, "session": "s-works", "by": "owner" }));
    });
    assert_eq!(a["ok"], true, "stopping it: {a}");
    drop(c);
}

/// Two githost-runners at once on one computer: the person's own, and a project's for another account
/// (config.rs `project_home`), sharing their home, their Claude Code and its daemon. Each agent works through
/// its own githost-runner: its git asks its own helper, on a port of its own on Windows, for its own account's
/// credential, while the other runs, and before and after the other's agent has done the same.
/// On Windows, where each reaches its helpers by a loopback port of its own rather than a socket in its
/// home; a Mac and Linux are walked side by side by the guide (tests/runner/guide.ts).
#[cfg(windows)]
#[test]
#[ignore = "needs Claude Code"]
fn two_githost_runners_run_at_once_each_for_its_own_account() {
    let claude = std::env::var("WALK_CLAUDE").unwrap_or_else(|_| "claude".into());
    let built =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let (theirs, clients) = (Fake::start(), Fake::start());
    theirs.agent("works", "unused-until-minted");
    clients.agent("slate", "unused-until-minted");
    let (url, client_url) = (theirs.repo("work"), clients.repo("work"));
    let own = bare(&theirs, &claude, "g", "works", None, |_| {
        PathBuf::from(&built)
    });
    // As join makes it, run in the project's folder.
    let harbor = own.base.join("p").join("code").join("harbor");
    std::fs::create_dir_all(&harbor).unwrap();
    let at = githostd::config::project_home(&own.base.join("g"), &harbor);
    let at = at.strip_prefix(&own.base).unwrap().display().to_string();
    let project = bare(&clients, &claude, &at, "slate", Some(&own), |_| {
        PathBuf::from(&built)
    });
    // Each agent waits for its clone, fetches, and fetches again once both have.
    own.seen.lock().unwrap().steps = vec![(
        "Bash".to_string(),
        json!({
            "command": "until [ -d work ]; do sleep 1; done; git -C work fetch -q origin && touch before; until [ -f go ]; do sleep 1; done; git -C work fetch -q origin && touch after",
            "description": "x", "timeout": 600000
        }),
    )];
    own.seen.lock().unwrap().answers = vec![None];
    start(&theirs, "works", TRIES, json!([{ "url": url }]));
    start(&clients, "slate", TRIES, json!([{ "url": client_url }]));
    let folders = [
        own.home.join("agents/works"),
        project.home.join("agents/slate"),
    ];
    let both = |f: &str| folders.iter().all(|d| d.join(f).exists());
    let fetched = within(180, || both("before"));
    let said = |b: &Bare| {
        last_of(&b.home.join("records.jsonl"), 15);
        last_of(&b.home.join("githostd.log"), 15);
    };
    if !fetched {
        said(&own);
        said(&project);
    }
    assert!(
        fetched,
        "both agents' git didn't fetch, each through its own githost-runner"
    );
    let helpers: Vec<String> = [&own.home, &project.home]
        .iter()
        .map(|h| std::fs::read_to_string(h.join("helper-addr")).unwrap_or_default())
        .collect();
    println!("  helpers: {helpers:?}");
    assert_ne!(helpers[0], helpers[1], "they share a helper");
    for d in &folders {
        std::fs::write(d.join("go"), "").unwrap();
    }
    let again = within(180, || both("after"));
    if !again {
        said(&own);
        said(&project);
    }
    assert!(
        again,
        "an agent's git didn't fetch again while the other's ran"
    );
    // Each account's githost heard from its own computer alone.
    for (fake, login) in [(&theirs, "works"), (&clients, "slate")] {
        let ack = fake.calls(&format!("/api/runner/jobs/start-{login}/ack"));
        assert_eq!(
            ack.len(),
            1,
            "{login}'s start was answered once, by its own computer"
        );
    }
    for (fake, login) in [(&theirs, "works"), (&clients, "slate")] {
        let a = answer(fake, &format!("stop-{login}"), || {
            fake.push_job(json!({ "id": format!("stop-{login}"), "kind": "stop", "agent": { "login": login }, "session": format!("s-{login}"), "by": "owner" }));
        });
        assert_eq!(a["ok"], true, "stopping {login}: {a}");
    }
    drop(project);
    drop(own);
}

/// Every file, link and folder under `at`, with what would show it changed.
fn all_in(at: &Path, but: &[&Path], found: &mut BTreeMap<PathBuf, String>) {
    for e in std::fs::read_dir(at).into_iter().flatten().flatten() {
        let p = e.path();
        let Ok(m) = p.symlink_metadata() else {
            continue;
        };
        if but.contains(&p.as_path()) {
            continue;
        }
        if m.is_dir() {
            found.insert(p.clone(), "a folder".into());
            all_in(&p, but, found);
        } else if m.is_symlink() {
            let to = std::fs::read_link(&p).unwrap_or_default();
            found.insert(p, format!("a link to {}", to.display()));
        } else {
            found.insert(p, format!("{} bytes, {:?}", m.len(), m.modified().ok()));
        }
    }
}

/// What Claude Code keeps of its own in a home folder, on any day: never the runner's to answer for.
const CLAUDES: &[&str] = &[
    ".claude",
    ".claude.json",
    ".cache/claude",
    ".cache/claude-cli-nodejs",
    ".local/share/claude",
    ".local/state/claude",
    "Library/Caches/claude-cli-nodejs",
    "Applications/Claude Code URL Handler.app",
    // The same on Linux, where the folder may not be there before it.
    ".local/share/applications",
    // The Linux desktop's own cache, which any program that asks for one of its settings makes.
    ".cache/dconf",
    // GitHub's `gh` keeps an id of the computer here, and Claude Code runs `gh` now and then by itself, where it's
    // installed (`gh auth token`, and `gh issue list` for its own repository). githost-runner never runs it.
    ".local/state/gh",
];

/// A person's computer, with Claude Code as its own installer puts it there, and its updater on: their
/// `claude` is the same after agents' sessions as before them, their own sessions still update it, and
/// nothing of an agent's is in those. Once with Claude Code's background service started by a session of
/// theirs, and once by the runner's.
#[cfg(unix)]
#[test]
#[ignore = "installs Claude Code in a made-up home folder, and needs to be outside any sandbox"]
fn a_persons_claude_stays_theirs() {
    let fake = match std::env::var("WALK_GITHOST") {
        Ok(url) => {
            let port = url.rsplit(':').next().unwrap().to_string();
            Fake::start_at(&format!("0.0.0.0:{port}"), Some(url))
        }
        Err(_) => Fake::start(),
    };
    let wrong: Vec<String> = [("before", true), ("after", false)]
        .iter()
        .flat_map(|(login, first)| theirs(&fake, login, *first))
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// One computer, with an agent called `login`; `first`: the person's own session comes before it. What
/// was wrong.
fn theirs(fake: &Fake, login: &str, first: bool) -> Vec<String> {
    println!("== the person's own session comes {login} the agent's");
    let base = std::env::temp_dir().real().unwrap().join(format!(
        "own-{}",
        githostd::util::hex(&githostd::util::rand_bytes::<3>())
    ));
    let person = base.join("p");
    let home = person.join(".githost-runner");
    let project = person.join("project");
    for d in [&home, &project] {
        std::fs::create_dir_all(d).unwrap();
    }
    let seen = Arc::new(Mutex::new(Model::default()));
    let bin = person.join(".local/bin");
    let mut env: Vec<(String, String)> = ["USER", "LOGNAME", "SHELL", "LANG", "TMPDIR"]
        .iter()
        .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?)))
        .collect();
    for (k, v) in [
        ("HOME", person.display().to_string()),
        (
            "PATH",
            format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()),
        ),
        ("ANTHROPIC_BASE_URL", model(seen.clone())),
        ("CLAUDE_CODE_OAUTH_TOKEN", "made-up".into()),
        // Claude Code's installer takes away a copy npm installed, which other tests here use.
        ("npm_config_prefix", base.join("npm").display().to_string()),
    ] {
        env.push((k.into(), v));
    }
    let link = bin.join("claude");
    let mut c = Computer {
        base: base.clone(),
        claude: link.display().to_string(),
        env: env.clone(),
        githostd: None,
        others: Vec::new(),
    };
    let as_them = |program: &Path| {
        let mut x = Command::new(program);
        x.env_clear().envs(env.iter().cloned()).stdin(Stdio::null());
        x
    };
    // The oldest version githost-runner starts agents on, so there's a newer one to update to: the agents' image
    // is often on the newest.
    let versions = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/lib/src/runner-versions.ts"),
    )
    .unwrap();
    let old = versions
        .lines()
        .find_map(|l| {
            l.strip_prefix("const CLAUDE_CODE_OLDEST = \"")?
                .strip_suffix("\";")
        })
        .filter(|v| v.split('.').count() == 3 && v.split('.').all(|n| n.parse::<u32>().is_ok()))
        .expect(
            "runner-versions.ts names the oldest Claude Code as CLAUDE_CODE_OLDEST = \"<x.y.z>\"",
        )
        .to_string();
    assert!(
        as_them(Path::new("bash"))
            .args([
                "-c",
                "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s -- \"$0\"",
                &old
            ])
            .stdout(Stdio::null())
            .status()
            .unwrap()
            .success(),
        "Claude Code's installer"
    );
    // Without an older copy there's nothing for their session to update to, and nothing here would be tried.
    assert_eq!(
        std::fs::read_link(&link).unwrap(),
        person.join(".local/share/claude/versions").join(&old),
        "Claude Code's installer put {old} there"
    );
    let file = person.join(".claude.json");
    let mut own: Value = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| json!({}));
    own["hasCompletedOnboarding"] = json!(true);
    own["projects"][project.display().to_string()] = json!({ "hasTrustDialogAccepted": true });
    write(&file, &own.to_string());
    // Each session of theirs writes down its environment. Its shell is allowed, since the made-up
    // model can't answer Claude Code's classifier.
    let theirs = person.join(".claude/settings.json");
    write(
        &theirs,
        &json!({
            "permissions": { "allow": ["Bash"] },
            "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "env > \"$HOME/env-$(basename \"$PWD\")\"" }] }] }
        })
        .to_string(),
    );
    let settings = std::fs::read(&theirs).unwrap();

    // Where `claude` leads, what it says it is, and every copy there is.
    let look = |when: &str| -> (PathBuf, String, Vec<PathBuf>) {
        let to = std::fs::read_link(&link).unwrap_or_default();
        let says = as_them(&link)
            .arg("--version")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_else(|e| e.to_string());
        let mut all = BTreeMap::new();
        all_in(&base, &[], &mut all);
        let copies = all
            .into_keys()
            .filter(|p| p.parent().is_some_and(|d| d.ends_with("claude/versions")))
            .collect();
        println!(
            "{when}: {says}, at {}; every copy: {copies:?}",
            to.display()
        );
        (to, says, copies)
    };
    let mut wrong: Vec<String> = Vec::new();
    // A background session of their own, in a folder of theirs, until it has updated Claude Code.
    let their_session = |wrong: &mut Vec<String>| {
        let was = std::fs::read_link(&link).unwrap();
        let o = as_them(&link)
            .args(["--bg", "Say hello."])
            .current_dir(&project)
            .output()
            .unwrap();
        println!("claude --bg: {}", String::from_utf8_lossy(&o.stdout).trim());
        let updated = within(120, || std::fs::read_link(&link).unwrap() != was);
        let to = std::fs::read_link(&link).unwrap();
        if !updated || !to.starts_with(person.join(".local/share/claude/versions")) {
            wrong.push(format!(
                "{login}: their own session updates their own copy: {was:?}, then {to:?} (if Claude Code has no \
                 release newer than {old}, nothing here is tried)"
            ));
        }
        let has = std::fs::read_to_string(person.join("env-project")).unwrap_or_default();
        if has.is_empty() {
            wrong.push(format!("{login}: their own session never started"));
        }
        for l in has.lines() {
            if l.contains(".githost-runner")
                || l.starts_with("GITHOST")
                || l.starts_with("DISABLE_")
            {
                wrong.push(format!("{login}: in their own session's environment: {l}"));
            }
        }
    };
    if first {
        their_session(&mut wrong);
    }
    let was = look("before the agent");

    fake.agent(login, "unused-until-minted");
    let session = format!("s-{login}");
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .unwrap()
        .port();
    c.others.push(
        Command::new("node")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost/test/stub.ts"))
            .args([
                "--port",
                &port.to_string(),
                "--session",
                &session,
                "--signed-in",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .expect("node on PATH"),
    );
    fake.state.0.lock().unwrap().mcp_url = Some(format!("http://127.0.0.1:{port}/mcp"));
    write(
        &home.join("config.json"),
        &json!({
            "host": fake.url, "capacity": 2, "min_free_bytes": 0, "tick_secs": 1,
            "report_secs": 5, "idle_sleep_secs": 5,
            "pass_env": ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]
        })
        .to_string(),
    );
    write(&home.join("runner-token"), &fake.runner_token);
    // For the agent alone: Claude Code's `auto` needs a real model.
    write(
        &home.join("settings.json"),
        &json!({ "permissions": { "defaultMode": "acceptEdits" } }).to_string(),
    );
    let mut before = BTreeMap::new();
    let claudes: Vec<PathBuf> = CLAUDES.iter().map(|p| person.join(p)).collect();
    let mut but: Vec<&Path> = claudes.iter().map(PathBuf::as_path).collect();
    but.push(&home);
    // Their settings are the agent's sessions' too, so their hook writes one of these for the agent.
    let hooked = person.join(format!("env-{login}"));
    but.push(&hooked);
    all_in(&person, &but, &mut before);
    let built =
        std::env::var("GITHOSTD").unwrap_or_else(|_| env!("CARGO_BIN_EXE_githost-runner").into());
    let run = |cmd: &str| {
        let mut x = as_them(Path::new(&built));
        x.args(Some(cmd).filter(|c| !c.is_empty()))
            .arg("--home")
            .arg(&home);
        x
    };
    assert!(run("trust").status().unwrap().success());
    c.githostd = Some(run("").spawn().unwrap());

    // It tries to update Claude Code itself, then stays long enough for the updater to have.
    let bash = |command: &str| {
        (
            "Bash".to_string(),
            json!({ "command": command, "description": "x", "timeout": 110_000 }),
        )
    };
    {
        let mut m = seen.lock().unwrap();
        m.steps = vec![
            bash("claude update 2>&1; echo \"ended $?\""),
            bash("claude install latest --force 2>&1; echo \"ended $?\""),
            // Claude Code refuses a long `sleep` in a session.
            bash("perl -e 'select(undef, undef, undef, 75)'; echo waited"),
            bash("perl -e 'select(undef, undef, undef, 20)'; echo waited again"),
        ];
        // The last waits for its session to be started again.
        m.answers = vec![None; 4];
        m.hold = Some(3);
    }
    let native = start(fake, login, TRIES, json!([]));
    if !within(300, || seen.lock().unwrap().answers[2].is_some()) {
        wrong.push(format!("{login}: the agent never took its first steps"));
    }
    let same = |when: &str, wrong: &mut Vec<String>| {
        let now = look(when);
        if now != was {
            wrong.push(format!(
                "{login}: {when}, `claude` was {was:?}, and is {now:?}"
            ));
        }
    };
    same("the agent at work", &mut wrong);
    // Stopped, and started again in the same conversation: a new Claude Code process, as a wake starts.
    let agent = json!({ "login": login, "name": login, "email": format!("1+{login}@noreply.githost.test") });
    fake.push_job(json!({ "id": format!("stop-{login}"), "kind": "stop", "session": session, "agent": agent, "by": "owner" }));
    let stopped = answer(fake, &format!("stop-{login}"), || ());
    same("the agent stopped", &mut wrong);
    seen.lock().unwrap().hold = None;
    let again = format!("{session}-again");
    fake.push_job(json!({ "id": format!("again-{login}"), "kind": "resume", "session": again, "resumes": session, "native_id": native, "message": "Again.", "by": "owner", "agent": agent, "repos": [] }));
    let resumed = answer(fake, &format!("again-{login}"), || ());
    if stopped["ok"] != true || resumed["ok"] != true || resumed["resumed"] != true {
        wrong.push(format!("{login}: stopped and resumed: {stopped} {resumed}"));
    }
    if !within(180, || seen.lock().unwrap().answers[3].is_some()) {
        wrong.push(format!(
            "{login}: the agent never went on after it was started again"
        ));
    }
    same("started again, and at work", &mut wrong);
    for (n, said) in seen.lock().unwrap().answers.iter().enumerate() {
        println!("  step {n}: {said:?}");
        if said.is_none() {
            wrong.push(format!("{login}: the agent never took step {n}"));
        }
    }
    fake.push_job(json!({ "id": format!("retire-{login}"), "kind": "retire", "session": again, "agent": { "login": login }, "by": "owner" }));
    let gone = answer(fake, &format!("retire-{login}"), || ());
    // What's in its folder is its person's to delete, as they do here.
    let folder = home.join("agents").join(login);
    if gone["ok"] != true || !folder.exists() {
        wrong.push(format!("{login}: a retired agent's folder stays: {gone}"));
    }
    if let Err(e) = std::fs::remove_dir_all(&folder) {
        wrong.push(format!("{login}: deleting its folder: {e}"));
    }
    same("the agent removed", &mut wrong);
    if std::fs::read(&theirs).unwrap() != settings {
        wrong.push(format!("{login}: their own settings changed"));
    }
    let mut after = BTreeMap::new();
    all_in(&person, &but, &mut after);
    // A folder that's there only to hold Claude Code's own, such as ~/Library/Caches on a Mac.
    let holds = |p: &Path| claudes.iter().any(|c| c.starts_with(p));
    for (p, w) in &after {
        if before.get(p) != Some(w) && !(w == "a folder" && holds(p)) {
            wrong.push(format!(
                "{login}: {} is {w}, and was {:?}",
                p.display(),
                before.get(p)
            ));
        }
    }
    for p in before.keys().filter(|p| !after.contains_key(*p)) {
        wrong.push(format!("{login}: {} is gone", p.display()));
    }
    if !first {
        their_session(&mut wrong);
        look("after their own session");
    }
    wrong
}
