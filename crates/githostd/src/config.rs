//! The runner's configuration: `<home>/config.json`, written by `githostd join` and edited by
//! the person. Every field but `host` has a default.

use crate::util::Real;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Config {
    /// githost's base URL.
    pub host: String,
    /// Whose computer it is on githost, as `join` was told it. For the person to read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Whether that account is an organization, whose computers are in its own settings.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub organization: bool,
    /// The folder this computer is for, when it joined in one (`projects/` under the person's own
    /// home): githost-runner run there, or in a folder inside it, is this computer. None: the
    /// person's own, for anywhere without one of its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<PathBuf>,
    /// The computer's name on githost, as it joined, such as "kit's MacBook · harbor".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Sessions running at once, at most. githost never sends more; the runner refuses past it too.
    pub capacity: usize,
    /// Where agents' folders live (one per agent, kept across its sessions). Default `<home>/agents`.
    pub root: Option<PathBuf>,
    /// Where the credential helpers ask: a Unix socket path (default `<home>/githostd.sock`, or
    /// `short_socket` when that's too long), or
    /// `tcp:127.0.0.1:<port>` (port 0: chosen once, then reused) where Unix sockets can't be bound.
    pub helper: Option<String>,
    /// The `claude` program: a bare name found on PATH, or an absolute path. Not a relative one:
    /// sessions start from inside each agent's folder.
    pub claude: String,
    /// githost's plugin (the mod), passed as `--plugin-dir`, to use another than githostd's own.
    /// None: the one it carries (plugin.rs).
    pub plugin_dir: Option<PathBuf>,
    /// `--permission-mode` for sessions, if any: in an agent's own container, where nobody answers a question. It
    /// wins over every settings file but managed ones, so on a person's machine there's none. A background session
    /// starts there in the `defaultMode` the person set for agents (agents_settings.rs), or they, their
    /// organization or the repository set, or in Claude Code's own default, `auto` (tried with the version in
    /// the Dockerfile, resumed ones too).
    #[serde(skip)]
    pub permission_mode: Option<String>,
    /// The model and effort for a job that names neither: only the wake of a session from before
    /// githost chose them, since every start now says both. Unset, the harness's default, which for
    /// Claude Code depends on how it's signed in.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Repeat the launch flags on `claude --resume <id> --bg`. Claude Code's docs (2026-12) say
    /// a resume by full ID after a stop carries them and not to repeat them; the first real run
    /// checks it (the wake check reports when they didn't come back).
    pub resume_repeats_flags: bool,
    /// The settings sources a session loads besides githostd's own (`--setting-sources`), such as
    /// `"project,local"`. None, the default, loads Claude Code's own default, all of them: a session
    /// is Claude Code as its person runs it, with their permissions, hooks and plugins. githost's
    /// plugin, given with `--plugin-dir`, takes the place of a copy the person installed.
    pub setting_sources: Option<String>,
    /// Load only githost's MCP server (`--strict-mcp-config`), not the person's.
    pub strict_mcp: bool,
    /// More variable names to set empty in sessions, beside session_env::BLANK: what another
    /// session's daemon environment may carry on this machine.
    pub blank_env: Vec<String>,
    /// Environment variables carried from the runner's own environment into sessions, beyond the
    /// basics (PATH, HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, CLAUDE_CONFIG_DIR). Anything named
    /// here reaches the agent: a credential named here works from wherever the agent sends it.
    pub pass_env: Vec<String>,
    /// Refuse to start or wake a session below this much free disk.
    pub min_free_bytes: u64,
    /// Under disk pressure, remove ended agents' folders (work already kept) idle this long.
    pub reclaim_grace_secs: u64,
    /// Upload sessions' transcripts to githost as the run's log.
    pub transcripts: bool,
    /// Seconds between reconciles (harness list, states, transcripts, tokens).
    pub tick_secs: u64,
    /// Seconds between full reports to githost.
    pub report_secs: u64,
    /// Seconds between looks at a Remote Control link whose state is known: each starts Claude Code to
    /// read the session's terminal. One whose state isn't known yet is looked for at each tick.
    pub link_look_secs: u64,
    /// Seconds by which a session's MCP must have asked for its token, from its launch or, where it
    /// was told something, from when it asks its model.
    pub wake_check_secs: u64,
    /// How long one launched with words, or woken, may be listed with no process before it counts as gone: a busy
    /// machine takes a while, and the words, or the turn it was woken for, would be lost with its container. One woken
    /// for a message has `begin_secs` for as long as something of it runs.
    pub listed_secs: u64,
    /// How long a session started or woken with something to do may go without asking its model, from
    /// when it was told or last wrote to its conversation, before it's stopped and told again. Twice
    /// this the second time, if what it was told isn't in its conversation yet.
    pub begin_secs: u64,
    /// How long an agent on its own machine, quiet, stays up while its clones, their histories and their large files
    /// are still coming (githost#1013). Sleep would end that, and the next wake begin it again.
    pub bring_secs: u64,
    /// The longest that may take, however much it writes there.
    pub begin_most_secs: u64,
    /// A running session whose harness says it isn't working, and whose transcript has been quiet
    /// this long, is stopped and becomes asleep (its conversation kept; a wake resumes it). 0
    /// leaves it to the harness, which ends a finished background session after an hour.
    pub idle_sleep_secs: u64,
    /// Running in a container githost started (`githostd container`): one agent's own machine, or a
    /// person's codespace (`Config::agents_machine`, `Config::codespace`). Either way the container is the
    /// boundary, so sessions aren't asked for permissions, and jobs are
    /// asked for over HTTP.
    pub container: Option<Container>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Container {
    /// Where everything goes that needs something the container mustn't hold: the runner protocol
    /// (`/api/runner`), Claude's API (`/claude`) and the saved memory (`/disk`). githost answers it
    /// outside the container and adds the credential each needs.
    pub gateway: String,
    /// Seconds between saves of the memory while the agent works.
    pub save_secs: u64,
    /// What Claude Code is told it runs on, so it sends what goes with it: an API key, or a Claude
    /// sign-in token. It gets a stand-in for either, and the gateway adds the real one.
    #[serde(default)]
    pub claude_token: bool,
    /// Where githostd asks for the owner's Claude login (claude_login.rs) for a session under
    /// Remote Control: a host of its own (`GITHOST_LOGIN_DOOR`), or else the gateway.
    #[serde(default)]
    pub login_door: String,
    /// A person's codespace (program#474), which is their computer: many agents, on the Claude sign-in the
    /// person made here, its whole disk kept by githost. Otherwise one agent's machine.
    #[serde(default)]
    pub codespace: bool,
}

impl Container {
    /// Where the Claude login store is answered.
    pub fn login_door(&self) -> &str {
        if self.login_door.is_empty() {
            &self.gateway
        } else {
            &self.login_door
        }
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            host: String::new(),
            account: None,
            organization: false,
            project: None,
            name: None,
            capacity: 4,
            root: None,
            helper: None,
            claude: "claude".into(),
            plugin_dir: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume_repeats_flags: false,
            setting_sources: None,
            strict_mcp: true,
            blank_env: Vec::new(),
            pass_env: Vec::new(),
            min_free_bytes: 5 << 30,
            reclaim_grace_secs: 24 * 3600,
            transcripts: true,
            tick_secs: 15,
            report_secs: 240,
            link_look_secs: 60,
            wake_check_secs: 60,
            listed_secs: 60,
            begin_secs: 180,
            bring_secs: 900,
            begin_most_secs: 600,
            idle_sleep_secs: 300,
            container: None,
        }
    }
}

