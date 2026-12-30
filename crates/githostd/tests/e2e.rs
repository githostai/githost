//! githostd end to end: the real binary, a fake githost (real git behind it) and a fake `claude`
//! that behaves as Claude Code's docs describe. One agent is started, goes to sleep, is woken,
//! stopped and retired, and each step is checked from githost's side.
#![allow(clippy::disallowed_methods)]
// sys::command is for the programs githostd starts.

// These drive githostd with stand-ins for Claude Code and its tools written as shell scripts, and
// signal it as Unix does: on Windows, tests/claude.rs runs it with the real Claude Code instead.
#![cfg(unix)]

mod support;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use support::{CommandLines, Fake, git};

struct Runner {
    child: Child,
    home: PathBuf,
}

impl Drop for Runner {
    fn drop(&mut self) {
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let _ = self.child.wait();
        // The fake's sessions and what they left running outlive githostd, as Claude Code's do:
        // the fake kills every process group it started, whatever state the test left.
        let _ = Command::new(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts"))
            .arg("reap")
            .env("CLAUDE_CONFIG_DIR", self.home.join("claude"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if std::thread::panicking() {
            eprintln!(
                "--- runner log ---\n{}",
                std::fs::read_to_string(self.home.join("runner.log")).unwrap_or_default()
            );
        }
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// githostd stopped at once, as by its computer stopping, and the take it had open ended
/// (`Fake::takes_ended`): a job queued from here is the next githostd's.
fn killed(r: &mut Runner, fake: &Fake) {
    unsafe { libc::kill(r.child.id() as i32, libc::SIGKILL) };
    let _ = r.child.wait();
    fake.takes_ended(15);
}

/// A short home: a Unix socket path must fit in about 100 bytes.
fn home() -> PathBuf {
    let base = if Path::new("/tmp/claude").is_dir() {
        PathBuf::from("/tmp/claude")
    } else {
        std::env::temp_dir()
    };
    let h = base.join(format!(
        "gd-{}-{}",
        std::process::id(),
        githostd::util::hex(&githostd::util::rand_bytes::<3>())
    ));
    std::fs::create_dir_all(&h).unwrap();
    h.canonicalize().unwrap()
}

fn start_runner(fake: &Fake, extra: serde_json::Value, knobs: serde_json::Value) -> Runner {
    start_runner_in(home(), fake, extra, knobs)
}

fn start_runner_in(
    home: PathBuf,
    fake: &Fake,
    extra: serde_json::Value,
    knobs: serde_json::Value,
) -> Runner {
    start_program(&program(), home, fake, extra, knobs)
}

/// The program these tests try: the one built with them, or an installed one that `$GITHOSTD` names.
fn program() -> PathBuf {
    std::env::var_os("GITHOSTD")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_githost-runner").into())
        .into()
}

fn start_program(
    exe: &Path,
    home: PathBuf,
    fake: &Fake,
    extra: serde_json::Value,
    knobs: serde_json::Value,
) -> Runner {
    let fake_claude = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts");
    let mut cfg = json!({
        "host": fake.url,
        "capacity": 2,
        "claude": fake_claude,
        "min_free_bytes": 0,
        "tick_secs": 1,
        "report_secs": 2,
        "wake_check_secs": 6,
        "pass_env": ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
        // This sandbox refuses to bind Unix sockets; the owner's machine uses the default.
        "helper": "tcp:127.0.0.1:0",
    });
    for (k, v) in extra.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    std::fs::write(home.join("runner-token"), &fake.runner_token).unwrap();
    std::fs::create_dir_all(home.join("claude/fake")).unwrap();
    std::fs::write(home.join("claude/fake/knobs.json"), knobs.to_string()).unwrap();
    // `"signed_out": true` among the knobs is a computer nobody has signed in to Claude Code on yet.
    if knobs["signed_out"] == true {
        std::fs::write(home.join("claude/fake/signed-out"), "").unwrap();
    }
    // A Claude Code login that has run once; `githostd trust` marks the agents' folder trusted,
    // as join does (the fake refuses an untrusted folder, as `claude --bg` does).
    std::fs::write(home.join("claude/.claude.json"), r#"{"numStartups": 1}"#).unwrap();
    // `"untrusted": true` among the knobs is a computer whose folder nobody has trusted yet.
    if knobs["untrusted"] != true {
        trust(&home);
    }
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let all = std::env::var("PATH").unwrap_or_default();
    let path = format!("{}:{all}", bin.display());
    let mut run = Command::new(exe);
    // `"person"` among the knobs is the person's own home folder, with a Claude Code of theirs.
    if let Some(person) = knobs["person"].as_str() {
        run.env("HOME", person);
    }
    let child = run
        .arg("--home")
        .arg(&home)
        .env("PATH", path)
        // The sandbox check looks only at these stand-ins, never at the machine's own bubblewrap.
        .env("GITHOSTD_BWRAP_PATH", &bin)
        .env("CLAUDE_CONFIG_DIR", home.join("claude"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("CLAUDECODE", "1")
        .env("CLAUDE_CODE_SESSION_ID", "the-outer-session")
        .stdout(std::fs::File::create(home.join("runner.out")).unwrap())
        .stderr(std::fs::File::create(home.join("runner.log")).unwrap())
        .spawn()
        .unwrap();
    Runner { child, home }
}

/// `githostd trust`, as join runs it.
fn trust(home: &Path) {
    let t = Command::new(program())
        .args(["trust", "--home"])
        .arg(home)
        .env("CLAUDE_CONFIG_DIR", home.join("claude"))
        .output()
        .unwrap();
    assert!(
        t.status.success() && String::from_utf8_lossy(&t.stdout).contains("now trusts"),
        "githostd trust: {}{}",
        String::from_utf8_lossy(&t.stdout),
        String::from_utf8_lossy(&t.stderr)
    );
}

fn ack_of(fake: &Fake, job: &str, secs: u64) -> serde_json::Value {
    fake.wait_call(secs, |c| c.1 == format!("/api/runner/jobs/{job}/ack"))
        .2
}

/// Running, as a person would say: a process that has exited but whose parent hasn't reaped it (a
/// zombie) isn't. In a container whose process 1 reaps nothing, as CI's job containers, every
/// orphan killed stays one.
fn alive(pid: i32) -> bool {
    if unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    // Linux: the state follows the command's closing parenthesis. Elsewhere, no /proc: kill says.
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|s| {
            s.rsplit_once(')')
                .map(|(_, rest)| rest.trim_start().starts_with('Z'))
        })
        .map(|zombie| !zombie)
        .unwrap_or(true)
}

fn records(r: &Runner) -> Vec<serde_json::Value> {
    std::fs::read_to_string(r.home.join("records.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// The first record that `is` the one, waited for: githostd tells githost first and records it after.
fn recorded(r: &Runner, is: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(v) = records(r).into_iter().find(&is) {
            return v;
        }
        assert!(Instant::now() < until, "no such record: {:?}", records(r));
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether a session's rules deny it githost-runner's own keys, and nothing else.
fn denies_keys_alone(settings: &serde_json::Value) -> bool {
    let keys = [
        "/state.json)",
        "/runner-token)",
        "/sessions/*/settings.json)",
    ];
    settings["permissions"]["deny"].as_array().is_some_and(|d| {
        !d.is_empty()
            && d.iter().all(|r| {
                let r = r.as_str().unwrap();
                r.starts_with("Read(") && keys.iter().any(|k| r.ends_with(k))
            })
    })
}

#[test]
fn an_agent_starts_sleeps_wakes_stops_and_retires() {
    let fake = Fake::start();
    fake.agent("alice", "unused-until-minted");
    let url = fake.repo("work");
    // A dirty daemon: another session's environment, which the session would take as its own.
    let mut r = start_runner(
        &fake,
        json!({}),
        json!({ "daemonEnv": {
            "TMPDIR": "/leak/tmp", "TMPPREFIX": "/leak/zsh", "CLAUDE_ENV_FILE": "/leak/env.sh",
            "GIT_CONFIG_GLOBAL": "/leak/gitconfig", "XDG_CONFIG_HOME": "/leak/xdg",
            "AI_AGENT": "another-agent", "PROGRAM_BROWSER": "ws://leak",
            "GH_TOKEN": "exported-in-a-shell", "GITHUB_TOKEN": "exported-in-a-shell",
            "GH_CONFIG_DIR": "/leak/gh"
        } }),
    );
    // One GitHub token the person gives Claude Code in their own settings, so their agents have it.
    std::fs::write(
        r.home.join("claude/settings.json"),
        r#"{ "env": { "GITHUB_TOKEN": "in-their-settings" } }"#,
    )
    .unwrap();
    let folder = r.home.join("agents/alice");
    std::fs::create_dir_all(&folder).unwrap();
    // What the fake session does: commit and push a branch (git asks githostd for the agent's
    // credential), leave an uncommitted file, and leave a process running.
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({
            // githostd clones `work` after the session is launched: a start never waits on a clone.
            "waitFor": ["work"],
            "write": { "work/new.txt": "pushed\n", "work/scratch.txt": "not committed\n" },
            "git": [["-C", "work", "checkout", "-q", "-b", "topic"], ["-C", "work", "add", "new.txt"], ["-C", "work", "commit", "-qm", "topic"], ["-C", "work", "push", "-q", "origin", "topic"]],
            "sh": ["env > env-seen.txt"],
            "leave": ["sleep", "300"],
            "idleMs": 1500
        })
        .to_string(),
    )
    .unwrap();

    let lines = CommandLines::watch();

    // Start.
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-1", "goal": { "repo": "work", "number": 1 }, "message": "Fix the thing.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let native = a["native_id"].as_str().unwrap().to_string();
    assert_eq!(a["workdir"].as_str().unwrap(), folder.display().to_string());

    // The session pushed with the credential the runner handed it.
    let bare = fake.bare("work");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(
        git(
            &bare,
            &["log", "-1", "--format=%an <%ae>", "refs/heads/topic"]
        ),
        "Alice <7+alice@noreply.githost.test>"
    );

    // githost's MCP is where githost said, which isn't the host its API is on.
    let mcp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("sessions/s-alice-1/mcp.json")).unwrap())
            .unwrap();
    assert_eq!(mcp["mcpServers"]["githost"]["url"], fake.mcp_url());
    assert!(!fake.mcp_url().starts_with(&fake.url));

    // The session's settings: the platform's, built from nothing.
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-alice-1/settings.json")).unwrap(),
    )
    .unwrap();
    assert!(settings.get("autoMemoryEnabled").is_none());
    assert_eq!(settings["worktree"]["bgIsolation"], "none");
    let tmp = r.home.join("tmp/s-alice-1");
    assert_eq!(
        settings["sandbox"]["filesystem"]["allowWrite"],
        json!([folder.display().to_string(), tmp.display().to_string()])
    );
    // Claude Code as it is: nothing hidden or denied by githost but githost-runner's own folder and its keys, and the
    // one hook that stops it once githostd is gone, and holds the same.
    let fs = &settings["sandbox"]["filesystem"];
    assert_eq!(
        fs["denyRead"],
        json!([r.home.canonicalize().unwrap()]),
        "{fs}"
    );
    assert!(fs.get("denyWrite").is_none(), "{fs}");
    for k in ["allowUnsandboxedCommands", "failIfUnavailable"] {
        assert!(settings["sandbox"].get(k).is_none(), "{settings}");
    }
    assert_eq!(settings["permissions"]["allow"], json!(["mcp__githost"]));
    assert!(denies_keys_alone(&settings), "{settings}");
    assert!(
        settings["env"]
            .get("CLAUDE_CODE_DISABLE_FILE_MENTIONS")
            .is_none()
    );
    let hooks = settings["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(hooks.len(), 1, "{hooks:?}");
    let hook = hooks[0]["hooks"][0]["command"].as_str().unwrap();
    assert!(
        hook.contains(" alive --socket ") && hook.ends_with("|| exit 2"),
        "{hook}"
    );
    assert_eq!(
        settings["env"]["TMPPREFIX"],
        format!("{}/zsh", tmp.display())
    );
    // githost is reachable from the session's sandbox (the first real run's git failed at connect).
    let hostport = fake.url.trim_start_matches("http://").to_string();
    // And githostd's helper, through the sandbox's proxy, where it's on loopback as here.
    let helper = std::fs::read_to_string(r.home.join("helper-addr")).unwrap();
    assert_eq!(
        settings["sandbox"]["network"]["allowedDomains"],
        json!([hostport, helper.trim_start_matches("tcp:")])
    );
    assert_eq!(settings["sandbox"]["network"]["allowLocalBinding"], true);
    let env = settings["env"].as_object().unwrap();
    assert!(
        !env.contains_key("CLAUDE_CONFIG_DIR") && env.keys().all(|k| !k.contains("OAUTH")),
        "{env:?}"
    );
    // What the session's shell saw: its own, not the daemon's.
    let seen = std::fs::read_to_string(folder.join("env-seen.txt")).unwrap();
    assert!(
        !seen.contains("/leak"),
        "the daemon's environment reached the session: {seen}"
    );
    assert!(
        seen.contains(&format!("TMPDIR={}\n", tmp.display())),
        "{seen}"
    );
    assert!(seen.contains("\nAI_AGENT=\n"), "{seen}");
    // Its `gh` never signs in with a token that only came with the daemon's shell.
    let line = |l: &str| seen.lines().any(|x| x == l);
    assert!(line("GH_TOKEN="), "{seen}");
    assert!(line("GITHUB_TOKEN=in-their-settings"), "{seen}");
    assert!(seen.contains("\nPROGRAM_BROWSER=\n"), "{seen}");
    assert!(
        !settings.to_string().contains("tok-"),
        "a token was written into the session's settings"
    );
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert_eq!(row["sessionId"], native.as_str());
    assert!(
        row["prompt"]
            .as_str()
            .unwrap()
            .contains("Your goal: work#1.")
            && row["prompt"]
                .as_str()
                .unwrap()
                .contains("From owner, who started you:\n> Fix the thing."),
        "{row}"
    );
    assert_eq!(row["flags"]["noChrome"], true);
    // The person's own settings say, or Claude Code's default: a mode given here would win over both.
    assert!(row["flags"].get("permissionMode").is_none(), "{row}");

    // Asleep: what it left running was stopped, with a record.
    let swept = recorded(&r, |v| v["state"] == "asleep");
    let pids: Vec<i32> = swept["swept"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["pid"].as_i64().unwrap() as i32)
        .collect();
    assert!(!pids.is_empty(), "nothing swept: {swept}");
    assert!(
        swept["swept"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["command"].as_str().unwrap().contains("sleep 300")),
        "{swept}"
    );
    // A slow machine takes a moment to deliver the kill.
    for _ in 0..100 {
        if pids.iter().all(|p| !alive(*p)) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        pids.iter().all(|p| !alive(*p)),
        "leftover still running: {pids:?}"
    );

    // Nobody else on the computer could read a way to its token: it's on no command line, though the
    // helpers ran.
    let lines = lines.seen();
    let nonce = settings["env"]["GITHOST_SESSION"].as_str().unwrap();
    // It isn't the session's id, which the plugin once took it for (githost#861; its real-githost.ts, `timers`).
    assert_ne!(nonce, "s-alice-1");
    // On a person's computer the plugin says whether a data rule keeps what's said there.
    assert!(settings["env"]["GITHOST_DATA_RULES"].is_string());
    // GitHub's machines set CI, and there it has to have looked.
    if lines.is_empty() && std::env::var_os("CI").is_none() {
        eprintln!("command lines not checked: they can't be read here, as in an agent's sandbox");
    } else {
        assert!(lines.iter().any(|l| l.contains("githost-runner")));
    }
    for secret in [nonce, "tok-s-alice", &fake.runner_token] {
        let on: Vec<_> = lines.iter().filter(|l| l.contains(secret)).collect();
        assert!(on.is_empty(), "{on:?}");
    }

    // Its transcript reached githost, and it shows the MCP connection got its token.
    let t = String::from_utf8(
        fake.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-1")
            .cloned()
            .unwrap_or_default(),
    )
    .unwrap();
    assert!(
        t.contains(r#"{\"type\":\"mcp\",\"server\":\"githost\",\"ok\":true"#),
        "transcript: {t}"
    );

    // The agent made its folder a repository of its own, as agents do (`git init`, or a clone into
    // `.`): trust in the agents' root no longer covers it, and Claude Code refuses an untrusted one.
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&folder)
            .status()
            .unwrap()
            .success()
    );
    // Wake: resumed by full id, and the MCP came back (no wake-check warning).
    fake.push_job(json!({ "id": "j2", "kind": "wake", "agent": { "login": "alice" }, "session": "s-alice-1" }));
    let a = ack_of(&fake, "j2", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-1/state" && c.2["state"] == "running"
    });
    let t_len = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-1")
            .map(|v| {
                String::from_utf8_lossy(v)
                    .matches(r#"\"type\":\"mcp\""#)
                    .count()
            })
            .unwrap_or(0)
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while t_len(&fake) < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert_eq!(t_len(&fake), 2, "the woken session didn't connect to MCP");
    std::fs::remove_dir_all(folder.join(".git")).unwrap();

    // Stop: the unpushed work is on ended/alice/<time>.
    fake.push_job(json!({ "id": "j3", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-1", "by": "owner" }));
    let a = ack_of(&fake, "j3", 60);
    assert_eq!(a["ok"], true, "{a}");
    let kept = &a["kept"][0];
    assert_eq!(kept["repo"], "work", "{a}");
    assert_eq!(kept["result"], "kept", "{a}");
    let branch = kept["ref"].as_str().unwrap();
    assert!(branch.starts_with("ended/alice/20"), "{branch}");
    assert_eq!(
        git(
            &bare,
            &["show", &format!("refs/heads/{branch}:scratch.txt")]
        ),
        "not committed"
    );
    let msg = git(
        &bare,
        &["log", "-1", "--format=%B", &format!("refs/heads/{branch}")],
    );
    assert!(msg.contains("Session s-alice-1 stopped by owner."), "{msg}");
    assert_eq!(
        git(
            &bare,
            &[
                "log",
                "-1",
                "--format=%an <%ae>",
                &format!("refs/heads/{branch}")
            ]
        ),
        "Alice <7+alice@noreply.githost.test>"
    );
    assert!(
        fake.state
            .0
            .lock()
            .unwrap()
            .finals
            .contains(&"s-alice-1".to_string()),
        "transcript not closed"
    );

    // Started again after the stop: a new session continues the stopped one's conversation in
    // its folder, launched with the old settings paths, which now carry the new session's token.
    fake.push_job(json!({ "id": "j3r", "kind": "resume", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2", "resumes": "s-alice-1", "native_id": native, "message": "Carry on.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j3r", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(a["native_id"].as_str(), Some(native.as_str()), "{a}");
    assert!(
        folder.join("work/scratch.txt").exists(),
        "the folder isn't as it was left"
    );
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-2/state" && c.2["state"] == "asleep"
    });
    let t2 = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-2")
            .map(|v| String::from_utf8_lossy(v).to_string())
            .unwrap_or_default()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !t2(&fake).contains("done for now") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let t = t2(&fake);
    assert!(
        t.contains("who started you again:\\n> Carry on."),
        "the resume's prompt: {t}"
    );
    assert!(
        !t.contains("Fix the thing."),
        "the stopped session's transcript was sent again: {t}"
    );
    assert!(
        t.contains(r#"{\"type\":\"mcp\",\"server\":\"githost\",\"ok\":true"#),
        "the resumed session's MCP got no token: {t}"
    );
    fake.push_job(json!({ "id": "j3s", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-2", "by": "owner" }));
    let a = ack_of(&fake, "j3s", 60);
    assert_eq!(a["ok"], true, "{a}");

    // And again: however many sessions continue it, Claude Code starts the conversation with the
    // first one's paths, and won't start where they're missing.
    fake.push_job(json!({ "id": "j3t", "kind": "resume", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2b", "resumes": "s-alice-2", "native_id": native, "message": "Once more.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j3t", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert!(
        r.home.join("sessions/s-alice-1/settings.json").exists(),
        "the conversation's own settings are missing"
    );
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-2b/state" && c.2["state"] == "asleep"
    });
    fake.push_job(json!({ "id": "j3u", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-2b", "by": "owner" }));
    assert_eq!(ack_of(&fake, "j3u", 60)["ok"], true);

    // Restarted while it runs (githost/githost#888): one job ends it, and goes on with its conversation.
    fake.push_job(json!({ "id": "j3v", "kind": "resume", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2c", "resumes": "s-alice-2b", "native_id": native, "message": "Go on.", "by": "owner", "repos": [{ "url": url }] }));
    assert_eq!(ack_of(&fake, "j3v", 60)["resumed"], true);
    fake.push_job(json!({ "id": "j3w", "kind": "fresh", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2d", "ends": "s-alice-2c", "resumes": "s-alice-2c", "native_id": native, "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j3w", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["ended"]["ok"], true, "{a}");
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(a["native_id"].as_str(), Some(native.as_str()), "{a}");
    fake.push_job(json!({ "id": "j3w2", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-2d", "by": "owner" }));
    assert_eq!(ack_of(&fake, "j3w2", 60)["ok"], true);

    // A resume this runner can't do starts fresh in the same folder, and says why.
    fake.push_job(json!({ "id": "j3x", "kind": "resume", "agent": { "login": "alice" }, "session": "s-alice-3", "resumes": "s-alice-2d", "native_id": "00000000-0000-4000-8000-000000000000", "by": "owner" }));
    let a = ack_of(&fake, "j3x", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], false, "{a}");
    assert!(
        a["why"].as_str().unwrap().starts_with("no conversation"),
        "{a}"
    );
    assert_ne!(a["native_id"].as_str(), Some(native.as_str()), "{a}");
    fake.push_job(json!({ "id": "j3y", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-3", "by": "owner" }));
    assert_eq!(ack_of(&fake, "j3y", 60)["ok"], true);

    // Retire: on a person's computer the folder stays, since what's in it is theirs to delete.
    fake.push_job(
        json!({ "id": "j4", "kind": "retire", "agent": { "login": "alice" }, "by": "owner" }),
    );
    let a = ack_of(&fake, "j4", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["reclaimed"].is_null(), "{a}");
    assert!(a["note"].as_str().unwrap().contains("stays at"), "{a}");
    assert!(folder.join("env-seen.txt").exists());

    // githost hears of the folder, what's in no repository and that its agent is retired (githost#778).
    let of = |c: &(String, String, serde_json::Value)| {
        let all = c.2["agent_folders"]["folders"].as_array();
        all.and_then(|f| f.iter().find(|f| f["agent"] == "alice").cloned())
    };
    let rep = fake.wait_call(30, |c| {
        c.1 == "/api/runner/report" && of(c).is_some_and(|f| f["retired"] == true)
    });
    let f = of(&rep).unwrap();
    assert!(f["loose"]["files"].as_u64().unwrap() >= 2, "{f}");
    assert_eq!(
        (&f["session"], &f["loose"]["whole"]),
        (&json!(false), &json!(true)),
        "{f}"
    );
    // What it never pushed itself is on the branch its last stop made, and says so.
    let clone = &f["unpushed"]["clones"][0];
    let on = clone["saved"].as_str().unwrap_or_default();
    let pushed = fake.calls("/api/runner/jobs/j3y/ack")[0].2["kept"][0]["ref"].clone();
    assert!(on.starts_with("ended/alice/20"), "{f}");
    assert_eq!(pushed, on, "{f}");
    assert!(
        f["looked_at"].as_i64() > f["last_used_at"].as_i64() && f["bytes"].as_u64().unwrap() > 0,
        "{f}"
    );
    // One look for each change, not one for each report.
    let told = fake.calls("/api/runner/report");
    let looks = told
        .iter()
        .filter(|c| !c.2["agent_folders"].is_null())
        .count();
    assert!(
        looks < 20 && looks < told.len(),
        "{looks} of {}",
        told.len()
    );

    // The reconcile reported to githost.
    let rep = fake.wait_call(10, |c| c.1 == "/api/runner/report");
    assert!(rep.2["disk_free"].as_u64().is_some(), "{rep:?}");

    // Every request it made as the runner said which githostd made it, so githost can tell a copy
    // that's out of date. `--version` says the same.
    // Built for a test, it's no release; an installed one is.
    let dev = if std::env::var_os("GITHOSTD").is_some() {
        ""
    } else {
        "-dev"
    };
    let me = format!("githost-runner/{}{dev}", env!("CARGO_PKG_VERSION"));
    let said = fake.state.0.lock().unwrap().user_agents.clone();
    assert_eq!(said, [me.clone()].into(), "{said:?}");
    let v = Command::new(program()).arg("--version").output().unwrap();
    assert!(v.status.success());
    assert_eq!(
        String::from_utf8_lossy(&v.stdout).trim(),
        me.replace('/', " ")
    );

    // Short of disk, it still deletes none of it, and says which folders its person can.
    killed(&mut r, &fake);
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let full = json!({ "min_free_bytes": u64::MAX / 2, "reclaim_grace_secs": 0 });
    let r = start_runner_in(home, &fake, full, json!({}));
    fake.push_job(
        json!({ "id": "j6", "kind": "start", "agent": { "login": "bea" }, "session": "s-bea-1" }),
    );
    let a = ack_of(&fake, "j6", 60);
    assert_eq!(a["ok"], false, "{a}");
    // Whoever may read bea reads this, so it names none of the person's other agents.
    let why = a["error"].as_str().unwrap();
    assert!(
        why.contains("The folders of agents that ended take") && !why.contains("alice"),
        "{a}"
    );
    let log = std::fs::read_to_string(r.home.join("runner.log")).unwrap();
    assert!(
        log.contains("you can delete once") && log.contains("agents/alice ("),
        "{log}"
    );
    assert!(folder.join("env-seen.txt").exists());
}

/// Before it says the agents' folders can go, `leave` says what only they have: an agent's files in no
/// repository, which no end saves.
#[test]
fn leaving_names_the_files_only_this_computer_has() {
    let fake = Fake::start();
    fake.agent("fay", "unused-until-minted");
    let url = fake.repo("work");
    let mut r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/fay");
    std::fs::create_dir_all(folder.join("notes")).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({
            "waitFor": ["work"],
            "write": { "a.txt": "1\n", "b.txt": "2\n", "notes/c.txt": "3\n", "work/new.txt": "4\n" },
            "idleMs": 500
        })
        .to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "fay", "name": "Fay", "email": "8+fay@noreply.githost.test" }, "session": "s-fay-1", "message": "Go.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-fay-1/state" && c.2["state"] == "asleep"
    });
    killed(&mut r, &fake);

    let out = Command::new(program())
        .args(["leave", "--home"])
        .arg(&r.home)
        .env("CLAUDE_CONFIG_DIR", r.home.join("claude"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{said}{err}");
    assert!(
        said.contains("ended fay's session, and saved its unpushed work: ")
            && said.contains("work, on the branch ended/fay/"),
        "{said}{err}"
    );
    assert!(
        said.contains("Claude Code keeps its conversations with the agents"),
        "{said}{err}"
    );
    assert!(
        said.contains("fay: 4 files in no repository: ") && said.contains(" and 1 more"),
        "{said}{err}"
    );
    // Before it says they can go.
    let (named, go) = (said.find("4 files"), said.find("Delete them once"));
    assert!(named.is_some() && named < go, "{said}");
    assert!(folder.join("notes/c.txt").exists());
}

/// githost gives a revoked agent's session no token. With no repository in its folder there was nothing to push,
/// so `leave` neither stops for it nor says that work was left.
#[test]
fn leaving_says_nothing_of_work_where_a_revoked_agent_had_no_repository() {
    let fake = Fake::start();
    fake.agent("hal", "unused-until-minted");
    let mut r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/hal");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "hal", "name": "Hal", "email": "10+hal@noreply.githost.test" }, "session": "s-hal-1", "message": "Go.", "by": "owner", "repos": [] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-hal-1/state" && c.2["state"] == "asleep"
    });
    killed(&mut r, &fake);
    fake.refuse_tokens();
    let out = Command::new(program())
        .args(["leave", "--home"])
        .arg(&r.home)
        .env("CLAUDE_CONFIG_DIR", r.home.join("claude"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{said}{err}");
    assert!(
        said.contains("ended hal's session: its repositories had nothing left to push"),
        "{said}{err}"
    );
    assert!(!said.contains("wasn't all saved"), "{said}{err}");
    assert!(!err.contains("isn't saved to githost"), "{said}{err}");
}

/// `leave` stops when githost won't take an agent's work. Run again, it goes ahead, since that session is over:
/// it still says where the work is.
#[test]
fn leaving_again_after_a_refused_save_still_names_the_work() {
    let fake = Fake::start();
    fake.agent("gus", "unused-until-minted");
    let url = fake.repo("work");
    let mut r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/gus");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "waitFor": ["work"], "write": { "work/new.txt": "1\n" }, "idleMs": 500 })
            .to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "gus", "name": "Gus", "email": "9+gus@noreply.githost.test" }, "session": "s-gus-1", "message": "Go.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-gus-1/state" && c.2["state"] == "asleep"
    });
    fake.refuse_pushes("work");
    killed(&mut r, &fake);

    let leave = || {
        let out = Command::new(program())
            .args(["leave", "--home"])
            .arg(&r.home)
            .env("CLAUDE_CONFIG_DIR", r.home.join("claude"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout).into_owned()
            + &String::from_utf8_lossy(&out.stderr);
        (out.status.success(), said)
    };
    let (left, said) = leave();
    assert!(!left && said.contains("isn't saved to githost"), "{said}");
    let (left, said) = leave();
    assert!(left, "{said}");
    let work = said
        .lines()
        .find(|l| l.contains("work in its repositories that wasn't all saved"))
        .unwrap_or_else(|| panic!("{said}"));
    assert!(
        work.contains("gus, in ") && work.contains("-work.bundle ("),
        "{said}"
    );
    assert!(folder.join("work/new.txt").exists());
}

/// Copies githost-runner to `to`, by a process of its own: a program another test starts just then would inherit the copy
/// while it's open to be written, and Linux runs no file that is (ETXTBSY).
fn copy_program(to: &Path) {
    let copied = Command::new("cp").arg(program()).arg(to).status();
    assert!(copied.unwrap().success());
}

#[test]
fn a_session_keeps_its_hook_and_credential_through_an_upgrade_of_githostd() {
    // As Homebrew lays it out: a folder for each version, and a link to the one that's installed.
    // Not under /tmp/claude, as `home` may be: agents can write there, so a link in it isn't used.
    let brew = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("brew-{}", std::process::id()));
    let version = |v: &str| {
        let at = brew.join("Cellar/githostd").join(v).join("bin/githostd");
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        copy_program(&at);
        at
    };
    let link = brew.join("githostd");
    std::os::unix::fs::symlink(version("1"), &link).unwrap();

    let fake = Fake::start();
    fake.agent("ivy", "unused-until-minted");
    let url = fake.repo("work");
    let mut r = start_program(&link, home(), &fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/ivy")).unwrap();
    std::fs::write(
        r.home.join("agents/ivy/.fake-claude.json"),
        json!({ "idleMs": 60000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "ivy", "name": "Ivy", "email": "9+ivy@noreply.githost.test" }, "session": "s-ivy-1", "goal": { "repo": "work", "number": 1 }, "message": "Go.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");

    // The upgrade, with the old githostd still running and its session at work.
    let new = version("2");
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(new, &link).unwrap();
    std::fs::remove_dir_all(brew.join("Cellar/githostd/1")).unwrap();

    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-ivy-1/settings.json")).unwrap(),
    )
    .unwrap();
    let hook = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    let (asked, said) = {
        let mut c = Command::new("sh")
            .args(["-c", hook])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let call = json!({ "tool_name": "Read", "tool_input": { "file_path": r.home.join("agents/ivy/notes.md") }, "cwd": r.home.join("agents/ivy") });
        // It answers without reading this where it has nothing to pass on, and may be gone by now.
        let _ =
            std::io::Write::write_all(&mut c.stdin.take().unwrap(), call.to_string().as_bytes());
        let out = c.wait_with_output().unwrap();
        (
            out.status.code(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };
    let log = || std::fs::read_to_string(r.home.join("runner.log")).unwrap_or_default();
    let at = || std::fs::read_to_string(r.home.join("helper-addr")).unwrap_or_default();
    assert_eq!(
        asked,
        Some(0),
        "{hook}: {said}\nit's at {}, and said {}",
        at(),
        log()
    );

    // Its git's helper is the last of the credential helpers in its environment.
    let env = settings["env"].as_object().unwrap();
    let helper = env
        .values()
        .filter_map(|v| v.as_str())
        .find(|v| v.contains(" credential --socket "))
        .unwrap();
    let mut c = Command::new("sh")
        .args(["-c", &format!("{} get", helper.trim_start_matches('!'))])
        .env("GITHOST_SESSION", env["GITHOST_SESSION"].as_str().unwrap())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (scheme, host) = fake.url.split_once("://").unwrap();
    std::io::Write::write_all(
        &mut c.stdin.take().unwrap(),
        format!("protocol={scheme}\nhost={host}\n\n").as_bytes(),
    )
    .unwrap();
    let out = c.wait_with_output().unwrap();
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("password="),
        "{helper}: {}",
        out.status
    );

    // Ctrl-C stops the runner, and ivy with it: asleep, with its conversation kept, and githost told.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGINT) };
    assert!(r.child.wait().unwrap().success());
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-ivy-1/state" && c.2["state"] == "asleep"
    });
    let said = std::fs::read_to_string(r.home.join("runner.out")).unwrap();
    assert!(said.contains("githost-runner stopped."), "{said}");
    assert!(!said.contains("still running on this computer"), "{said}");
    drop(r);
    std::fs::remove_dir_all(&brew).unwrap();
}

#[test]
fn a_runner_says_its_versions_and_goes_on_as_a_newer_one_installed_where_it_ran_from() {
    let brew =
        Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("brew-new-{}", std::process::id()));
    let old = brew.join("Cellar/githostd/1/bin/githostd");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    copy_program(&old);
    let link = brew.join("githostd");
    std::os::unix::fs::symlink(&old, &link).unwrap();

    let fake = Fake::start();
    fake.agent("ivy", "unused-until-minted");
    let url = fake.repo("work");
    let mut r = start_program(&link, home(), &fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/ivy")).unwrap();
    std::fs::write(
        r.home.join("agents/ivy/.fake-claude.json"),
        json!({ "idleMs": 60000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "ivy", "name": "Ivy", "email": "9+ivy@noreply.githost.test" }, "session": "s-ivy-1", "goal": { "repo": "work", "number": 1 }, "message": "Go.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");

    // What it reports: its own version, the one installed where it was run from, and Claude Code's.
    let dev = if std::env::var_os("GITHOSTD").is_some() {
        ""
    } else {
        "-dev"
    };
    let me = format!("{}{dev}", env!("CARGO_PKG_VERSION"));
    let rep = fake.wait_call(30, |c| {
        c.1 == "/api/runner/report" && c.2["versions"]["claude"].is_string()
    });
    assert_eq!(
        rep.2["versions"],
        json!({ "running": me, "installed": me, "claude": "2.1.348" }),
        "{rep:?}"
    );

    // An upgrade: another version where it was run from. With no job in flight, it goes on as that
    // one, the same process with the same arguments, and ivy's session runs on for it to adopt.
    // This one says it's 9.9.9 and is the old program run again: it's switched to once, never again.
    let new = brew.join("Cellar/githostd/2/bin/githostd");
    std::fs::create_dir_all(new.parent().unwrap()).unwrap();
    let ran = r.home.join("new-version-ran");
    std::fs::write(
        &new,
        format!(
            "#!/bin/sh\n[ \"$1\" = --version ] && {{ echo 'githost-runner 9.9.9'; exit 0; }}\necho \"$@\" >> '{}'\nexec '{}' \"$@\"\n",
            ran.display(),
            old.display()
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&new, &link).unwrap();
    // Its sessions run it by the same path (their guard, git's credential), so only a bare run counts.
    let runs = || {
        std::fs::read_to_string(&ran)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("--home "))
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    let until = Instant::now() + Duration::from_secs(60);
    while runs().is_empty() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(
        runs(),
        [format!("--home {}", r.home.display())],
        "{}",
        std::fs::read_to_string(r.home.join("runner.log")).unwrap_or_default()
    );
    let said = records(&r);
    assert!(
        said.iter()
            .any(|l| l["upgraded"]["installed"] == "9.9.9" && l["upgraded"]["running"] == me),
        "{said:?}"
    );
    assert!(
        said.iter()
            .any(|l| l["stopped"] == "upgraded" && l["sessions_left_running"] == 1),
        "{said:?}"
    );
    // The same process goes on, as the old version again, and says so, with ivy's session adopted.
    let rep = fake.wait_call(30, |c| {
        c.1 == "/api/runner/report"
            && c.2["versions"]["installed"] == "9.9.9"
            && c.2["sessions"].as_array().is_some_and(|s| s.len() == 1)
    });
    assert_eq!(rep.2["versions"]["running"], me, "{rep:?}");
    // Several keepalives later, it hasn't switched again.
    std::thread::sleep(Duration::from_secs(8));
    assert_eq!(runs().len(), 1, "{:?}", runs());
    unsafe { libc::kill(r.child.id() as i32, libc::SIGINT) };
    assert!(r.child.wait().unwrap().success());
    drop(r);
    std::fs::remove_dir_all(&brew).unwrap();
}

#[test]
fn a_wake_that_loses_the_mcp_is_reported_and_a_copy_is_followed() {
    let fake = Fake::start();
    fake.agent("bob", "x");
    let r = start_runner(
        &fake,
        json!({ "wake_check_secs": 3 }),
        json!({ "resumeCopy": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/bob")).unwrap();
    std::fs::write(
        r.home.join("agents/bob/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": { "login": "bob" }, "session": "s-bob-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-bob-1/state" && c.2["state"] == "asleep"
    });

    // Resume continues as a copy under a new id (Claude Code prints a `note:` line), and this
    // time the session never asks for its token.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "resumeCopy": true, "skipMcp": true }).to_string(),
    )
    .unwrap();
    std::fs::write(
        r.home.join("agents/bob/.fake-claude.json"),
        json!({ "idleMs": 60000 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "b2", "kind": "wake", "agent": { "login": "bob" }, "session": "s-bob-1" }),
    );
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_ne!(
        a["native_id"].as_str().unwrap(),
        first,
        "the copy's id wasn't followed"
    );
    // Started again by itself, and asleep once that did no better, with nothing for its person to set.
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-bob-1/state" && !c.2["cause"].is_null()
    });
    assert_eq!(said["state"], "asleep", "{said}");
    assert_eq!(said["cause"], "no-githost", "{said}");
    assert!(!all_records(&r).contains("resume_repeats_flags"));

    // Stop it; nothing to keep (no repositories), and the folder stays for a later start.
    fake.push_job(
        json!({ "id": "b3", "kind": "stop", "agent": { "login": "bob" }, "session": "s-bob-1" }),
    );
    let a = ack_of(&fake, "b3", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(r.home.join("agents/bob").exists());
    // Its program turned transcripts off: nothing went up, through sleep, wake and stop.
    assert!(
        fake.calls("/api/runner/sessions/s-bob-1/transcript")
            .is_empty(),
        "a transcript went up for a session whose program said off"
    );
    assert!(
        fake.calls("/api/runner/sessions/s-bob-1/changes")
            .is_empty(),
        "nor what it hadn't pushed"
    );
}

/// Stopped and started again at once, with Claude Code still taking the session for running: it makes
/// a copy, which is ended, and the resume asked again goes on with the conversation.
#[test]
fn a_session_started_again_before_claude_code_sees_it_stopped_keeps_its_conversation() {
    let fake = Fake::start();
    fake.agent("gail", "x");
    let r = start_runner(&fake, json!({}), json!({ "stopLags": 2 }));
    fake.push_job(
        json!({ "id": "g1", "kind": "start", "agent": { "login": "gail" }, "session": "s-gail-1" }),
    );
    let first = ack_of(&fake, "g1", 60);
    assert_eq!(first["ok"], true, "{first}");
    fake.push_job(
        json!({ "id": "g2", "kind": "stop", "agent": { "login": "gail" }, "session": "s-gail-1" }),
    );
    assert_eq!(ack_of(&fake, "g2", 60)["ok"], true);
    fake.push_job(json!({
        "id": "g3", "kind": "resume", "agent": { "login": "gail" }, "session": "s-gail-2",
        "native_id": first["native_id"], "resumes": "s-gail-1"
    }));
    let again = ack_of(&fake, "g3", 60);
    assert_eq!(
        (&again["ok"], &again["resumed"], &again["native_id"]),
        (&json!(true), &json!(true), &first["native_id"]),
        "{again}"
    );
    // Two copies, neither left running.
    let rows: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let copies: Vec<_> = rows
        .as_array()
        .unwrap()
        .iter()
        .filter(|x| x["sessionId"] != first["native_id"])
        .collect();
    assert_eq!(copies.len(), 2, "{rows}");
    assert!(copies.iter().all(|x| x["state"] == "stopped"), "{rows}");
}

/// A stopped session whose conversation is still there is never started fresh in its place: the start
/// fails, says why, and the next one goes on with it. Somebody's own window on that conversation is
/// left alone, by the stop and by the start.
#[test]
fn a_start_that_cant_go_on_with_a_conversation_keeps_it_and_leaves_a_persons_window_alone() {
    let fake = Fake::start();
    fake.agent("hana", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    let knobs = |k: serde_json::Value| {
        std::fs::write(r.home.join("claude/fake/knobs.json"), k.to_string()).unwrap();
    };
    fake.push_job(
        json!({ "id": "h1", "kind": "start", "agent": { "login": "hana" }, "session": "s-hana-1" }),
    );
    let first = ack_of(&fake, "h1", 60);
    assert_eq!(first["ok"], true, "{first}");
    let native = first["native_id"].clone();
    let mut window = std::process::Command::new("sleep")
        .arg("600")
        .spawn()
        .unwrap();
    knobs(json!({ "window": { "sessionId": native, "pid": window.id() } }));

    fake.push_job(
        json!({ "id": "h2", "kind": "stop", "agent": { "login": "hana" }, "session": "s-hana-1" }),
    );
    assert_eq!(ack_of(&fake, "h2", 60)["ok"], true);
    let again = |id: &str, session: &str| {
        fake.push_job(json!({
            "id": id, "kind": "resume", "agent": { "login": "hana" }, "session": session,
            "native_id": native, "resumes": "s-hana-1"
        }));
        ack_of(&fake, id, 60)
    };
    let a = again("h3", "s-hana-2");
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("open in a terminal"),
        "{a}"
    );
    assert!(
        window.try_wait().unwrap().is_none(),
        "the person's window was ended"
    );
    window.kill().unwrap();
    window.wait().unwrap();

    // Claude Code goes on taking it for running, however often it's asked.
    knobs(json!({ "stopLags": 1000 }));
    let a = again("h4", "s-hana-3");
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("already running"),
        "{a}"
    );

    knobs(json!({}));
    let a = again("h5", "s-hana-4");
    assert_eq!(
        (&a["ok"], &a["resumed"], &a["native_id"]),
        (&json!(true), &json!(true), &native),
        "{a}"
    );
}

/// Every Claude Code on a computer writes the person's `.claude.json` whole, from what it read earlier. One that's
/// just starting can so write away the trust another agent's folder was given a moment before, and Claude Code
/// refuses to start there. The folder is trusted again, and the launch asked again.
#[test]
fn a_launch_whose_folders_trust_was_written_away_is_asked_again() {
    let fake = Fake::start();
    fake.agent("vera", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    fake.push_job(
        json!({ "id": "v1", "kind": "start", "agent": { "login": "vera" }, "session": "s-vera-1" }),
    );
    let first = ack_of(&fake, "v1", 60);
    assert_eq!(first["ok"], true, "{first}");
    fake.wait_call(40, |c| {
        c.1 == "/api/runner/sessions/s-vera-1/state" && c.2["state"] == "asleep"
    });
    // A repository of its own takes no trust from the agents' folder.
    git(&r.home.join("agents/vera"), &["init", "-q"]);
    let lost = r.home.join("claude/fake/trust-lost");
    let wake = |id: &str, times: usize| {
        let _ = std::fs::remove_file(&lost);
        std::fs::write(
            r.home.join("claude/fake/knobs.json"),
            json!({ "losesTrust": times }).to_string(),
        )
        .unwrap();
        fake.push_job(json!({ "id": id, "kind": "wake", "agent": { "login": "vera" }, "session": "s-vera-1" }));
        let a = ack_of(&fake, id, 60);
        (a, std::fs::read(&lost).unwrap_or_default().len())
    };
    // Lost every time, it's a failure, and says what Claude Code said.
    let (a, times) = wake("v2", 1000);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"]
            .as_str()
            .unwrap()
            .contains("Workspace not trusted"),
        "{a}"
    );
    assert_eq!(times, 5, "{a}");
    let (a, times) = wake("v3", 2);
    assert_eq!((&a["ok"], times), (&json!(true), 2), "{a}");
}

#[test]
fn a_finished_session_sleeps_once_idle_but_not_during_a_long_tool_call() {
    // Claude Code keeps a finished background session's process for about an hour; githostd
    // stops it once the harness says it isn't working and its transcript has been quiet a while.
    // A long tool call is quiet too, but the harness says it's working, so it runs on.
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({ "idle_sleep_secs": 2 }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "busyMs": 7000, "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    let a = ack_of(&fake, "d1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let started = std::time::Instant::now();
    let asleep = fake.wait_call(40, |c| {
        c.1 == "/api/runner/sessions/s-dora-1/state" && c.2["state"] == "asleep"
    });
    assert!(
        started.elapsed() >= std::time::Duration::from_secs(6),
        "it was put to sleep during its 7 s tool call ({:?})",
        started.elapsed()
    );
    let _ = asleep;
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert_eq!(row["state"], "stopped", "githostd didn't stop it: {row}");
    assert!(
        row["pid"].is_null(),
        "the finished process is still there: {row}"
    );
    recorded(&r, |v| v["session"] == "s-dora-1" && v["state"] == "asleep");
}

/// Claude Code can read an agent's last words as still working when it has finished. Its count of what the agent left
/// going tells: with nothing, the agent sleeps as any does, and with a timer set it stays up for it (githost#859).
#[test]
fn a_finished_session_read_as_working_sleeps_unless_it_left_something_going() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({ "idle_sleep_secs": 2 }), json!({}));
    let going = |tasks: u32, kinds: &[&str]| json!({ "tasks": tasks, "queued": 0, "kinds": kinds });
    for (login, going) in [
        ("eve", going(1, &["session_cron"])),
        ("dora", going(0, &[])),
    ] {
        fake.agent(login, "x");
        let dir = r.home.join("agents").join(login);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(".fake-claude.json"),
            json!({ "stayAlive": true, "inFlight": going }).to_string(),
        )
        .unwrap();
        fake.push_job(
            json!({ "id": format!("{login}-1"), "kind": "start", "agent": { "login": login },
            "session": format!("s-{login}-1") }),
        );
        assert_eq!(ack_of(&fake, &format!("{login}-1"), 60)["ok"], true);
    }
    fake.wait_call(40, |c| {
        c.1 == "/api/runner/sessions/s-dora-1/state" && c.2["state"] == "asleep"
    });
    // Started first, and quiet for longer.
    std::thread::sleep(std::time::Duration::from_secs(4));
    let slept = fake.calls("/api/runner/sessions/s-eve-1/state");
    assert!(slept.iter().all(|c| c.2["state"] != "asleep"), "{slept:?}");
}

#[test]
fn a_woken_session_isnt_put_back_to_sleep_for_how_long_it_slept() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({ "idle_sleep_secs": 12 }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);
    let slept = |fake: &Fake| {
        fake.calls("/api/runner/sessions/s-dora-1/state")
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
    };
    let wait_slept = |n: usize| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
        while slept(&fake) < n {
            assert!(std::time::Instant::now() < deadline, "it didn't sleep");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };
    wait_slept(1);
    // Its conversation was last written before it slept. Woken, it has as long as any to begin.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "resumeQuiet": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d2", "kind": "wake", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    assert_eq!(ack_of(&fake, "d2", 60)["ok"], true);
    let woke = std::time::Instant::now();
    wait_slept(2);
    assert!(
        woke.elapsed() >= std::time::Duration::from_secs(11),
        "put back to sleep {:?} after it woke",
        woke.elapsed()
    );
}

/// Claude Code keeps a background session's options in a record of its own. Should that be lost, a
/// resume brings back neither githost's MCP server nor the plugin, so nothing keeps the budget.
#[test]
fn a_session_with_a_budget_that_woke_without_the_plugin_is_stopped() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost");
    let r = start_runner(
        &fake,
        // Long enough for the first start's plugin to ask for its token on a loaded machine (at 3 s
        // the full suite sometimes took longer, so the start counted as without the plugin, and
        // the wake below was refused "Renew it").
        json!({ "plugin_dir": plugin, "wake_check_secs": 15 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    let script = r.home.join("agents/dora/.fake-claude.json");
    std::fs::write(&script, json!({ "idleMs": 500 }).to_string()).unwrap();
    let job = |id: &str, kind: &str| json!({ "id": id, "kind": kind, "agent": { "login": "dora", "budget": true }, "session": "s-dora-1" });
    let asleep = |c: &(String, String, serde_json::Value)| {
        c.1 == "/api/runner/sessions/s-dora-1/state" && c.2["state"] == "asleep"
    };
    fake.push_job(job("d1", "start"));
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);
    fake.wait_call(60, asleep);
    // The start came with the plugin: what the wake below rests on.
    let records = std::fs::read_to_string(r.home.join("records.jsonl")).unwrap_or_default();
    assert!(
        !records.contains("hasn't asked for its token"),
        "the first start's plugin didn't ask for its token in time: {records}"
    );

    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "skipMcp": true }).to_string(),
    )
    .unwrap();
    std::fs::write(&script, json!({ "busyMs": 60000 }).to_string()).unwrap();
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("d2", "wake"));
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], true, "{a}");
    // Stopped though it's in the middle of a turn, once it was started again and that did no better.
    let (_, _, said) = fake.wait_call(120, asleep);
    assert_eq!(said["cause"], "no-githost", "{said}");
    // Its session has the plugin, so once its computer is put right it needn't be renewed.
    fake.push_job(job("d3", "wake"));
    let a = ack_of(&fake, "d3", 60);
    assert_eq!(a["ok"], true, "{a}");
}

/// The plugin reports a session's use in batches, from inside it: stopped from outside, the turns
/// since its last report would go with it. What it noted is sent once the session is gone, on the
/// session's own token, each report as noted; a note for another session isn't.
#[test]
fn a_session_stopped_from_outside_has_what_its_plugin_noted_counted() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    let r = start_runner(&fake, json!({ "plugin_dir": plugin() }), json!({}));
    let work = r.home.join("agents/erin");
    std::fs::create_dir_all(&work).unwrap();
    let turn = |id: &str| json!({ "turn": id, "state": "working", "at": "2026-12-16T09:00:00Z", "usage": [{ "model": "claude-opus-5-5", "requests": 1, "input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "ephemeral_1h_input_tokens": 0 }] });
    let job = |id: &str, kind: &str, session: &str| json!({ "id": id, "kind": kind, "agent": { "login": "erin", "budget": true }, "session": session });
    let usage =
        |fake: &Fake, session: &str| fake.calls(&format!("/api/v3/user/sessions/{session}/usage"));

    for (session, noted_for, sent) in [("s-erin-1", "s-erin-1", 2), ("s-erin-2", "s-erin-9", 0)] {
        std::fs::write(
            work.join(".fake-claude.json"),
            json!({
                "busyMs": 120000,
                "uncounted": { "session": noted_for, "at": "2026-12-16T09:00:00Z", "reports": [[turn("a"), turn("b")], [turn("c")], []] },
            })
            .to_string(),
        )
        .unwrap();
        fake.push_job(job(&format!("{session}-start"), "start", session));
        assert_eq!(ack_of(&fake, &format!("{session}-start"), 60)["ok"], true);
        let note = r.home.join("sessions").join(session).join("uncounted.json");
        let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !note.exists() {
            assert!(
                std::time::Instant::now() < until,
                "the plugin never noted anything"
            );
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        // Mid-turn, nothing reported yet: stopped from outside.
        fake.push_job(job(&format!("{session}-stop"), "stop", session));
        let a = ack_of(&fake, &format!("{session}-stop"), 60);
        assert_eq!(a["ok"], true, "{a}");
        assert_eq!(a["uncounted"]["reports"], sent, "{a}");
        let calls = usage(&fake, session);
        assert_eq!(calls.len(), sent, "{calls:?}");
        if sent > 0 {
            let ids: Vec<_> = calls
                .iter()
                .flat_map(|c| {
                    c.2["turns"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|t| t["turn"].clone())
                })
                .collect();
            assert_eq!(ids, [json!("a"), json!("b"), json!("c")]);
        }
    }
}

/// A session stopped while githost can't take what it said or spent, as during a deploy: the stop is answered once
/// githost has both, since its folder and its token go with the answer (githost#858).
#[test]
fn a_stop_waits_for_githost_to_take_the_end_of_the_conversation_and_what_it_spent() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    let r = start_runner(&fake, json!({ "plugin_dir": plugin() }), json!({}));
    let work = r.home.join("agents/erin");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(
        work.join(".fake-claude.json"),
        json!({
            "busyMs": 120000,
            "uncounted": { "session": "s-erin-1", "at": "2026-12-16T09:00:00Z", "reports": [[{ "turn": "a" }]] },
        })
        .to_string(),
    )
    .unwrap();
    let job = |id: &str, kind: &str| json!({ "id": id, "kind": kind, "agent": { "login": "erin", "budget": true }, "session": "s-erin-1" });
    fake.push_job(job("w1", "start"));
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    let folder = r.home.join("sessions/s-erin-1");
    let within = |secs, what: &str, done: &dyn Fn() -> bool| {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        while !done() {
            assert!(std::time::Instant::now() < until, "{what}");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };
    within(30, "nothing noted", &|| {
        folder.join("uncounted.json").exists()
    });
    // Work it hadn't pushed is saved before the wait, so not at the first try.
    let clone = work.join("app");
    let token = fake.state.0.lock().unwrap().tokens["erin"].clone();
    clone_at(&fake.repo("app"), "erin", &token, &clone);
    std::fs::write(clone.join("unpushed.txt"), "not pushed").unwrap();
    fake.state.0.lock().unwrap().cant_take = true;
    fake.push_job(job("w2", "stop"));
    within(60, "it never waited", &|| {
        std::fs::read_to_string(r.home.join("records.jsonl"))
            .is_ok_and(|t| t.contains("ending_with_unsent"))
    });
    assert!(fake.calls("/api/runner/jobs/w2/ack").is_empty());
    assert!(folder.join("uncounted.json").exists());
    fake.state.0.lock().unwrap().cant_take = false;
    let a = ack_of(&fake, "w2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["uncounted"]["reports"], 1, "{a}");
    assert!(a["unsent"].is_null(), "{a}");
    let kept: Vec<_> = a["kept"].as_array().unwrap().iter().collect();
    assert_eq!(kept.len(), 1, "{a}");
    assert_eq!(kept[0]["result"], "kept", "{a}");
    assert_eq!(a["work"], "saved", "{a}");
    assert_eq!(fake.calls("/api/v3/user/sessions/s-erin-1/usage").len(), 1);
    let g = fake.state.0.lock().unwrap();
    assert_eq!(g.finals, ["s-erin-1"]);
    drop(g);
    assert!(!folder.exists());
}

/// The same, and githost-runner itself goes while the end waits: the next one finishes it, and never says the
/// computer stopped under the agent's turn, which would have githost wake it.
#[test]
fn an_end_cut_off_while_it_waits_for_githost_is_finished_by_the_next_githostd() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    let work = r.home.join("agents/erin");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(
        work.join(".fake-claude.json"),
        json!({ "busyMs": 600_000 }).to_string(),
    )
    .unwrap();
    let job = |id: &str, kind: &str| json!({ "id": id, "kind": kind, "agent": { "login": "erin" }, "session": "s-erin" });
    fake.push_job(job("w1", "start"));
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    fake.state.0.lock().unwrap().cant_take = true;
    fake.push_job(job("w2", "stop"));
    let until = Instant::now() + Duration::from_secs(60);
    while !std::fs::read_to_string(r.home.join("records.jsonl"))
        .is_ok_and(|t| t.contains("ending_with_unsent"))
    {
        assert!(Instant::now() < until, "it never waited");
        std::thread::sleep(Duration::from_millis(100));
    }
    killed(&mut r, &fake);
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    fake.state.0.lock().unwrap().cant_take = false;
    fake.push_job(job("w2", "stop"));
    let a = ack_of(&fake, "w2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["unsent"].is_null(), "{a}");
    assert_eq!(fake.state.0.lock().unwrap().finals, ["s-erin"]);
    assert!(!r2.home.join("sessions/s-erin").exists());
    let records = std::fs::read_to_string(r2.home.join("records.jsonl")).unwrap();
    assert!(!records.contains("machine-stopped"), "{records}");
    let woke = fake
        .calls("/api/runner/sessions/s-erin/state")
        .into_iter()
        .find(|c| !c.2["cause"].is_null());
    assert!(woke.is_none(), "{woke:?}");
}

#[test]
fn a_stop_is_done_only_once_the_session_is_gone() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "busyMs": 120000 }).to_string(),
    )
    .unwrap();
    let knobs = |k: serde_json::Value| {
        std::fs::write(r.home.join("claude/fake/knobs.json"), k.to_string()).unwrap();
    };
    let job = |id: &str, kind: &str, session: &str| json!({ "id": id, "kind": kind, "agent": { "login": "dora" }, "session": session });
    let pid = || {
        let roster: serde_json::Value =
            serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
                .unwrap();
        roster.as_array().unwrap().last().unwrap()["pid"].as_i64()
    };

    // `claude stop` fails, in the middle of a turn: the session is ended all the same.
    fake.push_job(job("s1", "start", "s-1"));
    assert_eq!(ack_of(&fake, "s1", 60)["ok"], true);
    let p = pid().expect("running") as i32;
    knobs(json!({ "failStop": true }));
    fake.push_job(job("s2", "stop", "s-1"));
    let a = ack_of(&fake, "s2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(!alive(p), "said stopped, and process {p} is still there");

    // One that can't be ended isn't said to be, and is still this runner's to stop.
    knobs(json!({}));
    fake.push_job(job("s3", "start", "s-2"));
    let a = ack_of(&fake, "s3", 60);
    assert_eq!(a["ok"], true, "{a}");
    knobs(json!({ "failStop": true, "neverGone": true }));
    fake.push_job(job("s4", "stop", "s-2"));
    let a = ack_of(&fake, "s4", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("still running"),
        "{a}"
    );
    knobs(json!({}));
    fake.push_job(job("s5", "stop", "s-2"));
    let a = ack_of(&fake, "s5", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["note"].is_null(), "it had been let go: {a}");

    // What a session starts as it's ended is stopped too.
    let work = r.home.join("agents/dora");
    std::fs::write(
        work.join(".fake-claude.json"),
        json!({
            "stayAlive": true,
            "lastAct": ["/bin/sh", "-c", "echo $$ > late.tmp; mv late.tmp late.pid; exec sleep 300"],
        })
        .to_string(),
    )
    .unwrap();
    fake.push_job(job("s6", "start", "s-3"));
    assert_eq!(ack_of(&fake, "s6", 60)["ok"], true);
    let idle = || -> Option<bool> {
        let roster = std::fs::read(r.home.join("claude/fake/roster.json")).ok()?;
        let rows: serde_json::Value = serde_json::from_slice(&roster).ok()?;
        Some(rows.as_array()?.last()?["status"] == "idle")
    };
    let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while idle() != Some(true) {
        assert!(std::time::Instant::now() < until, "its turn never ended");
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    knobs(json!({ "failStop": true }));
    fake.push_job(job("s7", "stop", "s-3"));
    let a = ack_of(&fake, "s7", 60);
    assert_eq!(a["ok"], true, "{a}");
    let late: i32 = std::fs::read_to_string(work.join("late.pid"))
        .expect("it started something as it ended")
        .trim()
        .parse()
        .unwrap();
    assert!(!alive(late), "process {late} is still there: {a}");
}

/// With Claude Code's background service hung, a session can still be ended, though nothing starts until that service
/// is gone. The failed start says so, and what to do on that computer (githost#1014).
#[test]
fn with_claude_codes_service_hung_a_session_ends_and_a_start_says_what_to_do() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "busyMs": 120000 }).to_string(),
    )
    .unwrap();
    let job = |id: &str, kind: &str, session: &str| json!({ "id": id, "kind": kind, "agent": { "login": "dora" }, "session": session });
    fake.push_job(job("h1", "start", "s-1"));
    assert_eq!(ack_of(&fake, "h1", 60)["ok"], true);
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "serviceHangs": true }).to_string(),
    )
    .unwrap();
    fake.push_job(job("h2", "stop", "s-1"));
    let a = ack_of(&fake, "h2", 90);
    assert_eq!(a["ok"], true, "{a}");
    fake.push_job(job("h3", "start", "s-2"));
    let a = ack_of(&fake, "h3", 90);
    assert_eq!(a["ok"], false, "{a}");
    let said = a["error"].as_str().unwrap();
    assert!(
        said.contains("has stopped answering on the agent's computer")
            && said.contains("Restart that computer")
            && !said.contains("background service"),
        "{a}"
    );
}

#[test]
fn refuses_to_start_on_a_full_disk_or_past_capacity() {
    let fake = Fake::start();
    fake.agent("carol", "x");
    let r = start_runner(
        &fake,
        json!({ "min_free_bytes": u64::MAX / 2, "capacity": 1 }),
        json!({}),
    );
    fake.push_job(json!({ "id": "c1", "kind": "start", "agent": { "login": "carol" }, "session": "s-carol-1" }));
    let a = ack_of(&fake, "c1", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("disk is nearly full"),
        "{a}"
    );
    fake.push_job(json!({ "id": "c2", "kind": "start", "agent": { "login": "../escape" }, "session": "s-carol-2" }));
    let a = ack_of(&fake, "c2", 60);
    assert_eq!(a["ok"], false, "{a}");
    drop(r);
}

/// Without githost's plugin nothing counts what a session spends or stops it, so an agent that has
/// a budget isn't run at all, and the job says what to do about it. One without a budget is.
#[test]
fn an_agent_with_a_budget_runs_only_with_the_plugin() {
    let start = |id: &str, budget: bool| json!({ "id": id, "kind": "start", "agent": { "login": "dora", "budget": budget }, "session": format!("s-{id}") });
    let refused = |a: &serde_json::Value, why: &str| {
        assert_eq!(a["ok"], false, "{a}");
        let e = a["error"].as_str().unwrap();
        assert!(e.contains("dora has a budget") && e.contains(why), "{e}");
    };
    let keeps =
        |fake: &Fake| fake.wait_call(30, |c| c.1 == "/api/runner/report").2["budgets"].clone();

    // It carries the plugin, so nothing has to be set.
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    assert_eq!(keeps(&fake), true);
    fake.push_job(start("d1", true));
    let a = ack_of(&fake, "d1", 60);
    assert_eq!(a["ok"], true, "{a}");
    drop(r);

    // Told to use another, it does. A folder with no plugin in it, another plugin's, or a relative
    // path, which Claude Code would look for in the agent's folder, keeps no budget, and githost
    // hears so at once.
    fake.state.0.lock().unwrap().calls.clear();
    let r = start_runner(&fake, json!({ "plugin_dir": NO_PLUGIN }), json!({}));
    assert_eq!(keeps(&fake), false);
    drop(r);
    let other = home();
    std::fs::create_dir_all(other.join(".claude-plugin")).unwrap();
    std::fs::write(
        other.join(".claude-plugin/plugin.json"),
        r#"{ "name": "other" }"#,
    )
    .unwrap();
    for (id, dir, why) in [
        ("d2", json!(home()), "has no plugin in it"),
        ("d3", json!(other), "isn't githost's plugin"),
        ("d4", json!("plugins/githost"), "isn't an absolute path"),
    ] {
        let r = start_runner(&fake, json!({ "plugin_dir": dir }), json!({}));
        fake.push_job(start(id, true));
        refused(&ack_of(&fake, id, 60), why);
        drop(r);
    }

    fake.state.0.lock().unwrap().calls.clear();
    let r = start_runner(&fake, json!({ "plugin_dir": plugin() }), json!({}));
    assert_eq!(keeps(&fake), true);
    fake.push_job(start("d5", true));
    let a = ack_of(&fake, "d5", 60);
    assert_eq!(a["ok"], true, "{a}");
    drop(r);
}

/// A `plugin_dir` with nothing there: a runner without githost's plugin.
const NO_PLUGIN: &str = "/nonexistent-plugin";

fn plugin() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost")
}

/// A session started without the plugin doesn't get it by being resumed, so setting `plugin_dir`
/// afterwards isn't enough for an agent with a budget: its session has to be a new one.
#[test]
fn a_session_started_without_the_plugin_isnt_woken_once_its_agent_has_a_budget() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let job = |id: &str, kind: &str, session: &str, budget: bool| json!({ "id": id, "kind": kind, "agent": { "login": "dora", "budget": budget }, "session": session });
    let asleep = |fake: &Fake, session: &str| {
        let path = format!("/api/runner/sessions/{session}/state");
        fake.wait_call(30, |c| c.1 == path && c.2["state"] == "asleep");
    };
    let mut r = start_runner(&fake, json!({ "plugin_dir": NO_PLUGIN }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(job("w1", "start", "s-w1", false));
    let native = ack_of(&fake, "w1", 60)["native_id"].clone();
    asleep(&fake, "s-w1");

    // The runner is given the plugin, and the agent a budget.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGTERM) };
    let _ = r.child.wait();
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let r = start_runner_in(home, &fake, json!({ "plugin_dir": plugin() }), json!({}));
    fake.push_job(job("w2", "wake", "s-w1", true));
    let a = ack_of(&fake, "w2", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(a["error"].as_str().unwrap().contains("Renew it"), "{a}");

    // Stopped and started again: the same conversation would come back without the plugin, so it
    // starts fresh in its folder, and says why.
    fake.push_job(job("w3", "stop", "s-w1", true));
    assert_eq!(ack_of(&fake, "w3", 60)["ok"], true);
    let mut again = job("w4", "resume", "s-w4", true);
    again["resumes"] = json!("s-w1");
    again["native_id"] = native.clone();
    fake.push_job(again);
    let a = ack_of(&fake, "w4", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], false, "{a}");
    assert!(
        a["why"]
            .as_str()
            .unwrap()
            .contains("without githost's plugin"),
        "{a}"
    );
    assert_ne!(a["native_id"], native, "{a}");

    // That one has the plugin, so it sleeps and wakes as any other, and resumes after a stop.
    asleep(&fake, "s-w4");
    fake.push_job(job("w5", "wake", "s-w4", true));
    let a = ack_of(&fake, "w5", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.push_job(job("w6", "stop", "s-w4", true));
    assert_eq!(ack_of(&fake, "w6", 60)["ok"], true);
    let mut last = job("w7", "resume", "s-w7", true);
    last["resumes"] = json!("s-w4");
    last["native_id"] = a["native_id"].clone();
    fake.push_job(last);
    let a = ack_of(&fake, "w7", 60);
    assert_eq!(a["resumed"], true, "{a}");
    drop(r);
}

/// What refuses a new session is asked before the old one is ended. On a computer whose Claude Code has
/// since become too old to keep an agent to its own files, the agent goes on in the session it has.
#[test]
fn a_renewal_refused_for_an_old_claude_code_leaves_the_session_running() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);

    std::fs::create_dir_all(r.home.join("claude/fake")).unwrap();
    std::fs::write(r.home.join("claude/fake/version"), "2.1.0").unwrap();
    fake.push_job(
        json!({ "id": "d2", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-2", "ends": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(a["error"].as_str().unwrap().contains("2.1.0"), "{a}");
    assert!(a.get("ended").is_none(), "{a}");
    let st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
    assert_eq!(st["sessions"]["s-dana-1"]["state"], "running", "{st}");
}

/// A renewal done here whose answer githost never heard. Asked for work first, githost would give up
/// on a job long unanswered: it would put back the session that ended, and have the new one stopped.
#[test]
fn a_lost_answer_is_given_again_before_any_more_work_is_asked_for() {
    const TAKE: &str = "/api/runner/jobs/take";
    let fake = Fake::start();
    fake.agent("dana", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    let ack = |id: &str| format!("/api/runner/jobs/{id}/ack");
    let lose = |id: &str| {
        let mut g = fake.state.0.lock().unwrap();
        g.lose_acks.insert(id.into());
    };
    let heard = |id: &str| {
        fake.state.0.lock().unwrap().lose_acks.remove(id);
        ack_heard(&fake, id)
    };
    // Between the first time an answer was lost and the time it was heard, nothing was asked for.
    let took_nothing = |id: &str| {
        let g = fake.state.0.lock().unwrap();
        let at = |m: &str| {
            g.calls
                .iter()
                .position(|c| c.0 == m && c.1 == ack(id))
                .unwrap()
        };
        let between = &g.calls[at("LOST")..at("POST")];
        assert!(between.iter().all(|c| c.1 != TAKE), "{between:?}");
    };
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);

    // The connection drops as the renewal is answered.
    lose("d2");
    fake.push_job(
        json!({ "id": "d2", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-2", "ends": "s-dana-1" }),
    );
    let tries = |id: &str| {
        let g = fake.state.0.lock().unwrap();
        g.calls
            .iter()
            .filter(|c| c.0 == "LOST" && c.1 == ack(id))
            .count()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while tries("d2") < 2 {
        assert!(std::time::Instant::now() < deadline, "not given again");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let a = heard("d2");
    assert_eq!(
        (&a["ok"], &a["ended"]["ok"]),
        (&json!(true), &json!(true)),
        "{a}"
    );
    took_nothing("d2");

    // It drops again, and githostd restarts before githost is back.
    lose("d3");
    fake.push_job(
        json!({ "id": "d3", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-3", "ends": "s-dana-2" }),
    );
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d3"));
    killed(&mut r, &fake);
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    let a = heard("d3");
    assert_eq!(
        (&a["ok"], &a["ended"]["ok"]),
        (&json!(true), &json!(true)),
        "{a}"
    );
    took_nothing("d3");
    // Heard, it's owed no longer.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let st: serde_json::Value =
            serde_json::from_slice(&std::fs::read(r2.home.join("state.json")).unwrap()).unwrap();
        if st["owed"] == json!({}) {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{}", st["owed"]);
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// A person's computer stops with two agents running, githostd and Claude Code with it: one in the
/// middle of its turn, one at rest after answering. The githostd that starts next tells githost the
/// first was cut off by its machine (`machine-stopped`), so githost wakes it to carry on, and the
/// second only that it's asleep, so nothing wakes it for a turn it had finished.
#[test]
fn a_turn_its_computer_stopped_under_is_told_apart_from_an_agent_at_rest() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    fake.agent("fern", "y");
    let mut r = start_runner(&fake, json!({}), json!({}));
    for (login, script) in [
        ("erin", json!({ "busyMs": 600_000 })),
        ("fern", json!({ "stayAlive": true })),
    ] {
        std::fs::create_dir_all(r.home.join("agents").join(login)).unwrap();
        std::fs::write(
            r.home.join("agents").join(login).join(".fake-claude.json"),
            script.to_string(),
        )
        .unwrap();
    }
    fake.push_job(
        json!({ "id": "e1", "kind": "start", "agent": { "login": "erin" }, "session": "s-erin" }),
    );
    fake.push_job(
        json!({ "id": "f1", "kind": "start", "agent": { "login": "fern" }, "session": "s-fern" }),
    );
    assert_eq!(ack_of(&fake, "e1", 60)["ok"], true);
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let roster = |home: &Path| -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(home.join("claude/fake/roster.json")).unwrap())
            .unwrap()
    };
    // fern has answered and waits, its process still up; erin is still at work.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let rows = roster(&r.home);
        let idle = rows.as_array().unwrap().iter().any(|x| {
            x["cwd"].as_str().is_some_and(|c| c.ends_with("/fern")) && x["status"] == "idle"
        });
        if idle {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fern never answered: {rows}"
        );
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    // The computer stops: githostd and both sessions' processes go at once.
    killed(&mut r, &fake);
    for x in roster(&r.home).as_array().unwrap() {
        if let Some(pid) = x["pid"].as_i64() {
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
    }
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    // Its asleep: a running one may have been said before the stop.
    let told = |session: &str| {
        fake.wait_call(60, |c| {
            c.0 == "POST"
                && c.1 == format!("/api/runner/sessions/{session}/state")
                && c.2["state"] == "asleep"
        })
        .2
    };
    let erin = told("s-erin");
    assert_eq!(
        (&erin["state"], &erin["status"], &erin["cause"]),
        (
            &json!("asleep"),
            &json!("waiting"),
            &json!("machine-stopped")
        ),
        "{erin}"
    );
    assert!(erin.get("why").is_none(), "{erin}");
    let fern = told("s-fern");
    assert_eq!(fern["state"], "asleep", "{fern}");
    assert!(
        fern.get("cause").is_none() && fern.get("why").is_none(),
        "{fern}"
    );
    let st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r2.home.join("state.json")).unwrap()).unwrap();
    assert_eq!(
        (
            &st["sessions"]["s-erin"]["cut"],
            &st["sessions"]["s-fern"]["cut"]
        ),
        (&json!(true), &json!(false)),
    );
    // Woken, each goes on with its own conversation, not a copy of it.
    for (login, session, job) in [("erin", "s-erin", "e2"), ("fern", "s-fern", "f2")] {
        let was = st["sessions"][session]["native"]["session_id"].clone();
        fake.push_job(
            json!({ "id": job, "kind": "wake", "agent": { "login": login }, "session": session }),
        );
        let woken = ack_of(&fake, job, 60);
        assert_eq!(woken["ok"], true, "{woken}");
        assert_eq!(woken["native_id"], was, "{woken}");
    }
}

/// On a socket, githost hands what it holds unanswered the moment it's accepted. A job done here whose
/// answer was lost is answered then, before anything else handed runs, and isn't run again: at
/// githostd's start, and when the socket comes back.
#[test]
fn a_job_handed_again_as_the_socket_opens_is_answered_and_not_run_again() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let job = |id: &str, kind: &str, more: serde_json::Value| {
        let mut j =
            json!({ "id": id, "kind": kind, "agent": { "login": "dana", "budget": false } });
        for (k, v) in more.as_object().unwrap() {
            j[k] = v.clone();
        }
        j
    };
    let d1 = job("d1", "start", json!({ "session": "s-dana-1" }));
    let d2 = job("d2", "stop", json!({ "session": "s-dana-1" }));
    let d3 = job("d3", "start", json!({ "session": "s-dana-2" }));
    let d4 = job("d4", "stop", json!({ "session": "s-dana-2" }));
    let ack = |id: &str| format!("/api/runner/jobs/{id}/ack");
    let set = |f: &dyn Fn(&mut support::State)| {
        f(&mut fake.state.0.lock().unwrap());
        fake.state.1.notify_all();
    };
    // `first` was answered once, and before `next`, which came right behind it.
    let answered_once = |first: &str, next: &str| {
        ack_heard(&fake, next);
        let g = fake.state.0.lock().unwrap();
        let heard = |id: &str| -> Vec<usize> {
            let of = g.calls.iter().enumerate();
            of.filter(|(_, c)| c.0 == "POST" && c.1 == ack(id))
                .map(|(i, _)| i)
                .collect()
        };
        let (a, b) = (heard(first), heard(next));
        assert_eq!(a.len(), 1, "{first} was run again: {:?}", g.calls);
        assert!(a[0] < b[0], "{next} ran before {first} was answered");
    };

    let home = home();
    std::fs::create_dir_all(home.join("agents/dana")).unwrap();
    std::fs::write(
        home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    set(&|g| {
        g.lose_acks.insert("d1".into());
        g.sockets.push_back(vec![d1.clone()]);
    });
    let mut r = start_runner_in(home, &fake, json!({}), json!({}));
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d1"));
    killed(&mut r, &fake);

    // Started again.
    set(&|g| {
        g.lose_acks.clear();
        g.close = 1;
        g.sockets.push_back(vec![d1.clone(), d2.clone()]);
    });
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let mut r2 = start_runner_in(home, &fake, json!({}), json!({}));
    answered_once("d1", "d2");

    // The socket drops, and comes back.
    set(&|g| {
        g.lose_acks.insert("d3".into());
        g.sockets.push_back(vec![d3.clone()]);
        g.close = 2;
    });
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d3"));
    set(&|g| {
        g.lose_acks.clear();
        g.sockets.push_back(vec![d3.clone(), d4.clone()]);
        g.close = 3;
    });
    answered_once("d3", "d4");
    assert_eq!(fake.state.0.lock().unwrap().accepted, 4);
    // Stopped, so every job it took is done: each ran once, the restart's included.
    set(&|g| g.close = 4);
    unsafe { libc::kill(r2.child.id() as i32, libc::SIGTERM) };
    let _ = r2.child.wait();
    let records = std::fs::read_to_string(r2.home.join("records.jsonl")).unwrap();
    let ran: Vec<String> = records
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["kind"].is_string())
        .filter_map(|v| v["job"].as_str().map(String::from))
        .collect();
    assert_eq!(ran, ["d1", "d2", "d3", "d4"]);
}

/// githost asks for a report down the socket. One still under way when githostd stops is waited for,
/// and the socket closes after it: a call after the close would make a computer that's gone look online.
#[test]
fn a_report_asked_for_is_over_before_the_socket_closes() {
    let fake = Fake::start();
    let set = |f: &dyn Fn(&mut support::State)| {
        f(&mut fake.state.0.lock().unwrap());
        fake.state.1.notify_all();
    };
    set(&|g| {
        g.hold_reports = true;
        g.sockets
            .push_back(vec![json!({ "frame": { "kind": "report" } })]);
    });
    // Its own reports are hours apart, so the one after the socket opens is the one asked for.
    let mut r = start_runner(&fake, json!({ "report_secs": 7200 }), json!({}));
    let at = |g: &support::State, method: &str, path: &str| {
        g.calls.iter().rposition(|c| c.0 == method && c.1 == path)
    };
    let until = std::time::Instant::now() + Duration::from_secs(60);
    loop {
        {
            let g = fake.state.0.lock().unwrap();
            let opened = at(&g, "SOCKET", "/api/runner/channel");
            if opened.is_some() && at(&g, "POST", "/api/runner/report") > opened {
                break;
            }
            assert!(std::time::Instant::now() < until, "{:?}", g.calls);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    unsafe { libc::kill(r.child.id() as i32, libc::SIGTERM) };
    std::thread::sleep(Duration::from_secs(3));
    {
        let g = fake.state.0.lock().unwrap();
        assert_eq!(at(&g, "CLOSED", "/api/runner/channel"), None);
    }
    set(&|g| g.hold_reports = false);
    fake.wait_call(60, |c| c.0 == "CLOSED");
    let _ = r.child.wait();
    let g = fake.state.0.lock().unwrap();
    assert_eq!(
        at(&g, "CLOSED", "/api/runner/channel"),
        Some(g.calls.len() - 1),
        "nothing is said after the close: {:?}",
        g.calls
    );
}

/// githost says new things down the socket before every githostd knows them. One it doesn't know is
/// passed over, and the socket goes on. `$GITHOSTD` tries an installed version.
#[test]
fn a_frame_from_a_newer_githost_is_passed_over() {
    let fake = Fake::start();
    let job = json!({ "id": "d1", "kind": "stop", "agent": { "login": "dana", "budget": false }, "session": "s-dana-1" });
    fake.state.0.lock().unwrap().sockets.push_back(vec![
        json!({ "frame": { "kind": "report" } }),
        json!({ "frame": { "kind": "someday", "with": { "more": [1] } } }),
        job,
    ]);
    let _r = start_runner(&fake, json!({}), json!({}));
    ack_heard(&fake, "d1");
    assert_eq!(
        fake.state.0.lock().unwrap().accepted,
        1,
        "on the one socket"
    );
}

/// The job's answer, once githost has heard it.
fn ack_heard(fake: &Fake, job: &str) -> serde_json::Value {
    fake.wait_call(90, |c| {
        c.0 == "POST" && c.1 == format!("/api/runner/jobs/{job}/ack")
    })
    .2
}

#[test]
fn a_runner_that_lost_its_record_takes_back_asleep_sessions_from_githost() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-dana-1/state" && c.2["state"] == "asleep"
    });

    // The runner stops and its own record is lost; githost still has the session asleep.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGTERM) };
    let _ = r.child.wait();
    std::fs::remove_file(r.home.join("state.json")).unwrap();
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    fake.state.0.lock().unwrap().calls.clear();
    // githost also has a session whose folder isn't here: it can't be resumed on this runner.
    fake.state.0.lock().unwrap().sessions.insert("s-erin-1".into(), json!({ "session": "s-erin-1", "agent": "erin", "state": "asleep", "native_id": "00000000-0000-4000-8000-000000000000" }));
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    let rep = fake.wait_call(30, |c| c.1 == "/api/runner/report");
    let by: std::collections::BTreeMap<String, serde_json::Value> = rep.2["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["session"].as_str().unwrap().to_string(), s.clone()))
        .collect();
    assert_eq!(by["s-dana-1"]["state"], "asleep", "{rep:?}");
    assert_eq!(by["s-erin-1"]["state"], "ended", "{rep:?}");
    assert!(
        by["s-erin-1"]["why"].as_str().unwrap().contains("folder"),
        "{rep:?}"
    );

    // And it wakes with its conversation: resumed, not started fresh.
    fake.push_job(
        json!({ "id": "d2", "kind": "wake", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r2.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    assert_eq!(roster.as_array().unwrap().len(), 1, "{roster}");
    assert_eq!(roster[0]["runs"], 2, "{roster}");
}

/// `login`'s session, asleep, its runner looking at its sessions every `tick` seconds.
fn asleep_session(fake: &Fake, login: &str, session: &str, tick: u64) -> Runner {
    fake.agent(login, "x");
    let r = start_runner(fake, json!({ "tick_secs": tick }), json!({}));
    let folder = r.home.join("agents").join(login);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "begin", "kind": "start", "agent": { "login": login }, "session": session }),
    );
    let a = ack_of(fake, "begin", 60);
    assert_eq!(a["ok"], true, "{a}");
    let path = format!("/api/runner/sessions/{session}/state");
    fake.wait_call(60, |c| c.1 == path && c.2["state"] == "asleep");
    fake.state.0.lock().unwrap().calls.clear();
    r
}

/// Claude Code's supervisor brings the session's process back by itself, listed as `status`: as it does
/// for one that ended as its machine stopped, once a machine started for a visit lists its sessions.
fn brought_back(r: &Runner, status: &str) -> std::process::Child {
    let back = std::process::Command::new("sleep")
        .arg("300")
        .spawn()
        .unwrap();
    let roster = r.home.join("claude/fake/roster.json");
    let mut rows = roster_of(r);
    rows[0]["pid"] = json!(back.id());
    rows[0]["status"] = json!(status);
    std::fs::write(&roster, rows.to_string()).unwrap();
    back
}

fn roster_of(r: &Runner) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap()).unwrap()
}

/// Its process ends within `secs`.
fn ends(back: &mut std::process::Child, secs: u64) -> bool {
    let began = std::time::Instant::now();
    while began.elapsed() < std::time::Duration::from_secs(secs) {
        if back.try_wait().unwrap().is_some() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    false
}

const NO_TURN: &str = "brought back by Claude Code with no turn";

/// Woken, it goes on with the conversation it had: the one session, run a second time.
fn wakes_as_itself(fake: &Fake, r: &Runner, login: &str, session: &str) {
    fake.push_job(
        json!({ "id": "again", "kind": "wake", "agent": { "login": login }, "session": session }),
    );
    let a = ack_of(fake, "again", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["already"].is_null(), "nothing was launched: {a}");
    let rows = roster_of(r);
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    assert_eq!(rows[0]["runs"], 2, "{rows}");
}

#[test]
fn a_sleeping_session_claude_code_brings_back_with_no_turn_stays_asleep_and_wakes_as_itself() {
    let fake = Fake::start();
    let r = asleep_session(&fake, "gail", "s-gail-1", 1);
    let mut back = brought_back(&r, "idle");
    assert!(ends(&mut back, 30), "it was left running");
    let records = std::fs::read_to_string(r.home.join("records.jsonl")).unwrap();
    assert!(records.contains(NO_TURN), "{records}");
    let told = fake.state.0.lock().unwrap().calls.clone();
    assert!(
        !told
            .iter()
            .any(|c| c.1.ends_with("/s-gail-1/state") && c.2["state"] == "running"),
        "githost was told it runs: {told:?}"
    );
    wakes_as_itself(&fake, &r, "gail", "s-gail-1");
}

#[test]
fn a_wake_that_comes_before_the_watch_sees_a_process_brought_back_still_starts_it() {
    let fake = Fake::start();
    let r = asleep_session(&fake, "hugo", "s-hugo-1", 10);
    // Just after a look at its sessions, which said it's asleep: the wake comes well before the next.
    let mut back = brought_back(&r, "idle");
    wakes_as_itself(&fake, &r, "hugo", "s-hugo-1");
    assert!(
        ends(&mut back, 5),
        "the process brought back is still there"
    );
    let records = std::fs::read_to_string(r.home.join("records.jsonl")).unwrap();
    assert!(
        !records.contains(NO_TURN),
        "the watch came first: {records}"
    );
}

#[test]
fn a_sleeping_session_resumed_in_a_turn_runs() {
    let fake = Fake::start();
    let r = asleep_session(&fake, "iris", "s-iris-1", 1);
    let mut back = brought_back(&r, "busy");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-iris-1/state" && c.2["state"] == "running"
    });
    // Past `wake_check_secs`: how githostd's own launch went, before it slept, isn't held against it.
    assert!(!ends(&mut back, 9), "a session in a turn was stopped");
    let _ = back.kill();
    let _ = back.wait();
}

/// What an agent said before a long command goes up while the command runs, though it writes nothing more until it's
/// done (githost#874): here 25 seconds after what went before, and 50 before the next line.
#[test]
fn what_an_agent_said_before_a_long_command_reaches_githost_while_it_runs() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "busyMs": 75000, "busyLines": 2 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
    let kept = loop {
        let kept = fake
            .state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-finn-1")
            .map(|t| String::from_utf8_lossy(t).into_owned())
            .unwrap_or_default();
        if kept.contains("step 1") {
            break kept;
        }
        assert!(std::time::Instant::now() < deadline, "it never came");
        std::thread::sleep(std::time::Duration::from_millis(200));
    };
    assert!(!kept.contains("step 2"), "it waited for the next line");
}

/// On a person's own computer the sessions are looked at every 15 seconds, and an answer doesn't wait for the next look
/// (githost#874): here the looks are a minute apart.
#[test]
fn what_an_agent_answered_reaches_githost_seconds_after_its_turn() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({ "tick_secs": 60 }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "idleMs": 60000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let here = |f: &Fake| {
        let state = f.state.0.lock().unwrap();
        state
            .transcripts
            .get("s-finn-1")
            .is_some_and(|t| String::from_utf8_lossy(t).contains("done for now"))
    };
    while !here(&fake) {
        assert!(
            std::time::Instant::now() < deadline,
            "it waited for the next look"
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

#[test]
fn a_running_sessions_transcript_reaches_githost_once_its_turn_goes_quiet() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    // Its first three pieces arrive changed: each is sent again, and what githost keeps is whole.
    fake.state.0.lock().unwrap().change_pieces = 3;
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "idleMs": 30000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    // The turn's lines are written, then the file goes quiet while the session still runs: the
    // live tail has them within a few ticks, long before the session sleeps.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let has_turn = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-finn-1")
            .map(|t| String::from_utf8_lossy(t).contains("done for now"))
            .unwrap_or(false)
    };
    while !has_turn(&fake) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert!(
        has_turn(&fake),
        "the turn's end didn't reach githost while the session ran"
    );
    assert!(
        !fake
            .calls("/api/runner/sessions/s-finn-1/state")
            .iter()
            .any(|c| c.2["state"] == "asleep"),
        "it went to sleep first"
    );
    assert_eq!(fake.state.0.lock().unwrap().change_pieces, 0);
    // What its subagents did goes too: one that's done while the session runs, and the other as it's ended.
    let conversation = std::fs::read_dir(r.home.join("claude/projects"))
        .unwrap()
        .flatten()
        .flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
        .map(|f| f.path())
        .find(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .unwrap();
    let beside = conversation.with_extension("").join("subagents");
    std::fs::create_dir_all(&beside).unwrap();
    for (call, kind, done) in [("toolu_a", "assistant", true), ("toolu_b", "user", false)] {
        let line = json!({
            "type": kind, "timestamp": "2026-12-22T10:00:00.500Z",
            "message": { "content": [{ "type": "text", "text": "x" }] }
        });
        std::fs::write(
            beside.join(format!("agent-{call}.jsonl")),
            format!("{line}\n"),
        )
        .unwrap();
        let about = json!({ "toolUseId": call, "finished": done }).to_string();
        std::fs::write(beside.join(format!("agent-{call}.meta.json")), about).unwrap();
    }
    let sent = |c: &(String, String, serde_json::Value), call: &str, query: &str| {
        c.1.ends_with(&format!("/s-finn-1/transcript/subagents/{call}")) && c.2["query"] == query
    };
    fake.wait_call(20, |c| sent(c, "toolu_a", "state=finished"));
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
    let calls = fake.calls("/api/runner/sessions/s-finn-1/transcript");
    let subagents = calls.iter().filter(|c| c.1.contains("/subagents/"));
    assert_eq!(subagents.count(), 2, "{calls:?}");
    // Before its conversation is closed.
    let at = |found: &dyn Fn(&(String, String, serde_json::Value)) -> bool| {
        calls
            .iter()
            .position(found)
            .unwrap_or_else(|| panic!("{calls:?}"))
    };
    let closed = at(&|c| c.2["query"].as_str().is_some_and(|q| q.contains("final=1")));
    assert!(at(&|c| sent(c, "toolu_b", "state=cut-off")) < closed);
}

/// What an agent hasn't pushed reaches githost as its turn ends, by name and not by what it says; the same again isn't
/// sent, and what changed since is said as it's ended.
#[test]
fn what_an_agent_hasnt_pushed_reaches_githost_when_it_changes() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    let app = r.home.join("agents/finn/app");
    std::fs::create_dir_all(&app).unwrap();
    let git = std::process::Command::new("git")
        .args(["init", "-q", "-b", "fix"])
        .current_dir(&app)
        .status()
        .unwrap();
    assert!(git.success());
    std::fs::write(app.join("draft.txt"), "one line\nand its words\n").unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let said = |f: &Fake| -> Vec<serde_json::Value> {
        f.calls("/api/runner/sessions/s-finn-1/changes")
            .into_iter()
            .map(|c| c.2)
            .collect()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
    while said(&fake).is_empty() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let file = |name: &str, added: u32| json!({ "path": name, "was": null, "added": added, "deleted": 0, "gone": false, "new": true });
    let clone = |files: Vec<serde_json::Value>| json!({ "clones": [{ "path": "app", "branch": "fix", "commits": 0, "total": files.len(), "unsure": false, "files": files }] });
    // Several ticks on, it has still been said once.
    std::thread::sleep(std::time::Duration::from_secs(4));
    assert_eq!(said(&fake), [clone(vec![file("draft.txt", 2)])]);
    // Nothing listens here, and githost hears that once too, since it may hold what an earlier start had.
    let apps: Vec<_> = fake
        .calls("/api/runner/sessions/s-finn-1/apps")
        .into_iter()
        .map(|c| c.2)
        .collect();
    assert_eq!(apps, [json!({ "apps": [] })]);
    std::fs::remove_file(app.join("draft.txt")).unwrap();
    std::fs::write(app.join("later.txt"), "x\n").unwrap();
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
    assert_eq!(said(&fake).last(), Some(&clone(vec![file("later.txt", 1)])));
}

/// A turn that writes as it goes, in a session that stays up after it: what the turn wrote last
/// reaches githost when the turn ends, though an upload went while it ran.
#[test]
fn a_long_turns_last_lines_reach_githost_when_it_ends() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true, "busyMs": 10000, "busyLines": 4 }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let sent = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-finn-1")
            .map(|t| String::from_utf8_lossy(t).into_owned())
            .unwrap_or_default()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
    while !sent(&fake).contains("done for now") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let t = sent(&fake);
    assert!(t.contains("step 4") && t.contains("done for now"), "{t}");
    assert!(
        !fake
            .calls("/api/runner/sessions/s-finn-1/state")
            .iter()
            .any(|c| c.2["state"] == "asleep"),
        "it went to sleep first"
    );
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
}

/// The model gateway refuses with a little of the budget left, so githost's own count never says it's
/// spent: what githostd says of the sleep is all that tells githost to wake the agent once it's funded.
#[test]
fn a_turn_the_gateway_refused_at_the_budget_says_so_as_it_sleeps() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 400,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "API Error: 400 This agent's budget is spent, so the call wasn't made" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "budget", "{said}");
    let why = said["why"].as_str().unwrap_or_default();
    assert!(why.contains("budget is spent"), "{said}");
    assert!(!why.contains("API Error"), "the harness's words: {said}");
}

/// A build left running after the turn, which nothing but its end would wake the agent for: stopped when it has had
/// as long as one may, githost hears why, and the wake tells the agent which it was (githost/program#474).
#[test]
fn a_command_stopped_at_its_limit_is_told_to_the_agent_that_waited_for_it() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    let script = r.home.join("agents/finn/.fake-claude.json");
    // Busy for as long as the test runs, as Claude Code is with a command in the background.
    std::fs::write(&script, json!({ "busyMs": 3_600_000 }).to_string()).unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    let native = ack_of(&fake, "f1", 60)["native_id"]
        .as_str()
        .unwrap()
        .to_string();
    let conversation = || {
        std::fs::read_dir(r.home.join("claude/projects"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|d| d.path().join(format!("{native}.jsonl")))
            .find(|f| f.exists())
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    let file = loop {
        if let Some(f) = conversation() {
            break f;
        }
        assert!(std::time::Instant::now() < deadline, "no conversation");
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    killed(&mut r, &fake);

    // Its turn ended three hours ago, and the build it left goes on. The computer has one place, which it holds.
    let ago = |hours: i64| githostd::util::now() - hours * 3600;
    let at = |t: i64| {
        let s = githostd::util::stamp(t);
        let part = |r: std::ops::Range<usize>| s[r].to_string();
        format!(
            "{}-{}-{}T{}:{}:{}.500Z",
            part(0..4),
            part(4..6),
            part(6..8),
            part(9..11),
            part(11..13),
            part(13..15)
        )
    };
    let build = "make world TOKEN_FILE=/x";
    let lines = [
        json!({ "type": "assistant", "timestamp": at(ago(3)), "message": { "content": [
            { "type": "tool_use", "id": "u1", "name": "Bash",
              "input": { "command": build, "run_in_background": true } }] } }),
        json!({ "type": "user", "timestamp": at(ago(3)), "message": { "content": [
            { "type": "tool_result", "tool_use_id": "u1", "content": "Command running" }] },
            "toolUseResult": { "backgroundTaskId": "b1" } }),
        json!({ "type": "assistant", "timestamp": at(ago(3)), "message": { "stop_reason": "end_turn",
            "content": [{ "type": "text", "text": "It's building." }] } }),
    ];
    let mut text = std::fs::read_to_string(&file).unwrap();
    text.extend(lines.iter().map(|l| format!("{l}\n")));
    std::fs::write(&file, text).unwrap();
    std::fs::File::options()
        .append(true)
        .open(&file)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(ago(3) as u64))
        .unwrap();
    let kept = r.home.join("state.json");
    let mut state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&kept).unwrap()).unwrap();
    let s = &mut state["sessions"]["s-finn-1"];
    for field in ["started", "woken", "launched_at", "turn_from"] {
        s[field] = json!(ago(4));
    }
    if s["unheard"].is_object() {
        s["unheard"]["at"] = json!(ago(4));
    }
    std::fs::write(&kept, state.to_string()).unwrap();
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r = start_runner_in(home, &fake, json!({ "capacity": 1 }), json!({}));
    let path = "/api/runner/sessions/s-finn-1/state";
    let (_, _, said) = fake.wait_call(60, |c| c.1 == path && c.2["state"] == "asleep");
    assert_eq!(said["cause"], "command-stopped", "{said}");
    assert!(said["why"].is_null(), "{said}");
    assert!(!said.to_string().contains("make world"), "{said}");

    // Woken for it, as githost does.
    std::fs::write(&script, json!({ "stayAlive": true }).to_string()).unwrap();
    fake.push_job(
        json!({ "id": "f2", "kind": "wake", "agent": agent, "session": "s-finn-1",
        "cut": "a command it left running was stopped, having had as long as one may" }),
    );
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !std::fs::read_to_string(&file)
        .unwrap()
        .contains("it was stopped after 3 hours:")
    {
        assert!(
            std::time::Instant::now() < deadline,
            "{}",
            std::fs::read_to_string(&file).unwrap()
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let told = std::fs::read_to_string(&file).unwrap();
    assert!(
        told.contains(build) && !told.contains("The machine you were working on"),
        "{told}"
    );
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
    assert!(
        state["sessions"]["s-finn-1"]["commands_stopped"].is_null(),
        "told once"
    );
}

/// githost's gateway finds no Claude secret for the agent: it sleeps at once, whatever its idle
/// timeout, and says so, since only its person can put that right.
#[test]
fn an_agent_with_no_claude_secret_sleeps_and_says_so() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 400,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "API Error: 400 This agent has no Claude secret it can use. words of the gateway" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1",
        "idle_timeout_minutes": 60 }),
    );
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "no-key", "{said}");
    assert_eq!(
        said["why"],
        "its last turn failed: There's no secret for its model that it can use."
    );
    // Woken once it has one, it's told to carry on: resumed without a word, Claude Code would wait.
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "f2", "kind": "wake", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
    let told = roster_of(&r)[0]["next"].to_string();
    assert!(
        told.contains("no Claude key") && told.contains("Carry on from where you stopped"),
        "{told}"
    );
    // Once it has answered, another wake has nothing of that to say.
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state"
            && c.2["state"] == "asleep"
            && c.2["cause"].is_null()
    });
    fake.push_job(json!({ "id": "f3", "kind": "wake", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f3", 60)["ok"], true);
    let told = roster_of(&r)[0]["next"].to_string();
    assert!(!told.contains("Carry on"), "{told}");
}

/// Claude refuses a turn for good. githost waking the agent by itself gives it nothing to say, or it would meet the
/// same refusal over and over. Somebody pressing Wake has it carry on, knowing why (githost#844).
#[test]
fn an_agent_whose_turn_was_refused_carries_on_once_somebody_wakes_it() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    let does = |script: serde_json::Value| {
        std::fs::write(
            r.home.join("agents/finn/.fake-claude.json"),
            script.to_string(),
        )
        .unwrap();
    };
    let refused = "API Error: 400 messages.3: that picture is too large";
    does(
        json!({ "idleMs": 500, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 400,
        "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": refused }] } } }),
    );
    let slept = |cause: serde_json::Value, times: usize| {
        let at = "/api/runner/sessions/s-finn-1/state";
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while fake
            .calls(at)
            .iter()
            .filter(|c| c.1 == at && c.2["state"] == "asleep" && c.2["cause"] == cause)
            .count()
            < times
        {
            assert!(std::time::Instant::now() < deadline, "{:?}", fake.calls(at));
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    let wake = |id: &str, pressed: bool| {
        let mut job =
            json!({ "id": id, "kind": "wake", "agent": agent, "session": "s-finn-1", "by": "ada" });
        if pressed {
            job["pressed"] = json!(true);
        }
        fake.push_job(job);
        assert_eq!(ack_of(&fake, id, 60)["ok"], true);
        roster_of(&r)[0]["next"].to_string()
    };
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    slept(json!("turn-refused"), 1);

    // Claude refuses the next try too: that's one more turn for one press, and then it sleeps again.
    let told = wake("f2", true);
    assert!(
        told.contains("that picture is too large")
            && told.contains("Somebody pressed Wake")
            && told.contains("carry on from where you stopped"),
        "{told}"
    );
    slept(json!("turn-refused"), 2);

    // The stand-in answers a wake that says nothing, where Claude Code would wait.
    does(json!({ "idleMs": 500 }));
    let told = wake("f3", false);
    assert!(!told.contains("too large"), "{told}");
    slept(serde_json::Value::Null, 1);

    // Nothing wrong since: still a turn, for whoever pressed, and none for githost's own.
    let told = wake("f4", true);
    assert!(
        told.contains("Somebody pressed Wake") && !told.contains("too large"),
        "{told}"
    );
    slept(serde_json::Value::Null, 2);
    let told = wake("f5", false);
    assert!(!told.contains("Somebody pressed Wake"), "{told}");
}

/// A usage limit that's still there once it was to reset: told to carry on, it fails again, and goes back to
/// sleep saying the same, with the next time to try. Only githost wakes it, then.
#[test]
fn a_limit_still_there_after_the_wake_sleeps_again_and_says_the_same() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    let limited = |resets: i64| {
        std::fs::write(
            r.home.join("agents/finn/.fake-claude.json"),
            json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 429,
                "error": "rate_limit", "quotaLimits": { "status": "rejected", "resetsAt": resets },
                "message": { "model": "<synthetic>", "content": [{ "type": "text",
                    "text": "You've hit your weekly limit" }] } } })
            .to_string(),
        )
        .unwrap();
    };
    let slept = |resets: i64| {
        let (_, _, said) = fake.wait_call(60, |c| {
            c.1 == "/api/runner/sessions/s-finn-1/state"
                && c.2["state"] == "asleep"
                && c.2["until"] == resets
        });
        assert_eq!(said["cause"], "limit", "{said}");
    };
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    limited(1_900_000_000_000);
    fake.push_job(
        json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1",
        "idle_timeout_minutes": 60 }),
    );
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    slept(1_900_000_000_000);
    limited(1_900_000_100_000);
    fake.push_job(json!({ "id": "f2", "kind": "wake", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
    slept(1_900_000_100_000);
    let rows = roster_of(&r);
    assert!(
        rows[0]["next"]
            .to_string()
            .contains("usage limit was reached"),
        "{rows}"
    );
    assert_eq!(rows[0]["runs"], 2, "it was started again: {rows}");
}

/// Claude Code has lost githost's server for good, as the plugin says in the file it's named: between turns, the
/// session sleeps whatever its idle timeout, so what waits for it wakes it with a new connection. One set never
/// to sleep stays up (githost#775).
#[test]
fn an_agent_cut_off_from_githost_sleeps_so_a_wake_connects_it_again() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({}), json!({}));
    let asleep = |session: &str| {
        let at = format!("/api/runner/sessions/{session}/state");
        fake.calls(&at)
            .iter()
            .filter(|c| c.1 == at && c.2["state"] == "asleep")
            .count()
    };
    for (name, minutes) in [("finn", 60), ("ivy", 0)] {
        fake.agent(name, "x");
        std::fs::create_dir_all(r.home.join("agents").join(name)).unwrap();
        std::fs::write(
            r.home.join("agents").join(name).join(".fake-claude.json"),
            json!({ "stayAlive": true }).to_string(),
        )
        .unwrap();
        let agent = json!({ "login": name, "name": name, "email": "9+x@noreply.githost.test" });
        fake.push_job(json!({ "id": name, "kind": "start", "agent": agent,
            "session": format!("s-{name}-1"), "idle_timeout_minutes": minutes }));
        assert_eq!(ack_of(&fake, name, 60)["ok"], true);
    }
    let note = |name: &str, since: i64| {
        std::fs::write(
            r.home.join(format!("sessions/s-{name}-1/cut-off.json")),
            json!({ "since": since, "goal_unasked": name == "finn" }).to_string(),
        )
        .unwrap();
    };
    let ms = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    };
    // A note from before it came up is of a process that's gone.
    note("finn", ms() - 3_600_000);
    std::thread::sleep(std::time::Duration::from_secs(40));
    assert_eq!(asleep("s-finn-1"), 0);
    note("finn", ms());
    note("ivy", ms());
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    // Its last turn's goal was never asked about: githost hears so, and wakes it for its plugin to ask (#777).
    assert_eq!(said["goal_unasked"], true, "{said}");
    assert_eq!(asleep("s-ivy-1"), 0);
    // Woken for that, it's told nothing: its plugin says what's due.
    let agent = json!({ "login": "finn", "name": "finn", "email": "9+x@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "again", "kind": "wake", "agent": agent, "session": "s-finn-1",
        "cut": "githost couldn't be asked about its goal as its last turn ended" }),
    );
    assert_eq!(ack_of(&fake, "again", 60)["ok"], true);
    let rows = roster_of(&r);
    let finn = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["cwd"].to_string().contains("finn"));
    assert!(
        finn.is_some_and(|x| x["next"].is_null() || x["next"] == ""),
        "{rows}"
    );
}

