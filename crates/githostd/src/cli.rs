//! What a person typed, read whole before anything is done.
//!
//! **Asking about a command never does it.** `--help` or `-h` anywhere is looked for before any option is
//! read, and only prints. Anything a command doesn't know is refused, an option with nothing after it
//! included: `leave --home`, its folder forgotten, must not take this computer off with the usual one.
//!
//! The commands programs run (`INTERNAL`) are not read here. A running session's settings name them
//! with the arguments of the version that wrote them, so a refusal after an upgrade would cut it off.

use std::path::PathBuf;

/// Run by the agents' sessions, the container's image and a codespace's terminals, never typed by a person.
pub const INTERNAL: &[&str] = &[
    "container",
    "credential",
    "lfs-clean",
    "token",
    "alive",
    "before-command",
    "devcontainer",
    "docker",
    "first-shell",
    "held",
    "ssh-shell",
];

/// The guide, on githost.ai whichever githost this computer is for: the program is the same.
const GUIDE: &str = "https://githost.ai/docs/using/agents#set-up-a-computer-to-run-agents";

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    /// Print this, and do nothing.
    Help(String),
    Version,
    Join {
        /// None: typed without one.
        code: Option<String>,
        host: Option<String>,
        trust: bool,
    },
    Run,
    Status,
    Leave {
        saving: bool,
    },
    Trust,
    RetrySetup,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Typed {
    pub asked: Asked,
    pub home: Option<PathBuf>,
}

/// A command a person types, and all it takes besides `--home <folder>`.
struct Command {
    name: &'static str,
    /// What follows its name, as its help shows it.
    takes: &'static str,
    /// One line, in the list.
    says: &'static str,
    /// The rest of its own help.
    more: &'static str,
    /// Options with a value after them, and those without.
    values: &'static [&'static str],
    flags: &'static [&'static str],
    words: usize,
    /// It's for a person's codespace, and listed only there.
    codespace: bool,
}

/// What `githost-runner` alone does: run, until it's stopped.
const RUNS: &str = "let agents work on this computer while it runs";
const RUNS_MORE: &str = "Agents from githost work on this computer while githost-runner runs, however you run \
                         it. When it stops (Ctrl-C, or any other way it ends), the agents at work here stop \
                         with it, each keeping its conversation and its folder. Run it again to carry on.";

const COMMANDS: &[Command] = &[
    Command {
        name: "join",
        takes: " <code>",
        says: "put this computer on githost",
        more: "Get the code on githost, with Add a computer in Settings. It asks \
               you here before anything changes, and the page asks you too.\n\n\
               \x20 --host <address>   a githost other than https://githost.ai\n\
               \x20 --no-trust         leave Claude Code's settings alone; then no agent starts until you run \
               `githost-runner trust`",
        values: &["--host"],
        flags: &["--no-trust"],
        words: 1,
        codespace: false,
    },
    Command {
        name: "status",
        takes: "",
        says: "which agents are here, and the room they take",
        more: "",
        values: &[],
        flags: &[],
        words: 0,
        codespace: false,
    },
    Command {
        name: "leave",
        takes: "",
        says: "take this computer off githost",
        more: "It ends each agent's session here and saves the work it hasn't pushed to githost. Then it \
               takes off what githost-runner put here, but the agents' folders. If some work can't be saved, \
               it stops before taking anything off, and says which.\n\n\
               \x20 --without-saving   leave unsaved work only in the agents' folders, and go on even if \
               githost can't be reached",
        values: &[],
        flags: &["--without-saving"],
        words: 0,
        codespace: false,
    },
    Command {
        name: "trust",
        takes: "",
        says: "mark the agents' folder as trusted in Claude Code's settings",
        more: "`join` does this already. Run it if the computer's page on githost says Claude Code doesn't \
               trust the folder.",
        values: &[],
        flags: &[],
        words: 0,
        codespace: false,
    },
    Command {
        name: "retry-setup",
        takes: "",
        says: "run this codespace's setup again, after it failed or ran without the repository's history",
        more: "It goes on from the step that failed, or from an earlier one whose line you changed, with \
               devcontainer.json as it is in the folder now: you needn't commit it first. One that ran before \
               the repository's history was here is run whole, once that's here.",
        values: &[],
        flags: &[],
        words: 0,
        codespace: true,
    },
];

