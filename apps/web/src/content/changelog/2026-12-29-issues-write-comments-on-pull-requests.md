---
title: "A workflow with `issues: write` can comment on pull requests"
date: "2026-12-29"
order: 1
added: "2026-12-29T07:00:00Z"
docs:
  label: "GITHUB_TOKEN"
  href: "/docs/using/ci#github_token"
---

A workflow you bring from GitHub can now comment on a pull request with `issues: write` alone, and label or lock one, as it
can with `pull-requests: write`. Until now it was refused, and you had to add a line to its `permissions`. The same goes for
a token you've limited.

A token for pull requests alone can now list the repository's labels and milestones, and change them.

In a private repository, reading a pull request still takes `pull-requests`.