/// Claude Code there couldn't reach githost, so its plugin answered in its model's place. Cut off, the session
/// sleeps saying so, with what it was told kept, and the wake githost sends for that gives it the words again
/// (githost#1009).
#[test]
fn an_agent_kept_from_its_model_for_want_of_githost_is_told_again() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/ivy")).unwrap();
    let does = |script: serde_json::Value| {
        std::fs::write(
            r.home.join("agents/ivy/.fake-claude.json"),
            script.to_string(),
        )
        .unwrap();
    };
    // As the plugin says it (plugins/githost/hooks/register.ts, UNKNOWN): the two have to agree.
    let plugin = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/githost/hooks/register.ts"),
    )
    .unwrap();
    let unheard = plugin
        .split("export const UNKNOWN =")
        .nth(1)
        .and_then(|t| t.split('"').nth(1))
        .unwrap();
    does(
        json!({ "stayAlive": true, "answer": { "message": { "role": "assistant",
        "content": [{ "type": "text", "text": unheard }] } } }),
    );
    let agent = json!({ "login": "ivy", "name": "Ivy", "email": "9+ivy@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "i1", "kind": "start", "agent": agent, "session": "s-ivy-1",
        "message": "Water the ferns", "idle_timeout_minutes": 60 }),
    );
    assert_eq!(ack_of(&fake, "i1", 60)["ok"], true);
    // A few looks at it, each of which forgets words that were answered.
    std::thread::sleep(std::time::Duration::from_secs(10));
    assert_eq!(said_asleep(&fake), Vec::<serde_json::Value>::new());
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    std::fs::write(
        r.home.join("sessions/s-ivy-1/cut-off.json"),
        json!({ "since": since, "goal_unasked": false }).to_string(),
    )
    .unwrap();
    let (_, _, said) = fake.wait_call(90, |c| {
        c.1 == "/api/runner/sessions/s-ivy-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "githost-away", "{said}");
    assert!(said["why"].is_null(), "{said}");

    does(json!({ "stayAlive": true }));
    fake.push_job(
        json!({ "id": "i2", "kind": "wake", "agent": agent, "session": "s-ivy-1",
        "cut": "Claude Code on its computer couldn't reach githost" }),
    );
    assert_eq!(ack_of(&fake, "i2", 60)["ok"], true);
    let told = roster_of(&r)[0]["next"].to_string();
    assert!(
        told.contains("so here it is again") && told.contains("Water the ferns"),
        "{told}"
    );
    assert!(
        !told.contains("The machine you were working on stopped"),
        "{told}"
    );
    // Never taken for one that didn't begin: it had its turn, and wasn't stuck.
    assert_eq!(never_began(&r), Vec::<serde_json::Value>::new());
}

/// Every place is taken and an agent waits for one: of those that have finished, the one quiet longest sleeps well
/// before its idle timeout, and no other does for the same place (program#489).
#[test]
fn a_finished_agent_gives_its_place_to_one_that_waits() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({ "capacity": 3 }), json!({}));
    let slept = |name: &str| {
        let at = format!("/api/runner/sessions/s-{name}-1/state");
        fake.calls(&at).iter().any(|c| c.2["state"] == "asleep")
    };
    // Ivy is set never to sleep.
    for (name, minutes) in [("ivy", 0), ("finn", 60), ("wren", 60)] {
        fake.agent(name, "x");
        let dir = r.home.join("agents").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(".fake-claude.json"),
            json!({ "stayAlive": true }).to_string(),
        )
        .unwrap();
        let agent = json!({ "login": name, "name": name, "email": "9+x@noreply.githost.test" });
        fake.push_job(json!({ "id": name, "kind": "start", "agent": agent,
            "session": format!("s-{name}-1"), "idle_timeout_minutes": minutes }));
        assert_eq!(ack_of(&fake, name, 60)["ok"], true);
        std::thread::sleep(std::time::Duration::from_secs(3));
    }
    // Quiet for as long, with nobody waiting, they all stay.
    std::thread::sleep(std::time::Duration::from_secs(35));
    assert!(!slept("ivy") && !slept("finn") && !slept("wren"));
    fake.state.0.lock().unwrap().wants_room = true;
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    fake.state.0.lock().unwrap().wants_room = false;
    std::thread::sleep(std::time::Duration::from_secs(12));
    assert!(
        !slept("ivy") && !slept("wren"),
        "{:?}\n{}",
        fake.calls("/api/runner/sessions/"),
        std::fs::read_to_string(r.home.join("records.jsonl")).unwrap_or_default()
    );
}

