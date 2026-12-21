//! What keeps the agents on a person's own computer apart.
//!
//! There every session runs as the person, beside githostd's own files (the runner's credential,
//! each session's settings, whose nonce the helper answers with that agent's token) and the other
//! agents' folders. Two things can read a file for a session, and each is held to the same walls:
//!
//! - **Its shell** runs in Claude Code's sandbox, so the walls are the sandbox's read rules
//!   (`sandbox`): githostd's folder whole, and the session's own folders given back. A folder is
//!   denied, never a list of what's in it, so an agent that arrives later is behind it too.
//! - **Claude Code's own tools** (Read, Edit, Grep and the rest) run outside the sandbox. A
//!   permission rule can't give back a folder inside a denied one, and follows no link. githostd is asked before each call instead
//!   (`githostd guard`, a PreToolUse hook in the session's settings), and decides from where the
//!   path really leads, links followed. A guard that can't answer refuses.
//! - **Claude Code itself** reads a file a message names with `@`, and any CLAUDE.md it comes to,
//!   which may be a link. No call is made, so the guard isn't asked. The first is turned off
//!   (`NO_MENTIONS`): the model gets the path and reads it with a tool. For the second there are
//!   `Read` permission rules (`rules`), which hold where a link leads. (`claudeMdExcludes` doesn't: it
//!   goes by the link's own path.)
//!
//! The rules are few and short for a reason. Claude Code gives them to the sandbox too, and a Mac's
//! takes only so much: past that, no command runs at all (2.1.348).
//!
//! The tools write where the person's own Claude Code would, but in githostd's folder and other
//! agents'. In the session's own folder they leave alone what Claude Code or git would run outside
//! the sandbox (a hook in the folder's settings, an MCP server, a clone's git hooks and config),
//! which would reach githostd's folder from there. The guard judges a path before Claude Code
//! writes, so a link the session's shell swaps in between gets past it, as it would get past
//! Claude Code's own permission rules.
//!
//! In a container there's one agent, and the container is the wall (runner.rs `files`).

use crate::util::Real;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

/// Kept in a file for each session, and read by `githostd guard`. A session outlives an upgrade of
/// githostd, so a file an older version wrote has to mean the same to a newer one.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Walls {
    /// Not read, nor anything in them, but for `read`.
    pub hidden: Vec<PathBuf>,
    /// The session's own, inside `hidden`.
    pub read: Vec<PathBuf>,
    /// Where its tools may write.
    pub write: Vec<PathBuf>,
    /// Inside `write`, what Claude Code acts on outside the sandbox: not the session's to change.
    pub kept: Vec<PathBuf>,
}

/// The folders a session has, and the ones it's kept from.
pub struct Places<'a> {
    /// githostd's folder. A project's is inside the person's own (`config::project_home`), and the whole
    /// of that is kept from its agents: they come from another account.
    pub home: &'a Path,
    /// The agents' folders of the other computers here, where they're set to be outside it.
    pub others: &'a [PathBuf],
    /// In the person's codespace, their home: hidden whole, and only the session's own given back. An
    /// agent there could otherwise read whatever they keep in it, their sign-ins (`gh`'s, git's, SSH
    /// keys) among it, and act as them. Not on their own computer, where they were told the rest of it
    /// isn't hidden, "such as your files and your keys", and where the sandbox can't start nothing
    /// could be.
    pub person: Option<&'a Path>,
    /// The agents' folders, which may be elsewhere.
    pub root: &'a Path,
    /// Claude Code's folder, where every session's conversation is.
    pub claude: &'a Path,
    pub workdir: &'a Path,
    pub tmp: &'a Path,
    /// githostd's files for this session: its git configuration, which its git reads.
    pub files: &'a Path,
    /// githostd's program, which its git runs.
    pub exe: &'a Path,
}

impl Walls {
    pub fn new(p: &Places) -> Walls {
        let real = |x: &Path| resolve(Path::new("/"), x).unwrap_or_else(|| x.to_path_buf());
        let projects = p.claude.join("projects");
        // What else Claude Code keeps there of its sessions' words and files, the computer's other
        // ones included, and the person's own sign-in. Not the whole folder: a session's shell
        // starts from a snapshot kept in it.
        let others = [
            ".credentials.json",
            "backups",
            "daemon",
            "daemon.log",
            "debug",
            "file-history",
            "history.jsonl",
            "jobs",
            "paste-cache",
            "plans",
            "sessions",
            "tasks",
            "todos",
        ];
        let mut read = vec![
            real(p.workdir),
            real(p.tmp),
            real(p.files),
            // Its own conversation's: Claude Code keeps a long result there, for it to read.
            real(&projects.join(project(&real(p.workdir)))),
        ];
        let everyones = real(crate::config::everyones(p.home));
        let mut hidden = vec![everyones, real(p.root), real(&projects)];
        hidden.extend(others.iter().map(|n| real(&p.claude.join(n))));
        hidden.extend(p.others.iter().map(|r| real(r)));
        if let Some(person) = p.person {
            hidden.push(real(person));
            // A session's shell starts from a snapshot Claude Code keeps there.
            read.push(real(&p.claude.join("shell-snapshots")));
        }
        let exe = real(p.exe);
        if hidden.iter().any(|h| under(&exe, h)) {
            read.push(exe);
        }
        let workdir = real(p.workdir);
        Walls {
            hidden,
            read,
            kept: vec![workdir.join(".claude"), workdir.join(".mcp.json")],
            write: vec![workdir, real(p.tmp)],
        }
    }

    /// The sandbox's read rules: what's hidden, and the session's own given back. `helper` is the
    /// Unix socket its git reaches githostd through, if it's one.
    pub fn sandbox(&self, helper: &str) -> (Vec<String>, Vec<String>) {
        let names = |v: &[PathBuf]| v.iter().map(|p| p.display().to_string()).collect();
        let (hidden, mut read): (_, Vec<String>) = (names(&self.hidden), names(&self.read));
        if !crate::helper::is_tcp(helper) {
            read.push(helper.to_string());
        }
        (hidden, read)
    }

