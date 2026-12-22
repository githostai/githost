//! The codespace secrets the engine puts in the container's start environment: an agent's own (program#394),
//! named in `GITHOST_SECRET_ENV`, and in a person's own codespace theirs, named in
//! `GITHOST_PERSONS_SECRET_ENV`. Taken out of githostd's own environment at startup (`take`), so no
//! child githostd starts without an explicit environment (git for clones and memory, a session's
//! environment probe) inherits them; githostd hands them on only where it means to (runner.rs
//! `base_env`, the session's `CLAUDE_ENV_FILE`, the machine door's shell).
//!
//! An agent working in a person's codespace has its own too. That machine wasn't started for it, so
//! githostd asks for them as its session is launched there (`OfAgent`), and they go in that
//! session's `CLAUDE_ENV_FILE` alone.

/// The environment variable naming the agent's secrets, space-separated.
const AGENTS_ENV: &str = "GITHOST_SECRET_ENV";

/// The one naming a person's, in their own codespace. Apart from the agent's, so whose a secret is
/// never rests on what else githostd knows of the machine it's on.
const PERSONS_ENV: &str = "GITHOST_PERSONS_SECRET_ENV";

/// What the agent isn't given and is told of, as JSON (`Left`).
const LEFT_ENV: &str = "GITHOST_SECRETS_LEFT";

/// Which of what it's given are stand-ins, as JSON (`StandIn`).
const STAND_INS_ENV: &str = "GITHOST_STAND_INS";

/// Secrets by name, in the order named.
type Secrets = Vec<(String, String)>;

/// Names githostd sets or depends on itself, which no secret may replace: the start environment
/// `claude` runs from, and the variables its settings set. With the prefixes in `reserved`.
const RESERVED: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "ANTHROPIC_BASE_URL",
    "DISABLE_AUTOUPDATER",
    "DISABLE_UPDATES",
];

/// The secrets `take` read: the agent's, and its person's.
static TAKEN: std::sync::OnceLock<(Secrets, Secrets)> = std::sync::OnceLock::new();

/// What `take` read of what the agent is told.
static TOLD: std::sync::OnceLock<Told> = std::sync::OnceLock::new();

/// Whether `name` is a shell variable's name, as GitHub requires a secret's to be.
pub fn valid(name: &str) -> bool {
    let mut b = name.bytes();
    matches!(b.next(), Some(c) if c.is_ascii_alphabetic() || c == b'_')
        && b.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Whether `name` is one githostd sets or depends on: GITHOST_* and GITHOSTD_*, Claude Code's own
/// CLAUDE_* (but CLAUDE_CODE_OAUTH_TOKEN, a secret people set), the start environment's, and any
/// in `pass_env`.
pub fn reserved(name: &str, pass_env: &[String]) -> bool {
    name.starts_with("GITHOST")
        || (name.starts_with("CLAUDE") && name != "CLAUDE_CODE_OAUTH_TOKEN")
        || RESERVED.contains(&name)
        || pass_env.iter().any(|k| k == name)
}

/// Read the secrets the start named and take them, and both lists, out of the environment. Called at
/// the top of `main`, while githostd is still one thread, which is what makes removing a variable
/// sound.
pub fn take() {
    let _ = TAKEN.set((take_named(AGENTS_ENV), take_named(PERSONS_ENV)));
    let read = |name: &str| std::env::var(name).unwrap_or_default();
    let _ = TOLD.set(Told {
        left: serde_json::from_str(&read(LEFT_ENV)).unwrap_or_default(),
        stand_ins: serde_json::from_str(&read(STAND_INS_ENV)).unwrap_or_default(),
    });
    // SAFETY: as in `take_named`.
    unsafe {
        std::env::remove_var(LEFT_ENV);
        std::env::remove_var(STAND_INS_ENV);
    }
}

/// What the agent whose own machine this is is told of its secrets.
pub fn told() -> Told {
    TOLD.get().cloned().unwrap_or_default()
}

/// The secrets `list` names, taken out of the environment with it. A name that isn't a variable's is
/// skipped, said by its position alone, never its text.
fn take_named(list: &str) -> Secrets {
    let names = std::env::var(list).unwrap_or_default();
    let mut taken = Vec::new();
    for (i, k) in names.split_whitespace().enumerate() {
        if !valid(k) {
            eprintln!(
                "githost-runner: secret {} of {list} isn't a variable's name; skipped",
                i + 1
            );
            continue;
        }
        if let Ok(v) = std::env::var(k) {
            taken.push((k.to_string(), v));
        }
        // SAFETY: `take` is called at the top of `main`, while githostd is still one thread.
        unsafe { std::env::remove_var(k) };
    }
    // SAFETY: as above.
    unsafe { std::env::remove_var(list) };
    taken
}

/// The agent's secrets that the runner may hand on (`usable`). Empty when `take` never ran (githostd
/// not in a container).
pub fn agents(pass_env: &[String]) -> Secrets {
    TAKEN
        .get()
        .map(|t| usable(&t.0, pass_env))
        .unwrap_or_default()
}

/// The person's, in their own codespace, as `agents`.
pub fn persons(pass_env: &[String]) -> Secrets {
    TAKEN
        .get()
        .map(|t| usable(&t.1, pass_env))
        .unwrap_or_default()
}

/// What an agent's session in a person's codespace is given of the secrets chosen for it.
#[derive(serde::Deserialize)]
pub struct OfAgent {
    pub secrets: std::collections::BTreeMap<String, String>,
    #[serde(flatten)]
    pub told: Told,
}

/// What an agent is told of its secrets as it starts.
#[derive(Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Told {
    /// Those it isn't given.
    #[serde(default)]
    pub left: Vec<Left>,
    /// Those it's given a stand-in for.
    #[serde(default)]
    pub stand_ins: Vec<StandIn>,
}

