//! Running by itself on a person's computer: in the background now, and whenever they sign in.
//! `githost-runner start` sets it up and `githost-runner stop` takes it away; `join` asks whether to,
//! and `leave` takes it away too. It's launchd's on a Mac and systemd's, for the person's own account,
//! on Linux. Nothing here needs an administrator.
//!
//! The service file is ours, not Homebrew's (`brew services`), for one line it can't write: on Linux a
//! stopped service takes every process in its group with it, so each restart, an upgrade's included,
//! would end the agents at work. `KillMode=process` ends githostd alone. On a Mac Claude Code's daemon
//! leaves the group by itself; `AbandonProcessGroup` holds if that changes.
//!
//! An account has one. It names the home it was started for, and only that home's `stop` and `leave`
//! touch it, so a second home (a trial's, say) never takes away the first one's.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const LABEL: &str = "ai.githost.runner";
const UNIT: &str = "githost-runner.service";

/// What the service is told of the environment it was set up in: a service starts with almost none.
/// `claude` is found on `PATH`, and `CLAUDE_CONFIG_DIR` says which sign-in it uses. No more than that,
/// since anything else here may be a secret and this is a file.
const KEPT: &[&str] = &["PATH", "CLAUDE_CONFIG_DIR"];

/// The service of this account.
pub struct Service {
    mac: bool,
    file: PathBuf,
}

fn run(program: &str, args: &[&str]) -> Result<String, String> {
    let o = Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("{program}: {e}"))?;
    if o.status.success() {
        return Ok(String::from_utf8_lossy(&o.stdout).into_owned());
    }
    let said = String::from_utf8_lossy(&o.stderr);
    Err(format!("{program} {}: {}", args.join(" "), said.trim()))
}

fn domain() -> String {
    format!("gui/{}", uid())
}

/// This user's id, which launchd's and logind's names carry. Windows has none (nor either of them).
fn uid() -> u32 {
    #[cfg(unix)]
    // SAFETY: getuid has no preconditions.
    unsafe {
        libc::getuid()
    }
    #[cfg(windows)]
    0
}