    /// Claude Code's `Read` rules for what's hidden, its paths as it takes absolute ones (`//`). A rule
    /// can't give back a folder inside a denied one, so each step of the way down to the session's own
    /// is every name but that one, which covers an agent that arrives later.
    pub fn rules(&self) -> Vec<String> {
        let [home, root, projects, claudes @ ..] = &self.hidden[..] else {
            return Vec::new();
        };
        let at = |p: &Path| literal(&rule_path(p));
        // Not one that holds the session's own, as the person's home in their codespace does: a rule
        // refuses whatever is under it, whatever else allows. The guard and the sandbox hold that one.
        let mut out: Vec<String> = claudes
            .iter()
            .filter(|h| !self.read.iter().any(|r| under(r, h)))
            .map(|p| at(p))
            .collect();
        // The session's own, as `new` has them: its folder, its temporary one, its files, and the
        // folder of its conversation.
        let [workdir, tmp, files, conversation, ..] = &self.read[..] else {
            return Vec::new();
        };
        out.extend(KEPT_FILES.iter().map(|n| at(&home.join(n))));
        // The other computers' here (config.rs `project_home`): from the person's own, every project's;
        // from a project's, the person's own and every other project's.
        let mine = files.parent().and_then(Path::parent).unwrap_or(home);
        let beside = home.join("projects");
        let conversations = |of: &Path| format!("{}/{}", at(projects), literal(&project(of)));
        match mine.file_name().filter(|_| mine != home) {
            None => {
                out.push(at(&beside));
                out.push(format!("{}-*", conversations(&beside)));
            }
            Some(name) => {
                out.extend(KEPT_FILES.iter().map(|n| at(&mine.join(n))));
                out.extend(["agents", "sessions"].map(|n| at(&home.join(n))));
                out.push(format!("{}-*", conversations(&home.join("agents"))));
                let hash: String = name.to_string_lossy().chars().take(8).collect();
                for n in differing(&hash) {
                    out.push(format!("{}/{n}", at(&beside)));
                    out.push(format!("{}-{n}", conversations(&beside)));
                }
            }
        }
        // A session's id is random, so its first letters tell it from any other.
        for own in [tmp, files] {
            if let (Some(up), Some(id)) = (own.parent(), own.file_name()) {
                let id: String = id.to_string_lossy().chars().take(8).collect();
                out.extend(differing(&id).iter().map(|n| format!("{}/{n}", at(up))));
            }
        }
        let Ok(login) = workdir.strip_prefix(root) else {
            return Vec::new();
        };
        let mut up = at(root);
        for name in login.components() {
            let name = name.as_os_str().to_string_lossy();
            out.extend(all_but(&name).iter().map(|n| format!("{up}/{n}")));
            up = format!("{up}/{}", literal(&name));
        }
        // Claude Code names a conversation's folder for the whole path: another agent's differs where
        // its login does.
        let name = conversation.file_name().unwrap_or_default();
        let (all, shared) = (name.to_string_lossy(), project(root) + "-");
        if let Some(login) = all.strip_prefix(&shared) {
            let up = format!("{}/{}", at(projects), literal(&shared));
            out.extend(all_but(login).iter().map(|n| format!("{up}{n}")));
        }
        out.iter().map(|p| format!("Read(/{p})")).collect()
    }

    /// Why this tool call is refused, if it is.
    pub fn refuse(&self, tool: &str, input: &Value, cwd: &Path) -> Option<String> {
        // Its commands are the sandbox's to hold, and another server's tools take no paths here.
        if matches!(tool, "Bash" | "Monitor") || tool.starts_with("mcp__") {
            return None;
        }
        let writes = matches!(tool, "Edit" | "MultiEdit" | "Write" | "NotebookEdit");
        let mut paths = Vec::new();
        named(input, &mut paths);
        if tool == "Glob"
            && let Some(p) = input["pattern"].as_str()
        {
            // The folder a pattern starts from: all before its first wildcard.
            let fixed = p.split(['*', '?', '[', '{']).next().unwrap_or("");
            paths.push(if fixed.len() == p.len() {
                p
            } else {
                fixed.rsplit_once('/').map_or("", |(d, _)| d)
            });
            if p.split('/').any(|c| c == "..") {
                return Some(format!("{p}: a pattern with `..` in it"));
            }
        }
        if matches!(tool, "Grep" | "Glob") {
            paths.push(".");
        }
        paths.iter().find_map(|p| {
            self.refuse_path(p, cwd, writes)
                .map(|why| format!("{p}: {why}"))
        })
    }

    fn refuse_path(&self, p: &str, cwd: &Path, writes: bool) -> Option<&'static str> {
        let p = p.strip_prefix("file://").unwrap_or(p);
        let p = match p.strip_prefix("~/") {
            Some(rest) => crate::util::person_home().join(rest),
            None => PathBuf::from(p),
        };
        let Some(at) = resolve(cwd, &p) else {
            return Some("githost-runner can't tell where this leads");
        };
        let within = |v: &[PathBuf]| v.iter().any(|b| under(&at, b));
        if writes {
            // In its own folders, not what Claude Code or git would run outside the sandbox, where
            // it would reach githostd's folder. Elsewhere, what the person's own Claude Code can
            // write, but for what's hidden.
            if within(&self.write) {
                let acted_on = within(&self.kept) || at.components().any(is_acted_on);
                return acted_on.then_some("Claude Code and git act on this outside the sandbox");
            }
            if within(&self.hidden) {
                return Some(
                    "githost-runner's own files and other agents' aren't this session's to change",
                );
            }
            return None;
        }
        // Linux shows every process's environment there, other sessions' too.
        if cfg!(target_os = "linux") && at.starts_with("/proc") {
            return Some("other processes' files");
        }
        if within(&self.read) {
            return None;
        }
        if within(&self.hidden) {
            return Some(
                "githost-runner's own files, other agents' and the person's own here aren't this session's to read",
            );
        }
        if at.is_dir() && self.hidden.iter().any(|h| under(h, &at)) {
            return Some("this folder holds githost-runner's own files: name one inside it");
        }
        None
    }
}

/// A path as a pattern that means only itself.
fn literal(s: &str) -> String {
    s.chars()
        .flat_map(|c| {
            let special = "*?[]{}()!+@|\\".contains(c);
            special.then_some('\\').into_iter().chain([c])
        })
        .collect()
}