/// A stand-in in a secret's place, and the hosts where githost puts the real one in.
#[derive(Clone, serde::Deserialize)]
pub struct StandIn {
    pub name: String,
    pub hosts: Vec<String>,
}

impl Told {
    /// What it's about, to tell whether an agent has been told the same: each name, a stand-in's with its hosts.
    pub fn names(&self) -> Vec<String> {
        let stand_ins = self
            .stand_ins
            .iter()
            .map(|s| format!("{}={}", s.name, s.hosts.join(" ")));
        self.left
            .iter()
            .map(|l| l.name.clone())
            .chain(stand_ins)
            .collect()
    }

    /// In words; None when it has every secret, and each as it is.
    pub fn words(&self) -> Option<String> {
        let said: Vec<String> = [stand_in_words(&self.stand_ins), left_words(&self.left)]
            .into_iter()
            .flatten()
            .collect();
        (!said.is_empty()).then(|| said.join("\n\n"))
    }
}

/// So an agent doesn't take a stand-in for a broken key, and can say why sending it is safe.
fn stand_in_words(stand_ins: &[StandIn]) -> Option<String> {
    let each: Vec<String> = stand_ins
        .iter()
        .map(|s| format!("- `{}`: {}", s.name, s.hosts.join(", ")))
        .collect();
    (!each.is_empty()).then(|| {
        format!(
            "Some variables here hold a stand-in, not the real key. Use one as you would the key: githost puts the real one in on the way to the hosts it's for, and nowhere else.\n{}",
            each.join("\n")
        )
    })
}

/// A secret an agent isn't given, and why, as githost says it (api's secrets-ops.ts `LeftSecret`), or
/// `unreadable`. With `goal`, `repo` is where its goal would bring it.
#[derive(Clone, serde::Deserialize)]
pub struct Left {
    pub name: String,
    pub why: String,
    #[serde(default)]
    pub repo: Option<String>,
}

