//! A job skipped only because its `if` names the repository as something else, as one brought from GitHub does until
//! somebody changes it. A skipped job looks finished, so it says so.

use super::Job;
use super::expr::{self, Scope};
use serde_json::json;

/// Why `job`, which its `if` just skipped, would have run in a repository called what that `if` says. None where the
/// name isn't all that was against it. `path` is the file it's written in.
pub fn why(job: &Job, scope: &Scope, path: &str) -> Option<String> {
    let cond = job.cond.as_deref()?;
    if !cond.to_ascii_lowercase().contains("repository") {
        return None;
    }
    let here = scope.get("github")?.get("repository")?.as_str()?.to_string();
    let (owner, name) = here.split_once('/')?;
    let asked = quoted(cond).into_iter().find(|said| {
        let (its_owner, its_name) = said.split_once('/').unwrap_or((said, name));
        let differs = if said.contains('/') { !said.eq_ignore_ascii_case(&here) } else { !said.eq_ignore_ascii_case(owner) };
        differs && plain(its_owner) && plain(its_name) && holds_as(cond, scope, its_owner, its_name)
    })?;
    let (what, now) = if asked.contains('/') { ("repository", here.as_str()) } else { ("owner", owner) };
    Some(format!("This job runs only where the {what} is {asked}, and here it's {now}. If this is the project's home now, put {now} in the job's \"if:\" in {path}."))
}

fn holds_as(cond: &str, scope: &Scope, owner: &str, name: &str) -> bool {
    let mut there = scope.clone();
    let Some(mut github) = there.get("github").cloned() else { return false };
    github["repository"] = json!(format!("{owner}/{name}"));
    github["repository_owner"] = json!(owner);
    there.set("github", github);
    expr::parse_condition(cond).and_then(|e| e.eval(&there)).is_ok_and(|v| expr::truthy(&v))
}

/// The strings an expression quotes: 'like this'.
fn quoted(cond: &str) -> Vec<&str> {
    cond.split('\'').skip(1).step_by(2).collect()
}

fn plain(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