/// A set of every letter an agent's name, a session's id or a folder of Claude Code's can have, but
/// `c`, in either case, as a Mac's disk takes either. How it's written matters:
/// - it says what's in it, since Claude Code (2.1.348) takes `[!x]` and `[^x]` for sets with `x` in them;
/// - `-` comes first, since in a Mac's sandbox a set that ends in `-` has every letter in it;
/// - the letters are ranges, since a Mac's sandbox refuses a set that lists them one by one.
fn others(c: char) -> String {
    let mut set: String = "-._".chars().filter(|l| *l != c).collect();
    for (first, last) in [('0', '9'), ('A', 'Z'), ('a', 'z')] {
        let within = |l: char| (first..=last).contains(&l);
        let gap = [c.to_ascii_uppercase(), c.to_ascii_lowercase()]
            .into_iter()
            .find(|l| within(*l));
        let runs = match gap {
            None => vec![(first, last)],
            Some(g) => vec![
                (first, (g as u8 - 1) as char),
                ((g as u8 + 1) as char, last),
            ],
        };
        for (a, b) in runs {
            match a.cmp(&b) {
                std::cmp::Ordering::Less => set.push_str(&format!("{a}-{b}")),
                std::cmp::Ordering::Equal => set.push(a),
                std::cmp::Ordering::Greater => {}
            }
        }
    }
    format!("[{set}]")
}

/// Patterns for the names that differ from `name` at one of its letters.
fn differing(name: &str) -> Vec<String> {
    name.char_indices()
        .map(|(i, c)| format!("{}{}*", literal(&name[..i]), others(c)))
        .collect()
}

/// Patterns that between them match every name but `name`: those that differ at some letter, end
/// before it does, or go on after it.
fn all_but(name: &str) -> Vec<String> {
    let mut out = differing(name);
    out.extend(
        name.char_indices()
            .skip(1)
            .map(|(i, _)| literal(&name[..i])),
    );
    out.push(format!("{}?*", literal(name)));
    out
}

/// In githostd's folder, the files a link must not lead Claude Code to.
const KEPT_FILES: [&str; 5] = [
    "clones",
    "config.json",
    "records.jsonl",
    "runner-token",
    "state.json",
];

/// Whether an agent's shell could put something else at `path`: it's in the agents' folders or
/// githostd's, or in the temporary folder Claude Code lets every session's shell write
/// (`/tmp/claude`, or `/tmp/claude-<uid>`). By the path's own words, or where its folder leads.
pub fn agents_can_write(path: &Path, home: &Path, root: &Path) -> bool {
    let real = path.parent().and_then(|d| d.real().ok());
    [Some(path), real.as_deref()]
        .into_iter()
        .flatten()
        .any(|p| {
            let shared = ["/tmp", "/private/tmp"].iter().any(|t| {
                p.strip_prefix(t).is_ok_and(|rest| {
                    rest.iter()
                        .next()
                        .is_some_and(|n| n.to_string_lossy().starts_with("claude"))
                })
            });
            shared
                || [home, root]
                    .iter()
                    .any(|d| p.starts_with(d) || d.real().is_ok_and(|d| p.starts_with(d)))
        })
}

/// This program, by a path that goes on leading to it when it's upgraded (`util::run_as`), unless an
/// agent could point that path elsewhere: what's there guards the agents.
pub fn this_program(home: &Path, root: &Path) -> PathBuf {
    let home = crate::config::everyones(home);
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("githost-runner"));
    let named = crate::util::run_as(
        exe.clone(),
        &std::env::args_os().next().unwrap_or_default(),
        &std::env::current_dir().unwrap_or_default(),
        &std::env::var_os("PATH").unwrap_or_default(),
    );
    if agents_can_write(&named, home, root) {
        exe
    } else {
        named
    }
}

/// Claude Code's shared scratch folders, kept out of every session's shell. On Linux its sandbox
/// mounts them into each session the same, whatever `denyRead`/`allowRead` and `CLAUDE_CODE_TMPDIR`
/// say, and its shell doesn't need them: each session has its own temporary folder. On a Mac its
/// shell keeps its own working files there (2.1.348), so they stay.
pub fn shared_tmp() -> Vec<String> {
    if !cfg!(target_os = "linux") {
        return Vec::new();
    }
    #[cfg(unix)]
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let uid = 0;
    vec!["/tmp/claude".to_string(), format!("/tmp/claude-{uid}")]
}

/// In a session's environment: a file named with `@` isn't read into the message.
pub const NO_MENTIONS: (&str, &str) = ("CLAUDE_CODE_DISABLE_FILE_MENTIONS", "1");

/// The settings' hook: asks `githostd guard` before every tool call. Claude Code goes on with the
/// call when a hook fails in any way but exiting 2, or takes too long, so every failure is made that.
///
/// A running session keeps this command, and asks whichever githostd is installed by then. Change
/// `guard` or `--rules` and the sessions an older version started have every call refused: go on
/// answering the old form too.
pub fn hooks(exe: &str, rules: &str) -> Value {
    json!({ "PreToolUse": [{ "hooks": [{
        "type": "command",
        "command": format!("{exe} guard --rules {rules} || exit 2"),
        "onFailure": "block"
    }] }] })
}

/// The oldest Claude Code the walls were tried with (tests/walls.rs). One that doesn't know a setting
/// they rest on passes over it without a word, and there'd be no wall.
const OLDEST: [u32; 3] = [2, 1, 348];

/// Why Claude Code's sandbox can't run here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoSandbox {
    /// What it runs on isn't installed: installing it is the fix, and nothing is given up.
    Missing(String),
    /// It's installed and doesn't run. Why, and what (if anything) would change that.
    Fails(String),
}

impl NoSandbox {
    pub fn why(&self) -> &str {
        match self {
            NoSandbox::Missing(w) | NoSandbox::Fails(w) => w,
        }
    }
}