/// What an agent is told of the secrets it isn't given, so it doesn't look for them or take one for
/// missing by mistake. None when it has them all.
fn left_words(left: &[Left]) -> Option<String> {
    let of = |why: &[&str]| {
        let names: Vec<String> = left
            .iter()
            .filter(|l| why.contains(&l.why.as_str()))
            .map(|l| format!("`{}`", l.name))
            .collect();
        (!names.is_empty()).then(|| names.join(", "))
    };
    let held = of(&["held-back"]).map(|names| {
        format!(
            "Held back, and this codespace couldn't be set up to use them: {names}. Stopping it and starting it again may help, which the person you answer to can do."
        )
    });
    let elsewhere = of(&["other-owner"]).map(|names| {
        format!(
            "Of a repository or an organization whose owner isn't this codespace's repository's, so not given here: {names}."
        )
    });
    let unread = of(&["unreadable"]).map(|names| {
        format!("These couldn't be read to set them, so setting them again may help: {names}.")
    });
    let nowhere = of(&["no-write"]).map(|names| {
        format!(
            "Chosen for you, but you can't write in any repository they're chosen for: {names}."
        )
    });
    let no_repository = of(&["no-repository"]).map(|names| {
        format!("Chosen for you, but for no repository, which whoever set them can add: {names}.")
    });
    let unasked = of(&["not-asked"]).map(|names| {
        format!(
            "Chosen for more repositories than githost looks at as you start, so you get them when you start with a goal in one of those: {names}."
        )
    });
    let too_many = of(&["too-many"]).map(|names| {
        format!(
            "You have more keys, or keys for more hosts, than a machine takes at once, so not these: {names}. Taking away some you don't need makes room, which the person you answer to can do."
        )
    });
    let no_host = of(&["no-host"]).map(|names| {
        format!(
            "Keys only for githost's own hosts or Claude's, which no saved key is sent to: {names}."
        )
    });
    let not_looked = left.iter().any(|l| l.why == "not-looked").then(|| {
        let places: Vec<String> = left
            .iter()
            .filter(|l| l.why == "not-looked" && !l.name.is_empty())
            .map(|l| l.name.clone())
            .collect();
        let named = if places.is_empty() {
            String::new()
        } else {
            format!(" These are among them: {}.", places.join(", "))
        };
        format!(
            "More repositories and organizations may have given you keys than githost looks at as you start, and it didn't look at them all.{named} Start with a goal in a repository to have the keys it gave you."
        )
    });
    let goals: Vec<String> = left
        .iter()
        .filter(|l| l.why == "goal")
        .filter_map(|l| Some(format!("`{}` is {}'s", l.name, l.repo.as_deref()?)))
        .collect();
    let goals = (!goals.is_empty()).then(|| {
        format!(
            "You can write in several repositories, and get one's own secrets when you start with a goal there: {}.",
            goals.join(", ")
        )
    });
    let said: Vec<String> = [
        held,
        elsewhere,
        nowhere,
        no_repository,
        unasked,
        too_many,
        no_host,
        not_looked,
        goals,
        unread,
    ]
    .into_iter()
    .flatten()
    .collect();
    (!said.is_empty()).then(|| format!("Some secrets aren't set for you here. {}", said.join(" ")))
}

