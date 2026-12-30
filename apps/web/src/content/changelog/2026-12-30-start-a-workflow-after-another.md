---
title: "A workflow can start when another one finishes"
date: "2026-12-30"
order: 2
added: "2026-12-31T07:00:00Z"
docs:
  label: "After another workflow"
  href: "/docs/using/ci#after-another-workflow"
---

A workflow with `on: workflow_run` now starts, as it does on GitHub: to deploy once the tests pass, say, or to report on what they made. It can use the
files the first one made.

**If a repository of yours already has such a workflow on its default branch, it starts from now on.** Look at its file before the next push, above all if
it deploys. It starts however the first one ended, failed too, unless the file checks.

In two ways githost is stricter than GitHub:

- **It has no secrets where the first run had none,** and a token that only reads. So a workflow that comments on a fork's pull request this way can't do that here.
- **An environment that takes only some branches** looks at the first run's branch too.

The run's page says which run started it.
