//! `githost-runner join <code>`: put this computer on githost, for the account whose page made the code
//! (docs/contributing/runners.md, "Joining a computer").
//!
//! The person says yes twice: here, to letting that account's agents run on this computer, and on the
//! page, to adding this computer to the account. Between them the computer holds a secret it made,
//! which is what collects its credential once both are said.
//!
//! The question says plainly whose agents would run here as the person. It's read from join's input,
//! however join is run (a terminal, a script, the person's own Claude Code), and only a "y" or "yes"
//! is a yes: anything else, no input included, is a no.
//!
//! Nothing is written before both have said yes.

use crate::api::{Client, Collected};
use crate::{config, trust, util};
use crate::{say, warn};
use std::path::Path;
use std::time::{Duration, Instant};

/// How often the computer asks whether the page has said yes.
const EVERY: Duration = Duration::from_secs(3);

/// A question, answered from join's input: no by anything but a yes, and by no input at all.
pub fn yes(question: &str) -> bool {
    crate::say::ask(&format!("{question} [y/N]"));
    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
    matches!(line.trim().to_lowercase().as_str(), "y" | "yes")
}

/// A project's folder that join was run in, and the person's own githost-runner, whose account the
/// project's has to differ from.
pub struct Project<'a> {
    pub folder: &'a Path,
    pub theirs: Option<&'a config::Config>,
}

