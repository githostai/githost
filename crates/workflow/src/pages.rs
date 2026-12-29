//! A job made for GitHub Pages, which githost has nothing like: said before it starts, with what to do instead.

use super::expr::{self, Scope};
use super::{Job, Step, StepKind};

/// GitHub's own actions that ask its API for the repository's site. Each fails without one, with GitHub's words about a
/// settings page githost doesn't have.
const ACTIONS: [&str; 2] = ["actions/configure-pages", "actions/deploy-pages"];

/// Why `job` can't run here, if a step of it that would run is one of [`ACTIONS`]. `origin` is this githost's own.
pub fn refusal(job: &Job, scope: &Scope, origin: &str) -> Option<String> {
    job.steps.iter().any(|s| asks(s) && runs(s, scope)).then(|| {
        format!(
            "This job is for GitHub Pages, and githost doesn't serve websites, so it wasn't started. A site already on GitHub Pages stays online as it was. \
             To have it update from here, and to turn this workflow off: {origin}/docs/start/github#if-it-puts-a-website-online. \
             To put the site online without GitHub: {origin}/docs/using/put-a-site-online"
        )
    })
}

fn asks(step: &Step) -> bool {
    let StepKind::Uses { action, .. } = &step.kind else { return false };
    let name = action.split('@').next().unwrap_or_default();
    ACTIONS.iter().any(|a| name.eq_ignore_ascii_case(a))
}

/// Whether the step's `if` holds before the job starts. One that reads what only the running job knows is left to it.
fn runs(step: &Step, scope: &Scope) -> bool {
    let Some(cond) = step.cond.as_deref() else { return true };
    if ["steps", "env", "job", "runner", "hashfiles"].iter().any(|c| cond.to_ascii_lowercase().contains(c)) {
        return false;
    }
    expr::parse_condition(cond).and_then(|e| e.eval(scope)).is_ok_and(|v| expr::truthy(&v))
}