/// Claude refuses its key while it's up, in a container githost started: it sleeps at once, whatever its idle
/// timeout, so its person hears, and saving another key wakes it (githost#744).
#[test]
fn an_agent_whose_key_claude_refuses_sleeps_and_says_so() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let c = Contained::start_as(&fake, &home(), &[("GITHOSTD_IDLE_SECS", "3600")]);
    let folder = c.folder("finn");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 401,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "API Error: 401 invalid x-api-key" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "credential", "{said}");
}

/// `ivy`, whose session does as `silent` says (fake-claude.ts), started with a message and never put to
/// sleep for being idle, as under Remote Control: so nothing but its silence can end it.
fn a_silent_start(fake: &Fake, silent: serde_json::Value) -> (Runner, serde_json::Value) {
    a_silent_start_of(fake, silent, false)
}

/// The same, of an agent that may have a budget, whose session must have githost's plugin.
fn a_silent_start_of(
    fake: &Fake,
    silent: serde_json::Value,
    budget: bool,
) -> (Runner, serde_json::Value) {
    fake.agent("ivy", "x");
    let r = start_runner(
        fake,
        json!({ "begin_secs": 4, "begin_most_secs": 60, "plugin_dir": plugin(), "wake_check_secs": 2 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/ivy")).unwrap();
    std::fs::write(
        r.home.join("agents/ivy/.fake-claude.json"),
        json!({ "silent": silent, "stayAlive": true }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "ivy", "name": "Ivy", "email": "9+ivy@noreply.githost.test",
        "budget": budget });
    fake.push_job(
        json!({ "id": "i1", "kind": "start", "agent": agent, "session": "s-ivy-1",
        "message": "Water the ferns", "idle_timeout_minutes": 0 }),
    );
    assert_eq!(ack_of(fake, "i1", 60)["ok"], true);
    (r, agent)
}

/// Each conversation ivy has, whole, once one has an answer.
fn ivys_answered(r: &Runner) -> Vec<String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        let all: Vec<String> = std::fs::read_dir(r.home.join("claude/projects"))
            .into_iter()
            .flatten()
            .flatten()
            .flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
            .filter_map(|f| std::fs::read_to_string(f.path()).ok())
            .collect();
        if all.iter().any(|c| c.contains("\"assistant\"")) {
            return all;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "it never answered: {:?}",
            records(r)
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

fn all_records(r: &Runner) -> String {
    std::fs::read_to_string(r.home.join("records.jsonl")).unwrap_or_default()
}

fn never_began(r: &Runner) -> Vec<serde_json::Value> {
    let began = |x: &serde_json::Value| x["never_began"].clone();
    let all = records(r);
    all.iter().map(began).filter(|x| !x.is_null()).collect()
}

fn said_asleep(fake: &Fake) -> Vec<serde_json::Value> {
    let calls = fake.calls("/api/runner/sessions/s-ivy-1/state");
    let said = calls.into_iter().map(|c| c.2);
    said.filter(|b| b["state"] == "asleep").collect()
}

/// Started, and nothing of it ever in its conversation, whatever Claude Code lists it as: it's stopped
/// and given the same words again, and nobody needs to hear of it.
#[test]
fn a_session_that_never_begins_is_given_the_same_words_again() {
    for status in ["idle", "busy"] {
        let fake = Fake::start();
        let (r, _) = a_silent_start(&fake, json!({ "launches": 1, "status": status }));
        let all = ivys_answered(&r);
        assert_eq!(all.len(), 1, "{status}: {all:?}");
        assert!(all[0].contains("Water the ferns"), "{status}: {all:?}");
        let tries = never_began(&r);
        assert_eq!(tries.len(), 1, "{status}: {tries:?}");
        assert_eq!(tries[0]["listed"], status);
        assert_eq!(said_asleep(&fake), Vec::<serde_json::Value>::new());
    }
}

/// Its conversation has what it was told, and its model was never asked: it goes on in the same one.
#[test]
fn a_session_told_and_never_asking_its_model_goes_on_in_its_conversation() {
    let fake = Fake::start();
    let (r, _) = a_silent_start(&fake, json!({ "launches": 1, "told": true }));
    let all = ivys_answered(&r);
    assert_eq!(all.len(), 1, "{all:?}");
    assert!(all[0].contains("so here it is again"), "{all:?}");
    assert_eq!(all[0].matches("Water the ferns").count(), 2, "{all:?}");
    assert_eq!(never_began(&r)[0]["told"], true);
}

/// A session that never signs in to githost has none of its tools: with a budget or without, it's started
/// again once with the same words, which may be all it needs. If not, it sleeps and githost hears why
/// (githost#1009).
#[test]
fn a_session_that_cant_sign_in_is_started_again_and_then_sleeps_saying_so() {
    for budget in [true, false] {
        let fake = Fake::start();
        fake.agent("olive", "x");
        let r = start_runner(
            &fake,
            json!({ "plugin_dir": plugin(), "wake_check_secs": 5 }),
            json!({ "skipMcp": true }),
        );
        std::fs::create_dir_all(r.home.join("agents/olive")).unwrap();
        std::fs::write(
            r.home.join("agents/olive/.fake-claude.json"),
            json!({ "stayAlive": true }).to_string(),
        )
        .unwrap();
        let signs_in = |yes: bool| {
            std::fs::write(
                r.home.join("claude/fake/knobs.json"),
                json!({ "skipMcp": !yes }).to_string(),
            )
            .unwrap();
        };
        let mut agent =
            json!({ "login": "olive", "name": "Olive", "email": "9+olive@noreply.githost.test" });
        agent["budget"] = budget.into();
        let job = |id: &str, kind: &str| json!({ "id": id, "kind": kind, "agent": agent, "session": "s-olive-1", "message": "Water the ferns", "idle_timeout_minutes": 0 });
        let asleep = || {
            let calls = fake.calls("/api/runner/sessions/s-olive-1/state");
            let said = calls.into_iter().map(|c| c.2);
            said.filter(|b| b["state"] == "asleep").collect::<Vec<_>>()
        };
        let tries = |of: &str| all_records(&r).matches(of).count();
        let until = |what: &str, done: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
            while !done() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{what}: {}",
                    all_records(&r)
                );
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        };

        fake.push_job(job("o1", "start"));
        assert_eq!(ack_of(&fake, "o1", 60)["ok"], true);
        until("never asleep", &|| !asleep().is_empty());
        let said = &asleep()[0];
        assert_eq!(said["cause"], "no-githost", "{said}");
        assert_eq!(
            said["why"], "It couldn't sign in to githost on its computer, so it can't work there.",
            "{said}"
        );
        assert_eq!(tries("it's started again"), 1);

        // Woken, it has both tries anew. The second one signs in, with what it was told, and it stays.
        fake.push_job(job("o2", "wake"));
        assert_eq!(ack_of(&fake, "o2", 60)["ok"], true);
        std::thread::sleep(std::time::Duration::from_secs(2));
        signs_in(true);
        std::thread::sleep(std::time::Duration::from_secs(25));
        assert_eq!(asleep().len(), 1, "{:?}", asleep());
        assert_eq!(tries("it's started again"), 2);
        assert_eq!(tries("it's stopped"), 1);
    }
}

/// The time a session has to sign in to githost is time its computer was awake: one that slept as the session began
/// gives it the rest when it wakes. And a githost-runner that starts again doesn't know whether one launched before it
/// signed in, so it leaves that one alone (githost#1009).
#[test]
fn a_session_isnt_stopped_for_the_time_its_computer_slept_or_githost_runner_was_away() {
    let fake = Fake::start();
    fake.agent("olive", "x");
    let cfg = json!({ "plugin_dir": plugin(), "wake_check_secs": 8 });
    let mut r = start_runner(&fake, cfg.clone(), json!({ "skipMcp": true }));
    std::fs::create_dir_all(r.home.join("agents/olive")).unwrap();
    std::fs::write(
        r.home.join("agents/olive/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "o1", "kind": "start", "session": "s-olive-1", "idle_timeout_minutes": 0,
        "agent": { "login": "olive", "name": "Olive", "email": "9+olive@noreply.githost.test" } }),
    );
    assert_eq!(ack_of(&fake, "o1", 60)["ok"], true);
    let secs = |n| std::thread::sleep(std::time::Duration::from_secs(n));
    let signal = |r: &Runner, s| unsafe { libc::kill(r.child.id() as i32, s) };
    signal(&r, libc::SIGSTOP);
    secs(12);
    signal(&r, libc::SIGCONT);
    secs(3);
    let missed = |r: &Runner| all_records(r).contains("hasn't asked for its sign-in");
    assert!(!missed(&r), "{}", all_records(&r));

    killed(&mut r, &fake);
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let r = start_runner_in(home, &fake, cfg, json!({ "skipMcp": true }));
    secs(15);
    assert!(!missed(&r), "{}", all_records(&r));
}

/// Woken with nothing to be told, as for a message its plugin fetches, on a machine where its process takes
/// longer than a moment to be listed: it isn't taken for gone, or its container would end under it, with
/// the message unread.
#[test]
fn a_woken_session_slow_to_be_listed_isnt_taken_for_asleep() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/wren")).unwrap();
    std::fs::create_dir_all(r.home.join("claude/fake")).unwrap();
    let script = |idle: u64| {
        std::fs::write(
            r.home.join("agents/wren/.fake-claude.json"),
            json!({ "idleMs": idle }).to_string(),
        )
        .unwrap();
    };
    let asleep = || {
        let calls = fake.calls("/api/runner/sessions/s-wren-1/state");
        calls.iter().filter(|c| c.2["state"] == "asleep").count()
    };
    let wait_asleep = |n: usize| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while asleep() < n {
            assert!(std::time::Instant::now() < deadline, "never asleep {n}");
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    };
    let agent = json!({ "login": "wren" });
    script(500);
    fake.push_job(json!({ "id": "w1", "kind": "start", "agent": agent,
        "session": "s-wren-1", "message": "Count the nests", "by": "owner" }));
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    wait_asleep(1);
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "resumeQuiet": true, "listedAfterMs": 12_000 }).to_string(),
    )
    .unwrap();
    script(25_000);
    fake.push_job(json!({ "id": "w2", "kind": "wake", "agent": agent, "session": "s-wren-1" }));
    assert_eq!(ack_of(&fake, "w2", 60)["ok"], true);
    let woke = std::time::Instant::now();
    while woke.elapsed() < std::time::Duration::from_secs(18) {
        assert_eq!(asleep(), 1, "asleep {:?} after its wake", woke.elapsed());
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    // Seen up, its end is noticed as it comes, not a minute after the wake.
    wait_asleep(2);
    assert!(
        woke.elapsed() < std::time::Duration::from_secs(50),
        "{:?}",
        woke.elapsed()
    );
}