/// On Windows, a bare program name as a program can be started by it: the first `<name>.exe` or
/// `<name>.cmd` on PATH, whole. A program starts another only by an `.exe`'s name; npm installs
/// `claude` as `claude.cmd`, which std runs (through cmd, its arguments escaped) only by its path.
/// Anything else, and everywhere but Windows, as it is.
pub fn windows_program(name: &str) -> String {
    if !cfg!(windows) || name.is_empty() || name.contains(['/', '\\', '.']) {
        return name.to_string();
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .flat_map(|d| ["exe", "cmd"].map(|x| d.join(format!("{name}.{x}"))))
        .find(|p| p.is_file())
        .map_or_else(|| name.to_string(), |p| p.display().to_string())
}

impl Config {
    /// A project's own settings are over the person's, key by key, but for what makes it a
    /// computer of its own (`OWN`).
    pub fn load(home: &Path) -> Result<Config, String> {
        let read = |p: &Path| -> Result<serde_json::Map<String, serde_json::Value>, String> {
            let raw = std::fs::read(p).map_err(|e| {
                format!("{}: {e} (run {} first)", p.display(), command(home, "join"))
            })?;
            serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", p.display()))
        };
        let p = home.join("config.json");
        let mut all = match person_of(home) {
            Some(person) if person.join("config.json").exists() => {
                let mut theirs = read(&person.join("config.json"))?;
                theirs.retain(|k, _| !OWN.contains(&k.as_str()));
                theirs
            }
            _ => serde_json::Map::new(),
        };
        all.extend(read(&p)?);
        let mut c: Config = serde_json::from_value(serde_json::Value::Object(all))
            .map_err(|e| format!("{}: {e}", p.display()))?;
        if c.host.is_empty() {
            return Err(format!("{}: `host` is required", p.display()));
        }
        c.claude = windows_program(&c.claude);
        Ok(c)
    }

    /// The page that lists this computer, for the person to open.
    pub fn computers(&self) -> String {
        let host = self.host();
        match &self.account {
            Some(org) if self.organization => format!("{host}/orgs/{org}/settings/runners"),
            _ => format!("{host}/settings/runners"),
        }
    }

    pub fn root(&self, home: &Path) -> PathBuf {
        self.root.clone().unwrap_or_else(|| home.join("agents"))
    }

    /// Where the helpers reach the runner: a Unix socket in the home, or on Windows, where std has
    /// none, a loopback port the system chooses (kept across restarts, `Runner::bind_helper`).
    pub fn helper(&self, home: &Path) -> String {
        self.helper.clone().unwrap_or_else(|| {
            if cfg!(windows) {
                "tcp:127.0.0.1:0".into()
            } else {
                let own = if let Some(person) = person_of(home) {
                    let name = home.file_name().unwrap_or_default().to_string_lossy();
                    person.join(format!(
                        "p-{}.sock",
                        &crate::util::hex(&fnv(name.as_bytes()))[..8]
                    ))
                } else {
                    home.join("githostd.sock")
                };
                let fits = own.as_os_str().len() <= SOCKET_PATH_MOST;
                let at = if fits { own } else { short_socket(home) };
                at.display().to_string()
            }
        })
    }

    /// In a container, from the environment githost starts it with: `GITHOST_URL` (its public
    /// address) and `GITHOST_GATEWAY`.
    pub fn in_container(env: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let need = |k: &str| {
            env(k).filter(|v| !v.is_empty()).ok_or_else(|| {
                format!("{k} isn't set: githost sets it when it starts the container")
            })
        };
        let secs = |k: &str, d: u64| match env(k).filter(|v| !v.is_empty()) {
            Some(v) => v
                .parse()
                .map_err(|_| format!("{k} takes a number of seconds")),
            None => Ok(d),
        };
        let codespace = match env("GITHOST_MACHINE").as_deref() {
            None | Some("" | "agent") => false,
            Some("codespace") => true,
            Some(_) => return Err("GITHOST_MACHINE is `agent` or `codespace`".into()),
        };
        let everyone = Config::default();
        Ok(Config {
            host: need("GITHOST_URL")?,
            capacity: if codespace { everyone.capacity } else { 1 },
            plugin_dir: Some(need("GITHOSTD_PLUGIN_DIR")?.into()),
            // On an agent's own machine, what it may use is listed in its settings (runner.rs `files`), and
            // anything else is refused, as nobody is there to ask. A codespace has no such list: it's as on
            // the person's computer, where Claude Code decides.
            permission_mode: (!codespace).then(|| "dontAsk".into()),
            // Named, so that what pays for Claude never decides what runs: Claude Code 2.1.348 starts
            // on Opus with a key and on Sonnet with a sign-in token.
            // In a codespace the person's own sign-in pays, so it's as on their computer: Claude Code's
            // default for that sign-in.
            model: (!codespace).then(|| "claude-opus-5-6".into()),
            effort: (!codespace).then(|| "medium".into()),
            // Every container is a new githostd, which takes the session it wakes back from githost
            // and can't know what it was launched with. It launches each one with the plugin, so
            // it gives the flags again: otherwise an agent with a budget could never be woken.
            resume_repeats_flags: true,
            // The disk is the container's own, small, and gone when it sleeps.
            min_free_bytes: 256 << 20,
            tick_secs: secs("GITHOSTD_TICK_SECS", 5)?,
            // A waiting container is paid for, and a wake takes seconds.
            idle_sleep_secs: secs("GITHOSTD_IDLE_SECS", 120)?,
            bring_secs: secs("GITHOSTD_BRING_SECS", everyone.bring_secs)?,
            // What's wrong (unsaved work, Claude not answering) is said in a report.
            report_secs: secs("GITHOSTD_REPORT_SECS", 240)?,
            // Unset by githost: for a machine that refuses Unix sockets, as the tests' may.
            helper: env("GITHOSTD_HELPER").filter(|v| !v.is_empty()),
            container: Some(Container {
                gateway: need("GITHOST_GATEWAY")?.trim_end_matches('/').into(),
                save_secs: secs("GITHOSTD_SAVE_SECS", 60)?,
                claude_token: match env("GITHOST_CLAUDE").as_deref() {
                    None | Some("" | "key") => false,
                    Some("token") => true,
                    Some(_) => return Err("GITHOST_CLAUDE is `key` or `token`".into()),
                },
                login_door: env("GITHOST_LOGIN_DOOR")
                    .unwrap_or_default()
                    .trim_end_matches('/')
                    .into(),
                codespace,
            }),
            // The stand-ins for the agent's saved keys, and what makes programs trust githost's key
            // door: set by the engine only when the agent has a key (apps/engine/src/agent-keys.ts).
            pass_env: env("GITHOST_PASS_ENV")
                .unwrap_or_default()
                .split_whitespace()
                .map(String::from)
                .collect(),
            ..everyone
        })
    }

    /// The container, where it's one agent's own machine: Claude is reached through githost, the agent's home
    /// is saved outside, and githostd exits when there's nothing to do. None on a person's computer and in
    /// their codespace, where the Claude sign-in is the person's: nothing that asks this may touch it. Their
    /// `git` and `gh` are there too, so a repository's setup sent with an agent's start isn't run there.
    pub fn agents_machine(&self) -> Option<&Container> {
        self.container.as_ref().filter(|c| !c.codespace)
    }

    /// Whether it's a person's: their computer or their codespace, where several sessions and the person
    /// share one user. Not an agent's own machine, where it's alone.
    pub fn persons(&self) -> bool {
        self.agents_machine().is_none()
    }

    /// Whether this is a person's codespace.
    pub fn codespace(&self) -> bool {
        self.container.as_ref().is_some_and(|c| c.codespace)
    }

    /// Where the runner protocol is spoken.
    pub fn runner_host(&self) -> &str {
        self.container.as_ref().map_or(self.host(), |c| &c.gateway)
    }

    pub fn host(&self) -> &str {
        self.host.trim_end_matches('/')
    }
}

/// The runner's home: `--home`, else `$GITHOSTD_HOME`, else the default (`default_home`): a person's
/// codespace has the same as their computer, and only an agent's own container another.
pub fn home(arg: Option<PathBuf>, container: bool) -> PathBuf {
    arg.or_else(|| std::env::var_os("GITHOSTD_HOME").map(PathBuf::from))
        .unwrap_or_else(|| {
            let person = crate::util::person_home();
            let machine = std::env::var("GITHOST_MACHINE").ok();
            default_home(&person, agents_container(container, machine.as_deref()))
        })
}

/// The home of a codespace's own githost-runner, for what a person types there: where a computer's is. Their
/// shell's environment doesn't say it's a codespace's, so nothing here asks it.
pub fn codespaces_home() -> PathBuf {
    home(None, false)
}

/// Whether this is an agent's own container: a container githost started (`container`) that isn't a
/// person's codespace (`GITHOST_MACHINE`).
fn agents_container(container: bool, machine: Option<&str>) -> bool {
    container && machine != Some("codespace")
}

/// The home a person's command uses, run in `here`: `--home` or `$GITHOSTD_HOME` if given, else
/// `found`'s. `joining`: `join`'s, which is `here`'s own (`joins_for`). `here` is a real path (`util::here`).
pub fn chosen(arg: Option<PathBuf>, here: &Path, joining: bool) -> PathBuf {
    arg.or_else(|| std::env::var_os("GITHOSTD_HOME").map(PathBuf::from))
        .unwrap_or_else(|| {
            let person = crate::util::person_home();
            let own = default_home(&person, false);
            if joining {
                // Real, as `here` is: a home folder reached through a link is still theirs.
                joins_for(&own, &person.real().unwrap_or(person.clone()), here)
            } else {
                found(&own, here)
            }
        })
}

/// `githost-runner <cmd>`, for a person to type about the computer whose home is `home`. It says `--home` where
/// it would be about another one without.
pub fn command(home: &Path, cmd: &str) -> String {
    let meant = chosen(None, &crate::util::here(), false);
    let said = command_given(home, cmd, &meant);
    let path = crate::claude_code::terminals_path();
    match std::env::home_dir().filter(|person| only_by_path(person, &path)) {
        Some(_) => said.replacen("githost-runner", "~/.local/bin/githost-runner", 1),
        None => said,
    }
}

/// Whether a terminal would find githost-runner only by its whole path: it's where `install.sh` puts it, and
/// nothing on the PATH is called that. Windows' installer puts its folder on the PATH itself.
fn only_by_path(person: &Path, path: &std::ffi::OsStr) -> bool {
    cfg!(unix)
        && person.join(".local/bin/githost-runner").is_file()
        && !std::env::split_paths(path).any(|d| d.join("githost-runner").is_file())
}

/// `command`, where the command alone would be about the computer whose home is `meant`.
fn command_given(home: &Path, cmd: &str, meant: &Path) -> String {
    let mut said = "githost-runner".to_string();
    if !cmd.is_empty() {
        said += &format!(" {cmd}");
    }
    if home != meant {
        let home = home.display().to_string();
        let plain = |c: char| c.is_alphanumeric() || "/\\:._-".contains(c);
        said += &if home.chars().all(plain) {
            format!(" --home {home}")
        } else if cfg!(windows) {
            format!(" --home \"{home}\"")
        } else {
            format!(" --home '{}'", home.replace('\'', r"'\''"))
        };
    }
    format!("`{said}`")
}

/// What makes a project's githost-runner a computer of its own: never taken from the person's settings.
pub const OWN: [&str; 7] = [
    "host",
    "account",
    "organization",
    "project",
    "name",
    "root",
    "helper",
];

/// Where a project's own computer keeps its files: under the person's own home, by a hash of the folder's
/// whole path, so no two folders share one (`harbor-web` and `harbor/web`), and its name, to be read. The
/// hash is first, so its letters tell one project's from another's. Short, since agents' folders are inside it and Windows'
/// paths end at 260 characters.
pub fn project_home(own: &Path, folder: &Path) -> PathBuf {
    let name: String = folder
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .take(40)
        .collect();
    let whole = crate::util::hex(&fnv(folder.as_os_str().as_encoded_bytes()));
    own.join("projects").join(format!("{whole}-{name}"))
}

/// The folder that holds everything githost-runner keeps here, for the person's own computer and every
/// project's: the person's home, whichever `home` is.
pub fn everyones(home: &Path) -> &Path {
    person_of(home).unwrap_or(home)
}

/// The homes of the other computers here: the person's own, and each project's, but `home`.
pub fn beside(home: &Path) -> Vec<PathBuf> {
    let all = everyones(home);
    let projects = std::fs::read_dir(all.join("projects"));
    let projects = projects.into_iter().flatten().flatten().map(|d| d.path());
    std::iter::once(all.to_path_buf())
        .chain(projects)
        .filter(|h| h != home && h.join("runner-token").exists())
        .collect()
}

/// Whether another computer is joined here, once the one whose home is `left` isn't: beside it, or the person's own
/// and their projects', which aren't beside a home set with `--home`.
pub fn joined_too(left: &Path, person: &Path) -> bool {
    let own = default_home(person, false);
    own.join("runner-token").exists() || !beside(&own).is_empty() || !beside(left).is_empty()
}

/// The longest path a socket gets here. The system's own limit is 107 bytes on Linux and 103 on a Mac.
pub const SOCKET_PATH_MOST: usize = 100;

/// Where the helpers' socket is when `home` is too deep for one: a folder of this user's in `/tmp`, which no
/// other user can open (`helper::private_dir`), with a socket for each home.
pub fn short_socket(home: &Path) -> PathBuf {
    #[cfg(unix)]
    let uid = unsafe { libc::geteuid() };
    #[cfg(windows)]
    let uid = 0;
    let of = crate::util::hex(&fnv(home.as_os_str().as_encoded_bytes()));
    PathBuf::from(format!("/tmp/githost-runner-{uid}/{of}.sock"))
}

/// A session's temporary folder. All of them are in the person's home, a project's too, under a short
/// name: Claude Code's sandbox puts its sockets there, and a socket's path has 107 characters at most on
/// Linux, and 103 on a Mac. `key` is random, so its first letters are enough.
pub fn session_tmp(home: &Path, key: &str) -> PathBuf {
    let short: String = key.chars().take(12).collect();
    everyones(home).join("tmp").join(short)
}

/// The person's own home, if `home` is a project's, named as `project_home` names one. A home can be set
/// anywhere (`--home`), and one in some folder of theirs called `projects` is no project's: what's above
/// it isn't githost-runner's to use, or to clear away.
pub fn person_of(home: &Path) -> Option<&Path> {
    let name = home.file_name()?.to_str()?;
    let hash = name.split_once('-')?.0;
    if hash.len() != 16 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let projects = home.parent()?;
    (projects.file_name()? == "projects").then(|| projects.parent())?
}

/// The home githost-runner run in `here` uses: the nearest folder's, `here` or one above it, that
/// joined on its own; else the person's own.
pub fn found(own: &Path, here: &Path) -> PathBuf {
    here.ancestors()
        .map(|f| project_home(own, f))
        .find(|h| h.join("config.json").exists())
        .unwrap_or_else(|| own.to_path_buf())
}

/// The home `join` makes, run in `here`: in the person's home folder (or above it, as `/`), their own,
/// for anywhere; in a folder of a project that has joined, that project's (which says it has); elsewhere,
/// their own until that has joined, since a first command is often pasted into an editor's terminal, open
/// in some project; then `here`'s own.
pub fn joins_for(own: &Path, person: &Path, here: &Path) -> PathBuf {
    if person.starts_with(here) {
        return own.to_path_buf();
    }
    let found = found(own, here);
    if found != own || !own.join("runner-token").exists() {
        found
    } else {
        project_home(own, here)
    }
}

/// FNV-1a: a short, stable name for a long one.
fn fnv(b: &[u8]) -> [u8; 8] {
    let mut h: u64 = 0xcbf29ce484222325;
    for x in b {
        h ^= u64::from(*x);
        h = h.wrapping_mul(0x100000001b3);
    }
    h.to_be_bytes()
}

/// `~/.githost-runner`, where a person looks for its settings, on their computer and in their codespace
/// alike. In an agent's own container, `~/.githostd`, which nobody looks in: what's saved of an agent
/// there is put back by its path under the home (memory.rs), and Claude Code finds a conversation by
/// its folder's path, so under another name every agent saved so far would wake without its work.
fn default_home(person: &Path, agents_container: bool) -> PathBuf {
    person.join(if agents_container {
        ".githostd"
    } else {
        ".githost-runner"
    })
}

/// What to say where a computer that joined has lost its settings: its credential is there, and no config.json. Joining,
/// leaving and running all need them, so all three say this, and not that it has joined or that it hasn't (githost#997).
pub fn settings_gone(home: &Path) -> Option<String> {
    let gone = home.join("runner-token").exists() && !home.join("config.json").exists();
    let folder = crate::trust::shown(home);
    gone.then(|| {
        format!(
            "this computer joined githost, but its settings are gone: there's no config.json in {folder}. To begin \
             again, remove this computer in your settings on githost, under Computers (Runners for an \
             organization), move {folder} somewhere else, and join with a new code. Agents' work that wasn't pushed \
             is in its `agents` folder"
        )
    })
}

/// The runner credential: `<home>/runner-token` (mode 0600), or in a container githost started,
/// `$GITHOSTD_TOKEN`. Only there: on a person's computer each home is a computer of its own, and one
/// variable for them all would run a project's agents, or `leave`, as another computer.
/// (The OS keychain is the better home for it; see the notebook.)
pub fn runner_token(home: &Path, container: bool) -> Result<String, String> {
    if container
        && let Ok(t) = std::env::var("GITHOSTD_TOKEN")
        && !t.is_empty()
    {
        return Ok(t);
    }
    let p = home.join("runner-token");
    let t = std::fs::read_to_string(&p)
        .map_err(|e| format!("{}: {e} (run {} first)", p.display(), command(home, "join")))?;
    Ok(t.trim().to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn a_command_to_type_names_the_computer_its_about() {
        let usual = Path::new("/h/.githost-runner");
        let said = |home: &str, cmd| command_given(Path::new(home), cmd, usual);
        assert_eq!(said("/h/.githost-runner", ""), "`githost-runner`");
        assert_eq!(
            said("/h/.githost-runner", "leave"),
            "`githost-runner leave`"
        );
        assert_eq!(
            said("/h/org", "leave"),
            "`githost-runner leave --home /h/org`"
        );
        #[cfg(unix)]
        assert_eq!(
            said("/h/an org's", ""),
            r"`githost-runner --home '/h/an org'\''s'`"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_command_is_its_whole_path_only_where_a_terminal_would_find_it_no_other_way() {
        let d = crate::util::TestDir::new("by-path");
        let (bin, brew) = (d.join(".local/bin"), d.join("brew"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&brew).unwrap();
        let by_path = |dirs: &[&PathBuf]| only_by_path(&d, &std::env::join_paths(dirs).unwrap());
        assert!(!by_path(&[&brew]), "installed some other way");
        std::fs::write(bin.join("githost-runner"), "").unwrap();
        assert!(by_path(&[&brew]));
        assert!(!by_path(&[&brew, &bin]));
        std::fs::write(brew.join("githost-runner"), "").unwrap();
        assert!(!by_path(&[&brew]));
    }

    #[test]
    fn a_computers_page_is_its_owners() {
        let mut c = Config {
            host: "https://githost.ai/".into(),
            account: Some("acme".into()),
            ..Config::default()
        };
        assert_eq!(c.computers(), "https://githost.ai/settings/runners");
        c.organization = true;
        assert_eq!(
            c.computers(),
            "https://githost.ai/orgs/acme/settings/runners"
        );
    }

    pub(crate) fn container(extra: &[(&str, &str)]) -> Config {
        let mut vars = vec![
            ("GITHOST_URL", "https://githost.example"),
            ("GITHOSTD_PLUGIN_DIR", "/opt/githost/plugin"),
            ("GITHOST_GATEWAY", "http://gateway.internal"),
        ];
        vars.extend_from_slice(extra);
        Config::in_container(|k| {
            vars.iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        })
        .unwrap()
    }

    #[test]
    fn a_containers_home_is_the_one_its_saved_files_name() {
        let p = Path::new("/home/agent"); // paths-ok: the container's own home
        assert_eq!(default_home(p, true), p.join(".githostd"));
        assert_eq!(default_home(p, false), p.join(".githost-runner"));
    }

    /// A person finds githost-runner's settings in the same place in their codespace as on their computer.
    #[test]
    fn a_codespace_has_a_persons_home() {
        assert!(agents_container(true, None));
        assert!(agents_container(true, Some("agent")));
        assert!(!agents_container(true, Some("codespace")));
        assert!(!agents_container(false, None));
    }

    #[test]
    fn a_container_runs_one_session_at_a_time_as_the_web_door_needs() {
        // The web sign-in door (web_door.rs) signs in the one session a container runs. A container
        // that runs more needs a door per session first; the runner opens none until then.
        assert_eq!(container(&[]).capacity, 1);
    }

    #[test]
    fn a_codespace_is_its_persons_computer_and_no_agents_machine() {
        let c = container(&[
            ("GITHOST_MACHINE", "codespace"),
            (
                "GITHOST_PASS_ENV",
                "NPM_TOKEN ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN",
            ),
        ]);
        assert!(c.codespace() && c.agents_machine().is_none());
        assert_eq!(c.capacity, Config::default().capacity);
        assert_eq!((c.model, c.effort), (None, None));
        // `dontAsk` would refuse an agent there its shell.
        assert_eq!(c.permission_mode, None);
        assert_eq!(container(&[]).permission_mode.as_deref(), Some("dontAsk"));
        // Their Codespaces secrets, every one, as their own computer would have them.
        assert_eq!(
            c.pass_env,
            ["NPM_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]
        );
        assert!(container(&[]).agents_machine().is_some() && !container(&[]).codespace());
        // A name this one doesn't know is no reason to treat the machine as an agent's.
        let unknown = Config::in_container(|k| {
            Some(
                if k == "GITHOST_MACHINE" {
                    "shared"
                } else {
                    "1"
                }
                .to_string(),
            )
        });
        assert!(unknown.is_err());
    }

    #[test]
    fn a_container_wakes_its_sessions_with_the_plugin_given_again() {
        let c = container(&[]);
        assert!(c.resume_repeats_flags);
        assert_eq!(c.plugin_dir, Some(PathBuf::from("/opt/githost/plugin")));
    }

    #[test]
    fn a_container_passes_on_what_the_engine_names_and_nothing_without_it() {
        assert!(container(&[]).pass_env.is_empty());
        assert_eq!(
            container(&[("GITHOST_PASS_ENV", " NPM_TOKEN  NODE_EXTRA_CA_CERTS ")]).pass_env,
            vec!["NPM_TOKEN".to_string(), "NODE_EXTRA_CA_CERTS".to_string()]
        );
    }

    /// A project's computer is found from the folder githost-runner runs in, or one above it; join
    /// makes one for the folder it runs in, but in the person's home folder it's their own; and a
    /// project's settings are the person's but for what makes it a computer of its own.
    #[test]
    fn a_project_is_found_from_its_folder_and_has_the_persons_settings_but_its_own_account() {
        let base = std::env::temp_dir().join(format!(
            "projects-{}",
            crate::util::hex(&crate::util::rand_bytes::<4>())
        ));
        let (person, own) = (base.join("kit"), base.join("kit/.githost-runner"));
        let harbor = person.join("code/harbor");
        let home = project_home(&own, &harbor);
        assert_eq!(home.parent().unwrap(), own.join("projects"));
        assert!(home.to_string_lossy().ends_with("-harbor"));
        // The longest socket Claude Code's sandbox makes there fits, with room for a long user name.
        let deep = PathBuf::from("/home/a-long-name-of-somebody/.githost-runner"); // paths-ok: nobody's
        let deep = project_home(&deep, &person.join("a-project-with-quite-a-long-name"));
        let socket =
            session_tmp(&deep, "0123456789abcdef0123").join("claude-socks-0123456789abcdef.sock");
        assert!(socket.as_os_str().len() <= 103, "{socket:?}");
        // Each folder's is its own, whatever its path would read as with its separators gone.
        assert_ne!(
            project_home(&own, &person.join("code/harbor-web")),
            project_home(&own, &person.join("code/harbor/web"))
        );
        assert_ne!(
            project_home(&own, &person.join("code/é")),
            project_home(&own, &person.join("code/è"))
        );
        assert_eq!(person_of(&home), Some(own.as_path()));
        assert_eq!(person_of(&own), None);
        let set = person.join("projects/runner");
        assert_eq!(person_of(&set), None);
        assert_eq!(everyones(&set), set);

        assert_eq!(joins_for(&own, &person, &person), own);
        assert_eq!(joins_for(&own, &person, &base), own);
        // Nothing has joined here: the first is the person's own, wherever it's run.
        assert_eq!(joins_for(&own, &person, &harbor), own);

        // Nothing joined for it: the person's own, from the project and from inside it.
        let inside = harbor.join("src/deep");
        assert_eq!(found(&own, &inside), own);
        let write = |dir: &Path, v: serde_json::Value| {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("config.json"), v.to_string()).unwrap();
        };
        write(
            &own,
            serde_json::json!({ "host": "https://githost.ai", "account": "kit", "capacity": 7,
                "claude": "/opt/claude", "name": "kit's MacBook", "root": "/elsewhere" }),
        );
        write(
            &home,
            serde_json::json!({ "host": "https://git.example.com", "account": "harbor-co",
                "organization": true, "project": harbor, "name": "kit's MacBook · harbor" }),
        );
        assert_eq!(joins_for(&own, &person, &inside), home);
        let other = person.join("code/other");
        assert_eq!(joins_for(&own, &person, &other), own);
        std::fs::write(own.join("runner-token"), "").unwrap();
        assert_eq!(joins_for(&own, &person, &other), project_home(&own, &other));
        assert_eq!(joins_for(&own, &person, &person), own);
        assert_eq!(found(&own, &inside), home);
        assert_eq!(found(&own, &person.join("code/other")), own);
        // Whichever leaves last takes what they share.
        assert_eq!(beside(&home), std::slice::from_ref(&own));
        assert!(
            beside(&own).is_empty(),
            "the project hasn't its credential yet"
        );
        std::fs::write(home.join("runner-token"), "").unwrap();
        assert_eq!(beside(&own), std::slice::from_ref(&home));

        let c = Config::load(&home).unwrap();
        assert_eq!(
            (c.host(), c.account.as_deref()),
            ("https://git.example.com", Some("harbor-co"))
        );
        assert!(c.organization);
        assert_eq!(c.name.as_deref(), Some("kit's MacBook · harbor"));
        assert_eq!((c.capacity, c.claude.as_str()), (7, "/opt/claude"));
        // Its folders are its own, never the person's.
        assert_eq!(c.root(&home), home.join("agents"));
        let theirs = Config::load(&own).unwrap();
        assert_eq!(theirs.root(&own), PathBuf::from("/elsewhere"));
        // A home too deep for a socket has it in a short place, the same one each time and no other home's.
        if cfg!(unix) {
            let c = Config::default();
            let deep = |name: &str| PathBuf::from(format!("/srv/{}/{name}", "d".repeat(90)));
            let at = c.helper(&deep("a"));
            assert!(at.len() <= SOCKET_PATH_MOST, "{at}");
            assert_eq!(at, c.helper(&deep("a")));
            assert_ne!(at, c.helper(&deep("b")));
            let in_project = project_home(&deep("a"), &harbor);
            assert!(c.helper(&in_project).len() <= SOCKET_PATH_MOST);
            assert_eq!(c.helper(Path::new("/srv/r")), "/srv/r/githostd.sock");
            // A project's is in the person's home. Not asked of `own`: a Mac's temporary folder may be too deep itself.
            let sock = c.helper(&project_home(Path::new("/srv/r"), &harbor));
            assert!(sock.starts_with("/srv/r/p-") && sock.len() < 27, "{sock}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