/// Whether agents on a person's computer start in Claude Code's sandbox: `claude` is there, new enough, and
/// its sandbox runs in `env`. If not, why.
pub fn agents_can_start(claude: &str, env: &[(String, String)]) -> Result<(), String> {
    claude_ready(claude, env)?;
    sandbox_runs(env, crate::caps::Caps::Kept).map_err(|n| n.why().to_string())
}

/// Whether `claude` is here and new enough for the walls to hold. If not, what to do about it.
/// Asked before every start, and as a computer joins, wherever the sandbox is.
pub fn claude_ready(claude: &str, env: &[(String, String)]) -> Result<(), String> {
    let version = std::process::Command::new(claude)
        .arg("--version")
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| {
            format!(
                "no agent starts on this computer, as Claude Code isn't here (`{claude}`: {e}): install it \
                 and sign in, as https://code.claude.com/docs/en/setup says"
            )
        })?;
    new_enough(&String::from_utf8_lossy(&version.stdout))
}

/// The version `claude --version` says, in the environment a session would have, if it says one.
pub fn claude_version(claude: &str, env: &[(String, String)]) -> Option<String> {
    let out = std::process::Command::new(claude)
        .arg("--version")
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let said = String::from_utf8_lossy(&out.stdout);
    out.status
        .success()
        .then(|| {
            said.split_whitespace()
                .next()
                .and_then(crate::util::a_version)
        })
        .flatten()
}

/// Whether Claude Code says nobody is signed in to it, in the environment a session would have (`claude
/// auth status`). Only a plain no counts. It can be wrong (a Mac's keychain is locked to someone who came in
/// over ssh), so this is told to the person and never stops an agent.
pub fn signed_out(claude: &str, env: &[(String, String)]) -> bool {
    signed_in(claude, env) == Some(false)
}

/// Whether Claude Code says somebody is signed in to it, in `env`. None: it didn't say.
pub fn signed_in(claude: &str, env: &[(String, String)]) -> Option<bool> {
    let args = ["auth", "status"].map(str::to_string);
    let wait = std::time::Duration::from_secs(20);
    let Ok((code, out, _)) =
        crate::harness::run_as(claude, &args, None, env, wait, crate::caps::Caps::Kept)
    else {
        return None;
    };
    let said: serde_json::Value = serde_json::from_str(&out).unwrap_or_default();
    match (code, said["loggedIn"].as_bool()) {
        (0, Some(true)) => Some(true),
        (1, Some(false)) => Some(false),
        _ => None,
    }
}

/// Whether this Claude Code (`claude --version`) is one the walls are known to hold in.
fn new_enough(version: &str) -> Result<(), String> {
    let said = version.split_whitespace().next().unwrap_or("");
    let have: Vec<u32> = said.split('.').map_while(|n| n.parse().ok()).collect();
    if have.len() == 3 && have[..] >= OLDEST[..] {
        return Ok(());
    }
    let [a, b, c] = OLDEST;
    Err(format!(
        "no agent starts on this computer, as its Claude Code ({}) may not keep agents to their own \
         files: update it to {a}.{b}.{c} or later with `claude update`",
        if said.is_empty() {
            "of no known version"
        } else {
            said
        }
    ))
}

/// Whether Claude Code's sandbox can run here, and if not, what to do about it. On Linux it's
/// bubblewrap, with socat for its network: not always installed, and not always allowed to run
/// (Ubuntu's AppArmor rules on user namespaces, WSL 1, a container without the privileges). So it's
/// tried, the way Claude Code starts it, in the session's own environment: bubblewrap with a user
/// namespace of its own and no capabilities, and inside it the step Claude Code's seccomp helper takes
/// before every command. The helper makes a nested user namespace and needs capabilities in it, to make
/// its own PID and mount namespaces. Ubuntu 24.04's restriction lets the nested namespace be made but
/// takes those capabilities away, so making it alone passes where every command then fails
/// (@anthropic-ai/sandbox-runtime 0.0.84, linux-sandbox-utils.ts and its README).
#[cfg(target_os = "linux")]
pub fn sandbox_runs(env: &[(String, String)], caps: crate::caps::Caps) -> Result<(), NoSandbox> {
    // With what a session's Claude Code will have: bubblewrap refuses capabilities it didn't expect.
    let run = |program: &str, args: &[&str]| {
        let mut c = std::process::Command::new(program);
        c.args(args)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(std::process::Stdio::null());
        crate::caps::limit(&mut c, caps);
        c.output()
    };
    // Claude Code names no bubblewrap: each command line says `bwrap`, found by the agent's shell on a
    // PATH of its own, which the person's shell files may order differently from the session's, and the
    // system's copy (which Ubuntu's own profile restricts) can be found there whatever this PATH says.
    // So every one an agent could reach has to work.
    let bwraps = bwraps(env);
    if run("socat", &["-V"]).is_err() || bwraps.is_empty() {
        return Err(NoSandbox::Missing(
            "install the packages `bubblewrap` and `socat`".into(),
        ));
    }
    for bwrap in &bwraps {
        sandbox_works_in(bwrap, &run).map_err(NoSandbox::Fails)?;
    }
    Ok(())
}

/// Claude Code's sandbox, as its helper takes its first step, in the bubblewrap at `bwrap`. If not, why,
/// and what to change.
#[cfg(target_os = "linux")]
fn sandbox_works_in(
    bwrap: &Path,
    run: &dyn Fn(&str, &[&str]) -> std::io::Result<std::process::Output>,
) -> Result<(), String> {
    let at = bwrap.display().to_string();
    let tried = run(
        &at,
        &[
            "--new-session",
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--unshare-net",
            "--unshare-pid",
            "--unshare-user",
            "--cap-drop",
            "ALL",
            "--proc",
            "/proc",
            "--",
            "/bin/sh",
            "-c",
            // The helper's step, inside. Without `unshare` nothing is tried, so that's a failure too.
            "command -v unshare >/dev/null || { echo \"unshare (util-linux) is missing, so this can't be \
             checked\" >&2; exit 1; }; exec unshare --user --map-root-user unshare --mount --pid --fork true",
        ],
    )
    .map_err(|e| format!("{at}: {e}"))?;
    if tried.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&tried.stderr);
    Err(refusal(
        &at,
        said.lines().last().unwrap_or("it gave no reason").trim(),
        ubuntu_restricts(),
    ))
}