fn help(codespace: bool) -> String {
    let listed = || COMMANDS.iter().filter(|c| codespace || !c.codespace);
    let wide = listed()
        .map(|c| c.name.len() + c.takes.len())
        .max()
        .unwrap_or(0);
    let list: String = std::iter::once(format!("  githost-runner {:<wide$}   {RUNS}\n", ""))
        .chain(listed().map(|c| {
            let shown = format!("{}{}", c.name, c.takes);
            format!("  githost-runner {shown:<wide$}   {}\n", c.says)
        }))
        .collect();
    format!(
        "githost-runner runs your githost agents on this computer, with the Claude Code signed in here.\n\n\
         {list}\n{RUNS_MORE}\n\n\
         `githost-runner <command> --help` says more about one, and `githost-runner --version` which version \
         this is.\nGuide: {GUIDE}"
    )
}

fn help_of(c: &Command) -> String {
    let more = if c.more.is_empty() {
        String::new()
    } else {
        format!("\n\n{}", c.more)
    };
    let gap = if c.more.contains("  --") {
        "\n"
    } else {
        "\n\n"
    };
    format!(
        "githost-runner {}{}: {}{more}{gap}  --home <folder>    where githost-runner keeps its files; \
         ~/.githost-runner if not given",
        c.name, c.takes, c.says
    )
}

/// What `args` (after the program's name) ask for, typed in a person's codespace or on a computer. An error is
/// for the person, and nothing was done.
pub fn read(args: &[String], codespace: bool) -> Result<Typed, String> {
    let named = |a: &String| COMMANDS.iter().find(|c| c.name == a);
    let only = |asked| Ok(Typed { asked, home: None });
    if args.iter().any(|a| a == "--help" || a == "-h") {
        return only(Asked::Help(
            args.iter()
                .find_map(named)
                .map_or_else(|| help(codespace), help_of),
        ));
    }

    let mut home = None;
    let mut host = None;
    let mut flags = Vec::new();
    let mut words = Vec::new();
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        if !arg.starts_with('-') || arg == "-" {
            words.push(arg.clone());
            continue;
        }
        let (name, joined) = match arg.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (arg.as_str(), None),
        };
        let into = match name {
            "--home" => &mut home,
            "--host" => &mut host,
            _ => {
                flags.push(arg.clone());
                continue;
            }
        };
        let value = joined
            .or_else(|| left.next().cloned())
            .filter(|v| !v.is_empty() && !v.starts_with('-'))
            .ok_or_else(|| {
                let what = if name == "--home" {
                    "a folder"
                } else {
                    "an address"
                };
                format!("{name} needs {what} after it. Nothing was done")
            })?;
        if into.replace(value).is_some() {
            return Err(format!("{name} is there twice. Nothing was done"));
        }
    }
    if words.is_empty() && flags == ["--version"] {
        return only(Asked::Version);
    }
    if words.is_empty() {
        if let Some(u) = flags
            .first()
            .cloned()
            .or(host.map(|_| "--host".to_string()))
        {
            return Err(format!(
                "`githost-runner` doesn't take `{u}`. `githost-runner --help` says what it takes. \
                 Nothing was done"
            ));
        }
        return Ok(Typed {
            asked: Asked::Run,
            home: home.map(PathBuf::from),
        });
    }

    let name = words.remove(0);
    if name == "help" {
        return only(Asked::Help(
            words
                .iter()
                .find_map(named)
                .map_or_else(|| help(codespace), help_of),
        ));
    }
    if name == "version" && words.is_empty() && flags.is_empty() {
        return only(Asked::Version);
    }
    let c = named(&name).ok_or_else(|| {
        format!("there's no command `{name}`. `githost-runner --help` lists them. Nothing was done")
    })?;
    let unknown = flags
        .iter()
        .find(|f| !c.flags.contains(&f.as_str()))
        .cloned()
        .or_else(|| (host.is_some() && !c.values.contains(&"--host")).then(|| "--host".to_string()))
        .or_else(|| words.get(c.words).cloned());
    if let Some(u) = unknown {
        return Err(format!(
            "`githost-runner {name}` doesn't take `{u}`. `githost-runner {name} --help` says what it \
             takes. Nothing was done"
        ));
    }
    let has = |flag: &str| flags.iter().any(|f| f == flag);
    let asked = match c.name {
        "join" => Asked::Join {
            code: words.into_iter().next(),
            host,
            trust: !has("--no-trust"),
        },
        "status" => Asked::Status,
        "leave" => Asked::Leave {
            saving: !has("--without-saving"),
        },
        "retry-setup" => Asked::RetrySetup,
        _ => Asked::Trust,
    };
    Ok(Typed {
        asked,
        home: home.map(PathBuf::from),
    })
}