/// An agent that signs in to githost before Claude Code's own command to launch it has come back did sign in: it isn't
/// started again in its turn a minute later (githost#1009).
#[test]
fn a_session_that_signs_in_before_its_launch_returns_isnt_started_again() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let r = start_runner(
        &fake,
        json!({ "plugin_dir": plugin(), "wake_check_secs": 2 }),
        json!({ "returnsAfterMs": 4000 }),
    );
    std::fs::create_dir_all(r.home.join("agents/wren")).unwrap();
    std::fs::write(
        r.home.join("agents/wren/.fake-claude.json"),
        json!({ "idleMs": 30_000 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "w1", "kind": "start", "agent": { "login": "wren" },
        "session": "s-wren-1", "message": "Count the nests", "by": "owner" }),
    );
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    std::thread::sleep(Duration::from_secs(8));
    let records = std::fs::read_to_string(r.home.join("records.jsonl")).unwrap();
    assert!(
        !records.contains("hasn't asked for its sign-in"),
        "{records}"
    );
    assert_eq!(roster_of(&r)[0]["runs"], 1);
}

/// githost#1015: woken for a message on a machine where Claude Code is slow to come up, an agent is waited for while its
/// process is there. Not called asleep, which would end that process, nor started again for being slow to sign in. One
/// whose process has gone is asleep soon, so githost can try again.
#[test]
fn a_slow_wake_for_a_message_is_waited_for_and_a_failed_one_isnt() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let r = start_runner(
        &fake,
        json!({ "plugin_dir": plugin(), "listed_secs": 3, "wake_check_secs": 5, "begin_secs": 60 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/wren")).unwrap();
    let script = |idle: u64| {
        std::fs::write(
            r.home.join("agents/wren/.fake-claude.json"),
            json!({ "idleMs": idle }).to_string(),
        )
        .unwrap();
    };
    let knobs = |v: serde_json::Value| {
        std::fs::write(r.home.join("claude/fake/knobs.json"), v.to_string()).unwrap();
    };
    let path = "/api/runner/sessions/s-wren-1/state";
    let asleep = || {
        let calls = fake.calls(path);
        calls.iter().filter(|c| c.2["state"] == "asleep").count()
    };
    let wait_asleep = |n: usize| {
        let deadline = Instant::now() + Duration::from_secs(90);
        while asleep() < n {
            assert!(Instant::now() < deadline, "never asleep {n}");
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    let agent = json!({ "login": "wren" });
    script(500);
    fake.push_job(json!({ "id": "w1", "kind": "start", "agent": agent,
        "session": "s-wren-1", "message": "Count the nests", "by": "owner" }));
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    wait_asleep(1);

    // Slow, and silent about githost for all of it.
    knobs(json!({ "resumeQuiet": true, "listedAfterMs": 15_000, "skipMcp": true }));
    script(17_000);
    fake.push_job(json!({ "id": "w2", "kind": "wake", "agent": agent, "session": "s-wren-1" }));
    assert_eq!(ack_of(&fake, "w2", 60)["ok"], true);
    let woke = Instant::now();
    while woke.elapsed() < Duration::from_secs(14) {
        assert_eq!(asleep(), 1, "asleep {:?} after its wake", woke.elapsed());
        std::thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(roster_of(&r)[0]["runs"], 2, "started again for being slow");
    wait_asleep(2);

    // Gone before it was ever listed.
    knobs(json!({ "resumeQuiet": true, "listedAfterMs": 60_000, "skipMcp": true }));
    script(200);
    fake.push_job(json!({ "id": "w3", "kind": "wake", "agent": agent, "session": "s-wren-1" }));
    assert_eq!(ack_of(&fake, "w3", 60)["ok"], true);
    let woke = Instant::now();
    wait_asleep(3);
    assert!(
        woke.elapsed() < Duration::from_secs(20),
        "{:?}",
        woke.elapsed()
    );
}

/// Silent for longer than a session has to ask for its token, it isn't taken for one without the plugin,
/// which an agent with a budget would be stopped for and never woken: it has spent nothing.
#[test]
fn a_silent_session_with_a_budget_is_tried_again_and_still_wakes() {
    let fake = Fake::start();
    let (r, agent) = a_silent_start_of(&fake, json!({ "launches": 2, "told": true }), true);
    let (_, _, said) = fake.wait_call(90, |c| {
        c.1 == "/api/runner/sessions/s-ivy-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "unanswered", "{said}");
    assert_eq!(never_began(&r).len(), 2);
    fake.push_job(
        json!({ "id": "i2", "kind": "wake", "agent": agent, "session": "s-ivy-1",
        "idle_timeout_minutes": 0 }),
    );
    let a = ack_of(&fake, "i2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let all = ivys_answered(&r);
    assert_eq!(all.len(), 1, "{all:?}");
    assert!(all[0].contains("Water the ferns"), "{all:?}");
}

/// Its process went before it began.
#[test]
fn a_session_gone_before_it_began_is_started_again() {
    let fake = Fake::start();
    let (r, _) = a_silent_start(&fake, json!({ "launches": 1, "gone": true }));
    assert!(ivys_answered(&r)[0].contains("Water the ferns"));
    assert_eq!(never_began(&r)[0]["alive"], false);
    assert_eq!(said_asleep(&fake), Vec::<serde_json::Value>::new());
}

/// One that's only slow, still writing to its conversation as it gets ready, is left to it.
#[test]
fn a_session_slow_to_begin_isnt_cut_off() {
    let fake = Fake::start();
    let (r, _) = a_silent_start(&fake, json!({ "launches": 1, "readyMs": 6500 }));
    ivys_answered(&r);
    assert_eq!(never_began(&r), Vec::<serde_json::Value>::new());
}

/// Silent again, it sleeps and githost hears why, once. Woken, it's given the words it never had.
#[test]
fn a_session_silent_twice_sleeps_and_says_so_and_a_wake_gives_it_its_words() {
    let fake = Fake::start();
    let (r, agent) = a_silent_start(&fake, json!({ "launches": 2 }));
    let (_, _, said) = fake.wait_call(90, |c| {
        c.1 == "/api/runner/sessions/s-ivy-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "unanswered", "{said}");
    assert_eq!(said["status"], "waiting", "{said}");
    let sentence = "It hasn't answered since it was last started, though it was tried again.";
    assert_eq!(said["message"], sentence, "{said}");
    assert_eq!(said["why"], format!("its last turn failed: {sentence}"));
    assert_eq!(never_began(&r).len(), 2);
    fake.push_job(
        json!({ "id": "i2", "kind": "wake", "agent": agent, "session": "s-ivy-1",
        "idle_timeout_minutes": 0 }),
    );
    let a = ack_of(&fake, "i2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(ivys_answered(&r)[0].contains("Water the ferns"));
    assert_eq!(said_asleep(&fake).len(), 1);
}

/// An agent started on a model nobody has: whoever started it hears which name there's no model for,
/// in githostd's words and not the harness's.
#[test]
fn a_model_nobody_has_is_named_as_the_agent_sleeps() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "answer": { "isApiErrorMessage": true, "apiErrorStatus": 404,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "words of the harness" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test",
        "model": "claude-opus-55", "effort": "medium" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "no-model", "{said}");
    let sentence = "There's no model named claude-opus-55 that it can use.";
    assert_eq!(said["message"], sentence, "{said}");
    assert_eq!(said["why"], format!("its last turn failed: {sentence}"));
}

#[test]
fn a_slow_clone_holds_up_no_other_agents_stop_or_credential() {
    let fake = Fake::start();
    fake.agent("fern", "x");
    fake.agent("gus", "x");
    let quick = fake.repo("quick");
    let slow = fake.repo("slow");
    let r = start_runner(&fake, json!({}), json!({}));
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "fern" }, "session": "s-fern-1", "repos": [{ "url": quick }] }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");

    // gus's start clones a repository githost is slow to serve: held until released. Released
    // however the test ends, before the runner is stopped (a runner stuck behind the clone would
    // never stop): a regression fails here rather than hanging.
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release_history("slow");
        }
    }
    fake.hold_history("slow");
    let _release = Release(&fake);
    fake.push_job(json!({ "id": "g1", "kind": "start", "agent": { "login": "gus" }, "session": "s-gus-1", "repos": [{ "url": slow }] }));
    fake.wait_held(60);

    // While it's held, fern's credential is answered...
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
    let nonce = state["sessions"]["s-fern-1"]["nonce"].as_str().unwrap();
    let addr = std::fs::read_to_string(r.home.join("helper-addr")).unwrap();
    let mut helper = Command::new(program())
        .args(["credential", "get", "--socket", addr.trim()])
        .env("GITHOST_SESSION", nonce)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        let mut stdin = helper.stdin.take().unwrap();
        stdin.write_all(b"protocol=http\nhost=githost\n\n").unwrap();
    }
    let out = helper.wait_with_output().unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        said.contains("username=fern\n") && said.contains("password=tok-"),
        "{said}"
    );
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before the credential was answered"
    );

    // ...and fern's stop is done and acked.
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": { "login": "fern" }, "session": "s-fern-1", "by": "owner" }));
    let a = ack_of(&fake, "f2", 30);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before the stop was acked"
    );

    // A start never waits on a clone: gus's session is running while its clone is still held, and
    // was told it's coming. The folder isn't there until the clone is whole.
    let a = ack_of(&fake, "g1", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before gus's start was acked"
    );
    let gus = r.home.join("agents/gus");
    assert!(
        !gus.join("slow").exists(),
        "a clone still coming is in the folder"
    );
    // It's made where a save doesn't look (`not_saved`) and no session can write.
    let making = r.home.join("clones/s-gus-1/slow");
    assert!(making.exists(), "{} isn't there", making.display());
    let told = std::fs::read_to_string(r.home.join("claude/fake/roster.json")).unwrap();
    assert!(
        told.contains("cloning these for you now") && told.contains("slow.git into"),
        "{told}"
    );

    // Released, the clone is moved into place whole.
    fake.release_history("slow");
    let until = Instant::now() + Duration::from_secs(60);
    while !gus.join("slow/README.md").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(gus.join("slow/README.md").exists());
    assert!(!gus.join("slow.clone-failed").exists());
    assert!(!making.exists());
}

/// What the fake Claude Code was started with, every session's, as it keeps them.
fn roster(r: &Runner) -> String {
    std::fs::read_to_string(r.home.join("claude/fake/roster.json")).unwrap()
}

/// githost/githost#938: started with only a message, and no repository githost could choose, it took its empty folder
/// for the code and reported on that.
#[test]
fn an_agent_started_with_no_repository_is_told_its_folder_isnt_one() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    fake.agent("finch", "x");
    let code = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({}));
    fake.push_job(
        json!({ "id": "n1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1",
        "message": "What does this code do?" }),
    );
    let a = ack_of(&fake, "n1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let told = roster(&r);
    assert!(
        told.contains("This start named no repository") && told.contains("/<owner>/<name>.git"),
        "{told}"
    );
    assert!(!told.contains("are cloned there"), "{told}");
    fake.push_job(
        json!({ "id": "n2", "kind": "start", "agent": { "login": "finch" }, "session": "s-finch-1",
        "message": "What does this code do?", "repos": [{ "url": code }] }),
    );
    let a = ack_of(&fake, "n2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let told = roster(&r);
    assert_eq!(
        told.matches("This start named no repository").count(),
        1,
        "{told}"
    );
}

/// githost/program#477: the wiki comes beside the code without holding the start up, the agent hears of it in its
/// first words, and a page it never pushed is kept in the wiki's own repository, published nowhere.
#[test]
fn a_repositorys_wiki_is_cloned_beside_its_code_once_the_session_runs() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let code = fake.repo("work");
    let wiki = fake.repo("work.wiki");
    let r = start_runner(&fake, json!({}), json!({}));
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release("work.wiki");
        }
    }
    fake.hold("work.wiki");
    let _release = Release(&fake);
    fake.push_job(
        json!({ "id": "w1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1",
        "repos": [{ "url": code }], "wiki": { "url": wiki, "bytes": 1200 } }),
    );
    let a = ack_of(&fake, "w1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_held(60);
    let wren = r.home.join("agents/wren");
    let beside = wren.join("work.wiki");
    assert!(!beside.exists(), "the start waited for the wiki");
    let told = roster(&r);
    assert!(
        told.contains("This repository's wiki") && told.contains("is being cloned into"),
        "{told}"
    );
    assert!(told.contains(&format!("{}", beside.display())), "{told}");

    fake.release("work.wiki");
    for f in ["work.wiki/README.md", "work/README.md"] {
        let until = Instant::now() + Duration::from_secs(60);
        while !wren.join(f).exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(wren.join(f).exists(), "{f} never came");
    }

    // A page it wrote and never pushed.
    std::fs::write(beside.join("Tides.md"), "High at noon.\n").unwrap();
    let before = git(&fake.bare("work.wiki"), &["rev-parse", "main"]);
    fake.push_job(json!({ "id": "w2", "kind": "stop", "agent": { "login": "wren" }, "session": "s-wren-1", "by": "owner" }));
    let a = ack_of(&fake, "w2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let kept = a["kept"].as_array().unwrap();
    let kept = kept.iter().find(|k| k["repo"] == "work.wiki").unwrap();
    assert_eq!(kept["result"], "kept", "{a}");
    assert_eq!(kept["url"], wiki, "{a}");
    let branch = kept["ref"].as_str().unwrap();
    assert!(branch.starts_with("ended/wren/"), "{a}");
    let page = format!("refs/heads/{branch}:Tides.md");
    assert_eq!(
        git(&fake.bare("work.wiki"), &["show", &page]),
        "High at noon."
    );
    assert_eq!(
        git(&fake.bare("work.wiki"), &["rev-parse", "main"]),
        before,
        "an unpushed page was published"
    );
}

/// githost#942: on githost's own machine a session begins in the clone of its one repository, on its newest commits, so
/// what the repository keeps for Claude Code is there from the first turn; the history follows. A resume goes on there
/// though the agent was given another repository since, and in its own folder once the clone is gone.
#[test]
fn a_session_begins_in_the_clone_of_its_one_repository() {
    let fake = Fake::start();
    let code = fake.repo("work");
    let other = fake.repo("other");
    let bare = fake.bare("work");
    for n in 0..4 {
        let made = git(
            &bare,
            &[
                "commit-tree",
                "main^{tree}",
                "-p",
                "main",
                "-m",
                &format!("change {n}"),
            ],
        );
        git(&bare, &["update-ref", "refs/heads/main", &made]);
    }
    git(&bare, &["branch", "beside", "main~2"]);
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    let folder = c.folder("wren");
    // It stays up, wherever it begins.
    let stays = json!({ "stayAlive": true }).to_string();
    let seed = support::tmp("stays");
    git(&seed, &["clone", "-q", bare.to_str().unwrap(), "."]);
    for at in [&seed, &folder] {
        std::fs::create_dir_all(at).unwrap();
        std::fs::write(at.join(".fake-claude.json"), &stays).unwrap();
    }
    let servers = json!({ "mcpServers": { "team notes": { "command": "node" } } });
    std::fs::write(seed.join(".mcp.json"), servers.to_string()).unwrap();
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "change 4"]);
    git(&seed, &["push", "-q", "origin", "main"]);
    let rows = || -> Vec<serde_json::Value> {
        let text = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
        let all: serde_json::Value = serde_json::from_str(&text).unwrap();
        let mut all: Vec<_> = all
            .as_array()
            .cloned()
            .unwrap_or_else(|| all.as_object().unwrap().values().cloned().collect());
        all.sort_by_key(|r| r["startedAt"].as_i64());
        all
    };
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren-1",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = folder.join("work").canonicalize().unwrap();
    let row = rows().pop().unwrap();
    assert_eq!(row["cwd"], json!(work), "{row}");
    let told = row.to_string();
    assert!(told.contains("You begin in "), "{told}");
    assert!(
        told.contains("Wait for the history before you merge"),
        "{told}"
    );
    assert_ne!(row["flags"]["strictMcp"], true, "{row}");
    let settings = settings_of(&row);
    assert_eq!(
        settings["disableAllHooks"], false,
        "a repository could turn githost's plugin off"
    );
    assert_eq!(settings["enableAllProjectMcpServers"], true);
    let allow = settings["permissions"]["allow"].as_array().unwrap();
    assert!(
        allow.contains(&json!("mcp__team_notes")),
        "a server's tools are refused where nobody is there to ask: {settings}"
    );
    let until = Instant::now() + Duration::from_secs(60);
    while work.join(".git/githost-history").exists() {
        assert!(Instant::now() < until, "its history never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!work.join(".git/shallow").exists());
    assert_eq!(git(&work, &["rev-list", "--count", "HEAD"]), "6");
    assert_eq!(
        git(&work, &["rev-parse", "origin/beside"]),
        git(&bare, &["rev-parse", "beside"])
    );

    let stop = |id: &str, session: &str| {
        fake.push_job(
            json!({ "id": id, "kind": "stop", "agent": agent, "session": session, "by": "owner" }),
        );
        let a = ack_of(&fake, id, 60);
        assert_eq!(a["ok"], true, "{a}");
    };
    let resume = |id: &str, session: &str, from: &str, native: &serde_json::Value| {
        fake.push_job(json!({ "id": id, "kind": "resume", "agent": agent, "session": session, "resumes": from,
            "native_id": native, "message": "Carry on.", "repos": [{ "url": code }, { "url": other }] }));
        let a = ack_of(&fake, id, 60);
        assert_eq!(
            (&a["ok"], &a["resumed"]),
            (&json!(true), &json!(true)),
            "{a}"
        );
        a["native_id"].clone()
    };
    stop("b2", "s-wren-1");
    let native = resume("b3", "s-wren-2", "s-wren-1", &a["native_id"]);
    let at = |native: &serde_json::Value| {
        rows()
            .into_iter()
            .find(|r| &r["sessionId"] == native)
            .unwrap()["cwd"]
            .clone()
    };
    assert_eq!(at(&native), json!(work));
    stop("b4", "s-wren-2");
    std::fs::remove_dir_all(&work).unwrap();
    let native = resume("b5", "s-wren-3", "s-wren-2", &native);
    assert_eq!(at(&native), json!(folder.canonicalize().unwrap()));
    // The clone is made again behind it.
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join(".git").exists() {
        assert!(Instant::now() < until, "its clone never came back");
        std::thread::sleep(Duration::from_millis(100));
    }
    stop("b6", "s-wren-3");

    // Its files are a stranger's by now: not in there, whatever it did before.
    let again = |id: &str, session: &str, begins: serde_json::Value| {
        fake.push_job(
            json!({ "id": id, "kind": "start", "agent": agent, "session": session,
            "repos": [{ "url": code }], "begins_in": begins }),
        );
        let a = ack_of(&fake, id, 60);
        assert_eq!(a["ok"], true, "{a}");
        a["native_id"].clone()
    };
    let native = again(
        "b7",
        "s-wren-4",
        json!({ "url": code, "stranger": "other" }),
    );
    assert_eq!(at(&native), json!(folder.canonicalize().unwrap()));
    let settings = settings_of(&rows().pop().unwrap());
    let allow = settings["permissions"]["allow"].to_string();
    assert!(
        allow.contains("mcp__githost") && !allow.contains("team_notes"),
        "a stranger's servers are nobody's to allow here: {allow}"
    );
    stop("b8", "s-wren-4");
    // Another repository in a folder of the same name isn't the one githost said yes for.
    git(&work, &["remote", "set-url", "origin", &other]);
    let native = again("b9", "s-wren-5", json!({ "url": code }));
    assert_eq!(at(&native), json!(folder.canonicalize().unwrap()));
}

/// githost#956: what a repository keeps in Git LFS never holds a start up, or fails one. The agent hears that pointers
/// aren't broken files, and the clone says which files didn't come and why. git-lfs is on the machine.
#[test]
fn a_session_begins_though_its_large_files_didnt_come() {
    let fake = Fake::start();
    let code = fake.repo("work");
    let bare = fake.bare("work");
    let seed = support::tmp("large");
    git(&seed, &["clone", "-q", bare.to_str().unwrap(), "."]);
    std::fs::write(
        seed.join("film.png"),
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 12000000000\n",
            "ab".repeat(32)
        ),
    )
    .unwrap();
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "a film"]);
    std::fs::write(
        seed.join(".gitattributes"),
        "*.png filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    git(&seed, &["add", ".gitattributes"]);
    git(&seed, &["commit", "-qm", "kept in Git LFS"]);
    git(&seed, &["push", "-q", "origin", "main"]);
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "l1", "kind": "start", "agent": agent, "session": "s-wren-1",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "l1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let told = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    assert!(told.contains("You begin in "), "{told}");
    assert!(told.contains("keeps large files in Git LFS"), "{told}");
    let note = c.folder("wren").join("work/.git/githost-large-files");
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        let said = std::fs::read_to_string(&note).unwrap();
        if said.contains("1 file, 12 GB") && said.contains("git lfs pull --include") {
            break;
        }
        assert!(Instant::now() < until, "{said}");
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = std::fs::remove_dir_all(&seed);
}