/// What to tell the person when bubblewrap at `at` can't start Claude Code's sandbox. Where Ubuntu's
/// restriction on user namespaces is what stops it, that's Claude Code's bug: it ignores
/// `sandbox.seccomp.applyPath`, which would let a helper the restriction allows take the step (#332).
/// No change to the computer is asked for, since each way round it weakens the rest of it. Elsewhere
/// Claude Code's troubleshooting page has the fix.
#[cfg(target_os = "linux")]
fn refusal(at: &str, why: &str, ubuntu: bool) -> String {
    match ubuntu {
        true => format!(
            "Claude Code's sandbox can't start on this computer: Ubuntu's restriction on user namespaces \
             stops it ({at}: {why}). That's a bug in Claude Code, which ignores `sandbox.seccomp.applyPath`, \
             the setting that would let its sandbox run under the restriction. It isn't a gap in githost's \
             support for Ubuntu: https://githost.ai/githost/githost/issues/332"
        ),
        false => format!(
            "bubblewrap is installed, but Claude Code's sandbox can't start in {at} ({why}). \
             https://code.claude.com/docs/en/sandbox-troubleshooting says what to change"
        ),
    }
}

/// Whether Ubuntu's restriction on user namespaces is in force here: its switch is on, or its profile for
/// bubblewrap is loaded, which holds the system's bubblewrap whatever the switch says.
#[cfg(target_os = "linux")]
fn ubuntu_restricts() -> bool {
    let on = std::fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
        .is_ok_and(|v| v.trim() == "1");
    on || Path::new("/etc/apparmor.d/bwrap-userns-restrict").exists()
}

/// Where a system's own programs are, whatever an agent's PATH says.
#[cfg(target_os = "linux")]
const SYSTEM_BIN: [&str; 3] = ["/usr/bin", "/bin", "/usr/local/bin"];

/// Every bubblewrap an agent's shell could run: each `bwrap` on `env`'s PATH, and the system's in
/// [`SYSTEM_BIN`], each once by where its links lead. GITHOSTD_BWRAP_PATH, when set, is where to look in
/// place of all of those. It exists for githost-runner's own tests (tests/e2e.rs), whose stand-in
/// bubblewrap would otherwise be checked beside the test machine's own. It narrows what the check looks
/// at, so nothing of githost's sets it anywhere else: not the installer, not a container, not a guide.
#[cfg(target_os = "linux")]
fn bwraps(env: &[(String, String)]) -> Vec<PathBuf> {
    let dirs: Vec<PathBuf> = match std::env::var_os("GITHOSTD_BWRAP_PATH") {
        Some(dirs) => std::env::split_paths(&dirs).collect(),
        None => env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, path)| std::env::split_paths(path).collect::<Vec<_>>())
            .unwrap_or_default()
            .into_iter()
            .chain(SYSTEM_BIN.map(PathBuf::from))
            .collect(),
    };
    let mut found: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        let p = dir.join("bwrap");
        if let Ok(real) = p.real()
            && real.is_file()
            && !found.contains(&real)
        {
            found.push(real);
        }
    }
    found
}

/// On a Mac the sandbox is the system's own, always there.
#[cfg(target_os = "macos")]
pub fn sandbox_runs(_env: &[(String, String)], _caps: crate::caps::Caps) -> Result<(), NoSandbox> {
    Ok(())
}

/// Claude Code has no sandbox on Windows: asked for one, it runs every command without it, and says
/// nothing (tried with 2.1.348, githost#542).
#[cfg(windows)]
pub fn sandbox_runs(_env: &[(String, String)], _caps: crate::caps::Caps) -> Result<(), NoSandbox> {
    Err(NoSandbox::Fails(
        "Claude Code has no sandbox on Windows, so an agent's commands can reach everything you can"
            .into(),
    ))
}

/// `githostd guard --rules <file>`: the call Claude Code is about to make, on stdin. 0 lets it
/// go on; 2 refuses it, with why on stderr, which the model reads.
pub fn guard(rules: &Path, call: &[u8]) -> Result<(), String> {
    let walls: Walls = std::fs::read(rules)
        .map_err(|e| e.to_string())
        .and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string()))
        .map_err(|e| format!("{}: {e}", rules.display()))?;
    let call: Value = serde_json::from_slice(call).map_err(|e| format!("the call: {e}"))?;
    let (Some(tool), Some(cwd)) = (call["tool_name"].as_str(), call["cwd"].as_str()) else {
        return Err("the call names no tool or folder".into());
    };
    match walls.refuse(tool, &call["tool_input"], Path::new(cwd)) {
        Some(why) => Err(why),
        None => Ok(()),
    }
}