impl Service {
    /// This account's, whether or not it's set up.
    pub fn here() -> Service {
        let person = crate::util::person_home();
        if cfg!(target_os = "macos") {
            return Service {
                mac: true,
                file: person.join(format!("Library/LaunchAgents/{LABEL}.plist")),
            };
        }
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|d| !d.is_empty())
            .map_or_else(|| person.join(".config"), PathBuf::from);
        Service {
            mac: false,
            file: config.join("systemd/user").join(UNIT),
        }
    }

    /// Whether this computer can have one at all.
    pub fn possible(&self) -> Result<(), String> {
        if cfg!(windows) {
            return Err("githost-runner runs in a terminal you keep open on Windows: no service runs it there".into());
        }
        if self.mac {
            return Ok(());
        }
        run("systemctl", &["--user", "show-environment"])
            .map(|_| ())
            .map_err(|_| {
                "it needs systemd, running for your account, and this computer has none".into()
            })
    }

    /// Whether one is set up for this home.
    pub fn is_for(&self, home: &Path) -> bool {
        std::fs::read_to_string(&self.file).is_ok_and(|s| s.contains(&self.names(home)))
    }

    /// How its file names the home, whole: one home's path may begin another's.
    fn names(&self, home: &Path) -> String {
        let home = home.display().to_string();
        if self.mac {
            format!("<string>{}</string>", xml(&home))
        } else {
            quoted(&home)
        }
    }

    fn loaded(&self) -> bool {
        self.mac && run("launchctl", &["print", &format!("{}/{LABEL}", domain())]).is_ok()
    }

    fn running(&self) -> bool {
        if self.mac {
            run("launchctl", &["print", &format!("{}/{LABEL}", domain())])
                .is_ok_and(|s| s.lines().any(|l| l.trim() == "state = running"))
        } else {
            run("systemctl", &["--user", "is-active", UNIT]).is_ok()
        }
    }

    /// Stop it, and leave it set up. The agents it started go on.
    pub fn pause(&self) -> Result<(), String> {
        if !self.mac {
            return run("systemctl", &["--user", "stop", UNIT]).map(|_| ());
        }
        if self.loaded() {
            run("launchctl", &["bootout", &format!("{}/{LABEL}", domain())])?;
            // launchd answers before the program has ended.
            let until = Instant::now() + Duration::from_secs(30);
            while self.loaded() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        Ok(())
    }

    /// Start it, as its file says.
    pub fn resume(&self) -> Result<(), String> {
        if self.mac {
            let file = self.file.display().to_string();
            run("launchctl", &["bootstrap", &domain(), &file])?;
        } else {
            run("systemctl", &["--user", "daemon-reload"])?;
            run("systemctl", &["--user", "enable", UNIT])?;
            run("systemctl", &["--user", "restart", UNIT])?;
        }
        // One that can't start ends at once, and is tried again later.
        std::thread::sleep(Duration::from_secs(2));
        if self.running() {
            Ok(())
        } else {
            Err("it ended as soon as it started".into())
        }
    }

    /// Set it up for `home`, running `exe`, and start it. One already there for this home is replaced
    /// and started again, which is how an upgraded program comes into use.
    pub fn start(&self, exe: &Path, home: &Path) -> Result<(), String> {
        self.possible()?;
        if self.file.exists() && !self.is_for(home) {
            return Err(format!(
                "this account already starts one for another folder: see {}",
                self.file.display()
            ));
        }
        let env: Vec<(&str, String)> = KEPT
            .iter()
            .filter_map(|k| std::env::var(k).ok().map(|v| (*k, v)))
            .collect();
        let text = self.text(exe, home, &env)?;
        if self.file.exists() {
            self.pause()?;
        }
        match crate::util::lock_home(home) {
            Ok(Some(_)) => {}
            Ok(None) => {
                return Err(
                    "githost-runner is already running at a terminal: stop it there (Ctrl-C) first"
                        .into(),
                );
            }
            Err(e) => return Err(format!("{}: {e}", home.display())),
        }
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        crate::util::write_private(&self.file, text.as_bytes())
            .map_err(|e| format!("{}: {e}", self.file.display()))?;
        self.resume()
            .map_err(|e| format!("{e}. {}", self.where_it_says(home)))
    }

    /// Stop it, and take it away.
    pub fn remove(&self) -> Result<(), String> {
        self.pause()?;
        if !self.mac {
            run("systemctl", &["--user", "disable", UNIT])?;
        }
        std::fs::remove_file(&self.file).map_err(|e| format!("{}: {e}", self.file.display()))?;
        self.remove_folders();
        if !self.mac {
            run("systemctl", &["--user", "daemon-reload"])?;
        }
        Ok(())
    }

    /// The folders `install` made for the file on Linux, `systemd/user` and `systemd` in the config
    /// folder, while they're empty: a computer with no service of the person's own has none until the
    /// runner's, so `leave` takes them too. One holding anything stays, the person's. (A Mac's
    /// LaunchAgents is the system's, and stays.)
    fn remove_folders(&self) {
        if self.mac {
            return;
        }
        let mut dir = self.file.parent();
        for _ in 0..2 {
            match dir {
                Some(d) if std::fs::remove_dir(d).is_ok() => dir = d.parent(),
                _ => return,
            }
        }
    }

    /// Where what it prints goes.
    pub fn where_it_says(&self, home: &Path) -> String {
        if self.mac {
            format!("What it says is in {}", log(home).display())
        } else {
            format!("To see what it says: journalctl --user -u {UNIT}")
        }
    }

    /// Linux ends an account's services when its person signs out, unless it was told not to.
    pub fn ends_at_sign_out(&self) -> bool {
        let me = uid().to_string();
        !self.mac
            && !run(
                "loginctl",
                &["show-user", &me, "--property=Linger", "--value"],
            )
            .is_ok_and(|s| s.trim() == "yes")
    }

    fn text(&self, exe: &Path, home: &Path, env: &[(&str, String)]) -> Result<String, String> {
        let said = [exe.display().to_string(), home.display().to_string()];
        if said
            .iter()
            .chain(env.iter().map(|(_, v)| v))
            .any(|s| s.chars().any(char::is_control))
        {
            return Err("a path here has a character a service file can't hold".into());
        }
        let (exe, names) = (&said[0], self.names(home));
        if self.mac {
            let env: String = env
                .iter()
                .map(|(k, v)| format!("    <key>{k}</key>\n    <string>{}</string>\n", xml(v)))
                .collect();
            let exe = xml(exe);
            let log = xml(&log(home).display().to_string());
            return Ok(format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>run</string>
    <string>--home</string>
    {names}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
{env}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#
            ));
        }
        let env: String = env
            .iter()
            .map(|(k, v)| format!("Environment={}\n", quoted(&format!("{k}={v}"))))
            .collect();
        // `$` stands for a variable in a command line alone, and not in Environment=.
        let command = format!("{} run --home {names}", quoted(exe)).replace('$', "$$");
        Ok(format!(
            "# Written by `githost-runner start`. `githost-runner stop` takes it away.\n\
             [Unit]\n\
             Description=githost-runner, which runs your githost agents on this computer\n\
             \n\
             [Service]\n\
             ExecStart={command}\n\
             {env}\
             # The agents it started go on when it stops or is upgraded.\n\
             KillMode=process\n\
             Restart=on-failure\n\
             RestartSec=10\n\
             \n\
             [Install]\n\
             WantedBy=default.target\n"
        ))
    }
}