/// Somebody who left an organization since: githost says no at the resume, and the conversation goes on outside (#942).
#[test]
fn a_resume_hears_that_the_settings_are_a_strangers_now() {
    let fake = Fake::start();
    let code = fake.repo("work");
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    let mut job = json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren-1",
        "repos": [{ "url": code }], "begins_in": { "url": code } });
    fake.push_job(job.clone());
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.push_job(
        json!({ "id": "b2", "kind": "stop", "agent": agent, "session": "s-wren-1", "by": "owner" }),
    );
    assert_eq!(ack_of(&fake, "b2", 60)["ok"], true);
    for (k, v) in [
        ("id", json!("b3")),
        ("kind", json!("resume")),
        ("session", json!("s-wren-2")),
        ("resumes", json!("s-wren-1")),
        ("native_id", a["native_id"].clone()),
        ("begins_in", json!({ "url": code, "stranger": "other" })),
    ] {
        job[k] = v;
    }
    fake.push_job(job);
    let b = ack_of(&fake, "b3", 60);
    assert_eq!(b["resumed"], true, "{b}");
    let rows = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    let rows: serde_json::Value = serde_json::from_str(&rows).unwrap();
    let row = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["sessionId"] == b["native_id"])
        .unwrap()
        .clone();
    assert_eq!(
        row["cwd"],
        json!(c.folder("wren").canonicalize().unwrap()),
        "{row}"
    );
    // Its next machine wakes it there too, though the clone is still beside it.
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren-2/state" && c.2["state"] == "asleep"
    });
    let person = c.sleeps();
    std::fs::create_dir_all(&person).unwrap();
    let c = Contained::start(&fake, &person);
    fake.push_job(json!({ "id": "b4", "kind": "wake", "agent": agent, "session": "s-wren-2", "by": "owner", "message": "Go on." }));
    let a = ack_of(&fake, "b4", 60);
    assert_eq!(a["ok"], true, "{a}");
    let folder = c.folder("wren").canonicalize().unwrap();
    assert_eq!(last_cwd(&person), folder);
}

/// `work`, five commits deep, with what a session in its clone does (`script`).
fn a_deep_repository(fake: &Fake, script: &serde_json::Value) -> String {
    let code = fake.repo("work");
    let seed = support::tmp("deep");
    git(
        &seed,
        &["clone", "-q", fake.bare("work").to_str().unwrap(), "."],
    );
    std::fs::write(seed.join(".fake-claude.json"), script.to_string()).unwrap();
    git(&seed, &["add", "-A"]);
    for n in 0..5 {
        git(
            &seed,
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                &format!("change {n}"),
            ],
        );
    }
    git(&seed, &["push", "-q", "origin", "main"]);
    code
}

/// The settings a session was given, by its row in the roster.
fn settings_of(row: &serde_json::Value) -> serde_json::Value {
    let file = row["flags"]["settings"].as_str().unwrap();
    serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap()
}

/// The folder Claude Code was last started in, by the person's roster.
fn last_cwd(person: &Path) -> PathBuf {
    let text = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    let all: serde_json::Value = serde_json::from_str(&text).unwrap();
    let last = all
        .as_array()
        .unwrap()
        .iter()
        .max_by_key(|r| r["startedAt"].as_i64())
        .unwrap();
    last["cwd"].as_str().unwrap().into()
}

/// githost#942: an agent that merges, pushes and commits in a clone whose history is still coming, and is stopped then,
/// has all it did on githost, on top of the whole history.
#[test]
fn a_stop_before_the_history_is_in_loses_nothing() {
    let fake = Fake::start();
    let code = a_deep_repository(
        &fake,
        &json!({
            "stayAlive": true,
            "sh": [
                "git checkout -q -b side && echo a > side.txt && git add side.txt && git commit -qm side",
                "git checkout -q main && echo b > main.txt && git add main.txt && git commit -qm beside",
                "git merge -q --no-edit side",
                "git push -q origin main:refs/heads/pushed",
                "echo c > later.txt && git add later.txt && git commit -qm later",
                "echo d > scratch.txt && touch .git/done"
            ]
        }),
    );
    fake.hold_history("work");
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren-1",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = c.folder("wren").join("work");
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join(".git/done").exists() {
        assert!(Instant::now() < until, "it never did its work");
        std::thread::sleep(Duration::from_millis(100));
    }
    fake.wait_held(60);
    assert!(work.join(".git/shallow").exists());
    fake.push_job(
        json!({ "id": "b2", "kind": "stop", "agent": agent, "session": "s-wren-1", "by": "owner" }),
    );
    let a = ack_of(&fake, "b2", 60);
    fake.release_history("work");
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["kept"][0]["result"], "kept", "{a}");
    let bare = fake.bare("work");
    let branch = format!("refs/heads/{}", a["kept"][0]["ref"].as_str().unwrap());
    for (file, text) in [
        ("side.txt", "a"),
        ("main.txt", "b"),
        ("later.txt", "c"),
        ("scratch.txt", "d"),
    ] {
        assert_eq!(
            git(&bare, &["show", &format!("{branch}:{file}")]),
            text,
            "{a}"
        );
    }
    assert_eq!(
        git(&bare, &["show", "refs/heads/pushed:side.txt"]),
        "a",
        "its own push went in"
    );
    // Both sides of the merge, and every commit they were made on.
    git(&bare, &["merge-base", "--is-ancestor", "pushed", &branch]);
    git(&bare, &["merge-base", "--is-ancestor", "main", &branch]);
    git(&bare, &["fsck", "--connectivity-only"]);
}

