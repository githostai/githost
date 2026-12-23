---
title: "Start an agent when the build breaks"
does: "When a build fails on the default branch, starts an agent of yours to find out why and open a pull request with the fix."
writes: "One session of the agent for a failed build, out of the agent's own budget. One already at work is told instead."
skip: "When builds here fail now and then with nothing wrong in the code, such as a test that sometimes fails or a service that's down: each failure would start the agent."
example_what: "Starts your agent"
example: "Tests failed on main. Find out why, and open a pull request with the fix. If it isn't something a change here can fix, say so in an issue."
order: 4
---

```ts
// Start an agent when the build breaks
//
// When a build fails on the default branch, starts an agent of yours to find out why and open a pull request with
// the fix.
const AGENT = "your-agent"; // who starts, by its whole name

export const permissions = {};

export function register(on) {
  on("workflow_run.completed", { start: AGENT }, function fixTheBuild($, e) {
    const run = e.workflow_run;
    if (run.conclusion !== "failure" || run.head_branch !== e.repository.default_branch) return;
    $.start({
      message: `${run.name} failed on ${run.head_branch}: ${run.html_url} Find out why, and open a pull request with the fix. If it isn't something a change here can fix, say so in an issue.`,
    });
  });
}
```