/// On a Mac, where what it prints goes. It's an outline of `records.jsonl` (`util::echo`).
fn log(home: &Path) -> PathBuf {
    home.join("service.log")
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// One word of a systemd file: quoted, with `%` (its specifiers) doubled.
fn quoted(s: &str) -> String {
    let s = s
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!("\"{s}\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service(mac: bool, file: &Path) -> Service {
        Service {
            mac,
            file: file.to_path_buf(),
        }
    }

    fn text(mac: bool, exe: &str, home: &str, path: &str) -> Result<String, String> {
        service(mac, Path::new("/none")).text(
            Path::new(exe),
            Path::new(home),
            &[("PATH", path.to_string())],
        )
    }

    #[test]
    fn stopping_it_leaves_the_agents_running() {
        let linux = text(false, "/b/githost-runner", "/h", "/bin").unwrap();
        assert!(linux.contains("\nKillMode=process\n"), "{linux}");
        let mac = text(true, "/b/githost-runner", "/h", "/bin").unwrap();
        assert!(
            mac.contains("<key>AbandonProcessGroup</key>\n  <true/>"),
            "{mac}"
        );
    }

    #[test]
    fn what_a_path_holds_stays_a_path() {
        let linux = text(false, "/a b/100%/$x/r", "/h \"q\"", "/p$q:/50%").unwrap();
        assert!(
            linux.contains("ExecStart=\"/a b/100%%/$$x/r\" run --home \"/h \\\"q\\\"\"\n"),
            "{linux}"
        );
        assert!(
            linux.contains("Environment=\"PATH=/p$q:/50%%\"\n"),
            "{linux}"
        );
        let mac = text(true, "/a&b/r", "/<h>", "/bin").unwrap();
        assert!(mac.contains("<string>/a&amp;b/r</string>"), "{mac}");
        assert!(mac.contains("<string>/&lt;h&gt;</string>"), "{mac}");
        // A line of its own would be an instruction of its own.
        for on in [true, false] {
            assert!(text(on, "/b/r", "/h\nExecStartPost=/x", "/bin").is_err());
            assert!(text(on, "/b/r", "/h", "/bin\nExecStartPost=/x").is_err());
        }
    }

    #[test]
    fn its_folders_go_with_it_while_empty() {
        let d = std::env::temp_dir().join(format!("service-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let file = d.join(".config/systemd/user").join(UNIT);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let s = service(false, &file);
        s.remove_folders();
        assert!(!d.join(".config/systemd").exists(), "both empty: gone");
        assert!(d.join(".config").exists(), "the config folder stays");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(d.join(".config/systemd/theirs.conf"), "").unwrap();
        s.remove_folders();
        assert!(!file.parent().unwrap().exists(), "empty: gone");
        assert!(
            d.join(".config/systemd/theirs.conf").exists(),
            "one with their file in it stays"
        );
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file.parent().unwrap().join("their.service"), "").unwrap();
        s.remove_folders();
        assert!(file.parent().unwrap().join("their.service").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn it_belongs_to_the_one_home_it_names() {
        for mac in [true, false] {
            let dir = std::env::temp_dir().join(format!("service-{}-{mac}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join("file");
            let s = service(mac, &file);
            assert!(!s.is_for(Path::new("/h/one")), "with none set up");
            let text = s.text(Path::new("/b/r"), Path::new("/h/one"), &[]);
            std::fs::write(&file, text.unwrap()).unwrap();
            assert!(s.is_for(Path::new("/h/one")));
            assert!(!s.is_for(Path::new("/h/on")));
            assert!(!s.is_for(Path::new("/h")));
            assert!(!s.is_for(Path::new("/h/one/two")));
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