/// Join with `code`, and the configuration it leaves in `home`. An error is for the person: it says
/// what to do next. `trusts`: the caller marks the agents' folder as trusted after it, as the question says.
/// `project`: the folder it joins for, its own computer on githost; None, the person's own, for every folder.
/// `wanting`: what stops every agent from starting here yet, such as no Claude Code. It stops no join, and is said
/// before the question, for whoever would rather put it right first (githost#639).
/// None is the answer when there was nothing to join, which has been said.
pub fn join(
    home: &Path,
    host: &str,
    code: &str,
    trusts: bool,
    project: Option<&Project>,
    wanting: Option<&str>,
) -> Result<Option<config::Config>, String> {
    let site = site(host)?;
    let theirs = project.and_then(|p| p.theirs);
    let project = project.map(|p| p.folder);
    let this = match project {
        Some(p) => format!("this folder ({})", trust::shown(p)),
        None => "this computer".to_string(),
    };
    if let Some(gone) = config::settings_gone(home) {
        return Err(gone);
    }
    if home.join("runner-token").exists() {
        let on = config::Config::load(home)
            .map(|c| match &c.account {
                Some(a) => format!(" on {}, for {a}", c.host()),
                None => format!(" on {}", c.host()),
            })
            .unwrap_or_default();
        // The code isn't used up to find out whose it is: it may be for a project's folder.
        let (run, leave) = (config::command(home, ""), config::command(home, "leave"));
        return Err(match project {
            Some(_) => format!(
                "{this} is already{on}: run {run}. To join again, run {leave} \
                 here first, which saves the agents' work"
            ),
            None => format!(
                "{this} is already{on}: run {run}. To use another account everywhere instead, \
                 run {leave} first, which saves the agents' work. To have both, run join \
                 in the folder of the project the other account is for"
            ),
        });
    }
    let code = plain_code(code);
    let secret = util::hex(&util::rand_bytes::<32>());
    let system = system();
    let name = match project.and_then(Path::file_name) {
        Some(f) => format!("{} · {}", name(), f.to_string_lossy()),
        None => name(),
    };
    let capacity = config::Config::default().capacity;
    let http = Client::new(host, "");

    let offer = http
        .join(&serde_json::json!({
            "code": code, "secret": secret, "name": name, "system": system, "capacity": capacity,
        }))
        .map_err(|e| format!("couldn't ask {site}: {e}"))?
        .ok_or_else(|| {
            format!(
                "that code doesn't work. It may have run out or been used. Get a new one on the page that \
                 gave you this one: {}/settings/runners, or the organization's settings",
                host.trim_end_matches('/')
            )
        })?;
    let account = shown(&offer.account);
    let of = if offer.account_type == "Organization" {
        format!("the {account} organization")
    } else {
        account.clone()
    };
    let words = shown(&offer.words.join(" "));
    let until = Instant::now() + Duration::from_secs(offer.expires_in);

    let covers = match project {
        None => format!(
            "This will be your computer for {of} on {site}, whichever folder you run githost-runner in."
        ),
        Some(folder) => {
            let whose = theirs.and_then(|c| c.account.as_deref());
            if whose == Some(&account)
                && theirs.is_some_and(|c| c.host() == host.trim_end_matches('/'))
            {
                // The page hears it isn't joining.
                let _ = http.join_answer(&offer.join, &secret, false);
                say!(
                    "This computer is already on {site}, for {account}, in every folder. Run githost-runner."
                );
                return Ok(None);
            }
            format!(
                "It joins for {}: githost-runner run there, or in a folder inside it, is its own computer on \
                 {site}, {name}, for {account}. Run anywhere else, it's still for {}.",
                trust::shown(folder),
                whose.unwrap_or("your own account")
            )
        }
    };

    if let Some(wanting) = wanting {
        warn!("\n{wanting}\nYou can join before that or after it.");
    }
    warn!(
        "\nThis code is for {of} on {site}.\n\n\
         {covers}\n\nWhile githost-runner runs on this computer, agents from {of} can work here, in Claude \
         Code, as you. They run commands without asking first, unless your Claude Code settings here say to ask. \
         On {site} they work under their own names, not yours. Stop githost-runner and they stop. What they and their subagents do and \
         read here, pictures included, is kept on {site}, in their conversations, unless your Claude account has a \
         data rule, such as zero data retention. {site} is also sent the names of files \
         they've changed and not pushed, or left outside any repository, how many lines \
         changed, how large their folders are, and which apps they have running: each app's \
         port, and a name such as \"node vite\". When an agent's session is ended, work it hadn't \
         pushed is saved to a branch of its repository on {site}.\n\n\
         {}\n\n\
         For the page where you made the code, these are this computer's three words:\n\n    {words}\n\n\
         Say yes only if you made the code on {site} yourself, and the page shows the same words or asks you \
         to type them.\n",
        changes(home, trusts)
    );
    let said = yes(&format!(
        "Let agents from {of} work on this computer ({name}) while githost-runner runs?"
    ));
    let told = http.join_answer(&offer.join, &secret, said);
    if !said {
        return Err(format!(
            "not joined, and nothing on this computer has changed. That code can't be used again: \
             to join, make a new one on {site}"
        ));
    }
    told.map_err(|e| format!("couldn't tell {site}: {e}. Nothing on this computer has changed"))?;

    warn!(
        "\nNow add this computer on that page. Its three words are: {words}. If the page shows \
         different ones, choose \"Not this computer\".\nWaiting for the page (Ctrl-C to give up)"
    );
    let token = loop {
        match http.join_collect(&offer.join, &secret) {
            Ok(Collected::Joined(token)) => break token,
            Ok(Collected::Refused) => {
                return Err(format!(
                    "the page said no to this computer, so it didn't join, and nothing here has \
                     changed. That code can't be used again: to join, make a new one on {site}"
                ));
            }
            Ok(Collected::Waiting) | Err(_) if Instant::now() < until => std::thread::sleep(EVERY),
            Ok(Collected::Waiting) => {
                return Err(
                    "the code ran out before the page said yes. Get a new one there and join \
                     again. Nothing here has changed"
                        .to_string(),
                );
            }
            Err(e) => return Err(format!("couldn't ask {site}: {e}")),
        }
    };

    let save = || -> Result<config::Config, String> {
        std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
        let mut cfg = config::Config::load(home).unwrap_or_default();
        cfg.host = host.to_string();
        cfg.account = Some(account.clone());
        cfg.organization = offer.account_type == "Organization";
        cfg.capacity = capacity;
        cfg.project = project.map(Path::to_path_buf);
        cfg.name = Some(name.clone());
        let mut kept = serde_json::to_value(&cfg).map_err(|e| e.to_string())?;
        // A project's own keeps only what makes it a computer of its own: the rest is the person's.
        if let (Some(_), Some(map)) = (project, kept.as_object_mut()) {
            map.retain(|k, _| config::OWN.contains(&k.as_str()));
        }
        let text = serde_json::to_vec_pretty(&kept).map_err(|e| e.to_string())?;
        util::write_private(&home.join("config.json"), &text).map_err(|e| e.to_string())?;
        util::write_private(&home.join("runner-token"), token.as_bytes())
            .map_err(|e| e.to_string())?;
        config::Config::load(home)
    };
    let cfg = save().map_err(|e| {
        format!(
            "githost added this computer, but its credential couldn't be kept in {} ({e}). Remove the \
             computer on the page, then join again",
            home.display()
        )
    })?;
    say!(
        "\nThis computer is on {site}, for {account}, as {name}. githost-runner's settings and this \
         computer's githost credential are in {}. {} takes this computer off {site}.",
        home.display(),
        config::command(home, "leave")
    );
    Ok(Some(cfg))
}

