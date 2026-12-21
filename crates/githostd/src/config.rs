//! The runner's configuration: `<home>/config.json`, written by `githostd join` and edited by
//! the person. Every field but `host` has a default.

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
    /// Sessions running at once, at most. githost never sends more; the runner refuses past it too.
    pub capacity: usize,
    /// Where agents' folders live (one per agent, kept across its sessions). Default `<home>/agents`.
    pub root: Option<PathBuf>,
    /// Where the credential helpers ask: a Unix socket path (default `<home>/githostd.sock`), or
    /// `tcp:127.0.0.1:<port>` (port 0: chosen once, then reused) where Unix sockets can't be bound.
    pub helper: Option<String>,
    /// The `claude` program: a bare name found on PATH, or an absolute path. Not a relative one:
    /// sessions start from inside each agent's folder.
    pub claude: String,
    /// githost's plugin (the mod), passed as `--plugin-dir`, to use another than githostd's own.
    /// None: the one it carries (plugin.rs).
    pub plugin_dir: Option<PathBuf>,
    /// `--permission-mode` for sessions, if any.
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
    /// The settings sources a session loads besides githostd's own (`--setting-sources`). The
    /// default leaves out `user`: the person's plugins, hooks, permissions and sandbox paths
    /// aren't the agent's. `null` loads Claude Code's default (all of them).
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
    /// How long a session started or woken with something to do may go without asking its model, from
    /// when it was told or last wrote to its conversation, before it's stopped and told again. Twice
    /// this the second time, if what it was told isn't in its conversation yet.
    pub begin_secs: u64,
    /// The longest that may take, however much it writes there.
    pub begin_most_secs: u64,
    /// A running session whose harness says it isn't working, and whose transcript has been quiet
    /// this long, is stopped and becomes asleep (its conversation kept; a wake resumes it). 0
    /// leaves it to the harness, which ends a finished background session after an hour.
    pub idle_sleep_secs: u64,
    /// Running in a container githost started (`githostd container`): one agent's own machine, or a
    /// person's codespace (`Config::agents_machine`, `Config::codespace`). Either way the container is the
    /// boundary, so sessions have no sandbox of their own and aren't asked for permissions, and jobs are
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
    /// Remote Control: a host of its own (`GITHOST_LOGIN_DOOR`), which that session's sandbox
    /// doesn't let its commands reach, or else the gateway, which it doesn't let them reach either.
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
            capacity: 4,
            root: None,
            helper: None,
            claude: "claude".into(),
            plugin_dir: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume_repeats_flags: false,
            setting_sources: Some("project,local".into()),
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
            begin_secs: 180,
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
    pub fn load(home: &Path) -> Result<Config, String> {
        let p = home.join("config.json");
        let raw = std::fs::read(&p)
            .map_err(|e| format!("{}: {e} (run `githost-runner join` first)", p.display()))?;
        let mut c: Config =
            serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", p.display()))?;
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
                home.join("githostd.sock").display().to_string()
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
            // Nobody is there to ask. What the agent may use is listed in its settings (runner.rs
            // `files`); anything else is refused, not asked for.
            permission_mode: Some("dontAsk".into()),
            // Named, so that what pays for Claude never decides what runs: Claude Code 2.1.348 starts
            // on Opus with a key and on Sonnet with a sign-in token.
            // In a codespace the person's own sign-in pays, so it's as on their computer: Claude Code's
            // default for that sign-in.
            model: (!codespace).then(|| "claude-opus-5-5".into()),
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
                // Claude Code would use one of these in place of the person's sign-in, unasked.
                .filter(|k| !codespace || !crate::runner::CLAUDE_SIGN_IN.contains(k))
                .map(String::from)
                .collect(),
            ..everyone
        })
    }

    /// The container, where it's one agent's own machine: Claude is reached through githost, the agent's home
    /// is saved outside, and githostd exits when there's nothing to do. None on a person's computer and in
    /// their codespace, where the Claude sign-in is the person's: nothing that asks this may touch it.
    pub fn agents_machine(&self) -> Option<&Container> {
        self.container.as_ref().filter(|c| !c.codespace)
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

/// The runner's home: `--home`, else `$GITHOSTD_HOME`, else the person's default (`default_home`).
pub fn home(arg: Option<PathBuf>, container: bool) -> PathBuf {
    arg.or_else(|| std::env::var_os("GITHOSTD_HOME").map(PathBuf::from))
        .unwrap_or_else(|| {
            let person = crate::util::person_home();
            default_home(&person, container)
        })
}

/// `~/.githost-runner`; in a container, `~/.githostd`. What's saved of an agent there is put back by
/// its path under the home (memory.rs), and Claude Code finds a conversation by its folder's path, so
/// under another name every agent saved so far would wake without its work or its memory.
fn default_home(person: &Path, container: bool) -> PathBuf {
    person.join(if container {
        ".githostd"
    } else {
        ".githost-runner"
    })
}

/// The runner credential: `$GITHOSTD_TOKEN`, else `<home>/runner-token` (mode 0600).
/// (The OS keychain is the better home for it; see the notebook.)
pub fn runner_token(home: &Path) -> Result<String, String> {
    if let Ok(t) = std::env::var("GITHOSTD_TOKEN")
        && !t.is_empty()
    {
        return Ok(t);
    }
    let p = home.join("runner-token");
    let t = std::fs::read_to_string(&p)
        .map_err(|e| format!("{}: {e} (run `githost-runner join` first)", p.display()))?;
    Ok(t.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn container(extra: &[(&str, &str)]) -> Config {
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
        // Nothing that Claude Code would use in place of the person's sign-in.
        assert_eq!(c.pass_env, vec!["NPM_TOKEN".to_string()]);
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
}