/// Those of `all` that aren't reserved (`reserved`), each said by name when dropped.
pub fn usable(all: &Secrets, pass_env: &[String]) -> Secrets {
    all.iter()
        .filter(|(k, _)| {
            let r = reserved(k, pass_env);
            if r {
                eprintln!(
                    "githost-runner: secret {k} is a name githost-runner sets itself; skipped"
                );
            }
            !r
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_is_told_by_name_what_it_isnt_given_and_nothing_when_it_has_them_all() {
        let left = |name: &str, why: &str| Left {
            name: name.into(),
            why: why.into(),
            repo: None,
        };
        assert_eq!(left_words(&[]), None);
        assert_eq!(
            left_words(&[
                left("NPM_TOKEN", "held-back"),
                left("ORG", "other-owner"),
                left("PYPI", "held-back"),
                left("OLD", "unreadable"),
            ])
            .unwrap(),
            "Some secrets aren't set for you here. Held back, and this \
             codespace couldn't be set up to use them: `NPM_TOKEN`, `PYPI`. Stopping it and starting it \
             again may help, which the person you answer to can do. Of a \
             repository or an organization whose owner isn't this codespace's repository's, so not given here: `ORG`. \
             These couldn't be read to set them, so setting them again may help: `OLD`."
        );
    }

    #[test]
    fn an_agent_is_told_which_are_stand_ins_and_where_each_goes() {
        let told: Told = serde_json::from_str(
            r#"{"left":[{"name":"OLD","why":"unreadable"}],
                "standIns":[{"name":"SHIP_KEY","hosts":["api.example.com","up.example.com"]}]}"#,
        )
        .unwrap();
        assert_eq!(
            told.names(),
            ["OLD", "SHIP_KEY=api.example.com up.example.com"]
        );
        let words = told.words().unwrap();
        assert!(
            words.contains(
                "- `SHIP_KEY`: api.example.com, up.example.com\n\nSome secrets aren't set"
            ),
            "{words}"
        );
        assert!(Told::default().words().is_none());
    }

    #[test]
    fn an_agent_is_told_of_a_saved_key_with_no_room_or_nowhere_to_go() {
        let left: Vec<Left> = serde_json::from_str(
            r#"[{"name":"EXTRA","why":"too-many"},{"name":"CLAUDE","why":"no-host"}]"#,
        )
        .unwrap();
        assert_eq!(
            left_words(&left).unwrap(),
            "Some secrets aren't set for you here. You have more keys, or keys for more hosts, than a \
             machine takes at once, so not these: `EXTRA`. Taking away some you don't need makes room, which \
             the person you answer to can do. Keys only for githost's own hosts or Claude's, which no saved \
             key is sent to: `CLAUDE`."
        );
    }

    #[test]
    fn an_agent_given_keys_in_too_many_places_is_told_which_were_not_looked_at() {
        let told = |json: &str| {
            let left: Vec<Left> = serde_json::from_str(json).unwrap();
            left_words(&left).unwrap()
        };
        assert_eq!(
            told(
                r#"[{"name":"harbor/site","why":"not-looked"},{"name":"","why":"not-looked"},{"name":"acme","why":"not-looked"}]"#
            ),
            "Some secrets aren't set for you here. More repositories and organizations may have given you \
             keys than githost looks at as you start, and it didn't look at them all. These are among \
             them: harbor/site, acme. Start with a goal in a repository to have the keys it gave you."
        );
        assert!(!told(r#"[{"name":"","why":"not-looked"}]"#).contains("among them"));
    }

    #[test]
    fn an_agent_with_several_repositories_is_told_where_a_goal_brings_each_secret() {
        let left: Vec<Left> = serde_json::from_str(
            r#"[{"name":"DEPLOY_KEY","why":"goal","repo":"harbor/site"},
                {"name":"DEPLOY_KEY","why":"goal","repo":"harbor/app"},
                {"name":"MINE","why":"no-write"}]"#,
        )
        .unwrap();
        assert_eq!(
            left_words(&left).unwrap(),
            "Some secrets aren't set for you here. Chosen for you, but you can't write in any repository \
             they're chosen for: `MINE`. You can write in several repositories, and get one's own secrets \
             when you start with a goal there: `DEPLOY_KEY` is harbor/site's, `DEPLOY_KEY` is harbor/app's."
        );
    }

    #[test]
    fn a_secret_is_a_variable_name_githostd_does_not_set() {
        for ok in [
            "DB_URL",
            "_x",
            "a1",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_API_KEY",
        ] {
            assert!(valid(ok) && !reserved(ok, &[]), "{ok}");
        }
        for bad in ["", "1A", "X;curl x", "$(id)", "A-B", "A B", "A=B", "É"] {
            assert!(!valid(bad), "{bad}");
        }
        let pass = vec!["GH_TOKEN".to_string()];
        for r in [
            "GITHOST_MCP",
            "GITHOSTD_DOOR_KEY",
            "GITHOST_SECRET_ENV",
            "CLAUDE_ENV_FILE",
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODE_MAX_RETRIES",
            "ANTHROPIC_BASE_URL",
            "PATH",
            "HOME",
            "GH_TOKEN",
        ] {
            assert!(reserved(r, &pass), "{r}");
        }
    }
}