/// What joining changes on this computer, said before it's asked. Claude Code's file is the person's own.
fn changes(home: &Path, trusts: bool) -> String {
    let folder = trust::shown(home);
    let leave = config::command(home, "leave");
    if !trusts {
        return format!(
            "Joining makes {folder}, for githost-runner's settings and the agents' folders. \
             {leave} removes githost-runner's settings from it, and leaves the agents' \
             folders for you to delete."
        );
    }
    format!(
        "Joining changes two things on this computer. It makes {folder}, for githost-runner's settings \
         and the agents' folders. And in {}, Claude Code's own settings, it marks the agents' folders as \
         trusted, which Claude Code needs before an agent can start there. {leave} takes \
         both back, and leaves the agents' folders for you to delete.",
        trust::shown(&trust::state_file())
    )
}

/// A code as githost made it, from how a person types one: in either case, with or without dashes.
fn plain_code(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// What the person is asked about: the host this computer really talks to, from the address it uses
/// and never from what's answered. An address that reads as another host's is refused, and so is
/// plain http anywhere but this computer: there the code, the secret and then the credential would
/// cross the network for anyone on the way to read and change.
fn site(host: &str) -> Result<&str, String> {
    let rest = host.trim_end_matches('/');
    let named = |n: &&str| {
        !n.is_empty()
            && n.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c))
    };
    if let Some(name) = rest.strip_prefix("https://").filter(named) {
        return Ok(name);
    }
    match rest.strip_prefix("http://").filter(named) {
        Some(name) if loopback(name) => Ok(name),
        Some(_) => Err("githost's address starts with https://".to_string()),
        None => Err("--host takes githost's address, such as https://githost.ai".to_string()),
    }
}

/// Whether a host (with its port, if any) is this computer itself.
fn loopback(name: &str) -> bool {
    let host = match name.strip_prefix('[') {
        Some(v6) => v6.split(']').next().map(|h| format!("[{h}]")),
        None => name.split(':').next().map(str::to_string),
    };
    matches!(host.as_deref(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// githost's words, fit for a terminal: nothing that could move the cursor or rewrite the question,
/// and no more than a name is long.
fn shown(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(80)
        .collect()
}

fn said(program: &str, args: &[&str]) -> Option<String> {
    let o = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
    (o.status.success() && !s.is_empty()).then_some(s)
}

/// What this computer is called, as its person would say it.
pub(crate) fn name() -> String {
    let mac = cfg!(target_os = "macos")
        .then(|| said("scutil", &["--get", "ComputerName"]))
        .flatten();
    mac.or_else(|| said("hostname", &[]))
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|s| first_part(s.trim()).to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "a computer".to_string())
}

/// "studio" of "studio.corp.example.com": the rest says which network it's on, not which computer it is.
/// A name with a space is one somebody wrote, and an address has no such part, so both stay whole.
fn first_part(name: &str) -> &str {
    match name.split_once('.') {
        Some((first, _))
            if !name.contains(' ') && first.contains(|c: char| c.is_ascii_alphabetic()) =>
        {
            first
        }
        _ => name,
    }
}

/// What kind of computer it is, such as "macOS 26.1 (arm64)".
fn system() -> String {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        a => a,
    };
    let os = if cfg!(target_os = "macos") {
        said("sw_vers", &["-productVersion"]).map(|v| format!("macOS {v}"))
    } else if cfg!(windows) {
        said("cmd", &["/c", "ver"]).and_then(|v| windows_name(&v))
    } else {
        std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|s| pretty_name(&s))
    };
    let os = os.unwrap_or_else(|| std::env::consts::OS.to_string());
    format!("{os} ({arch})")
}