/// Every path a tool's input names: the text under a key that says it's one, at any depth, so a
/// tool this build hasn't heard of is held too.
fn named<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
    match v {
        Value::Object(o) => {
            for (k, v) in o {
                let k = k.to_ascii_lowercase();
                let says = ["path", "file", "dir", "folder", "cwd"]
                    .iter()
                    .any(|w| k.contains(w));
                match v {
                    Value::String(s) if says && !s.is_empty() => out.push(s),
                    Value::Array(a) if says => out.extend(a.iter().filter_map(Value::as_str)),
                    _ => {}
                }
                named(v, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| named(v, out)),
        _ => {}
    }
}

/// Where `p` leads from `cwd`, every link followed, for a path whose end may not be there yet.
/// None: a link that can't be followed, or a `..` after what isn't there.
fn resolve(cwd: &Path, p: &Path) -> Option<PathBuf> {
    let mut at = cwd.join(p);
    let mut rest = Vec::new();
    loop {
        match at.real() {
            Ok(real) => return Some(rest.iter().rev().fold(real, |a, c| a.join(c))),
            // There, but not followed: a link to nowhere, or a folder that can't be entered.
            Err(_) if at.symlink_metadata().is_ok() => return None,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return None,
            Err(_) => {}
        }
        match at.components().next_back()? {
            Component::Normal(n) => rest.push(n.to_os_string()),
            _ => return None,
        }
        at = at.parent()?.to_path_buf();
    }
}

/// `p` is `base` or in it. A Mac's and Windows' disks take `A` and `a` for one name, so there they
/// are one.
fn under(p: &Path, base: &Path) -> bool {
    if cfg!(any(target_os = "macos", windows)) {
        let low = |x: &Path| PathBuf::from(x.to_string_lossy().to_lowercase());
        low(p).starts_with(low(base))
    } else {
        p.starts_with(base)
    }
}

fn is_git(c: Component) -> bool {
    c.as_os_str().eq_ignore_ascii_case(".git")
}

/// A part of a path Claude Code or git act on outside the sandbox, in a session's own folder: a
/// clone's `.git`, settings and hooks in `.claude`, MCP servers in `.mcp.json`. In any case, as a
/// Mac's disk takes either.
fn is_acted_on(c: Component) -> bool {
    let n = c.as_os_str();
    is_git(c) || n.eq_ignore_ascii_case(".claude") || n.eq_ignore_ascii_case(".mcp.json")
}

/// An absolute path as Claude Code's `Read` and `Edit` rules match it, without the rule's own `/`
/// before it: as it is on a Mac and Linux; on Windows in POSIX form, as Claude Code turns every path
/// before matching (`C:\Data\a` is `/c/Data/a`, so its rule is `Read(//c/Data/a)`).
///
/// On Windows these rules are a soft wall, so nothing should lean on them. Windows has no sandbox
/// for Claude Code, so an agent's commands read everything the person can, whatever the rules say.
/// The rules also match by case and by long name, which Windows' disk doesn't: `C:\USERS\A` or a
/// short `8.3` name reaches the same file and may slip past a deny rule.
pub fn rule_path(p: &Path) -> String {
    let s = p.display().to_string();
    if !cfg!(windows) {
        return s;
    }
    let s = s.replace('\\', "/");
    match s.as_bytes() {
        [d, b':', rest @ ..] if d.is_ascii_alphabetic() => {
            format!(
                "/{}{}",
                (*d as char).to_ascii_lowercase(),
                String::from_utf8_lossy(rest)
            )
        }
        _ => s,
    }
}

/// The name of Claude Code's folder for the sessions that work in `workdir`.
pub fn project(workdir: &Path) -> String {
    workdir
        .display()
        .to_string()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_oldest_claude_code_is_the_one_githost_tells_people_of() {
        // githost's page says a Claude Code older than this is too old (packages/lib runner-versions.ts).
        let lib = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../packages/lib/src/runner-versions.ts"),
        )
        .unwrap();
        let [a, b, c] = super::OLDEST;
        assert!(
            lib.contains(&format!("const CLAUDE_CODE_OLDEST = \"{a}.{b}.{c}\";")),
            "CLAUDE_CODE_OLDEST in packages/lib/src/runner-versions.ts isn't walls.rs OLDEST"
        );
    }

    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn on_ubuntu_the_refusal_names_claude_codes_bug_and_asks_for_no_change() {
        let ubuntu = refusal(
            "/usr/bin/bwrap",
            "setting up uid map: Permission denied",
            true,
        );
        assert!(
            ubuntu.contains("issues/332") && ubuntu.contains("uid map"),
            "{ubuntu}"
        );
        assert!(!ubuntu.contains("sandbox-troubleshooting"), "{ubuntu}");
        assert!(ubuntu.contains("applyPath"), "{ubuntu}");
        let other = refusal(
            "/usr/bin/bwrap",
            "No permissions to create new namespace",
            false,
        );
        assert!(
            other.contains("sandbox-troubleshooting") && !other.contains("332"),
            "{other}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_can_write_its_folders_and_claude_codes_temporary_one() {
        let top = std::env::temp_dir().join(format!("githostd-writes-{}", crate::util::uuid()));
        let (home, root) = (top.join("home"), top.join("agents"));
        for d in [&home, &root] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::os::unix::fs::symlink(&root, top.join("aka")).unwrap();
        let can = |p: &Path| agents_can_write(p, &home, &root);
        assert!(can(&root.join("a/githostd")));
        assert!(can(&home.join("tmp/s/githostd")));
        assert!(can(&top.join("aka/githostd")), "where its folder leads");
        assert!(can(Path::new("/tmp/claude/githostd")));
        assert!(can(Path::new("/private/tmp/claude-501/x/githostd")));
        assert!(!can(Path::new("/opt/homebrew/bin/githostd")));
        // Homebrew's own folder on Linux, the same on every machine.
        assert!(!can(Path::new("/home/linuxbrew/.linuxbrew/bin/githostd"))); // paths-ok
        std::fs::remove_dir_all(&top).unwrap();
    }

    /// Whether a set, without its brackets, has `c` in it.
    fn in_set(set: &[char], c: char) -> bool {
        let mut i = 0;
        while i < set.len() {
            if i + 2 < set.len() && set[i + 1] == '-' {
                if (set[i]..=set[i + 2]).contains(&c) {
                    return true;
                }
                i += 3;
            } else if set[i] == c {
                return true;
            } else {
                i += 1;
            }
        }
        false
    }

    struct Computer {
        d: PathBuf,
        walls: Walls,
    }

    impl Drop for Computer {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
        }
    }

    /// The default layout: the agents' folders and the sessions' temporary ones inside githostd's.
    fn computer(tag: &str) -> Computer {
        let d = std::env::temp_dir().join(format!("githostd-walls-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = d.real().unwrap();
        for x in [
            "g/agents/o/me/work/.git",
            "g/agents/o/sib",
            "g/tmp/s1",
            "g/tmp/s2",
            "g/sessions/s1",
            "g/sessions/s2",
            "claude/projects/other",
            "elsewhere",
        ] {
            std::fs::create_dir_all(d.join(x)).unwrap();
        }
        for x in [
            "g/runner-token",
            "g/sessions/s2/settings.json",
            "g/agents/o/sib/notes",
            "claude/projects/other/c.jsonl",
            "elsewhere/tool",
        ] {
            std::fs::write(d.join(x), "x").unwrap();
        }
        let g = d.join("g");
        let walls = Walls::new(&Places {
            home: &g,
            others: &[],
            person: None,
            root: &g.join("agents"),
            claude: &d.join("claude"),
            workdir: &g.join("agents/o/me"),
            tmp: &g.join("tmp/s1"),
            files: &g.join("sessions/s1"),
            exe: &g.join("bin/githostd"),
        });
        Computer { d, walls }
    }

    impl Computer {
        fn refused(&self, tool: &str, input: Value) -> bool {
            self.walls
                .refuse(tool, &input, &self.d.join("g/agents/o/me"))
                .is_some()
        }

        fn at(&self, p: &str) -> String {
            self.d.join(p).display().to_string()
        }
    }

    #[test]
    fn a_tool_reads_the_sessions_own_folders_and_the_rest_of_the_computer() {
        let c = computer("own");
        for p in [
            "g/agents/o/me/work/a",
            "g/tmp/s1/x",
            "g/sessions/s1/gitconfig",
            "elsewhere/tool",
        ] {
            assert!(!c.refused("Read", json!({ "file_path": c.at(p) })), "{p}");
        }
        assert!(!c.refused("Grep", json!({ "pattern": "x" })));
        assert!(!c.refused("Glob", json!({ "pattern": "**/*.rs" })));
        assert!(!c.refused("Edit", json!({ "file_path": "work/new/file" })));
        assert!(!c.refused(
            "Bash",
            json!({ "command": "cat ../sib/notes", "path": "/x" })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_reads_nothing_of_githostds_or_another_agents() {
        let c = computer("others");
        for p in [
            "g/runner-token",
            "g/agents/o/sib/notes",
            "g/tmp/s2/x",
            "g/sessions/s2/settings.json",
            "claude/projects/other/c.jsonl",
        ] {
            assert!(c.refused("Read", json!({ "file_path": c.at(p) })), "{p}");
            assert!(
                c.refused("SomeNewTool", json!({ "in": [{ "filePaths": [c.at(p)] }] })),
                "{p}"
            );
        }
        // Reached another way: from the folder it's in, through a link, above, or by a pattern.
        assert!(c.refused("Read", json!({ "file_path": "../sib/notes" })));
        std::os::unix::fs::symlink(c.at("g/runner-token"), c.at("g/agents/o/me/t")).unwrap();
        std::os::unix::fs::symlink(c.at("g"), c.at("g/agents/o/me/up")).unwrap();
        assert!(c.refused("Read", json!({ "file_path": "t" })));
        assert!(c.refused("Read", json!({ "file_path": "up/runner-token" })));
        assert!(c.refused("Read", json!({ "file_path": "up/none/../runner-token" })));
        assert!(c.refused("Grep", json!({ "pattern": "x", "path": c.at("") })));
        assert!(c.refused("Glob", json!({ "pattern": "../*/notes" })));
        assert!(c.refused("Glob", json!({ "pattern": format!("{}/*", c.at("g")) })));
        assert!(c.refused("Glob", json!({ "pattern": c.at("g/runner-token") })));
    }

    #[test]
    fn an_agent_that_arrives_later_is_behind_the_wall_too() {
        let c = computer("later");
        std::fs::create_dir_all(c.at("g/agents/p/new")).unwrap();
        std::fs::write(c.at("g/agents/p/new/notes"), "x").unwrap();
        assert!(c.refused("Read", json!({ "file_path": c.at("g/agents/p/new/notes") })));
        let (hidden, read) = c.walls.sandbox("tcp:127.0.0.1:1");
        assert!(hidden.contains(&c.at("g")));
        assert!(
            !read
                .iter()
                .any(|r| c.at("g/agents/p/new").starts_with(r.as_str()))
        );
    }

    #[test]
    fn a_tool_writes_but_in_githostds_folder_and_other_agents_and_never_what_runs_outside_it() {
        let c = computer("writes");
        assert!(!c.refused("Write", json!({ "file_path": c.at("elsewhere/tool") })));
        for p in [
            "g/sessions/s1/settings.json",
            "g/sessions/s1/walls.json",
            "g/agents/o/sib/notes",
            "g/agents/o/me/.claude/settings.json",
            "g/agents/o/me/.mcp.json",
            "g/agents/o/me/work/.git/hooks/pre-commit",
        ] {
            assert!(c.refused("Write", json!({ "file_path": c.at(p) })), "{p}");
        }
        assert!(!c.refused("Write", json!({ "file_path": c.at("g/tmp/s1/new") })));
        assert!(!c.refused(
            "Write",
            json!({ "file_path": c.at("g/agents/o/me/work/.gitignore") })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn the_sandbox_gives_back_the_sessions_own_with_its_gits_way_to_githostd() {
        let c = computer("sandbox");
        let sock = c.at("g/githostd.sock");
        let (hidden, read) = c.walls.sandbox(&sock);
        assert!(hidden.contains(&c.at("g")) && hidden.contains(&c.at("claude/projects")));
        for p in [
            "g/agents/o/me",
            "g/tmp/s1",
            "g/sessions/s1",
            "g/bin/githostd",
            "g/githostd.sock",
        ] {
            assert!(read.contains(&c.at(p)), "{p} in {read:?}");
        }
        assert!(!read.contains(&c.at("g/sessions")) && !read.contains(&c.at("g")));
    }

    /// A pattern of `all_but`'s against a name.
    fn matches(pattern: &str, name: &str) -> bool {
        let (mut p, mut n) = (pattern.chars(), name.chars());
        while let Some(c) = p.next() {
            match c {
                '*' => return true,
                '?' if n.next().is_none() => return false,
                '?' => {}
                '[' => {
                    let set: Vec<char> = p.by_ref().take_while(|c| *c != ']').collect();
                    let Some(c) = n.next() else { return false };
                    if !in_set(&set, c) {
                        return false;
                    }
                }
                '\\' if p.next() != n.next() => return false,
                '\\' => {}
                c if n.next() != Some(c) => return false,
                _ => {}
            }
        }
        n.next().is_none()
    }

    #[test]
    fn every_name_but_its_own_is_matched() {
        for own in ["run-1", "a", "zed", "Z9_.-"] {
            let all = all_but(own);
            assert!(!all.iter().any(|p| matches(p, own)), "{all:?}");
            let more = format!("{own}0");
            for other in [
                "r", "run", "run-", "run-2", "run-10", "x", "un-1", "-", "9", &more,
            ] {
                assert!(
                    other == own || all.iter().any(|p| matches(p, other)),
                    "{other} in {all:?}"
                );
            }
        }
        assert_eq!(others('b'), "[-._0-9AC-Zac-z]");
        assert_eq!(others('z'), "[-._0-9A-Ya-y]");
        assert_eq!(others('0'), "[-._1-9A-Za-z]");
        assert_eq!(others('-'), "[._0-9A-Za-z]");
        let letters: Vec<char> = ('0'..='9')
            .chain('A'..='Z')
            .chain('a'..='z')
            .chain(['-', '.', '_'])
            .collect();
        for c in &letters {
            let set: Vec<char> = others(*c).trim_matches(['[', ']']).chars().collect();
            for l in &letters {
                assert_eq!(in_set(&set, *l), !l.eq_ignore_ascii_case(c), "{c} {l}");
            }
        }
    }

    #[test]
    fn the_rules_cover_who_comes_later_and_never_its_own() {
        let c = computer("rules");
        let rules = c.walls.rules();
        let covered = |p: &str| covers(&rules, &c.at(p));
        for p in [
            "g/runner-token",
            "g/state.json",
            "g/agents/o/sib/notes",
            "g/agents/o/m",
            "g/agents/o/me2/x",
            "g/agents/later/x",
            "g/tmp/s2/x",
            "g/sessions/s2/settings.json",
            "claude/history.jsonl",
            "g/projects/40438a6cd9303da5-harbor/runner-token",
            "g/projects/40438a6cd9303da5-harbor/agents/slate/ferry/x",
        ] {
            assert!(covered(p), "{p} in {rules:?}");
        }
        for p in [
            "g/agents/o/me/x",
            "g/tmp/s1/x",
            "g/sessions/s1/gitconfig",
            "elsewhere/tool",
        ] {
            assert!(!covered(p), "{p} in {rules:?}");
        }
        // A long name's, still few and short enough for a Mac's sandbox.
        assert!(rules.len() < 150, "{}", rules.len());
    }

    /// Whether one of `rules` covers `at`: what it names, and all beneath that.
    fn covers(rules: &[String], at: &str) -> bool {
        let p = rule_path(Path::new(at));
        rules.iter().any(|r| {
            let r = r.strip_prefix("Read(/").unwrap().strip_suffix(')').unwrap();
            let (r, p): (Vec<_>, Vec<_>) = (r.split('/').collect(), p.split('/').collect());
            r.len() <= p.len() && r.iter().zip(&p).all(|(r, p)| matches(r, p))
        })
    }

    /// A project's agents come from another account than the person's own, and than another project's.
    #[test]
    fn a_projects_agents_are_kept_from_every_other_computers_here() {
        let c = computer("project");
        let g = c.d.join("g");
        let home = g.join("projects/40438a6cd9303da5-harbor");
        let tmp = crate::config::session_tmp(&home, "0123456789abcdef0123");
        let mine = [
            home.join("agents/slate/ferry"),
            tmp.clone(),
            home.join("sessions/0123456789abcdef0123"),
        ];
        for d in &mine {
            std::fs::create_dir_all(d).unwrap();
        }
        let elsewhere = c.d.join("set-elsewhere");
        let walls = Walls::new(&Places {
            home: &home,
            others: std::slice::from_ref(&elsewhere),
            person: None,
            root: &home.join("agents"),
            claude: &c.d.join("claude"),
            workdir: &mine[0],
            tmp: &tmp,
            files: &mine[2],
            exe: &g.join("bin/githostd"),
        });
        let rules = walls.rules();
        let reads = |p: &Path| {
            let input = json!({ "file_path": p });
            walls.refuse("Read", &input, &mine[0]).is_none()
        };
        let person = project(&g.join("agents/o/me"));
        let another = project(&g.join("projects/9f00000000000000-harbor/agents/o/me"));
        for p in [
            g.join("runner-token"),
            g.join("config.json"),
            g.join("agents/o/me/work"),
            g.join("sessions/s1/settings.json"),
            g.join("tmp/s1/x"),
            g.join("projects/9f00000000000000-harbor/runner-token"),
            g.join("projects/9f00000000000000-harbor/agents/o/me/x"),
            home.join("runner-token"),
            home.join("agents/slate/other/x"),
            elsewhere.join("o/me"),
            c.d.join("claude/projects").join(person).join("a.jsonl"),
            c.d.join("claude/projects").join(another).join("a.jsonl"),
        ] {
            assert!(!reads(&p), "{p:?}");
            assert!(covers(&rules, &p.display().to_string()), "{p:?}: {rules:?}");
        }
        for d in &mine {
            assert!(reads(&d.join("x")), "{d:?}");
            assert!(
                !covers(&rules, &d.join("x").display().to_string()),
                "{d:?}: {rules:?}"
            );
        }
        assert!(rules.len() < 150, "{}", rules.len());
    }

    #[test]
    fn an_older_claude_code_isnt_taken_at_its_word() {
        for v in [
            "2.1.348 (Claude Code)\n",
            "2.1.1000",
            "2.2.0",
            "3.0.1 (Claude Code)",
        ] {
            assert!(new_enough(v).is_ok(), "{v}");
        }
        for v in [
            "2.1.347 (Claude Code)",
            "2.0.999",
            "1.9.400",
            "",
            "unknown",
            "2.1",
        ] {
            assert!(new_enough(v).is_err(), "{v}");
        }
    }

    #[test]
    fn a_guard_that_cant_answer_refuses() {
        let c = computer("guard");
        let f = c.d.join("walls.json");
        let call = json!({ "tool_name": "Read", "cwd": c.at("g/agents/o/me"), "tool_input": { "file_path": "a" } });
        let call = call.to_string();
        assert!(guard(&f, call.as_bytes()).is_err(), "no rules");
        std::fs::write(&f, serde_json::to_vec(&c.walls).unwrap()).unwrap();
        assert_eq!(guard(&f, call.as_bytes()), Ok(()));
        assert!(guard(&f, b"{}").is_err());
        assert!(guard(&f, b"").is_err());
    }
}
