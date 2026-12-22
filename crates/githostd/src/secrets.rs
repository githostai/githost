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
    /// Those it isn't given there.
    #[serde(default)]
    pub left: Vec<Left>,
}

/// A secret chosen for an agent that it isn't given in a person's codespace, and why, as githost
/// says it: `held-back`, `other-owner` or `unreadable`.
#[derive(serde::Deserialize)]
pub struct Left {
    pub name: String,
    pub why: String,
}

/// What an agent is told of the secrets it isn't given, so it doesn't look for them or take one for
/// missing by mistake. None when it has them all.
pub fn left_words(left: &[Left]) -> Option<String> {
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
            "Held back, so not set for agents in a person's codespace: {names}. If your work needs one, tell the person you answer to, and that an agent working on githost's own machines can use it."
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
    let said: Vec<String> = [held, elsewhere, unread].into_iter().flatten().collect();
    (!said.is_empty()).then(|| {
        format!(
            "Some secrets chosen for you aren't set in this codespace. {}",
            said.join(" ")
        )
    })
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
            "Some secrets chosen for you aren't set in this codespace. Held back, so not set for \
             agents in a person's codespace: `NPM_TOKEN`, `PYPI`. If your work needs one, tell the \
             person you answer to, and that an agent working on githost's own machines can use it. Of a \
             repository or an organization whose owner isn't this codespace's repository's, so not given here: `ORG`. \
             These couldn't be read to set them, so setting them again may help: `OLD`."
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