/// "Windows 11 (build 26100)" from `ver`'s "Microsoft Windows [Version 10.0.26100.4652]": Windows
/// 11 still calls itself 10, and is told apart by its build.
fn windows_name(ver: &str) -> Option<String> {
    let v = ver.split("Version ").nth(1)?.trim_end_matches(']').trim();
    let build: u32 = v.split('.').nth(2)?.parse().ok()?;
    let name = if build >= 22000 {
        "Windows 11"
    } else {
        "Windows 10"
    };
    Some(format!("{name} (build {build})"))
}

fn pretty_name(os_release: &str) -> Option<String> {
    os_release
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map(|v| v.trim_matches('"').to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_the_same_however_its_typed() {
        for typed in ["7QK2-M4XD-9TWH", "7qk2m4xd9twh", " 7qk2 M4XD 9twh\n"] {
            assert_eq!(plain_code(typed), "7QK2M4XD9TWH");
        }
    }

    #[test]
    fn what_githost_answers_cant_rewrite_the_question() {
        assert_eq!(shown("ada\x1b[2K\rmallory\n\u{202e}x"), "ada[2Kmalloryx");
        assert_eq!(shown("acme-org_1"), "acme-org_1");
        assert_eq!(shown(&"a".repeat(500)).len(), 80);
    }

    #[test]
    fn the_host_named_is_the_one_talked_to() {
        assert_eq!(site("https://githost.ai/"), Ok("githost.ai"));
        assert_eq!(site("http://127.0.0.1:7979"), Ok("127.0.0.1:7979"));
        assert_eq!(site("http://localhost:4321"), Ok("localhost:4321"));
        assert_eq!(site("http://[::1]:4321"), Ok("[::1]:4321"));
        for in_the_clear in [
            "http://githost.ai",
            "http://127.0.0.1.evil.example",
            "http://localhost.evil.example:80",
            "http://10.0.0.5:7979",
        ] {
            assert_eq!(
                site(in_the_clear),
                Err("githost's address starts with https://".to_string()),
                "{in_the_clear}"
            );
        }
        for reads_as_another in [
            "https://githost.ai@evil.example",
            "https://evil.example/githost.ai",
            "https://evil.example?githost.ai",
            "https://gith\u{43e}st.ai",
            "githost.ai",
            "https://",
        ] {
            assert!(site(reads_as_another).is_err(), "{reads_as_another}");
        }
    }

    #[test]
    fn a_computer_is_called_by_its_own_part_of_a_network_name() {
        for (whole, called) in [
            ("studio.corp.example.com", "studio"),
            ("studio.local", "studio"),
            ("studio", "studio"),
            ("Kit's Mac v2.1", "Kit's Mac v2.1"),
            ("10.0.0.5", "10.0.0.5"),
            (".example", ".example"),
            ("", ""),
        ] {
            assert_eq!(first_part(whole), called);
        }
    }

    #[test]
    fn a_linux_says_which_it_is() {
        let file = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\nID=ubuntu\n";
        assert_eq!(pretty_name(file).as_deref(), Some("Ubuntu 24.04.3 LTS"));
        assert_eq!(pretty_name("ID=x\n"), None);
        let ver = "\r\nMicrosoft Windows [Version 10.0.26100.4652]\r\n";
        assert_eq!(
            windows_name(ver).as_deref(),
            Some("Windows 11 (build 26100)")
        );
        assert_eq!(
            windows_name("Microsoft Windows [Version 10.0.19045.5737]").as_deref(),
            Some("Windows 10 (build 19045)")
        );
    }
}