/// What the next version is started with, in place of one started with `args`: the same, but for `join`, which is
/// over by then. Its code is used up, and joining again is refused (githost/githost#1202).
pub fn onward(args: &[String]) -> Vec<String> {
    let home = match read(args, false) {
        Ok(Typed {
            asked: Asked::Join { .. },
            home,
        }) => home,
        _ => return args.to_vec(),
    };
    home.map(|h| vec!["--home".to_string(), h.to_string_lossy().into_owned()])
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_next_version_runs_and_never_joins_again() {
        for (was, next) in [
            ("join C", ""),
            ("join C --host https://x --home /h", "--home /h"),
            ("", ""),
            ("--home=/h", "--home=/h"),
        ] {
            let was: Vec<String> = was.split_whitespace().map(str::to_string).collect();
            assert_eq!(onward(&was).join(" "), next, "{was:?}");
        }
    }

    fn typed(line: &str) -> Result<Typed, String> {
        let args: Vec<String> = line.split_whitespace().map(str::to_string).collect();
        read(&args, false)
    }

    #[test]
    fn asking_for_help_is_only_ever_that() {
        for c in COMMANDS {
            for line in [
                format!("{} --help", c.name),
                format!("{} -h", c.name),
                format!("--help {}", c.name),
                format!("help {}", c.name),
                format!("{} --home --help", c.name),
                format!("{} --nonsense --help", c.name),
                format!("{} --home /x --host -h", c.name),
            ] {
                let Ok(Typed {
                    asked: Asked::Help(said),
                    ..
                }) = typed(&line)
                else {
                    panic!("{line}")
                };
                assert!(
                    said.starts_with(&format!("githost-runner {}", c.name)),
                    "{line}: {said}"
                );
            }
        }
        for line in ["--help", "-h", "help", "nonsense --help"] {
            let Ok(Typed {
                asked: Asked::Help(said),
                ..
            }) = typed(line)
            else {
                panic!("{line}")
            };
            assert!(said.contains(GUIDE), "{line}: {said}");
            assert!(
                COMMANDS
                    .iter()
                    .all(|c| said.contains(c.says) != c.codespace),
                "{said}"
            );
            assert!(said.contains(RUNS), "{said}");
            assert!(
                !INTERNAL
                    .iter()
                    .any(|i| said.contains(&format!("githost-runner {i}"))),
                "{said}"
            );
        }
    }

    #[test]
    fn a_codespace_lists_its_own_too() {
        let asked = read(&["--help".to_string()], true).unwrap().asked;
        let Asked::Help(said) = asked else {
            panic!("{asked:?}")
        };
        assert!(COMMANDS.iter().all(|c| said.contains(c.says)), "{said}");
    }

    #[test]
    fn what_a_command_doesnt_know_is_refused() {
        for line in [
            "leave --without-savin",
            "leave now",
            "leave --no-trust",
            "leave --home",
            "leave --home --without-saving",
            "leave --home=",
            "leave --home /a --home /b",
            "--host https://x",
            "--home /h --no-trust",
            "run",
            "start",
            "stop",
            "trust --yes",
            "join 7QK2-M4XD-9TWH --yes",
            "join 7QK2 M4XD",
            "join 7QK2-M4XD-9TWH --host",
            "--version now",
            "nonsense",
        ] {
            let said = typed(line).expect_err(line);
            assert!(said.ends_with("Nothing was done"), "{line}: {said}");
        }
    }

    #[test]
    fn what_it_does_know_is_read() {
        let joins = |code: Option<&str>, host: Option<&str>, trust| Asked::Join {
            code: code.map(str::to_string),
            host: host.map(str::to_string),
            trust,
        };
        for (line, asked, home) in [
            ("join C", joins(Some("C"), None, true), None),
            ("join", joins(None, None, true), None),
            (
                "join --host https://x C --no-trust --home /h",
                joins(Some("C"), Some("https://x"), false),
                Some("/h"),
            ),
            ("--home /h status", Asked::Status, Some("/h")),
            ("", Asked::Run, None),
            ("--home=/h", Asked::Run, Some("/h")),
            ("trust", Asked::Trust, None),
            ("retry-setup", Asked::RetrySetup, None),
            ("leave", Asked::Leave { saving: true }, None),
            (
                "leave --without-saving",
                Asked::Leave { saving: false },
                None,
            ),
            ("--version", Asked::Version, None),
            ("version", Asked::Version, None),
        ] {
            assert_eq!(
                typed(line),
                Ok(Typed {
                    asked,
                    home: home.map(PathBuf::from)
                }),
                "{line}"
            );
        }
    }
}