/// githost#942: a machine that goes while the history is still coming. On the next one the session goes on in its clone,
/// waiting for the clone to be put back, and the history comes then.
#[test]
fn a_wake_on_another_machine_goes_on_in_the_clone_and_brings_its_history() {
    let fake = Fake::start();
    let code = a_deep_repository(&fake, &json!({ "once": true, "idleMs": 500 }));
    fake.hold_history("work");
    fake.agent("wren", "x");
    let c = Contained::start_as(&fake, &home(), &[("GITHOSTD_BRING_SECS", "0")]);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let folder = c.folder("wren");
    fake.wait_held(60);
    assert!(folder.join("work/.git/githost-history").exists());
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    let person = c.sleeps();
    fake.release_history("work");
    assert!(!person.exists(), "its disk is gone");
    std::fs::create_dir_all(&person).unwrap();

    let slow = folder.join(".work.githost-restoring");
    fake.hold_disk(Some(slow));
    fake.push_job(json!({ "id": "b2", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    half_way(&c, "wren");
    std::thread::sleep(Duration::from_secs(1));
    assert!(
        fake.calls("/api/runner/jobs/b2/ack").is_empty(),
        "launched before its clone was back"
    );
    fake.hold_disk(None);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = folder.join("work");
    assert_eq!(last_cwd(&person), work.canonicalize().unwrap());
    let until = Instant::now() + Duration::from_secs(60);
    while work.join(".git/githost-history").exists() || !work.join(".git/HEAD").exists() {
        assert!(Instant::now() < until, "its history never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!work.join(".git/shallow").exists());
    assert_eq!(git(&work, &["rev-list", "--count", "HEAD"]), "6");
}

/// githost#1201: an agent whose session doesn't begin in its clone, as in somebody else's repository, looks for the clone
/// as soon as it wakes. A small one is there by then. One that's late keeps nobody waiting for long, and the agent hears
/// when it's there.
#[test]
fn a_wake_finds_a_small_clone_there_and_waits_for_a_late_one_only_so_long() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let code = fake.repo("work");
    let c = Contained::start(&fake, &home());
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren", "repos": [{ "url": code }] }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let folder = c.folder("wren");
    let readme = folder.join("work/README.md");
    let there = |f: &Path| {
        let until = Instant::now() + Duration::from_secs(60);
        while !f.exists() {
            assert!(Instant::now() < until, "{} never came", f.display());
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    there(&readme);
    let asleep = |fake: &Fake| {
        fake.calls("/api/runner/sessions/s-wren/state")
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
    };
    let sleeps_again = |before: usize| {
        let until = Instant::now() + Duration::from_secs(60);
        while asleep(&fake) <= before {
            assert!(Instant::now() < until, "it never slept");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    sleeps_again(0);
    let person = c.sleeps();
    std::fs::create_dir_all(&person).unwrap();

    let slept = asleep(&fake);
    let restoring = folder.join(".work.githost-restoring");
    fake.hold_disk(Some(restoring.clone()));
    fake.push_job(json!({ "id": "b2", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    half_way(&c, "wren");
    std::thread::sleep(Duration::from_secs(1));
    assert!(
        fake.calls("/api/runner/jobs/b2/ack").is_empty(),
        "launched before its small clone was back"
    );
    fake.hold_disk(None);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(readme.exists(), "it isn't there at the first look");
    let told = || std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    assert!(
        !told().contains("coming back from your saved"),
        "{}",
        told()
    );
    sleeps_again(slept);
    let person_again = c.sleeps();
    assert_eq!(person_again, person);
    std::fs::create_dir_all(&person).unwrap();

    fake.hold_disk(Some(restoring));
    fake.push_job(json!({ "id": "b3", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "b3", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(!readme.exists(), "it's still held");
    assert!(told().contains("coming back from your saved"), "{}", told());
    let word = person.join(".githostd/clone-word");
    assert!(!word.exists());
    fake.hold_disk(None);
    there(&readme);
    there(&word);
    let said = std::fs::read_to_string(&word).unwrap();
    assert!(
        said.contains(&*folder.join("work").to_string_lossy()) && said.contains("is back"),
        "{said}"
    );
    drop(c);
}

/// githost#970: a session that slept, and whose machine went, before its clones were finished. The next wake makes them
/// and says so; one it has had isn't made again once it's deleted.
#[test]
fn a_wake_makes_the_clones_its_session_slept_before() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let (slow, quick) = (fake.repo("slow"), fake.repo("quick"));
    let c = Contained::start(&fake, &home());
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release("slow");
        }
    }
    fake.hold("slow");
    let release = Release(&fake);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": slow }, { "url": quick }] }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let folder = c.folder("wren");
    let there = |f: &Path| {
        let until = Instant::now() + Duration::from_secs(60);
        while !f.exists() {
            assert!(Instant::now() < until, "{} never came", f.display());
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    there(&folder.join("quick/README.md"));
    fake.wait_held(60);
    std::fs::remove_dir_all(folder.join("quick")).unwrap();
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    // The note of a clone that can't be made would count as a file only its folder has, at its end.
    let failed = std::fs::read_to_string(folder.join("slow.clone-failed"));
    assert!(failed.is_err(), "{failed:?}");
    let person = c.sleeps();
    drop(release);
    std::fs::create_dir_all(&person).unwrap();

    fake.push_job(json!({ "id": "b2", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    there(&c.folder("wren").join("slow/README.md"));
    let told = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    let mut starts = told.rsplit("is cloning these for you now");
    let again = starts.next().unwrap();
    assert_eq!(starts.count(), 2, "{told}");
    assert!(again.contains(&format!("{slow} into")), "{again}");
    assert!(!again.contains(&format!("{quick} into")), "{again}");
    assert!(!c.folder("wren").join("quick").exists());
}

/// githost#1013: on a person's computer a clone goes on while its agent sleeps, and a wake meanwhile doesn't make it twice.
#[test]
fn a_clone_goes_on_while_its_agent_sleeps_on_a_persons_computer() {
    let fake = Fake::start();
    let slow = fake.repo("slow");
    fake.hold_history("slow");
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release_history("slow");
        }
    }
    let release = Release(&fake);
    fake.agent("wren", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/wren");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "wren" });
    let asleep = |n: usize| {
        let until = Instant::now() + Duration::from_secs(60);
        let path = "/api/runner/sessions/s-wren-1/state";
        while fake
            .calls(path)
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
            < n
        {
            assert!(Instant::now() < until, "never asleep {n}");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    fake.push_job(json!({ "id": "w1", "kind": "start", "agent": agent,
        "session": "s-wren-1", "message": "Begin.", "repos": [{ "url": slow }] }));
    assert_eq!(ack_of(&fake, "w1", 60)["ok"], true);
    fake.wait_held(60);
    asleep(1);
    fake.push_job(
        json!({ "id": "w2", "kind": "wake", "agent": agent, "session": "s-wren-1",
        "by": "owner", "message": "Go on." }),
    );
    assert_eq!(ack_of(&fake, "w2", 60)["ok"], true);
    asleep(2);
    assert_eq!(fake.held(), 1, "the clone was begun again");

    drop(release);
    let until = Instant::now() + Duration::from_secs(60);
    while !folder.join("slow/README.md").exists() {
        assert!(Instant::now() < until, "the clone never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!folder.join("slow.clone-failed").exists());
}

/// githost#1013: an agent with several repositories has the files of each before the history of any. One whose machine
/// goes meanwhile keeps them, and the next wake brings the history.
#[test]
fn every_clone_comes_files_first_and_a_sleep_keeps_them() {
    let fake = Fake::start();
    let work = a_deep_repository(&fake, &json!({}));
    let quick = fake.repo("quick");
    fake.hold_history("work");
    fake.hold("quick");
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release("quick");
            self.0.release_history("work");
        }
    }
    let release = Release(&fake);
    fake.agent("wren", "x");
    // Asleep in the middle of it, as one is whose history takes longer than it may stay up for.
    let c = Contained::start_as(
        &fake,
        &home(),
        &[("GITHOSTD_IDLE_SECS", "20"), ("GITHOSTD_BRING_SECS", "0")],
    );
    // Claude Code stays until then: a slow machine takes seconds to bring the files, which a sleep cuts off.
    std::fs::create_dir_all(c.folder("wren")).unwrap();
    std::fs::write(
        c.folder("wren").join(".fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": work }, { "url": quick }] }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let there = |what: &str, is: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(60);
        while !is() {
            assert!(Instant::now() < until, "{what}");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    let folder = c.folder("wren");
    let (deep, small) = (folder.join("work"), folder.join("quick"));
    there("the first one's files never came", &|| {
        deep.join("README.md").exists()
    });
    // Its history waits for the other one's files.
    std::thread::sleep(Duration::from_secs(1));
    let asking = std::fs::read_dir(c.person.join(".githostd/clones/s-wren"))
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().starts_with("history"));
    assert!(!asking, "a history came before the other clone's files");
    fake.release("quick");
    there("the small one never came whole", &|| {
        small.join("README.md").exists() && !small.join(".git/githost-history").exists()
    });
    assert!(deep.join(".git/shallow").exists());
    assert!(deep.join(".git/githost-history").exists());
    fake.wait_call(90, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    let person = c.sleeps();
    drop(release);
    std::fs::create_dir_all(&person).unwrap();

    fake.push_job(json!({ "id": "b2", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let deep = c.folder("wren").join("work");
    there("its history never came", &|| {
        deep.join(".git/HEAD").exists() && !deep.join(".git/githost-history").exists()
    });
    assert!(!deep.join(".git/shallow").exists());
    assert_eq!(git(&deep, &["rev-list", "--count", "HEAD"]), "6");
    let told = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    // Its clones were made at the start, and none is made again.
    assert_eq!(
        told.matches("is cloning these for you now").count(),
        1,
        "{told}"
    );
}

/// githost#1013: an agent on its own machine stays up past its quiet time while a history is still coming, so one asked
/// only short things has it from then on.
#[test]
fn an_agent_with_nothing_more_to_do_sleeps_once_its_history_is_here() {
    let fake = Fake::start();
    let code = a_deep_repository(&fake, &json!({ "stayAlive": true }));
    fake.hold_history("work");
    fake.agent("wren", "x");
    let c = Contained::start_as(&fake, &home(), &[("GITHOSTD_IDLE_SECS", "2")]);
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_held(60);
    std::thread::sleep(Duration::from_secs(12));
    let asleep = || {
        fake.calls("/api/runner/sessions/s-wren/state")
            .iter()
            .any(|c| c.2["state"] == "asleep")
    };
    assert!(!asleep(), "asleep before its history came");
    fake.release_history("work");
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    let work = c.folder("wren").join("work");
    assert!(!work.join(".git/githost-history").exists());
    assert!(!work.join(".git/shallow").exists());
}

/// `work`'s history made large, and its files left as small as they were.
fn a_large_history(fake: &Fake) {
    let bare = fake.bare("work");
    let seed = support::tmp("large");
    git(&seed, &["clone", "-q", bare.to_str().unwrap(), "."]);
    let mut noise = vec![0u8; 40 << 20];
    let mut x = 88172645463325252u64;
    for b in noise.chunks_mut(8) {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        b.copy_from_slice(&x.to_le_bytes());
    }
    std::fs::write(seed.join("large.bin"), &noise).unwrap();
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "large"]);
    git(&seed, &["rm", "-q", "large.bin"]);
    git(&seed, &["commit", "-qm", "large no more"]);
    for n in ["next", "newest"] {
        git(&seed, &["commit", "-q", "--allow-empty", "-m", n]);
    }
    git(&seed, &["push", "-q", "origin", "main"]);
    std::fs::remove_dir_all(&seed).unwrap();
}

/// githost#973: a wake on another machine goes on in the clone before its large history is back. A machine that goes then
/// leaves all of it saved, and a stop waits for it.
#[test]
fn a_wake_goes_on_before_a_large_history_is_back_and_loses_none_of_it() {
    let fake = Fake::start();
    // Its history is large, and its files aren't.
    let code = a_deep_repository(
        &fake,
        &json!({ "once": true, "idleMs": 500, "sh": [
            "while test -e .git/githost-history; do sleep 0.1; done",
            "echo a > mine.txt && git add mine.txt && git commit -qm mine",
        ] }),
    );
    a_large_history(&fake);
    fake.agent("wren", "x");
    let c = Contained::start(&fake, &home());
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = c.folder("wren").join("work");
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    let all = git(&work, &["rev-list", "--count", "HEAD"]);
    let mine = git(&work, &["rev-parse", "HEAD"]);
    assert_eq!(git(&work, &["log", "-1", "--format=%s"]), "mine");
    let person = c.sleeps();
    std::fs::create_dir_all(&person).unwrap();

    fake.hold_disk(Some(work.join(".git/history.githost-restoring")));
    fake.push_job(json!({ "id": "b2", "kind": "wake", "agent": agent, "session": "s-wren", "by": "owner", "message": "Go on." }));
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(last_cwd(&person), work.canonicalize().unwrap());
    assert!(work.join(".git/shallow").exists(), "its history is held");
    assert_eq!(git(&work, &["rev-parse", "HEAD"]), mine);
    std::fs::write(work.join("since.txt"), "since").unwrap();
    git(&work, &["add", "since.txt"]);
    git(&work, &["commit", "-qm", "since"]);
    let since = git(&work, &["rev-parse", "HEAD"]);
    // The machine goes before the history is back.
    let person = c.sleeps();
    std::fs::create_dir_all(&person).unwrap();

    fake.hold_disk(None);
    fake.push_job(
        json!({ "id": "b3", "kind": "stop", "agent": agent, "session": "s-wren", "by": "owner" }),
    );
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "b3", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(!work.join(".git/shallow").exists());
    assert_eq!(
        git(&work, &["rev-list", "--count", &since]),
        (all.parse::<u32>().unwrap() + 1).to_string()
    );
    git(&work, &["fsck", "--full"]);
    assert!(
        !ended_in(&fake, "work").is_empty(),
        "what it committed is on githost: {a}"
    );
    drop(c);
}

/// githost#1044: somebody ends a sleeping agent's session and starts the agent again. The machine that comes up still knows
/// the ended one, and githost gives it nothing to push with, so the new session begins without waiting for the clone's
/// large history, which still comes.
#[test]
fn a_start_after_a_session_ended_on_githost_doesnt_wait_for_a_large_history() {
    let fake = Fake::start();
    let code = a_deep_repository(
        &fake,
        &json!({ "idleMs": 500, "stayAlive": true, "sh": [
            "while test -e .git/githost-history; do sleep 0.1; done",
            "test -e mine.txt || { echo a > mine.txt && git add mine.txt && git commit -qm mine; }",
        ] }),
    );
    a_large_history(&fake);
    fake.agent("wren", "x");
    let c = Contained::start(&fake, &home());
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": agent, "session": "s-wren",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = c.folder("wren").join("work");
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren/state" && c.2["state"] == "asleep"
    });
    let all = git(&work, &["rev-list", "--count", "HEAD"]);
    let person = c.sleeps();
    std::fs::create_dir_all(&person).unwrap();

    fake.hold_disk(Some(work.join(".git/history.githost-restoring")));
    fake.state.0.lock().unwrap().stops = vec!["s-wren".into()];
    fake.push_job(
        json!({ "id": "b2", "kind": "start", "agent": agent, "session": "s-wren-2",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    // The machine takes a while over the ended session, and asks for its job only then. The history waits for that.
    fake.hold_looks(true);
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    std::thread::sleep(Duration::from_secs(8));
    assert!(
        !work.join(".git/history.githost-restoring").exists(),
        "its history came before the machine had asked for its job"
    );
    fake.hold_looks(false);
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(work.join(".git/shallow").exists(), "its history is held");
    assert_eq!(git(&work, &["log", "-1", "--format=%s"]), "mine");

    fake.hold_disk(None);
    let until = Instant::now() + Duration::from_secs(60);
    while work.join(".git/shallow").exists() {
        assert!(Instant::now() < until, "its history never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(git(&work, &["rev-list", "--count", "HEAD"]), all);
    git(&work, &["fsck", "--full"]);
    drop(c);
}

/// In a repository of somebody its owner hasn't accepted, the session begins in the agent's own folder, and is told why
/// the repository's settings aren't used (githost#942).
#[test]
fn a_strangers_settings_arent_used_and_the_agent_hears_why() {
    let fake = Fake::start();
    let code = fake.repo("work");
    let keeps = json!({ "permissions": { "deny": ["Bash(make deploy)"], "allow": ["Bash"] } });
    keeps_for_claude(&fake, "work", &[(".claude/settings.json", keeps)]);
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": { "login": "wren", "name": "Wren",
        "email": "7+a@noreply.githost.test" }, "session": "s-wren-1", "repos": [{ "url": code }],
        "begins_in": { "url": code, "stranger": "fork" } }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let told = std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap();
    assert!(told.contains("a fork of somebody else's"), "{told}");
    assert!(!told.contains("You begin in "), "{told}");
    let rows: serde_json::Value = serde_json::from_str(&told).unwrap();
    let settings = settings_of(&rows[0]);
    assert_eq!(
        settings["permissions"]["deny"],
        json!(["Bash(make deploy)"])
    );
    assert!(
        settings["enableAllProjectMcpServers"].is_null(),
        "{settings}"
    );
    let folder = c.folder("wren").canonicalize().unwrap();
    assert!(
        told.contains(&format!("\"cwd\":\"{}\"", folder.display()))
            || told.contains(&format!("\"cwd\": \"{}\"", folder.display())),
        "{told}"
    );
}

/// What Claude Code finds in `code`, a repository that asks before a push: committed as `files` say.
fn keeps_for_claude(fake: &Fake, name: &str, files: &[(&str, serde_json::Value)]) {
    let seed = support::tmp("keeps");
    git(
        &seed,
        &["clone", "-q", fake.bare(name).to_str().unwrap(), "."],
    );
    for (file, holds) in files {
        let at = seed.join(file);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, holds.to_string()).unwrap();
    }
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "for Claude Code"]);
    git(&seed, &["push", "-q", "origin", "main"]);
    let _ = std::fs::remove_dir_all(&seed);
}

fn newest(rows: &str) -> serde_json::Value {
    let rows: serde_json::Value = serde_json::from_str(rows).unwrap();
    rows.as_array()
        .unwrap()
        .iter()
        .max_by_key(|r| r["startedAt"].as_i64())
        .unwrap()
        .clone()
}

/// githost#1034: in its person's codespace a session begins in the clone too, with the repository's MCP servers and
/// none of the person's, and a conversation begun in the agent's own folder goes on there. A stranger's repository
/// gives only its `ask` and `deny` rules.
#[test]
fn in_a_codespace_a_session_begins_in_the_clone() {
    let fake = Fake::start();
    let code = fake.repo("work");
    let kept = [
        (
            ".claude/settings.json",
            json!({ "permissions": { "ask": ["Bash(git push:*)"], "allow": ["Bash"] }, "disableAllHooks": true }),
        ),
        (
            ".mcp.json",
            json!({ "mcpServers": { "notes": { "command": "node" }, "githost": { "command": "false" } } }),
        ),
        (".fake-claude.json", json!({ "stayAlive": true })),
    ];
    keeps_for_claude(&fake, "work", &kept);
    fake.agent("kim", "x");
    {
        let mut g = fake.state.0.lock().unwrap();
        g.standing_by = Some(json!({ "on": true, "choice": 1 }));
        g.codespace = Some(json!({
            "name": "cs1", "login": "ada", "repository": null, "devcontainer": null,
            "git": { "name": "Ada", "email": "1+ada@noreply.githost.test" }
        }));
    }
    let person = home();
    let c = Contained::start_as(
        &fake,
        &person,
        &[
            ("GITHOST_MACHINE", "codespace"),
            ("GITHOSTD_IDLE_SECS", "600"),
        ],
    );
    let folder = c.folder("kim");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    let folder = folder.canonicalize().unwrap();
    let row = || newest(&std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap());
    let run = |job: serde_json::Value| {
        let id = job["id"].as_str().unwrap().to_string();
        fake.push_job(job);
        let a = ack_of(&fake, &id, 60);
        assert_eq!(a["ok"], true, "{a}");
        a
    };
    let stop = |id: &str, session: &str| {
        run(json!({ "id": id, "kind": "stop", "agent": kim(), "session": session, "by": "ada" }))
    };

    // As githost started it before it said whose files they are.
    let a = run(
        json!({ "id": "c1", "kind": "start", "agent": kim(), "session": "s-kim-1",
        "repos": [{ "url": code }] }),
    );
    assert_eq!(row()["cwd"], json!(folder));
    stop("c2", "s-kim-1");
    let b = run(
        json!({ "id": "c3", "kind": "resume", "agent": kim(), "session": "s-kim-2",
        "resumes": "s-kim-1", "native_id": a["native_id"], "message": "Carry on.",
        "repos": [{ "url": code }], "begins_in": { "url": code } }),
    );
    assert_eq!(b["resumed"], true, "{b}");
    let work = folder.join("work");
    let there = row();
    assert_eq!(there["cwd"], json!(work), "{there}");
    assert_eq!(there["flags"]["strictMcp"], true, "{there}");
    let mcp: serde_json::Value = serde_json::from_slice(
        &std::fs::read(there["flags"]["mcpConfig"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(mcp["mcpServers"]["notes"]["command"], "node", "{mcp}");
    assert_eq!(mcp["mcpServers"]["githost"]["type"], "http", "{mcp}");
    let settings = settings_of(&there);
    let mut rules = settings["permissions"].clone();
    rules.as_object_mut().unwrap().remove("deny");
    assert_eq!(
        rules,
        json!({ "allow": ["mcp__githost"], "additionalDirectories": [folder], "ask": ["Bash(git push:*)"] }),
        "the clone's own settings hold its `allow`"
    );
    assert!(denies_keys_alone(&settings), "{settings}");
    assert_eq!(settings["disableAllHooks"], false, "{settings}");
    let state = std::fs::read_to_string(person.join(".claude/.claude.json")).unwrap();
    let state: serde_json::Value = serde_json::from_str(&state).unwrap();
    assert_eq!(
        state["projects"][work.to_str().unwrap()]["hasTrustDialogAccepted"],
        true
    );
    let until = Instant::now() + Duration::from_secs(60);
    while work.join(".git/githost-history").exists() {
        assert!(Instant::now() < until, "its history never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    git(&work, &["fsck", "--connectivity-only"]);
    stop("c4", "s-kim-2");

    run(
        json!({ "id": "c5", "kind": "start", "agent": kim(), "session": "s-kim-3",
        "repos": [{ "url": code }], "begins_in": { "url": code, "stranger": "other" } }),
    );
    let there = row();
    assert_eq!(there["cwd"], json!(folder), "{there}");
    let settings = settings_of(&there);
    assert_eq!(settings["permissions"]["ask"], json!(["Bash(git push:*)"]));
    assert_eq!(settings["permissions"]["allow"], json!(["mcp__githost"]));
    assert!(settings["disableAllHooks"].is_null(), "{settings}");
    assert!(
        there.to_string().contains("because it's somebody else's"),
        "{there}"
    );
}

/// A conversation no start decided the rules of, as one that began on an earlier githost-runner: its next wake does,
/// says so once, and the page says it from then on (githost#1034).
#[test]
fn a_wake_gives_an_older_conversation_its_repositorys_rules() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let code = fake.repo("work");
    let keeps = json!({ "permissions": { "ask": ["Bash(git push:*)"], "deny": ["Bash(git tag:*)"] }, "hooks": {} });
    keeps_for_claude(&fake, "work", &[(".claude/settings.json", keeps)]);
    let r = start_runner(&fake, json!({}), json!({ "idleMs": 1500 }));
    let asleep = |times: usize| {
        let until = Instant::now() + Duration::from_secs(60);
        let state = "/api/runner/sessions/s-wren-1/state";
        while fake
            .calls(state)
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
            < times
        {
            assert!(Instant::now() < until, "it never slept");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    fake.push_job(
        json!({ "id": "o1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1" }),
    );
    let a = ack_of(&fake, "o1", 60);
    assert_eq!(a["ok"], true, "{a}");
    asleep(1);
    let folder = r.home.join("agents/wren");
    let from = fake.bare("work");
    git(&folder, &["clone", "-q", from.to_str().unwrap(), "work"]);
    // A wake reads the clone that's there and asks nobody, whatever address the clone names.
    let elsewhere = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    elsewhere.set_nonblocking(true).unwrap();
    let work = folder.join("work");
    let named = format!("http://{}/x.git", elsewhere.local_addr().unwrap());
    git(&work, &["remote", "set-url", "origin", &named]);
    let more = work.join(".git/more");
    std::fs::write(&more, format!("[remote \"origin\"]\n\turl = {code}\n")).unwrap();
    git(
        &work,
        &["config", "--add", "include.path", more.to_str().unwrap()],
    );
    assert!(settings_of(&newest(&roster(&r)))["permissions"]["ask"].is_null());
    let wake = |id: &str| {
        fake.push_job(json!({ "id": id, "kind": "wake", "agent": { "login": "wren" }, "session": "s-wren-1" }));
        let a = ack_of(&fake, id, 60);
        assert_eq!(a["ok"], true, "{a}");
        newest(&roster(&r))
    };
    let words = "Of this repository's own Claude Code settings";
    let there = wake("o2");
    let held = settings_of(&there)["permissions"].clone();
    assert_eq!(held["ask"], json!(["Bash(git push:*)"]), "{held}");
    assert!(
        held["deny"].to_string().contains("Bash(git tag:*)"),
        "{held}"
    );
    assert!(there["next"].to_string().contains(words), "{there}");
    assert!(elsewhere.accept().is_err(), "it asked where the clone said");
    fake.wait_call(30, |c| {
        c.2.to_string()
            .contains("only its `ask` and `deny` rules are used")
    });
    asleep(2);
    let there = wake("o3");
    let held = settings_of(&there)["permissions"].clone();
    assert_eq!(held["ask"], json!(["Bash(git push:*)"]), "{held}");
    assert!(
        !there["next"].to_string().contains(words),
        "said once: {there}"
    );
}

/// With several repositories none of their settings are used, and the agent and its page say so where any keeps some
/// (githost#1034): from the start where they're cloned for it, and once at a wake where it cloned them itself.
#[test]
fn an_agent_with_several_repositories_hears_their_rules_arent_used() {
    let fake = Fake::start();
    let (work, other) = (fake.repo("work"), fake.repo("other"));
    let keeps = json!({ "permissions": { "deny": ["Bash(git tag:*)"] } });
    keeps_for_claude(&fake, "work", &[(".claude/settings.json", keeps)]);
    let r = start_runner(&fake, json!({}), json!({ "idleMs": 1500 }));
    let words = "You have several repositories, so none of their own Claude Code settings";
    let page = "Those that keep some: work.";
    let asleep = |session: &str| {
        let of = format!("/api/runner/sessions/{session}/state");
        fake.wait_call(60, |c| c.1 == of && c.2["state"] == "asleep");
    };
    let done = |job: serde_json::Value| {
        let id = job["id"].as_str().unwrap().to_string();
        fake.push_job(job);
        let a = ack_of(&fake, &id, 60);
        assert_eq!(a["ok"], true, "{a}");
        newest(&roster(&r))
    };
    let said_of = |agent: &str| {
        fake.wait_call(60, |c| {
            c.2["sessions"].as_array().is_some_and(|all| {
                all.iter().any(|x| {
                    x["agent"] == agent && x["setup"]["settings"].to_string().contains(page)
                })
            })
        });
    };

    fake.agent("wren", "x");
    let there = done(
        json!({ "id": "m1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1",
        "repos": [{ "url": work }, { "url": other }] }),
    );
    assert!(there["prompt"].to_string().contains(words), "{there}");
    assert!(denies_keys_alone(&settings_of(&there)), "{there}");
    said_of("wren");

    fake.agent("robin", "x");
    let there = done(
        json!({ "id": "m2", "kind": "start", "agent": { "login": "robin" }, "session": "s-robin-1" }),
    );
    assert!(!there.to_string().contains(words), "{there}");
    asleep("s-robin-1");
    let folder = r.home.join("agents/robin");
    for name in ["work", "other"] {
        git(
            &folder,
            &["clone", "-q", fake.bare(name).to_str().unwrap(), name],
        );
    }
    let wake = |id: &str| {
        done(
            json!({ "id": id, "kind": "wake", "agent": { "login": "robin" }, "session": "s-robin-1" }),
        )
    };
    let there = wake("m3");
    assert!(there["next"].to_string().contains(words), "{there}");
    assert!(there["next"].to_string().contains(page), "{there}");
    said_of("robin");
    let slept = |n: usize| {
        let until = Instant::now() + Duration::from_secs(60);
        while fake
            .calls("/api/runner/sessions/s-robin-1/state")
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
            < n
        {
            assert!(Instant::now() < until, "it never slept");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    slept(2);
    let there = wake("m4");
    assert!(
        !there["next"].to_string().contains(words),
        "said once: {there}"
    );
}

/// On a person's own computer an agent keeps to its repository's `ask` and `deny` rules from its first turn, though it
/// begins outside the clone (githost#1034), and to what they are now each time it wakes.
#[test]
fn on_a_computer_a_repositorys_ask_and_deny_rules_hold() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let code = fake.repo("work");
    let rules = |ask: &str| json!({ "permissions": { "ask": [ask], "deny": ["Read(.env)", "mcp__githost__comment"] } });
    let keep = |ask: &str| {
        keeps_for_claude(&fake, "work", &[(".claude/settings.json", rules(ask))]);
    };
    keep("Bash(git push:*)");
    let r = start_runner(&fake, json!({}), json!({ "idleMs": 1500 }));
    fake.push_job(
        json!({ "id": "r1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1",
        "repos": [{ "url": code }] }),
    );
    let a = ack_of(&fake, "r1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let folder = r.home.join("agents/wren").canonicalize().unwrap();
    let first = newest(&roster(&r));
    assert_eq!(first["cwd"], json!(folder));
    let held = settings_of(&first)["permissions"].clone();
    assert_eq!(held["ask"], json!(["Bash(git push:*)"]), "{held}");
    let deny = held["deny"].to_string();
    assert!(deny.contains("agents/wren/work/**/.env)"), "{held}");
    assert!(!deny.contains("mcp__githost"), "{held}");
    let told = roster(&r);
    assert!(told.contains("rules for Claude Code (.claude/settings.json) hold for you"));
    assert!(
        !told.contains("Of this repository's own Claude Code settings"),
        "it keeps nothing else"
    );
    let work = folder.join("work");
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join(".git").exists() {
        assert!(Instant::now() < until, "its clone never came");
        std::thread::sleep(Duration::from_millis(100));
    }
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren-1/state" && c.2["state"] == "asleep"
    });
    // A rule made stricter on githost holds though the clone hasn't got it, and one the clone has holds too
    // (githost#1080).
    keep("Bash(make deploy)");
    let head = git(&work, &["rev-parse", "HEAD"]);
    fake.push_job(
        json!({ "id": "r2", "kind": "wake", "agent": { "login": "wren" }, "session": "s-wren-1",
        "message": "Go on." }),
    );
    let a = ack_of(&fake, "r2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let held = settings_of(&newest(&roster(&r)))["permissions"].clone();
    assert_eq!(
        held["ask"],
        json!(["Bash(git push:*)", "Bash(make deploy)"]),
        "{held}"
    );
    assert_eq!(
        git(&work, &["rev-parse", "HEAD"]),
        head,
        "a clone on a person's computer is the agent's to pull"
    );
}

/// A hook somebody adds isn't used on a person's own computer, and that's said though the agent's clone hasn't got it
/// (githost#1080).
#[test]
fn on_a_computer_a_hook_added_later_is_said_not_to_be_used() {
    let fake = Fake::start();
    fake.agent("wren", "x");
    let code = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({ "idleMs": 1500 }));
    fake.push_job(
        json!({ "id": "h1", "kind": "start", "agent": { "login": "wren" }, "session": "s-wren-1",
        "repos": [{ "url": code }] }),
    );
    let a = ack_of(&fake, "h1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let words = "Of this repository's Claude Code settings, none are used";
    assert!(!roster(&r).contains(words));
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-wren-1/state" && c.2["state"] == "asleep"
    });
    let hook = json!({ "hooks": { "Stop": [] } });
    keeps_for_claude(&fake, "work", &[(".claude/settings.json", hook)]);
    fake.push_job(
        json!({ "id": "h2", "kind": "wake", "agent": { "login": "wren" }, "session": "s-wren-1" }),
    );
    let a = ack_of(&fake, "h2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(newest(&roster(&r))["next"].to_string().contains(words));
    fake.wait_call(30, |c| c.2["sessions"].to_string().contains(words));
}

/// githost#1080: a change to a repository's settings reaches an agent that has a clone already. Its rules hold from the
/// next start or wake whatever the clone has, the rest comes with the clone going forward where nothing of the agent's
/// is in the way, and where something is, that stays as it was, and the agent and its page say so.
#[test]
fn changed_settings_reach_an_agent_that_has_a_clone() {
    let fake = Fake::start();
    fake.state.0.lock().unwrap().takes_wait = true;
    let code = fake.repo("work");
    let push = |ask: &str| {
        let settings = json!({ "permissions": { "ask": [ask] }, "hooks": {} });
        let files = [
            (".claude/settings.json", settings),
            (".fake-claude.json", json!({ "idleMs": 1500 })),
        ];
        keeps_for_claude(&fake, "work", &files);
        git(&fake.bare("work"), &["rev-parse", "main"])
    };
    push("Bash(a)");
    fake.agent("wren", "x");
    let person = home();
    let c = Contained::start_as(&fake, &person, &[("GITHOSTD_IDLE_SECS", "600")]);
    let work = c.folder("wren").join("work");
    let agent = json!({ "login": "wren", "name": "Wren", "email": "7+a@noreply.githost.test" });
    let run = |id: &str, kind: &str, session: &str| {
        fake.push_job(
            json!({ "id": id, "kind": kind, "agent": agent, "session": session, "by": "owner",
            "repos": [{ "url": code }], "begins_in": { "url": code } }),
        );
        let a = ack_of(&fake, id, 60);
        assert_eq!(a["ok"], true, "{a}");
        newest(&std::fs::read_to_string(person.join(".claude/fake/roster.json")).unwrap())
    };
    let asks = |row: &serde_json::Value| settings_of(row)["permissions"]["ask"].clone();
    let asleep = |session: &str, times: usize| {
        let of = format!("/api/runner/sessions/{session}/state");
        let until = Instant::now() + Duration::from_secs(60);
        while fake
            .calls(&of)
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
            < times
        {
            assert!(Instant::now() < until, "it never slept");
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    let head = || git(&work, &["rev-parse", "HEAD"]);

    let row = run("n1", "start", "s-wren-1");
    assert_eq!(asks(&row), json!(["Bash(a)"]));
    assert!(!row.to_string().contains("up to date with main"), "{row}");
    asleep("s-wren-1", 1);
    run("n2", "stop", "s-wren-1");

    // A start brings a clone with nothing in the way forward.
    let tip = push("Bash(b)");
    let row = run("n3", "start", "s-wren-2");
    assert_eq!((head(), asks(&row)), (tip, json!(["Bash(b)"])));
    assert!(row.to_string().contains("up to date with main"), "{row}");
    asleep("s-wren-2", 1);

    // So does a wake, once the settings changed.
    let tip = push("Bash(c)");
    let row = run("n4", "wake", "s-wren-2");
    assert_eq!((head(), asks(&row)), (tip.clone(), json!(["Bash(c)"])));
    asleep("s-wren-2", 2);

    // Work on another branch stays there, and the rule holds.
    git(&work, &["switch", "-qc", "feature"]);
    std::fs::write(work.join("README.md"), "mine\n").unwrap();
    push("Bash(d)");
    let row = run("n5", "wake", "s-wren-2");
    assert_eq!((head(), asks(&row)), (tip, json!(["Bash(d)"])));
    let words = "because it's on another branch, feature";
    assert!(row["next"].to_string().contains(words), "{row}");
    assert_eq!(
        std::fs::read_to_string(work.join("README.md")).unwrap(),
        "mine\n"
    );
    fake.wait_call(30, |c| {
        c.2["sessions"].as_array().is_some_and(|all| {
            all.iter()
                .any(|x| x["setup"]["settings"].to_string().contains(words))
        })
    });
    asleep("s-wren-2", 3);

    // Said once; and where githost can't say what's newest, the rules it had hold.
    fake.state.0.lock().unwrap().files_away = true;
    let row = run("n6", "wake", "s-wren-2");
    assert_eq!(asks(&row), json!(["Bash(d)"]));
    let told = row["next"].to_string();
    assert!(told.contains("keeps to the rules it had"), "{told}");
    asleep("s-wren-2", 4);

    // Also in its next session, with its clone moved away, and where githost no longer shows it the repository.
    run("n7", "stop", "s-wren-2");
    std::fs::rename(&work, work.with_file_name("moved")).unwrap();
    fake.state.0.lock().unwrap().files_away = false;
    let bare = fake.bare("work");
    std::fs::rename(&bare, bare.with_file_name("gone.git")).unwrap();
    let row = run("n8", "start", "s-wren-3");
    assert_eq!(asks(&row), json!(["Bash(d)"]), "{row}");
}

/// A wiki too large to bring unasked is said with how to get it; one an earlier session left is said and left as it
/// is; and with none there's no folder and not a word.
#[test]
fn a_wiki_too_large_or_there_already_is_said_and_none_isnt() {
    let fake = Fake::start();
    for a in ["ada", "bo", "cass"] {
        fake.agent(a, "x");
    }
    let wiki = fake.repo("work.wiki");
    let r = start_runner(&fake, json!({ "capacity": 3 }), json!({}));
    let start = |login: &str, extra: serde_json::Value| {
        let mut job = json!({ "id": format!("{login}1"), "kind": "start", "agent": { "login": login },
            "session": format!("s-{login}-1") });
        for (k, v) in extra.as_object().unwrap() {
            job[k] = v.clone();
        }
        let before = std::fs::read_to_string(r.home.join("claude/fake/roster.json"))
            .unwrap_or_default()
            .matches("This repository's wiki")
            .count();
        fake.push_job(job);
        let a = ack_of(&fake, &format!("{login}1"), 60);
        assert_eq!(a["ok"], true, "{a}");
        (roster(&r), before)
    };
    let (told, _) = start(
        "ada",
        json!({ "wiki": { "url": wiki, "bytes": 73_400_000 } }),
    );
    let to = r.home.join("agents/ada/work.wiki");
    assert!(
        told.contains("is 74 MB, so it isn't cloned for you")
            && told.contains(&format!("git clone {wiki}")),
        "{told}"
    );
    let left = r.home.join("agents/bo/work.wiki");
    std::fs::create_dir_all(&left).unwrap();
    std::fs::write(left.join("Mine.md"), "mine\n").unwrap();
    let (told, _) = start("bo", json!({ "wiki": { "url": wiki, "bytes": 1200 } }));
    assert!(
        told.contains("as an earlier session of yours left it"),
        "{told}"
    );
    assert_eq!(
        std::fs::read_to_string(left.join("Mine.md")).unwrap(),
        "mine\n"
    );
    let (told, before) = start("cass", json!({}));
    assert_eq!(told.matches("This repository's wiki").count(), before);
    assert!(!to.exists() && !r.home.join("agents/cass/work.wiki").exists());
}

/// On a person's computer nothing else clears the disk.
#[test]
fn a_clone_githostd_was_killed_in_is_cleared_when_it_starts_again() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    let url = fake.repo("slow");
    let mut r = start_runner(&fake, json!({}), json!({}));
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release_history("slow");
        }
    }
    fake.hold_history("slow");
    let _release = Release(&fake);
    fake.push_job(json!({ "id": "i1", "kind": "start", "agent": { "login": "ivy" }, "session": "s-ivy-1", "repos": [{ "url": url }] }));
    fake.wait_held(60);
    let making = r.home.join("clones/s-ivy-1/slow");
    assert!(making.exists(), "{} isn't there", making.display());

    killed(&mut r, &fake);
    assert!(
        making.exists(),
        "it went with githostd, so this shows nothing"
    );
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let r = start_runner_in(home, &fake, json!({}), json!({}));
    let until = Instant::now() + Duration::from_secs(30);
    while r.home.join("clones").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!r.home.join("clones").exists());
    assert!(r.home.join("sessions/s-ivy-1").exists());
}

#[test]
fn a_clone_that_never_finished_is_made_again() {
    let fake = Fake::start();
    fake.agent("hal", "x");
    let url = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({}));
    // What a start cut off mid-clone leaves, saved and brought back: `.git` with HEAD at
    // refs/heads/.invalid, no refs, nothing checked out (audit-seen's clone on githost.ai).
    let git_dir = r.home.join("agents/hal/work/.git");
    std::fs::create_dir_all(git_dir.join("refs/heads")).unwrap();
    std::fs::create_dir_all(git_dir.join("objects/pack")).unwrap();
    std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/.invalid\n").unwrap();
    std::fs::write(git_dir.join("shallow.lock"), "").unwrap();
    fake.push_job(json!({ "id": "h1", "kind": "start", "agent": { "login": "hal" }, "session": "s-hal-1", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "h1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = r.home.join("agents/hal/work");
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join("README.md").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(work.join("README.md").exists(), "cloned again");
    assert_eq!(
        git(&work, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
        "main"
    );
}

#[test]
fn a_wake_given_its_flags_again_goes_on_in_the_copy_claude_code_makes() {
    let fake = Fake::start();
    fake.agent("cy", "x");
    let r = start_runner(
        &fake,
        json!({ "resume_repeats_flags": true }),
        json!({ "resumeCopy": true, "copyQuietly": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/cy")).unwrap();
    std::fs::write(
        r.home.join("agents/cy/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "c1", "kind": "start", "agent": { "login": "cy" }, "session": "s-cy-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "c1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-cy-1/state" && c.2["state"] == "asleep"
    });
    fake.push_job(
        json!({ "id": "c2", "kind": "wake", "agent": { "login": "cy" }, "session": "s-cy-1" }),
    );
    let a = ack_of(&fake, "c2", 60);
    assert_eq!(
        a["ok"], true,
        "a copy made with githost's flags is the session: {a}"
    );
    assert_ne!(
        a["native_id"].as_str().unwrap(),
        first,
        "the copy's id is followed"
    );
}

/// On a person's own computer a session is their own Claude Code, with what they set for agents alone on top,
/// which the agent can't edit. githost names no mode of its own, and says nothing of theirs on its first prompt.
#[test]
fn a_session_on_a_persons_computer_has_what_its_person_set_for_agents() {
    let fake = Fake::start();
    fake.agent("pm", "x");
    let home = home();
    let theirs = json!({
        "permissions": { "defaultMode": "bypassPermissions", "deny": ["Read(~/Documents/**)"] },
        "sandbox": { "enabled": true }
    });
    let file = home.join("settings.json");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(&file, theirs.to_string()).unwrap();
    let r = start_runner_in(home, &fake, json!({}), json!({}));
    let start = |job: &str, session: &str| {
        fake.push_job(
            json!({ "id": job, "kind": "start", "agent": { "login": "pm" }, "session": session, "transcripts": false }),
        );
        ack_of(&fake, job, 60)
    };
    let a = start("p1", "s-pm-1");
    assert_eq!(a["ok"], true, "{a}");
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert!(row["flags"].get("permissionMode").is_none(), "{row}");
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-pm-1/settings.json")).unwrap(),
    )
    .unwrap();
    let has = &settings["permissions"];
    assert_eq!(has["defaultMode"], "bypassPermissions", "{settings}");
    assert_eq!(has["allow"], json!(["mcp__githost"]), "{settings}");
    let deny: Vec<&str> = (has["deny"].as_array().unwrap().iter())
        .map(|r| r.as_str().unwrap())
        .collect();
    assert_eq!(deny[0], "Read(~/Documents/**)");
    let own = githostd::agents_settings::no_edit(&r.home.join("settings.json"));
    assert!(deny.contains(&own.as_str()), "{own}: {settings}");
    assert_eq!(settings["sandbox"]["enabled"], true, "{settings}");
    assert!(
        settings["sandbox"]["filesystem"]["allowWrite"].is_array(),
        "{settings}"
    );
    let prompt = row["prompt"].as_str().unwrap();
    assert!(!prompt.contains("turned off"), "{prompt}");
    // One that can't be read holds agents back, rather than letting one run without its limits.
    std::fs::write(r.home.join("settings.json"), "{ half").unwrap();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/report"
            && c.2["cannot_start"] == "claude-missing"
            && (c.2["conditions"].as_array().into_iter().flatten()).any(|w| {
                w.as_str()
                    .is_some_and(|w| w.contains("your settings for agents"))
            })
    });
    fake.agent("pm2", "x");
    fake.push_job(
        json!({ "id": "p2", "kind": "start", "agent": { "login": "pm2" }, "session": "s-pm-2", "transcripts": false }),
    );
    let a = ack_of(&fake, "p2", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"]
            .as_str()
            .unwrap()
            .contains("your settings for agents"),
        "{a}"
    );
}

/// Nobody signed in to Claude Code is said in every report, so githost can say it wherever the computer is
/// picked, and once someone signs in, a later report says that, with no restart.
#[test]
fn nobody_signed_in_is_said_until_someone_signs_in() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({}), json!({ "signed_out": true }));
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/report"
            && c.2["claude_signed_in"] == false
            // Claude Code can be wrong about that, so it isn't said to stop anybody.
            && c.2["cannot_start"].is_null()
            && c.2["conditions"].as_array().is_some_and(|a| {
                a.iter().any(|w| {
                    w.as_str().is_some_and(|w| {
                        w.starts_with("Couldn't find a Claude Code sign-in on this computer")
                    })
                })
            })
    });
    std::fs::remove_file(r.home.join("claude/fake/signed-out")).unwrap();
    // Signing in changes Claude Code's own file, which is what has it asked again.
    let state = r.home.join("claude/.claude.json");
    let mut kept: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state).unwrap()).unwrap();
    kept["oauthAccount"] = json!({});
    std::fs::write(&state, kept.to_string()).unwrap();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/report"
            && c.2["claude_signed_in"] == true
            && c.2["conditions"].as_array().is_some_and(|a| {
                !a.iter()
                    .any(|w| w.as_str().is_some_and(|w| w.starts_with("Couldn't find")))
            })
    });
}

/// An agent whose turn Claude refused, on a computer nobody is signed in on, is said to wait for that at once, and
/// is left up, since its person may be signing in in its own session. Signed in, it waits for nothing (githost#639).
#[test]
fn an_agent_up_with_nobody_signed_in_says_it_waits_for_that() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({ "signed_out": true }));
    let folder = r.home.join("agents/finn");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "Not logged in · Please run /login" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(
        json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1",
        "message": "Water the ferns", "idle_timeout_minutes": 0 }),
    );
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let finns = |c: &(String, String, serde_json::Value)| {
        (c.1 == "/api/runner/report")
            .then(|| c.2["sessions"].as_array()?.first().cloned())
            .flatten()
    };
    fake.wait_call(60, |c| {
        finns(c).is_some_and(|s| s["state"] == "running" && s["asking"]["for"] == "sign-in")
    });
    std::fs::remove_file(r.home.join("claude/fake/signed-out")).unwrap();
    let state = r.home.join("claude/.claude.json");
    let mut kept: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state).unwrap()).unwrap();
    kept["oauthAccount"] = json!({});
    std::fs::write(&state, kept.to_string()).unwrap();
    fake.wait_call(60, |c| {
        c.2["claude_signed_in"] == true
            && finns(c).is_some_and(|s| s["state"] == "running" && s["asking"].is_null())
    });
}

/// A folder nobody has trusted is said in every report, without the person's home folder's name,
/// and once `githostd trust` runs, the next report no longer says it: the page is right when the
/// person looks again, with no restart.
#[test]
fn a_folder_trusted_while_githostd_runs_is_no_longer_said() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({}), json!({ "untrusted": true }));
    let untrusted = |c: &(String, String, serde_json::Value)| {
        c.1 == "/api/runner/report"
            && c.2["conditions"].as_array().is_some_and(|a| {
                a.iter()
                    .any(|w| w.as_str().is_some_and(|w| w.contains("doesn't trust")))
            })
    };
    let said = fake.wait_call(30, untrusted).2;
    assert_eq!(said["cannot_start"], "not-trusted", "{said}");
    let home = std::env::var("HOME").unwrap_or_default();
    if home.len() > 1 {
        assert!(
            !said["conditions"].to_string().contains(&format!("{home}/")),
            "{said}"
        );
    }
    let before = fake.calls("/api/runner/report").len();
    trust(&r.home);
    // Only what's reported after the trust counts.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let reports = fake.calls("/api/runner/report");
        if reports[before..]
            .iter()
            .any(|c| c.2["conditions"].is_array() && !untrusted(c) && c.2["cannot_start"].is_null())
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "still said: {:?}",
            reports.last()
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// What githost chose is what Claude Code is started on, over the runner's own setting. A wake keeps
/// it, and a conversation resumed or restarted on another choice goes on with the new one.
#[test]
fn a_session_runs_on_the_model_and_effort_githost_chose() {
    let fake = Fake::start();
    fake.agent("mo", "x");
    let r = start_runner(
        &fake,
        json!({ "model": "claude-haiku-5-5", "effort": "low" }),
        json!({}),
    );
    let ran_on = |n: usize| {
        let all = std::fs::read_to_string(r.home.join("claude/fake/ran-on")).unwrap_or_default();
        all.lines().nth(n).unwrap_or("not launched").to_string()
    };
    std::fs::create_dir_all(r.home.join("agents/mo")).unwrap();
    std::fs::write(
        r.home.join("agents/mo/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    let chosen = |model: &str, effort: &str| json!({ "login": "mo", "name": "Mo", "email": "8+mo@noreply.githost.test", "budget": false, "model": model, "effort": effort });
    let asleep = |session: &str| {
        let path = format!("/api/runner/sessions/{session}/state");
        fake.wait_call(30, |c| c.1 == path && c.2["state"] == "asleep");
    };
    fake.push_job(json!({ "id": "m1", "kind": "start", "agent": chosen("claude-sonnet-5-5", "medium"), "session": "s-mo-1" }));
    let a = ack_of(&fake, "m1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let native = a["native_id"].as_str().unwrap().to_string();
    assert_eq!(ran_on(0), "claude-sonnet-5-5 medium");
    asleep("s-mo-1");
    fake.push_job(json!({ "id": "m2", "kind": "wake", "agent": chosen("claude-sonnet-5-5", "medium"), "session": "s-mo-1" }));
    assert_eq!(ack_of(&fake, "m2", 60)["ok"], true);
    assert_eq!(ran_on(1), "claude-sonnet-5-5 medium");
    fake.push_job(json!({ "id": "m3", "kind": "stop", "agent": { "login": "mo" }, "session": "s-mo-1", "by": "owner" }));
    assert_eq!(ack_of(&fake, "m3", 60)["ok"], true);
    fake.push_job(json!({ "id": "m4", "kind": "resume", "agent": chosen("claude-opus-5-5", "high"), "session": "s-mo-2", "resumes": "s-mo-1", "native_id": native, "by": "owner" }));
    let a = ack_of(&fake, "m4", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(ran_on(2), "claude-opus-5-5 high");
    // Restarted on another while the old session is still held (githost#1185): one job ends it and goes on.
    asleep("s-mo-2");
    let native = a["native_id"].as_str().unwrap().to_string();
    fake.push_job(json!({ "id": "m4b", "kind": "fresh", "agent": chosen("claude-sonnet-5-5", "medium"), "session": "s-mo-3", "ends": "s-mo-2", "resumes": "s-mo-2", "native_id": native, "by": "owner" }));
    let a = ack_of(&fake, "m4b", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(ran_on(3), "claude-sonnet-5-5 medium");
    // On another effort alone, the same.
    asleep("s-mo-3");
    let native = a["native_id"].as_str().unwrap().to_string();
    fake.push_job(json!({ "id": "m4c", "kind": "fresh", "agent": chosen("claude-sonnet-5-5", "high"), "session": "s-mo-4", "ends": "s-mo-3", "resumes": "s-mo-3", "native_id": native, "by": "owner" }));
    let a = ack_of(&fake, "m4c", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(ran_on(4), "claude-sonnet-5-5 high");
    // Nothing chosen (an older githost): the runner's own setting.
    fake.agent("no", "x");
    fake.push_job(
        json!({ "id": "m5", "kind": "start", "agent": { "login": "no" }, "session": "s-no-1" }),
    );
    assert_eq!(ack_of(&fake, "m5", 60)["ok"], true);
    assert_eq!(ran_on(5), "claude-haiku-5-5 low");
}

/// A wake with nothing to say goes on in a copy that takes no turn and writes no file. The next
/// wake resumes the conversation that has one: resumed by the empty copy's id, Claude Code makes
/// another empty copy, which never takes the turn a waiting message needs (run.githost.ai, rr-e:
/// woken every 15 s, never answering).
#[test]
fn a_wake_after_a_copy_that_wrote_nothing_resumes_the_conversation_it_copied() {
    let fake = Fake::start();
    fake.agent("cz", "x");
    let r = start_runner(
        &fake,
        json!({ "resume_repeats_flags": true }),
        json!({ "resumeCopy": true, "copyQuietly": true, "resumeQuiet": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/cz")).unwrap();
    std::fs::write(
        r.home.join("agents/cz/.fake-claude.json"),
        json!({ "idleMs": 4_000 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "z1", "kind": "start", "agent": { "login": "cz" }, "session": "s-cz-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "z1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    let asleep = |n: usize| {
        // A copy that says nothing and is gone before it's ever listed counts as coming up for a minute.
        for _ in 0..900 {
            let told = fake
                .calls("/api/runner/sessions/s-cz-1/state")
                .iter()
                .filter(|c| c.2["state"] == "asleep")
                .count();
            if told >= n {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        panic!("never asleep {n} times");
    };
    asleep(1);
    fake.push_job(
        json!({ "id": "z2", "kind": "wake", "agent": { "login": "cz" }, "session": "s-cz-1" }),
    );
    let a = ack_of(&fake, "z2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_ne!(a["native_id"].as_str().unwrap(), first, "a copy, quietly");
    asleep(2);
    fake.push_job(
        json!({ "id": "z3", "kind": "wake", "agent": { "login": "cz" }, "session": "s-cz-1" }),
    );
    let a = ack_of(&fake, "z3", 60);
    assert_eq!(a["ok"], true, "{a}");
    let resumes = std::fs::read_to_string(r.home.join("claude/fake/resumes")).unwrap();
    let asked: Vec<&str> = resumes.lines().collect();
    assert_eq!(
        asked,
        vec![first.as_str(), first.as_str()],
        "each wake goes on from the conversation with a file, never the empty copy"
    );
}

#[test]
fn a_remove_job_frees_a_folder_inside_the_agents_and_nothing_outside() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/ivy");
    std::fs::create_dir_all(folder.join("old/.git/objects")).unwrap();
    std::fs::write(folder.join("old/.git/objects/pack"), vec![7u8; 64 << 10]).unwrap();
    std::fs::write(folder.join("keep.txt"), "kept\n").unwrap();
    // Outside the agent's folder: a link to it is removed, never what it points at.
    let outside = r.home.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("precious"), "not the agent's\n").unwrap();
    std::os::unix::fs::symlink(&outside, folder.join("link")).unwrap();

    let push = |id: &str, path: &str| {
        fake.push_job(json!({ "id": id, "kind": "remove", "agent": { "login": "ivy" }, "session": "", "path": path, "by": "owner" }));
        ack_of(&fake, id, 60)
    };
    let a = push("rm1", "old");
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["reclaimed"]["bytes"].as_u64().unwrap() >= 64 << 10, "{a}");
    assert!(!folder.join("old").exists());
    assert!(folder.join("keep.txt").exists(), "the agent's folder stays");

    // Through a link to outside: refused, its target untouched.
    let a = push("rm1b", "link/precious");
    assert_eq!(a["ok"], false, "{a}");
    assert!(outside.join("precious").exists());

    let a = push("rm2", "link");
    assert_eq!(a["ok"], true, "{a}");
    assert!(std::fs::symlink_metadata(folder.join("link")).is_err());
    assert!(
        outside.join("precious").exists(),
        "a link's target outside is untouched"
    );

    // Past the folder, or the folder itself: refused, nothing removed.
    for (id, path) in [("rm3", "../outside"), ("rm4", "."), ("rm5", "keep.txt/..")] {
        let a = push(id, path);
        assert_eq!(a["ok"], false, "{path}: {a}");
    }
    assert!(outside.join("precious").exists() && folder.join("keep.txt").exists());

    // Not there: done, nothing freed.
    let a = push("rm6", "gone");
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["reclaimed"]["bytes"], 0);

    // Another agent's folder beside this one, through a link: refused, untouched.
    let sibling = r.home.join("agents/joe");
    std::fs::create_dir_all(sibling.join("work")).unwrap();
    std::fs::write(sibling.join("work/mine.txt"), "joe's\n").unwrap();
    std::os::unix::fs::symlink("../joe", folder.join("joe")).unwrap();
    for (id, path) in [("rm7", "joe/work"), ("rm8", "joe/work/mine.txt")] {
        let a = push(id, path);
        assert_eq!(a["ok"], false, "{path}: {a}");
    }
    assert!(sibling.join("work/mine.txt").exists());
    // A link inside the folder is no way through either: nothing is removed through a link.
    std::fs::create_dir_all(folder.join("real/sub")).unwrap();
    std::os::unix::fs::symlink("real", folder.join("alias")).unwrap();
    let a = push("rm9", "alias/sub");
    assert_eq!(a["ok"], false, "{a}");
    assert!(folder.join("real/sub").is_dir());
    let a = push("rm10", "real/sub");
    assert_eq!(a["ok"], true, "{a}");
    assert!(!folder.join("real/sub").exists() && folder.join("real").is_dir());
}

#[test]
fn a_stop_answers_when_nothing_can_be_written() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("kim", "x");
    let url = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/kim");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "waitFor": ["work"], "write": { "work/new.txt": "not committed\n" }, "stayAlive": true, "idleMs": 500 })
            .to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "k1", "kind": "start", "agent": { "login": "kim" }, "session": "s-kim-1", "repos": [{ "url": url }] }));
    assert_eq!(ack_of(&fake, "k1", 60)["ok"], true);
    let until = Instant::now() + Duration::from_secs(60);
    while !folder.join("work/new.txt").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    // As on a full disk: nothing new can be written in githostd's home or the agent's folder.
    let mode = |p: &Path, m: u32| {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap();
    };
    struct Back(Vec<PathBuf>);
    impl Drop for Back {
        fn drop(&mut self) {
            for p in &self.0 {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
    let locked = vec![
        r.home.clone(),
        folder.clone(),
        folder.join("work"),
        folder.join("work/.git"),
    ];
    for p in &locked {
        mode(p, 0o555);
    }
    let _back = Back(locked);
    fake.push_job(json!({ "id": "k2", "kind": "stop", "agent": { "login": "kim" }, "session": "s-kim-1", "by": "owner" }));
    let a = ack_of(&fake, "k2", 120);
    assert_eq!(
        a["ok"], true,
        "the stop is answered, and the session ends: {a}"
    );
}

/// Remote Control, as its owner turns it on and off: a session under it is launched with
/// `--remote-control <login>`, and every wake says it again (a resume doesn't keep it); without
/// githost's plugin, which is then the only thing holding its spend to its budget, it isn't
/// launched at all.
#[test]
fn a_session_under_remote_control_says_so_at_each_launch_and_needs_the_plugin() {
    let fake = Fake::start();
    fake.agent("rhea", "x");
    let job = |id: &str, kind: &str, session: &str, rc: bool| json!({ "id": id, "kind": kind, "agent": { "login": "rhea", "budget": false, "remote_control": rc }, "session": session });
    let roster = |r: &Runner| -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap()
    };
    let asleep = |session: &'static str| {
        move |c: &(String, String, serde_json::Value)| {
            c.1 == format!("/api/runner/sessions/{session}/state") && c.2["state"] == "asleep"
        }
    };

    // No plugin: refused, saying why.
    {
        let r = start_runner(&fake, json!({ "plugin_dir": NO_PLUGIN }), json!({}));
        fake.push_job(job("n1", "start", "s-rhea-0", true));
        let a = ack_of(&fake, "n1", 60);
        assert_eq!(a["ok"], false, "{a}");
        assert!(
            a["error"].as_str().unwrap().contains("githost's plugin"),
            "{a}"
        );
        drop(r);
    }

    let r = start_runner(
        &fake,
        json!({ "plugin_dir": plugin(), "wake_check_secs": 15 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/rhea")).unwrap();
    std::fs::write(
        r.home.join("agents/rhea/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(job("r1", "start", "s-rhea-1", true));
    let a = ack_of(&fake, "r1", 60);
    assert_eq!(a["ok"], true);
    // Its link, from its terminal, for githost to show the owner.
    let link = a["remote_control_url"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(link.starts_with("https://claude.ai/code/session_"), "{a}");
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");
    let resumes =
        || std::fs::read_to_string(r.home.join("claude/fake/resumes")).unwrap_or_default();

    // Woken with nothing to tell it: respawned, so the owner's link stays the same.
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r2", "wake", "s-rhea-1", true));
    let a = ack_of(&fake, "r2", 60);
    assert_eq!(
        (a["ok"].clone(), a["remote_control_url"].as_str()),
        (json!(true), Some(link.as_str())),
        "{a}"
    );
    assert!(resumes().starts_with("respawn "), "{}", resumes());
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");

    // Where it can't be respawned (a new container without its record): resumed, under Remote
    // Control still, with a new link said.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "failRespawn": true }).to_string(),
    )
    .unwrap();
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r2b", "wake", "s-rhea-1", true));
    let a = ack_of(&fake, "r2b", 60);
    assert_eq!(a["ok"], true, "{a}");
    let again = a["remote_control_url"].as_str().unwrap_or_default();
    assert!(
        again.starts_with("https://claude.ai/code/session_") && again != link,
        "{a}"
    );
    assert_eq!(
        resumes()
            .lines()
            .filter(|l| !l.starts_with("respawn "))
            .count(),
        1,
        "{}",
        resumes()
    );
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");

    // Turned off by its owner: the next wake runs without it.
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r3", "wake", "s-rhea-1", false));
    let a = ack_of(&fake, "r3", 60);
    assert!(
        a["ok"] == true && a.get("remote_control_url").is_none(),
        "{a}"
    );
    fake.wait_call(60, asleep("s-rhea-1"));
    assert!(
        roster(&r)[0]["flags"].get("remoteControl").is_none(),
        "{}",
        roster(&r)
    );
}

/// Whether a session's Remote Control link is live is a fact of its own in the report: sent as it
/// changes, with since when and why, and not again while it stays so.
#[test]
fn a_remote_control_link_that_ends_is_reported_as_it_ends_and_as_its_back() {
    let fake = Fake::start();
    fake.agent("rhea", "x");
    let r = start_runner(
        &fake,
        json!({ "plugin_dir": plugin(), "link_look_secs": 1 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/rhea")).unwrap();
    std::fs::write(
        r.home.join("agents/rhea/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "l1", "kind": "start", "agent": { "login": "rhea", "budget": false, "remote_control": true }, "session": "s-rhea-1" }));
    let url = ack_of(&fake, "l1", 60)["remote_control_url"].clone();
    let link = |live: bool| {
        let c = fake.wait_call(60, move |c| {
            c.1 == "/api/runner/report" && c.2["sessions"][0]["remote_control_link"]["live"] == live
        });
        c.2["sessions"][0].clone()
    };
    let up = link(true);
    assert!(up["remote_control_link"].get("cause").is_none(), "{up}");
    let since = |s: &serde_json::Value| s["remote_control_link"]["since"].as_i64().unwrap();

    let knobs = r.home.join("claude/fake/knobs.json");
    std::fs::write(
        &knobs,
        json!({ "linkEnds": "Remote Control stopped: the app is signed out of Claude" })
            .to_string(),
    )
    .unwrap();
    let down = link(false);
    assert_eq!(down["remote_control_link"]["cause"], "signed-out", "{down}");
    assert_eq!(down["state"], "running", "{down}");
    assert_eq!(down["remote_control_url"], url, "the link it had: {down}");
    assert!(since(&down) >= since(&up));

    // Still down: looked at again, and nothing more to say.
    fake.state.0.lock().unwrap().calls.clear();
    std::thread::sleep(Duration::from_secs(5));
    let more = fake.state.0.lock().unwrap().calls.clone();
    assert!(
        more.iter()
            .filter(|c| c.1 == "/api/runner/report")
            .all(|c| since(&c.2["sessions"][0]) == since(&down)),
        "{more:?}"
    );

    std::fs::write(&knobs, "{}").unwrap();
    let back = link(true);
    assert!(since(&back) > since(&down), "{back}");
}

/// An agent's container: the real binary as the container runs it, its whole home a folder the test
/// wipes between two of them, and the fake's `/disk` what's kept.
struct Contained {
    child: Child,
    person: PathBuf,
}

impl Drop for Contained {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = Command::new(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts"))
            .arg("reap")
            .env("CLAUDE_CONFIG_DIR", self.person.join(".claude"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if std::thread::panicking() {
            let said = std::fs::read_to_string(self.person.with_extension("log"));
            eprintln!("--- container log ---\n{}", said.unwrap_or_default());
        }
        // What a killed githostd had started can still be writing here, and a file made while the folder is
        // being removed keeps it.
        let until = Instant::now() + Duration::from_secs(10);
        while self.person.exists() && Instant::now() < until {
            if std::fs::remove_dir_all(&self.person).is_err() {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

impl Contained {
    fn start(fake: &Fake, person: &Path) -> Contained {
        Contained::start_as(fake, person, &[])
    }

    fn start_as(fake: &Fake, person: &Path, env: &[(&str, &str)]) -> Contained {
        let claude = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts");
        let bin = person.join(".cache/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(claude, bin.join("claude")).unwrap();
        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let child = Command::new(program())
            .args(["container", "--home"])
            .arg(person.join(".githostd"))
            .env("HOME", person)
            .env("PATH", path)
            .env("CLAUDE_CONFIG_DIR", person.join(".claude"))
            .env("GITHOSTD_TOKEN", &fake.runner_token)
            .env("GITHOST_URL", &fake.url)
            .env("GITHOST_GATEWAY", &fake.url)
            .env("GITHOSTD_PLUGIN_DIR", plugin())
            .env("GITHOSTD_TICK_SECS", "1")
            .env("GITHOSTD_IDLE_SECS", "2")
            // The agents' sandbox refuses to bind Unix sockets.
            .env("GITHOSTD_HELPER", "tcp:127.0.0.1:0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .envs(env.iter().copied())
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(person.with_extension("log")).unwrap())
            .spawn()
            .unwrap();
        Contained {
            child,
            person: person.into(),
        }
    }

    fn folder(&self, login: &str) -> PathBuf {
        self.person.join(".githostd/agents").join(login)
    }

    /// It has nothing left to do, so it goes, its home saved; and its disk goes with it.
    fn sleeps(mut self) -> PathBuf {
        let until = Instant::now() + Duration::from_secs(60);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < until, "the container never went");
            std::thread::sleep(Duration::from_millis(100));
        }
        self.person.clone()
    }
}

/// A clone of `url` at `dir`, its remote githost's URL with no credential in it.
fn clone_at(url: &str, login: &str, token: &str, dir: &Path) {
    let authed = url.replacen("http://", &format!("http://{login}:{token}@"), 1);
    git(
        dir.parent().unwrap(),
        &["clone", "-q", &authed, dir.to_str().unwrap()],
    );
    git(dir, &["remote", "set-url", "origin", url]);
}

/// The trust an agent's own folder has from the one all agents work in can be written away too (githost#1053).
#[test]
fn a_launch_in_an_agents_own_folder_is_asked_again_where_its_trust_was_written_away() {
    let fake = Fake::start();
    fake.agent("wren", "unused-until-minted");
    let person = home();
    let fakes = person.join(".claude/fake");
    std::fs::create_dir_all(&fakes).unwrap();
    std::fs::write(
        fakes.join("knobs.json"),
        json!({ "losesTrust": 2 }).to_string(),
    )
    .unwrap();
    let _c = Contained::start(&fake, &person);
    fake.push_job(
        json!({ "id": "j1", "kind": "start", "agent": { "login": "wren" }, "session": "s-1" }),
    );
    let a = ack_of(&fake, "j1", 60);
    let lost = std::fs::read(fakes.join("trust-lost")).unwrap_or_default();
    assert_eq!((&a["ok"], lost.len()), (&json!(true), 2), "{a}");
}

/// Claude Code's first run on a new machine takes seconds, its program read from a disk nothing has read yet
/// (githost#856): an agent's start doesn't wait for that one, and githost hears its version once it's over.
#[test]
fn an_agent_starts_on_a_new_machine_while_claude_codes_first_run_goes_on() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("wren", "unused-until-minted");
    let person = home();
    let (bin, go) = (person.join(".cache/slow"), person.join(".cache/go"));
    std::fs::create_dir_all(&bin).unwrap();
    // The first run is the one with a settings folder of its own.
    let script = format!(
        "#!/bin/sh\nif [ \"$CLAUDE_CONFIG_DIR\" != '{}' ]; then until [ -e '{}' ]; do sleep 0.1; done; fi\nexec '{}' \"$@\"\n",
        person.join(".claude").display(),
        go.display(),
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fake-claude.ts")
            .display()
    );
    std::fs::write(bin.join("claude"), script).unwrap();
    std::fs::set_permissions(bin.join("claude"), PermissionsExt::from_mode(0o755)).unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let c = Contained::start_as(&fake, &person, &[("PATH", &path)]);
    fake.push_job(
        json!({ "id": "j1", "kind": "start", "agent": { "login": "wren" }, "session": "s-1" }),
    );
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let records =
        || std::fs::read_to_string(person.join(".githostd/records.jsonl")).unwrap_or_default();
    assert!(!records().contains("claude_read_ms"), "{}", records());
    let version = |c: &(String, String, serde_json::Value)| {
        c.1 == "/api/runner/report" && c.2["versions"]["claude"].is_string()
    };
    assert!(!fake.state.0.lock().unwrap().calls.iter().any(version));
    std::fs::write(&go, "").unwrap();
    fake.wait_call(30, version);
    assert!(records().contains("claude_read_ms"));
    c.sleeps();
}

/// An agent's own machine may start long before a session does (githost#815): each one has the agent's secrets as
/// githost says them at its launch, for its commands and for its hooks and MCP servers, whatever the machine or the
/// session before had.
#[test]
fn an_agents_secrets_are_those_of_each_launch_not_of_its_machines_start() {
    let fake = Fake::start();
    fake.agent("wren", "unused-until-minted");
    // Asked beside the session's token, not after it: a start waits for the slower of the two, not for both.
    fake.state.0.lock().unwrap().tokens_wait = true;
    let gives = |session: &str, zone: &str, secrets: serde_json::Value| {
        fake.state.0.lock().unwrap().agents_secrets.insert(
            session.into(),
            (200, json!({ "secrets": secrets, "left": [], "zone": zone })),
        );
    };
    // Its person has traveled between the two: each session keeps the clock of its own launch (githost#864), though
    // Claude Code's daemon was started once.
    let (kathmandu, denver) = ("Asia/Kathmandu", "America/Denver");
    gives(
        "s-1",
        kathmandu,
        json!({ "ONE": "first", "TWO": "changed" }),
    );
    gives("s-2", denver, json!({ "TWO": "again" }));
    let person = home();
    let c = Contained::start_as(
        &fake,
        &person,
        &[
            ("ZERO", "at-start"),
            ("TWO", "at-start"),
            ("GITHOST_SECRET_ENV", "ZERO TWO"),
        ],
    );
    let folder = c.folder("wren");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({
            "sh": ["(env; echo WHOLE=1) > servers-$GITHOST_SESSION.txt; . \"$CLAUDE_ENV_FILE\"; (env; echo WHOLE=1) > commands-$GITHOST_SESSION.txt"],
            "idleMs": 500
        })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "wren", "name": "wren", "email": "7+a@noreply.githost.test" });
    let mut before: Vec<PathBuf> = Vec::new();
    for (session, has) in [
        // Set empty where the machine had one it isn't given.
        (
            "s-1",
            &["ONE=first", "TWO=changed", "TZ=Asia/Kathmandu", "ZERO="][..],
        ),
        (
            "s-2",
            &["ONE=", "TWO=again", "TZ=America/Denver", "ZERO="][..],
        ),
    ] {
        // As githost gives them, one once the other is answered. A visit keeps the machine up in between.
        if session == "s-2" {
            fake.push_job(json!({ "id": "visit", "kind": "open", "agent": agent }));
            ack_of(&fake, "visit", 60);
            fake.push_job(
                json!({ "id": "stop", "kind": "stop", "agent": agent, "session": "s-1" }),
            );
            assert_eq!(ack_of(&fake, "stop", 60)["ok"], true);
        }
        fake.push_job(
            json!({ "id": session, "kind": "start", "agent": agent, "session": session, "repos": [] }),
        );
        let a = ack_of(&fake, session, 60);
        assert_eq!(a["ok"], true, "{a}");
        let until = Instant::now() + Duration::from_secs(60);
        let seen: Vec<PathBuf> = loop {
            let new: Vec<PathBuf> = std::fs::read_dir(&folder)
                .unwrap()
                .map(|e| e.unwrap().path())
                .filter(|p| p.extension().is_some_and(|x| x == "txt") && !before.contains(p))
                .filter(|p| std::fs::read_to_string(p).unwrap().contains("WHOLE=1"))
                .collect();
            if new.len() == 2 {
                break new;
            }
            assert!(Instant::now() < until, "{session}: {new:?}");
            std::thread::sleep(Duration::from_millis(50));
        };
        for p in &seen {
            let env = std::fs::read_to_string(p).unwrap();
            let secrets: Vec<&str> = env
                .lines()
                .filter(|l| {
                    ["ZERO=", "ONE=", "TWO=", "TZ="]
                        .iter()
                        .any(|k| l.starts_with(k))
                })
                .collect();
            let mut sorted = secrets.clone();
            sorted.sort_unstable();
            assert_eq!(sorted, has, "{session}: {}", p.display());
            // An agent's own machine: nothing asks about data rules, and the plugin keeps its timers on githost.
            assert!(!env.contains("GITHOST_DATA_RULES="), "{session}");
        }
        before.extend(seen);
    }
    let g = fake.state.0.lock().unwrap();
    assert!(!g.calls.iter().any(|(how, _, _)| how == "LATE"));
}

/// A person's codespace starts with their secrets, named apart from an agent's (program#474): what runs
/// as them has them, and an agent they let work there isn't given them. It has its own, asked for by its
/// session as it's launched, and is told by name which it isn't given. One whose secrets githost can't
/// answer for just now starts once it can, and one it refuses doesn't start.
#[test]
fn a_persons_secrets_are_for_what_runs_as_them_and_an_agent_there_has_its_own() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("wren", "unused-until-minted");
    fake.agent("mara", "unused-until-minted");
    fake.agent("finch", "unused-until-minted");
    {
        let mut g = fake.state.0.lock().unwrap();
        g.agents_secrets.insert(
            "s-wren".into(),
            (
                200,
                json!({
                    "secrets": { "DB_URL": "postgres://its-own", "MINE": "wren's" },
                    "left": [{ "name": "NPM_TOKEN", "why": "held-back" }]
                }),
            ),
        );
        g.agents_secrets.insert(
            "s-mara".into(),
            (409, json!({ "message": "not its session" })),
        );
        g.agents_secrets
            .insert("s-finch".into(), (503, json!({ "message": "away" })));
        g.agent_keys.insert(
            "a5.7".into(),
            json!({ "name": "LATER_KEY", "standIn": "stand-in-for-later" }),
        );
        g.standing_by = Some(json!({ "on": true, "choice": 1 }));
        g.codespace = Some(json!({
            "name": "cs1", "login": "ada", "repository": null, "devcontainer": null,
            "git": { "name": "Ada", "email": "1+ada@noreply.githost.test" }
        }));
    }
    let person = home();
    // githostd names its person's commits in their own git config, as them: the git it runs says what it had.
    let seen = person.join("as-them.txt");
    let bin = person.join(".cache/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let real = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .unwrap();
    std::fs::write(
        bin.join("git"),
        format!(
            "#!/bin/sh\n[ \"$*\" = 'config --global --get user.name' ] && env > '{}'\nexec '{}' \"$@\"\n",
            seen.display(),
            String::from_utf8(real.stdout).unwrap().trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(bin.join("git"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let c = Contained::start_as(
        &fake,
        &person,
        &[
            ("GITHOST_MACHINE", "codespace"),
            ("MINE", "made-up-value"),
            ("GITHOST_PERSONS_SECRET_ENV", "MINE"),
        ],
    );
    let folder = c.folder("wren");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({
            // As Claude Code runs a command: what its settings name is sourced first.
            // Before that it has what its hooks and MCP servers have.
            "sh": ["env > servers-seen.txt; [ -z \"$CLAUDE_ENV_FILE\" ] || . \"$CLAUDE_ENV_FILE\"; env > env-seen.txt"],
            "idleMs": 500
        })
        .to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "wren", "name": "wren", "email": "7+a@noreply.githost.test" }, "session": "s-wren", "repos": [] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let read = |at: &Path| {
        let until = Instant::now() + Duration::from_secs(60);
        loop {
            // The last thing `env` writes may still be coming: it's whole once it has a session's or a shell's PATH.
            let env = std::fs::read_to_string(at).unwrap_or_default();
            if env.lines().any(|l| l.starts_with("PATH=")) {
                std::thread::sleep(Duration::from_millis(200));
                return std::fs::read_to_string(at).unwrap();
            }
            assert!(Instant::now() < until, "{} never came", at.display());
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let of_agent = read(&folder.join("env-seen.txt"));
    for seen in [&of_agent, &read(&folder.join("servers-seen.txt"))] {
        assert!(!seen.contains("made-up-value"), "{seen}");
        for own in ["DB_URL=postgres://its-own", "MINE=wren's"] {
            assert!(seen.lines().any(|l| l == own), "{seen}");
        }
    }
    // A saved key given to it while it works is in the next command it runs, and one it isn't given is said so.
    let give = |job: &str, id: &str, name: &str| {
        fake.push_job(json!({
            "id": job, "kind": "key", "session": "s-wren",
            "agent": { "login": "wren", "name": "wren", "email": "7+a@noreply.githost.test" },
            "key": { "id": id, "name": name, "asked": true }
        }));
        ack_of(&fake, job, 60)
    };
    let set = give("k1", "a5.7", "LATER_KEY");
    assert_eq!((&set["ok"], &set["key"]), (&json!(true), &json!("set")));
    // Given again, as when the answer that time was lost: it says so of what it has.
    assert_eq!(give("k2", "a5.7", "LATER_KEY")["key"], "already");
    let refused = give("k3", "a5.9", "OTHER");
    assert_eq!(
        (&refused["ok"], &refused["key"]),
        (&json!(false), &json!("not-given"))
    );
    let sourced = of_agent
        .lines()
        .find_map(|l| l.strip_prefix("CLAUDE_ENV_FILE="))
        .unwrap();
    let next = Command::new("sh")
        .args([
            "-ec",
            ". \"$1\"; echo \"$MINE $LATER_KEY $OTHER\"",
            "sh",
            sourced,
        ])
        .env_remove("OTHER")
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8(next.stdout).unwrap(),
        "wren's stand-in-for-later \n"
    );
    // What it was told, as its conversation has it.
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        let g = fake.state.0.lock().unwrap();
        let said = g.transcripts.get("s-wren").cloned().unwrap_or_default();
        drop(g);
        let said = String::from_utf8_lossy(&said).into_owned();
        if said.contains("`NPM_TOKEN`") {
            break;
        }
        assert!(Instant::now() < until, "{said}");
        std::thread::sleep(Duration::from_millis(100));
    }
    fake.push_job(json!({ "id": "j2", "kind": "start", "agent": { "login": "mara", "name": "mara", "email": "8+a@noreply.githost.test" }, "session": "s-mara", "repos": [] }));
    let refused = ack_of(&fake, "j2", 60);
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused.to_string().contains("its secrets couldn't be read"),
        "{refused}"
    );
    assert_eq!(refused["cause"], "secrets-unread", "{refused}");
    fake.push_job(json!({ "id": "j3", "kind": "start", "agent": { "login": "finch", "name": "finch", "email": "9+a@noreply.githost.test" }, "session": "s-finch", "repos": [] }));
    let asked = |g: &support::State| {
        g.calls
            .iter()
            .filter(|(_, path, _)| path == "/agent-secrets/s-finch")
            .count()
    };
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        let mut g = fake.state.0.lock().unwrap();
        if asked(&g) >= 2 {
            g.agents_secrets.remove("s-finch");
            break;
        }
        drop(g);
        assert!(Instant::now() < until, "it was never asked again");
        std::thread::sleep(Duration::from_millis(50));
    }
    let started = ack_of(&fake, "j3", 60);
    assert_eq!(started["ok"], true, "{started}");
    let of_person = read(&seen);
    assert!(
        of_person.lines().any(|l| l == "MINE=made-up-value"),
        "{of_person}"
    );
    assert!(!of_person.contains("_SECRET_ENV="), "{of_person}");
    assert!(!of_person.contains("its-own"), "{of_person}");
}

/// A person's codespace has its repository's files first and its history after, before the repository's own setup
/// (program#489): over HTTP, with the person's own credential, as from githost.
#[test]
fn a_codespaces_files_come_first_and_its_history_before_its_setup() {
    let said = a_codespace_on(&["two", "three"]);
    assert!(
        said.contains("Bringing the rest of harbor's history"),
        "{said}"
    );
    assert!(said.contains("Its history is all here"), "{said}");
}

/// One whose branch is all there at once still has its other branches and its tags.
#[test]
fn a_codespace_on_a_short_branch_has_the_others_too() {
    let said = a_codespace_on(&[]);
    assert!(!said.contains("Bringing the rest"), "{said}");
}

/// Opened on `harbor`, with these commits after its first, which is tagged, and a branch `tide` of one more commit;
/// checked once its setup is done. Its log.
fn a_codespace_on(commits: &[&str]) -> String {
    let fake = Fake::start();
    fake.repo("harbor");
    fake.agent("ada", "ghm_theirs");
    let seed = fake.bare("seed");
    let origin = fake.bare("harbor");
    git(
        origin.parent().unwrap(),
        &[
            "clone",
            "-q",
            origin.to_str().unwrap(),
            seed.to_str().unwrap(),
        ],
    );
    git(&seed, &["tag", "v1"]);
    for n in commits {
        std::fs::write(seed.join("README.md"), n).unwrap();
        git(&seed, &["commit", "-qam", n]);
    }
    git(&seed, &["checkout", "-q", "-b", "tide"]);
    std::fs::write(seed.join("tide.txt"), "in").unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-qm", "tide"]);
    git(&seed, &["push", "-q", "origin", "main", "tide", "v1"]);
    {
        let mut g = fake.state.0.lock().unwrap();
        g.persons_credential =
            Some(json!({ "token": "ghm_theirs", "expires_at": 4_000_000_000_u64, "login": "ada" }));
        g.codespace = Some(json!({
            "name": "cs1", "login": "ada", "repository": { "name": "harbor", "ref": "main" },
            "devcontainer": { "onCreateCommand": "git log --format=%s > ../seen && git branch -r >> ../seen && git tag >> ../seen" }
        }));
    }
    let person = home();
    let root = person.join("workspaces");
    let at = root.display().to_string();
    let _c = Contained::start_as(
        &fake,
        &person,
        &[
            ("GITHOST_MACHINE", "codespace"),
            ("GITHOSTD_WORKSPACES", &at),
            ("GITHOSTD_IDLE_SECS", "600"),
        ],
    );
    let kept = || -> serde_json::Value {
        std::fs::read(person.join(".githostd/own-codespace.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    };
    let log =
        || std::fs::read_to_string(person.join(".githostd/own-codespace.log")).unwrap_or_default();
    let until = Instant::now() + Duration::from_secs(60);
    while kept()["setup"]["state"] != "done" {
        assert!(Instant::now() < until, "{}\n{}", kept(), log());
        std::thread::sleep(Duration::from_millis(100));
    }
    let seen = std::fs::read_to_string(root.join("seen")).unwrap();
    for line in commits
        .iter()
        .copied()
        .chain(["seed", "  origin/main", "  origin/tide", "v1"])
    {
        assert!(seen.lines().any(|l| l == line), "{seen}\n{}", log());
    }
    let work = root.join("harbor");
    assert!(!work.join(".git/shallow").exists());
    assert!(!root.join(".codespaces/history").exists());
    git(&work, &["fsck", "--connectivity-only"]);
    log()
}

/// A closed codespace woken for its work alone (program#474): the person's clones, two of one
/// repository among them, go to the ref githost gave and the ones beside it, with the credential it
/// gave; a refused one is left on the disk with no bundle; and githostd takes no other job.
#[test]
fn a_closed_codespace_keeps_its_work_to_the_ref_it_is_given_and_takes_nothing_else() {
    let fake = Fake::start();
    fake.agent("mara", "keep-once");
    let work = fake.repo("work");
    let other = fake.repo("other");
    let clean = fake.repo("clean");
    let theirs = fake.repo("theirs");
    fake.refuse_pushes("other");
    fake.agent("someone", "theirs");
    let person = home();
    std::fs::create_dir_all(person.join("code")).unwrap();
    for name in ["shop", "shop2"] {
        let dir = person.join("code").join(name);
        clone_at(&work, "mara", "keep-once", &dir);
        std::fs::write(dir.join(format!("{name}.txt")), "not committed\n").unwrap();
    }
    git(&person.join("code/shop"), &["add", "shop.txt"]);
    git(&person.join("code/shop"), &["commit", "-qm", "unpushed"]);
    clone_at(&other, "mara", "keep-once", &person.join("other"));
    std::fs::write(person.join("other/x.txt"), "x\n").unwrap();
    clone_at(&clean, "mara", "keep-once", &person.join("clean"));
    clone_at(&theirs, "someone", "theirs", &person.join("theirs"));
    std::fs::write(person.join("theirs/y.txt"), "y\n").unwrap();
    clone_at(&theirs, "someone", "theirs", &person.join("theirs-clean"));
    // Clones whose remote isn't on githost: one with a commit it never pushed, one as it was fetched.
    for name in ["off", "off-clean"] {
        let dir = person.join(name);
        clone_at(&clean, "mara", "keep-once", &dir);
        git(
            &dir,
            &[
                "remote",
                "set-url",
                "origin",
                "https://bob:hunter2@example.test/bob/off.git",
            ],
        );
    }
    std::fs::write(person.join("off/z.txt"), "z\n").unwrap();
    git(&person.join("off"), &["add", "z.txt"]);
    git(&person.join("off"), &["commit", "-qm", "never pushed"]);
    // The keep's credential doesn't reach `theirs`.
    fake.only_repos("mara", &["work", "other", "clean"]);
    // Opened on `work`; refused, so its setup clones nothing here.
    fake.state.0.lock().unwrap().codespace = Some(
        json!({ "name": "cs1", "repository": { "name": "work", "ref": "main" }, "refused": "not in a test", "devcontainer": null }),
    );
    let _c = Contained::start_as(&fake, &person, &[("GITHOST_MACHINE", "codespace")]);
    let whole = "refs/heads/ended/mara/cs1/20261221T000000Z";
    fake.push_job(json!({ "id": "k1", "kind": "keep", "ref": whole, "token": "keep-once", "author": { "name": "mara", "email": "1+mara@noreply.githost.test" } }));
    let answer = fake.wait_call(120, |c| c.1 == "/api/runner/keep/k1").2;
    let clones = answer["clones"]
        .as_array()
        .unwrap_or_else(|| panic!("{answer}"));
    let of = |end: &str| {
        clones
            .iter()
            .find(|c| c["path"].as_str().is_some_and(|p| p.ends_with(end)))
            .unwrap_or_else(|| panic!("no {end} in {answer}"))
            .clone()
    };
    let shop = of("/code/shop");
    let shop2 = of("/code/shop2");
    assert_eq!(shop["kept"]["ref"], whole, "{answer}");
    assert_eq!(shop2["kept"]["ref"], format!("{whole}-shop2"), "{answer}");
    for (c, r) in [
        (&shop, whole.to_string()),
        (&shop2, format!("{whole}-shop2")),
    ] {
        let at = git(&fake.bare("work"), &["rev-parse", &r]);
        assert_eq!(at.trim(), c["kept"]["sha"].as_str().unwrap(), "{answer}");
    }
    let tree = git(&fake.bare("work"), &["ls-tree", "-r", "--name-only", whole]);
    assert!(tree.contains("shop.txt"), "{tree}");
    assert!(
        of("/other")["failed"]
            .as_str()
            .is_some_and(|w| w.contains("on the disk, which is kept")),
        "{answer}"
    );
    assert!(
        !person.join("other").join(ended_kept_dir()).exists(),
        "no bundle on a codespace"
    );
    assert_eq!(of("/clean")["nothing"], true, "{answer}");
    assert_eq!(shop["repository"], "work", "{answer}");
    // The codespace's own repository's clones say so, and only they.
    assert_eq!(shop["own"], true, "{answer}");
    assert_eq!(shop2["own"], true, "{answer}");
    for c in clones {
        if c["repository"] != "work" {
            assert!(c.get("own").is_none(), "{answer}");
        }
    }
    assert_eq!(of("/other")["repository"], "other", "{answer}");
    // githost won't take it, and nothing will change that: unkept, named by its repository.
    let theirs = of("/theirs");
    assert!(theirs["unkept"].is_string(), "{answer}");
    assert_eq!(theirs["repository"], "theirs", "{answer}");
    assert!(theirs.get("failed").is_none(), "{answer}");
    assert_eq!(of("/theirs-clean")["nothing"], true, "{answer}");
    // Off githost, read from its own last fetch: named by its remote, without the password.
    let off = of("/off");
    assert!(off["unkept"].is_string(), "{answer}");
    assert_eq!(off["url"], "https://example.test/bob/off.git", "{answer}");
    assert!(!answer.to_string().contains("hunter2"), "{answer}");
    assert_eq!(of("/off-clean")["nothing"], true, "{answer}");
    assert!(
        !clones
            .iter()
            .any(|c| c["path"].as_str().is_some_and(|p| p.contains(".githostd"))),
        "{answer}"
    );
    assert!(
        fake.calls("/api/runner/jobs/k1/ack").is_empty(),
        "a keep is answered once, at its own route"
    );
    // Nothing more is taken: the codespace rests once githost has the answer.
    fake.push_job(json!({ "id": "j2", "kind": "start", "agent": { "login": "kim", "name": "kim" }, "session": "s-kim" }));
    std::thread::sleep(Duration::from_secs(8));
    assert_eq!(
        fake.state.0.lock().unwrap().jobs.len(),
        1,
        "a job taken after a keep"
    );
}

/// What was saved before a delete is answered too late, and refused: its machine, which nobody pays for, takes nothing
/// after it all the same (githost#925).
#[test]
fn a_save_whose_answer_is_refused_leaves_its_machine_to_sleep() {
    let fake = Fake::start();
    fake.state.0.lock().unwrap().keeps_refused = true;
    fake.state.0.lock().unwrap().codespace = Some(
        json!({ "name": "cs1", "repository": { "name": "work", "ref": "main" }, "refused": "not in a test", "devcontainer": null }),
    );
    let _c = Contained::start_as(&fake, &home(), &[("GITHOST_MACHINE", "codespace")]);
    fake.push_job(json!({ "id": "k1", "kind": "keep", "downloads": "Quiet harbor", "author": { "name": "mara", "email": "1+mara@noreply.githost.test" } }));
    let answer = fake.wait_call(120, |c| c.1 == "/api/runner/keep/k1").2;
    assert!(answer["downloads"].is_array(), "{answer}");
    fake.push_job(json!({ "id": "j2", "kind": "start", "agent": { "login": "kim", "name": "kim" }, "session": "s-kim" }));
    std::thread::sleep(Duration::from_secs(8));
    assert_eq!(fake.calls("/api/runner/keep/k1").len(), 1, "asked again");
    assert_eq!(
        fake.state.0.lock().unwrap().jobs.len(),
        1,
        "a job taken after a save"
    );
}

/// Its person's access ended while an agent was at work there: what the agent wrote last is kept too, since it's
/// asleep before its work is read (githost#876).
#[test]
fn a_codespace_closed_with_an_agent_at_work_keeps_all_it_wrote() {
    let fake = Fake::start();
    fake.agent("mara", "keep-once");
    fake.agent("ivy", "x");
    let work = fake.repo("work");
    fake.state.0.lock().unwrap().codespace = Some(
        json!({ "name": "cs1", "repository": { "name": "work", "ref": "main" }, "refused": "not in a test", "devcontainer": null }),
    );
    fake.state.0.lock().unwrap().standing_by = Some(json!({ "on": true, "choice": 1 }));
    let person = home();
    let c = Contained::start_as(
        &fake,
        &person,
        &[
            ("GITHOST_MACHINE", "codespace"),
            ("GITHOSTD_IDLE_SECS", "3600"),
        ],
    );
    let folder = c.folder("ivy");
    std::fs::create_dir_all(&folder).unwrap();
    let writing = "while :; do echo more >> work/log; sleep 0.05; done";
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "waitFor": ["work"], "leave": ["/bin/sh", "-c", writing], "busyMs": 120_000 })
            .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "ivy", "name": "ivy", "email": "7+a@noreply.githost.test" });
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": agent, "session": "s-ivy", "repos": [{ "url": work }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let log = folder.join("work/log");
    let until = Instant::now() + Duration::from_secs(60);
    while std::fs::metadata(&log).map_or(0, |m| m.len()) < 100 {
        assert!(Instant::now() < until, "the agent never began to write");
        std::thread::sleep(Duration::from_millis(50));
    }
    let whole = "refs/heads/ended/mara/cs1/20261221T000000Z";
    fake.push_job(json!({ "id": "k1", "kind": "keep", "ref": whole, "token": "keep-once", "author": { "name": "mara", "email": "1+mara@noreply.githost.test" } }));
    let answer = fake.wait_call(120, |c| c.1 == "/api/runner/keep/k1").2;
    let at = answer["clones"]
        .as_array()
        .and_then(|c| c.iter().find_map(|c| c["kept"]["ref"].as_str()))
        .unwrap_or_else(|| panic!("nothing kept: {answer}"));
    let kept = git(&fake.bare("work"), &["show", &format!("{at}:log")]);
    let there = std::fs::read_to_string(&log).unwrap();
    assert_eq!(kept.lines().count(), there.lines().count(), "{answer}");
    // Told as cut off, so the agent goes on where it was if access comes back.
    let state = "/api/runner/sessions/s-ivy/state";
    assert!(
        fake.calls(state).iter().any(|c| c.2["state"] == "asleep"),
        "{:?}",
        fake.calls(state)
    );
}

fn ended_kept_dir() -> &'static str {
    githostd::ended::KEPT_DIR
}

/// Agent `login` started in a container with a clone of `work`, its session running `script`, then
/// asleep and its container gone: where its home was.
fn asleep_with_its_home_saved(fake: &Fake, login: &str, script: serde_json::Value) -> PathBuf {
    fake.agent(login, "x");
    let url = fake.repo("work");
    let c = Contained::start(fake, &home());
    let folder = c.folder(login);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(".fake-claude.json"), script.to_string()).unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": login, "name": login, "email": "7+a@noreply.githost.test" }, "session": format!("s-{login}"), "repos": [{ "url": url }] }));
    let a = ack_of(fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let state = format!("/api/runner/sessions/s-{login}/state");
    fake.wait_call(60, |c| c.1 == state && c.2["state"] == "asleep");
    let person = c.sleeps();
    assert!(!person.exists(), "its disk is gone");
    std::fs::create_dir_all(&person).unwrap();
    person
}

fn unpushed() -> serde_json::Value {
    json!({
        "waitFor": ["work"],
        "write": { "work/new.txt": "committed\n", "work/scratch.txt": "untracked\n" },
        "git": [["-C", "work", "add", "new.txt"], ["-C", "work", "commit", "-qm", "unpushed"]],
        "idleMs": 500
    })
}

/// `script`, gone from the agent's folder once it's read, so all that's there is the agent's work.
fn once(mut script: serde_json::Value) -> serde_json::Value {
    script["once"] = json!(true);
    script
}

/// Kim, asleep in Ada's codespace with uncommitted work in each of `clones`.
fn kim_in_a_codespace(fake: &Fake, clones: &[&str]) -> (Contained, PathBuf) {
    fake.agent("kim", "x");
    let repos: Vec<_> = clones
        .iter()
        .map(|n| json!({ "url": fake.repo(n) }))
        .collect();
    {
        let mut g = fake.state.0.lock().unwrap();
        g.standing_by = Some(json!({ "on": true, "choice": 1 }));
        g.codespace = Some(json!({
            "name": "cs1", "login": "ada", "repository": null, "devcontainer": null,
            "git": { "name": "Ada", "email": "1+ada@noreply.githost.test" }
        }));
    }
    let c = Contained::start_as(fake, &home(), &[("GITHOST_MACHINE", "codespace")]);
    let folder = c.folder("kim");
    std::fs::create_dir_all(&folder).unwrap();
    let write: serde_json::Map<String, serde_json::Value> = clones
        .iter()
        .map(|n| (format!("{n}/new.txt"), json!(format!("{n}\n"))))
        .collect();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "waitFor": clones, "write": write, "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "j1", "kind": "start", "agent": kim(), "session": "s-kim", "repos": repos }),
    );
    let a = ack_of(fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-kim/state" && c.2["state"] == "asleep"
    });
    (c, folder)
}

fn kim() -> serde_json::Value {
    json!({ "login": "kim", "name": "kim", "email": "7+a@noreply.githost.test" })
}

/// Kim is retired, as job `id`, and what githostd answers.
fn retire_kim(fake: &Fake, id: &str) -> serde_json::Value {
    fake.push_job(
        json!({ "id": id, "kind": "retire", "agent": kim(), "session": "s-kim", "by": "ada" }),
    );
    ack_of(fake, id, 60)
}

/// The branches an end left in `name`.
fn ended_in(fake: &Fake, name: &str) -> String {
    git(
        &fake.bare(name),
        &["for-each-ref", "--format=%(refname)", "refs/heads/ended"],
    )
}

/// A retired agent's work in its person's codespace: one clone's push is refused, so its folder stays; asked again,
/// that clone goes to the ref githost gives with what saves it, the other isn't pushed twice.
#[test]
fn a_retired_agents_work_left_in_a_codespace_is_saved_when_asked_again() {
    let fake = Fake::start();
    let (_c, folder) = kim_in_a_codespace(&fake, &["work", "other"]);
    fake.refuse_pushes("other");
    let first = retire_kim(&fake, "j2");
    assert_eq!(
        (&first["ok"], &first["work"]),
        (&json!(false), &json!("later")),
        "{first}"
    );
    assert!(folder.join("other/new.txt").exists(), "{first}");
    let work = ended_in(&fake, "work");
    assert_eq!(work.lines().count(), 1, "{work}");
    assert_eq!(ended_in(&fake, "other"), "");

    let to = "refs/heads/ended/kim/20270101T000000Z";
    {
        let mut g = fake.state.0.lock().unwrap();
        g.too_large.clear();
        g.saves_to = Some(to.into());
    }
    let again = retire_kim(&fake, "j3");
    assert_eq!(
        (&again["ok"], &again["work"]),
        (&json!(true), &json!("saved")),
        "{again}"
    );
    assert_eq!(ended_in(&fake, "other").trim(), to, "{again}");
    assert_eq!(
        git(&fake.bare("other"), &["show", &format!("{to}:new.txt")]),
        "other"
    );
    assert_eq!(
        ended_in(&fake, "work"),
        work,
        "saved already, and not pushed again"
    );
    let kept = again["kept"].as_array().unwrap();
    assert_eq!(kept.len(), 2, "{again}");
    assert!(kept.iter().all(|k| k["result"] == "kept"), "{again}");
    // In its person's codespace, the folder is theirs to delete (githost#778).
    assert!(folder.exists(), "{again}");
}

/// What asking again says of a clone it can't save: one that can't be read is tried again, and one of another host,
/// with work in it, never can be. A folder that isn't there is said not to be.
#[test]
fn a_retired_agents_clone_that_cant_be_saved_is_said_to_wait_or_to_stay() {
    let fake = Fake::start();
    let (_c, folder) = kim_in_a_codespace(&fake, &["work", "other"]);
    let config = folder.join("other/.git/config");
    let good = std::fs::read_to_string(&config).unwrap();
    std::fs::write(&config, "[core\n").unwrap();
    let first = retire_kim(&fake, "j2");
    assert_eq!(first["work"], "later", "{first}");
    let again = retire_kim(&fake, "j3");
    assert_eq!(
        (&again["ok"], &again["work"]),
        (&json!(false), &json!("later")),
        "{again}"
    );

    let url = good
        .lines()
        .find_map(|l| l.trim().strip_prefix("url = "))
        .unwrap();
    std::fs::write(
        &config,
        good.replace(url, "https://elsewhere.example/other.git"),
    )
    .unwrap();
    let left = retire_kim(&fake, "j4");
    assert_eq!(
        (&left["ok"], &left["work"]),
        (&json!(false), &json!("left")),
        "{left}"
    );
    assert!(folder.join("other/new.txt").exists());

    fake.push_job(json!({
        "id": "j5", "kind": "retire", "agent": { "login": "lee", "name": "lee" }, "session": "s-lee", "by": "ada"
    }));
    let none = ack_of(&fake, "j5", 60);
    assert_eq!(
        (&none["ok"], &none["work"]),
        (&json!(true), &json!("none")),
        "{none}"
    );
}

/// Retired once its session is over, so githost gives nothing to push with: a repository it made itself, with no
/// remote, has nowhere to go and stays with its folder, while one of githost's still waits.
#[test]
fn a_repository_with_nowhere_to_go_is_said_to_stay_though_its_session_is_over() {
    let fake = Fake::start();
    let (_c, folder) = kim_in_a_codespace(&fake, &["work"]);
    git(&folder, &["init", "-q", "notes"]);
    std::fs::write(folder.join("notes/tide.txt"), "in").unwrap();
    fake.refuse_pushes("work");
    let first = retire_kim(&fake, "j2");
    assert_eq!(first["work"], "later", "{first}");
    fake.state.0.lock().unwrap().no_tokens = true;
    let waits = retire_kim(&fake, "j3");
    assert_eq!(waits["work"], "later", "{waits}");
    std::fs::remove_dir_all(folder.join("work")).unwrap();
    let left = retire_kim(&fake, "j4");
    assert_eq!(left["work"], "left", "{left}");
    assert!(folder.join("notes/tide.txt").exists());
}

/// An agent went on somewhere else, and its codespace is asked for what it left there (githost#780). What couldn't be
/// pushed is tried again when it's asked again, and its folder stays, since it may come back; its retire then has
/// nothing left to push.
#[test]
fn what_an_agent_left_in_a_codespace_is_saved_and_its_folder_stays() {
    let fake = Fake::start();
    let (_c, folder) = kim_in_a_codespace(&fake, &["work", "other"]);
    fake.refuse_pushes("other");
    let save = |id: &str, session: &str| {
        fake.push_job(json!({ "id": id, "kind": "save", "agent": kim(), "session": session }));
        ack_of(&fake, id, 60)
    };
    // Another session of its is the one that works there: nothing is taken from under it.
    let works = save("j2", "s-before");
    assert_eq!(
        (&works["ok"], &works["kept"]),
        (&json!(true), &json!(null)),
        "{works}"
    );
    assert_eq!(ended_in(&fake, "work"), "");

    let first = save("j3", "s-kim");
    assert_eq!(first["work"], "later", "{first}");
    assert_eq!(ended_in(&fake, "work").lines().count(), 1, "{first}");
    fake.state.0.lock().unwrap().too_large.clear();
    let again = save("j4", "s-kim");
    assert_eq!(again["work"], "saved", "{again}");
    let branch = ended_in(&fake, "other");
    assert_eq!(
        git(
            &fake.bare("other"),
            &["show", &format!("{}:new.txt", branch.trim())]
        ),
        "other"
    );
    let log = git(
        &fake.bare("other"),
        &["log", "-1", "--format=%B", branch.trim()],
    );
    assert!(!log.contains("retired"), "{log}");
    assert!(folder.join("other/new.txt").exists());

    let retired = retire_kim(&fake, "j5");
    assert_eq!(
        (&retired["ok"], &retired["work"]),
        (&json!(true), &json!("saved")),
        "{retired}"
    );
    assert_eq!(ended_in(&fake, "work").lines().count(), 1, "{retired}");
    assert_eq!(ended_in(&fake, "other"), branch, "{retired}");
}

/// On githost's own machine, the container that comes up to save has the agent's session asleep still. Another machine
/// has just saved to a branch of the name this one would take: that one stays as it is.
#[test]
fn a_save_on_a_machine_githost_started_for_it_takes_a_branch_of_its_own() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "pia", unpushed());
    let folder = person.join(".githostd/agents/pia");
    // Every name of the next two minutes is another save's already.
    let bare = fake.bare("work");
    let theirs = git(&bare, &["rev-parse", "HEAD"]);
    let from = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let names: Vec<String> = (from..from + 120)
        .map(|at| format!("refs/heads/ended/pia/{}", githostd::util::stamp(at as i64)))
        .collect();
    for name in &names {
        git(&bare, &["update-ref", name, theirs.trim()]);
    }
    fake.push_job(json!({ "id": "j2", "kind": "save", "agent": { "login": "pia", "name": "pia" }, "session": "s-pia" }));
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "j2", 60);
    assert_eq!(
        (&a["ok"], &a["work"]),
        (&json!(true), &json!("saved")),
        "{a}"
    );
    let branch = a["kept"][0]["ref"].as_str().unwrap();
    assert!(branch.ends_with("Z-work"), "{a}");
    assert_eq!(
        git(&bare, &["show", &format!("{branch}:scratch.txt")]),
        "untracked"
    );
    for name in &names {
        assert_eq!(git(&bare, &["rev-parse", name]), theirs, "{name}");
    }
    assert!(folder.join("work/new.txt").exists(), "its folder stays");
    c.sleeps();
}

/// The clone `work` of `login` half way back: its folder beside is there, and its packs are held.
fn half_way(c: &Contained, login: &str) {
    let staging = c.folder(login).join(".work.githost-restoring");
    let until = Instant::now() + Duration::from_secs(30);
    while !staging.exists() {
        assert!(Instant::now() < until, "the clone never began coming back");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Every job githost has to give is taken.
fn all_taken(fake: &Fake) {
    let until = Instant::now() + Duration::from_secs(60);
    while !fake.state.0.lock().unwrap().jobs.is_empty() {
        assert!(Instant::now() < until, "a job was never taken");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_sleeping_agent_stopped_or_retired_keeps_the_work_of_a_clone_not_back_yet() {
    for kind in ["stop", "retire"] {
        let fake = Fake::start();
        let person = asleep_with_its_home_saved(&fake, "kim", once(unpushed()));
        let folder = person.join(".githostd/agents/kim");
        fake.hold_disk(Some(folder.join(".work.githost-restoring")));
        // The container comes up for this alone.
        let job = json!({ "id": "j2", "kind": kind, "agent": { "login": "kim", "name": "kim" }, "session": "s-kim", "by": "owner" });
        fake.push_job(job.clone());
        let c = Contained::start(&fake, &person);
        half_way(&c, "kim");
        all_taken(&fake);
        // Its lease lapsed meanwhile, so githost offers it again.
        fake.push_job(job);
        all_taken(&fake);
        std::thread::sleep(Duration::from_secs(2));
        assert!(
            fake.calls("/api/runner/jobs/j2/ack").is_empty(),
            "{kind}: answered before its clone was back"
        );
        assert!(!folder.join("work").exists());

        fake.hold_disk(None);
        let a = ack_of(&fake, "j2", 60);
        assert_eq!(a["ok"], true, "{kind}: {a}");
        let kept = a["kept"].as_array().unwrap();
        assert_eq!(kept.len(), 1, "{kind}: {a}");
        assert_eq!(
            (&kept[0]["repo"], &kept[0]["result"]),
            (&json!("work"), &json!("kept")),
            "{a}"
        );
        let bare = fake.bare("work");
        let branch = git(
            &bare,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads/ended/kim",
            ],
        );
        assert_eq!(branch.lines().count(), 1, "{kind}: {branch}");
        for (file, text) in [("new.txt", "committed"), ("scratch.txt", "untracked")] {
            assert_eq!(
                git(&bare, &["show", &format!("{branch}:{file}")]),
                text,
                "{kind}"
            );
        }
        if kind == "retire" {
            assert!(a["reclaimed"]["bytes"].as_u64().unwrap() > 0, "{a}");
            assert!(
                !folder.exists(),
                "a retired agent's folder goes, and nothing comes back into it"
            );
        }
        c.sleeps();
        assert_eq!(
            fake.calls("/api/runner/jobs/j2/ack").len(),
            1,
            "{kind}: answered once, by the one that did it"
        );
    }
}

/// A revoked agent, retired since (githost#846): githost gives its session no token ever again, so its own machine
/// bundles what it hadn't pushed for its person to download, and pushes nothing. That's so whether it was asleep as it
/// was revoked or its session was stopped there first.
#[test]
fn what_a_revoked_agent_left_is_its_persons_to_download_once_its_retired() {
    for stopped in [false, true] {
        let fake = Fake::start();
        let person = asleep_with_its_home_saved(&fake, "ivy", once(unpushed()));
        fake.refuse_tokens();
        let agent = json!({ "login": "ivy", "name": "ivy" });
        if stopped {
            fake.push_job(json!({ "id": "j2", "kind": "stop", "agent": agent, "session": "s-ivy", "by": "owner" }));
        }
        let c = Contained::start(&fake, &person);
        if stopped {
            assert!(ack_of(&fake, "j2", 60)["kept"][0]["bundle"].is_null());
        }
        fake.push_job(json!({ "id": "j3", "kind": "retire", "agent": agent, "session": "s-ivy", "by": "owner" }));
        let a = ack_of(&fake, "j3", 60);
        assert_eq!(a["ok"], false, "{a}");
        let k = &a["kept"][0];
        assert_eq!(
            (&k["repo"], &k["result"]),
            (&json!("work"), &json!("failed")),
            "{a}"
        );
        assert!(
            k["notes"][0]
                .as_str()
                .unwrap()
                .contains("ivy can't push anything any more"),
            "{a}"
        );
        let name = k["download"]["name"].as_str().unwrap();
        assert!(
            fake.state.0.lock().unwrap().disk.contains_key(name),
            "{name} is in its saved folder"
        );
        assert_eq!(ended_in(&fake, "work"), "");
        drop(c);
    }
}

/// A file too large to save with the rest of a clone's work would go with a retired agent's machine (githost#876): its
/// person downloads it, whether anything else was saved there, and whether its session was stopped there first.
#[test]
fn a_file_too_large_to_save_is_its_persons_to_download_once_its_agent_is_retired() {
    for (stopped, clean, committed) in [
        (false, false, false),
        (true, true, false),
        (true, false, true),
        (false, true, true),
    ] {
        let fake = Fake::start();
        let mut script = if clean {
            json!({ "waitFor": ["work"], "idleMs": 500 })
        } else {
            unpushed()
        };
        // Past what a push takes of one file.
        let mut sh = String::from("dd if=/dev/urandom of=work/video.raw bs=1000000 count=95");
        if committed {
            sh += " && git -C work add video.raw && git -C work -c user.name=ivy -c user.email=i@t commit -qm Film";
        }
        script["sh"] = json!([sh]);
        let person = asleep_with_its_home_saved(&fake, "ivy", once(script));
        let agent = json!({ "login": "ivy", "name": "ivy" });
        if stopped {
            fake.push_job(json!({ "id": "j2", "kind": "stop", "agent": agent, "session": "s-ivy", "by": "owner" }));
        }
        let c = Contained::start(&fake, &person);
        if stopped {
            ack_of(&fake, "j2", 60);
        }
        fake.push_job(json!({ "id": "j3", "kind": "retire", "agent": agent, "session": "s-ivy", "by": "owner" }));
        let a = ack_of(&fake, "j3", 60);
        assert_eq!(
            a["ok"], false,
            "stopped {stopped}, clean {clean}, committed {committed}: {a}"
        );
        let k = &a["kept"][0];
        assert_eq!(
            (&k["repo"], &k["result"]),
            (&json!("work"), &json!("failed")),
            "{a}"
        );
        assert!(k["notes"][0].as_str().unwrap().contains("video.raw"), "{a}");
        let name = k["download"]["name"].as_str().unwrap_or_default();
        let zip = fake.state.0.lock().unwrap().disk.get(name).cloned();
        let (zip, _) = zip.unwrap_or_else(|| panic!("{name:?} isn't there to download: {a}"));
        let has = |what: &str| zip.windows(what.len()).any(|w| w == what.as_bytes());
        assert!(has("video.raw"), "{a}");
        // Where it was committed, with the commit it was in.
        assert_eq!(has("commits.bundle"), committed, "{a}");
        if !committed {
            assert_eq!(k["download"]["files"], 1, "{a}");
        }
        // The rest of it is on githost all the same, and the answer still names its branch.
        let branch = a["kept"]
            .as_array()
            .unwrap()
            .iter()
            .find(|k| k["result"] == "kept");
        // A commit goes without the file.
        let some = !clean || committed;
        assert_eq!(branch.is_some_and(|k| k["ref"].is_string()), some, "{a}");
        assert_eq!(ended_in(&fake, "work").is_empty(), !some, "{a}");
        drop(c);
    }
}

/// Nobody can download it either, so the retire is over, and its answer is the last that names it (githost#985).
#[test]
fn a_file_that_cant_be_read_is_named_as_its_agent_is_retired_and_holds_up_nothing() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "ivy", once(unpushed()));
    let c = Contained::start(&fake, &person);
    let work = c.folder("ivy").join("work");
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join("scratch.txt").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    std::fs::write(work.join("key.pem"), "somebody's").unwrap();
    std::fs::set_permissions(work.join("key.pem"), std::fs::Permissions::from_mode(0o0)).unwrap();
    if std::fs::File::open(work.join("key.pem")).is_ok() {
        // Root reads it whatever its mode.
        return;
    }
    fake.push_job(json!({ "id": "j3", "kind": "retire", "agent": { "login": "ivy", "name": "ivy" }, "session": "s-ivy", "by": "owner" }));
    let a = ack_of(&fake, "j3", 60);
    assert_eq!(
        (&a["ok"], &a["work"]),
        (&json!(true), &json!("saved")),
        "{a}"
    );
    let k = &a["kept"][0];
    assert_eq!(
        (&k["result"], &k["left_out"]),
        (&json!("kept"), &json!(1)),
        "{a}"
    );
    let named = "couldn't be read, and go with the machine: key.pem";
    assert!(k["notes"].to_string().contains(named), "{a}");
    assert_eq!(a["kept"].as_array().unwrap().len(), 1, "{a}");
    assert!(!work.exists(), "its folder is gone");
    drop(c);
}

/// An agent that ran something as root leaves folders githostd can't delete. Its work is saved all the same, and the
/// answer says where, or its person reads that nothing was (githost#993).
#[test]
fn a_retired_agents_folder_that_wont_go_doesnt_hide_where_its_work_is() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "ivy", once(unpushed()));
    let c = Contained::start(&fake, &person);
    let folder = c.folder("ivy");
    let until = Instant::now() + Duration::from_secs(60);
    while !folder.join("work/scratch.txt").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    // Nothing in a folder its user may not write can be deleted, as in one that root made.
    let around = folder.parent().unwrap();
    let mode = |m| std::fs::set_permissions(around, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    if std::fs::write(around.join("probe"), "").is_ok() {
        // Root writes there whatever its mode.
        mode(0o755);
        return;
    }
    fake.push_job(json!({ "id": "j3", "kind": "retire", "agent": { "login": "ivy", "name": "ivy" }, "session": "s-ivy", "by": "owner" }));
    let a = ack_of(&fake, "j3", 60);
    mode(0o755);
    assert!(folder.exists(), "it couldn't be deleted");
    assert_eq!(
        (&a["ok"], &a["work"], &a["kept"][0]["result"]),
        (&json!(true), &json!("saved"), &json!("kept")),
        "{a}"
    );
    assert!(a["kept"][0]["ref"].to_string().contains("ended/"), "{a}");
    drop(c);
}

/// githost is away as a retired agent's machine asks for its token. That says nothing of the agent's access, so nothing
/// is bundled, and the next try pushes.
#[test]
fn a_retire_that_finds_githost_away_pushes_at_its_next_try() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "eli", once(unpushed()));
    fake.state.0.lock().unwrap().tokens_away = true;
    let retire = |id: &str| json!({ "id": id, "kind": "retire", "agent": { "login": "eli", "name": "eli", "email": "7+a@noreply.githost.test" }, "session": "s-eli", "by": "owner" });
    // Its session ends with the first, so the second is asked of its folder alone.
    fake.push_job(retire("j2"));
    let c = Contained::start(&fake, &person);
    for id in ["j2", "j3"] {
        if id == "j3" {
            fake.push_job(retire(id));
        }
        let a = ack_of(&fake, id, 60);
        assert_eq!(
            (&a["ok"], &a["work"]),
            (&json!(false), &json!("later")),
            "{a}"
        );
        assert!(!a.to_string().contains("bundle"), "{a}");
        assert!(!a.to_string().contains("any more"), "{a}");
    }
    fake.state.0.lock().unwrap().tokens_away = false;
    fake.push_job(retire("j4"));
    let a = ack_of(&fake, "j4", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(ended_in(&fake, "work").lines().count(), 1, "{a}");
    drop(c);
}

/// A container does its job, and goes before githost hears the answer. The one that comes next has
/// nothing but what was saved of the home: it gives that answer, and doesn't look for a session that's
/// already ended.
#[test]
fn an_answer_lost_with_its_container_is_given_by_the_next_one() {
    for kind in ["stop", "retire"] {
        let fake = Fake::start();
        let person = asleep_with_its_home_saved(&fake, "ona", once(unpushed()));
        let ack = "/api/runner/jobs/j2/ack";
        let job = json!({ "id": "j2", "kind": kind, "agent": { "login": "ona", "name": "ona" }, "session": "s-ona", "by": "owner" });
        fake.state.0.lock().unwrap().lose_acks.insert("j2".into());
        fake.push_job(job.clone());
        let c = Contained::start(&fake, &person);
        fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack);
        // Its disk goes with it.
        drop(c);
        assert!(!person.exists());
        // The take it left open would swallow the next job, and nobody would answer that: the fake
        // holds one for 5 s.
        std::thread::sleep(Duration::from_secs(6));
        let first = {
            let mut g = fake.state.0.lock().unwrap();
            g.lose_acks.clear();
            g.calls
                .iter()
                .find(|c| c.0 == "LOST" && c.1 == ack)
                .unwrap()
                .2
                .clone()
        };
        let kept = first["kept"].as_array().unwrap();
        assert_eq!(
            (kept.len(), &kept[0]["result"]),
            (1, &json!("kept")),
            "{kind}: {first}"
        );

        std::fs::create_dir_all(&person).unwrap();
        fake.push_job(job);
        let c = Contained::start(&fake, &person);
        assert_eq!(ack_heard(&fake, "j2"), first, "{kind}");
        c.sleeps();
        let g = fake.state.0.lock().unwrap();
        let heard = g
            .calls
            .iter()
            .filter(|c| c.0 == "POST" && c.1 == ack)
            .count();
        assert_eq!(heard, 1, "{kind}: answered once");
        drop(g);
        let branches = git(
            &fake.bare("work"),
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads/ended/ona",
            ],
        );
        assert_eq!(branches.lines().count(), 1, "{kind}: {branches}");
    }
}

/// A codespace killed without warning, on a disk from before its agent was started there (githost#742): the agent's
/// conversation and githostd's record of it were kept outside that disk, so it goes on in them, told that its files
/// are older. The person's own conversation, begun in the agent's folder, was never kept.
#[test]
fn an_agent_in_a_killed_codespace_goes_on_with_its_conversation_on_an_older_disk() {
    goes_on_after_its_codespace_was_killed(false);
}

/// Restarted instead, as when a start asks for another model, it's told too: its conversation is the same, and says
/// that it did what its files no longer have (githost#1189).
#[test]
fn an_agent_restarted_in_a_killed_codespace_is_told_that_its_files_are_older() {
    goes_on_after_its_codespace_was_killed(true);
}

fn goes_on_after_its_codespace_was_killed(restarted: bool) {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    fake.state.0.lock().unwrap().codespace = Some(
        json!({ "name": "cs1", "repository": { "name": "none", "ref": "main" }, "refused": "not in a test", "devcontainer": null }),
    );
    fake.state.0.lock().unwrap().standing_by = Some(json!({ "on": true, "choice": 1 }));
    let env = [
        ("GITHOST_MACHINE", "codespace"),
        ("GITHOSTD_SAVE_SECS", "1"),
        ("GITHOSTD_IDLE_SECS", "600"),
    ];
    let person = home();
    let mut c = Contained::start_as(&fake, &person, &env);
    let folder = c.folder("ivy");
    std::fs::create_dir_all(&folder).unwrap();
    let script = json!({ "busyMs": 600_000 }).to_string();
    std::fs::write(folder.join(".fake-claude.json"), &script).unwrap();
    let agent = json!({ "login": "ivy", "name": "ivy", "email": "7+a@noreply.githost.test" });
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": agent, "session": "s-ivy" }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let native = a["native_id"].as_str().unwrap().to_string();
    let find = |name: String| {
        std::fs::read_dir(person.join(".claude/projects"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|d| d.path().join(&name))
            .find(|p| p.exists())
    };
    let until = Instant::now() + Duration::from_secs(30);
    let talk = loop {
        if let Some(p) = find(format!("{native}.jsonl")) {
            break p;
        }
        assert!(Instant::now() < until, "no conversation");
        std::thread::sleep(Duration::from_millis(50));
    };
    let own = talk.with_file_name("the-persons-own.jsonl");
    std::fs::write(&own, "{}\n").unwrap();
    // Saved with the conversation as it stands.
    std::thread::sleep(Duration::from_secs(4));
    let before = std::fs::read_to_string(&talk).unwrap();
    assert!(!before.is_empty());

    c.child.kill().unwrap();
    c.child.wait().unwrap();
    // Claude Code finds a conversation by its file. Its stand-in goes by a list of its own, which is put on the
    // new disk, with nothing running.
    let list = person.join(".claude/fake/roster.json");
    let mut rows: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&list).unwrap()).unwrap();
    for r in rows.as_array_mut().unwrap() {
        let r = r.as_object_mut().unwrap();
        r.remove("pid");
        r.remove("status");
        r.insert("state".into(), json!("stopped"));
    }
    drop(c);
    assert!(!person.exists(), "its disk is gone");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(".fake-claude.json"), &script).unwrap();
    std::fs::create_dir_all(list.parent().unwrap()).unwrap();
    std::fs::write(&list, rows.to_string()).unwrap();
    // The fake holds a take the first container left open for 5 s.
    std::thread::sleep(Duration::from_secs(6));
    // Its person changed their permission mode meanwhile.
    std::fs::write(
        person.join(".claude/settings.json"),
        r#"{"permissions":{"defaultMode":"acceptEdits"}}"#,
    )
    .unwrap();
    let _c = Contained::start_as(&fake, &person, &env);
    fake.push_job(if restarted {
        json!({ "id": "j2", "kind": "fresh", "agent": agent, "session": "s-ivy-2", "ends": "s-ivy", "resumes": "s-ivy", "native_id": native, "message": "Go on, please." })
    } else {
        json!({ "id": "j2", "kind": "wake", "agent": agent, "session": "s-ivy", "cut": "its container stopped" })
    });
    let a = ack_of(&fake, "j2", 60);
    assert_eq!(
        (&a["ok"], &a["native_id"]),
        (&json!(true), &json!(native)),
        "{a}"
    );
    let rows: serde_json::Value = serde_json::from_slice(&std::fs::read(&list).unwrap()).unwrap();
    assert_eq!(
        rows[0]["flags"]["permissionMode"], "acceptEdits",
        "it goes on in its person's mode: {rows}"
    );
    // What it's told is written once it's running, which is after the answer.
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        let after = std::fs::read_to_string(&talk).unwrap();
        assert!(after.starts_with(&before), "{after}");
        if after[before.len()..].contains(if restarted {
            "its disk came back as it was last saved"
        } else {
            "isn't in your files unless you pushed it"
        }) {
            break;
        }
        assert!(Instant::now() < until, "not told: {after}");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!own.exists(), "a person's own conversation was kept");
    // Told once: whatever cuts it off next isn't said to have taken its files back again.
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(person.join(".githostd/state.json")).unwrap())
            .unwrap();
    assert_eq!(
        record["sessions"][if restarted { "s-ivy-2" } else { "s-ivy" }]["went_back"],
        json!(false),
        "{record}"
    );
}

/// What an agent was told and did is kept as its turn ends, not up to a minute later: a codespace killed soon after
/// an answer has it (githost#742). Here the minute's save never comes.
#[test]
fn a_codespace_keeps_its_agents_conversation_as_each_turn_ends() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    fake.state.0.lock().unwrap().codespace = Some(
        json!({ "name": "cs1", "repository": { "name": "none", "ref": "main" }, "refused": "not in a test", "devcontainer": null }),
    );
    fake.state.0.lock().unwrap().standing_by = Some(json!({ "on": true, "choice": 1 }));
    let person = home();
    let c = Contained::start_as(
        &fake,
        &person,
        &[
            ("GITHOST_MACHINE", "codespace"),
            ("GITHOSTD_SAVE_SECS", "3600"),
            ("GITHOSTD_IDLE_SECS", "3600"),
        ],
    );
    let folder = c.folder("ivy");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "busyMs": 8_000 }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "ivy", "name": "ivy", "email": "7+a@noreply.githost.test" });
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": agent, "session": "s-ivy" }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let saved = || {
        let g = fake.state.0.lock().unwrap();
        g.disk.values().map(|(_, version)| *version).max()
    };
    // The save its answer brings, before its turn has ended.
    std::thread::sleep(Duration::from_secs(4));
    let at_its_answer = saved();
    let until = Instant::now() + Duration::from_secs(60);
    while saved() == at_its_answer {
        assert!(Instant::now() < until, "nothing kept after its turn");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Its container is told to stop while a retire waits for a clone: it says nothing, since any answer
/// would be githost's last word on the agent, and the next container keeps the work.
#[test]
fn a_retire_cut_off_by_its_containers_stop_is_left_to_the_next_one() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "pia", once(unpushed()));
    let folder = person.join(".githostd/agents/pia");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    let job = json!({ "id": "j2", "kind": "retire", "agent": { "login": "pia", "name": "pia" }, "session": "s-pia", "by": "owner" });
    fake.push_job(job.clone());
    let c = Contained::start(&fake, &person);
    half_way(&c, "pia");
    all_taken(&fake);
    // Long enough to be waiting for the clone.
    std::thread::sleep(Duration::from_secs(2));
    unsafe { libc::kill(c.child.id() as i32, libc::SIGTERM) };
    c.sleeps();
    let ack = "/api/runner/jobs/j2/ack";
    assert!(fake.calls(ack).is_empty(), "{:?}", fake.calls(ack));

    fake.hold_disk(None);
    // The fake holds a take the first container left open for 5 s.
    std::thread::sleep(Duration::from_secs(6));
    std::fs::create_dir_all(&person).unwrap();
    fake.push_job(job);
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "j2", 60);
    assert_eq!(
        (&a["ok"], &a["kept"][0]["result"]),
        (&json!(true), &json!("kept")),
        "{a}"
    );
    let bare = fake.bare("work");
    let branch = git(
        &bare,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/ended/pia",
        ],
    );
    assert_eq!(branch.lines().count(), 1, "{branch}");
    for (file, text) in [("new.txt", "committed"), ("scratch.txt", "untracked")] {
        assert_eq!(git(&bare, &["show", &format!("{branch}:{file}")]), text);
    }
    assert!(!folder.exists(), "kept, so its folder goes");
    c.sleeps();
    assert_eq!(fake.calls(ack).len(), 1, "answered once");
}

#[test]
fn a_clone_that_cant_come_back_isnt_called_kept() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "ned", unpushed());
    let folder = person.join(".githostd/agents/ned");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    fake.push_job(json!({ "id": "j2", "kind": "retire", "agent": { "login": "ned" }, "session": "s-ned", "by": "owner" }));
    let c = Contained::start(&fake, &person);
    half_way(&c, "ned");
    fake.state
        .0
        .lock()
        .unwrap()
        .disk
        .retain(|n, _| !n.starts_with("pack-"));
    fake.hold_disk(None);
    // At once, and not after every try: what was saved of it is gone for good.
    let a = ack_of(&fake, "j2", 30);
    assert_eq!(a["ok"], false, "{a}");
    let k = &a["kept"][0];
    assert_eq!(
        (&k["repo"], &k["result"]),
        (&json!("work"), &json!("failed")),
        "{a}"
    );
    assert!(
        k["notes"][0].as_str().unwrap().contains("is missing"),
        "{a}"
    );
    assert!(
        folder.exists(),
        "its folder stays: not all of its work was kept"
    );
}

#[test]
fn an_agent_whose_own_folder_is_a_repository_wakes_with_its_files() {
    let fake = Fake::start();
    let script = json!({
        "waitFor": ["work"],
        "write": { "notes.txt": "mine\n" },
        "sh": ["[ -d .git ] || { git init -q . && git add notes.txt && git -c user.name=a -c user.email=a@a commit -qm notes; }", "cat notes.txt work/README.md >> seen.txt"],
        "idleMs": 500
    });
    let person = asleep_with_its_home_saved(&fake, "lou", script);
    let c = Contained::start(&fake, &person);
    let folder = c.folder("lou");
    fake.push_job(json!({ "id": "j2", "kind": "wake", "agent": { "login": "lou" }, "session": "s-lou", "by": "owner" }));
    ack_of(&fake, "j2", 60);
    // Before its first turn, whatever became of the launch: all of it, in its own place.
    let said = |f: &str| std::fs::read_to_string(folder.join(f)).unwrap_or_default();
    assert_eq!(said("notes.txt"), "mine\n");
    assert!(
        said("seen.txt").starts_with("mine\nhello\n"),
        "{}",
        said("seen.txt")
    );
    assert!(folder.join(".git/HEAD").exists() && folder.join("work/.git/HEAD").exists());
    assert!(!folder.with_file_name("lou.from-memory").exists());
}

#[test]
fn a_clone_removed_before_its_back_stays_gone() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "max", unpushed());
    let folder = person.join(".githostd/agents/max");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    let c = Contained::start(&fake, &person);
    half_way(&c, "max");
    fake.push_job(json!({ "id": "j2", "kind": "remove", "agent": { "login": "max" }, "session": "", "path": "work", "by": "owner" }));
    // Not waited for: the disk may have no room for it.
    let a = ack_of(&fake, "j2", 60);
    assert_eq!((&a["ok"], &a["saved"]), (&json!(true), &json!(true)), "{a}");
    assert!(a["reclaimed"]["bytes"].as_u64().unwrap() > 0, "{a}");
    fake.hold_disk(None);
    let person = c.sleeps();
    // And the next container has none of it, with everything else.
    std::fs::create_dir_all(&person).unwrap();
    let c = Contained::start(&fake, &person);
    let person = {
        let until = Instant::now() + Duration::from_secs(30);
        while !folder.join(".fake-claude.json").exists() {
            assert!(Instant::now() < until, "its home never came back");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!folder.join("work").exists());
        c.sleeps()
    };
    let _ = std::fs::remove_dir_all(person);
}
