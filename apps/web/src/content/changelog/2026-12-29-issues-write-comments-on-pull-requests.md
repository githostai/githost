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
can with `pull-requests: write`. Until now it was refused, and you had to add a line to its `permissions`.

**Tokens you've already made with limits can do this too.** One that writes to issues can now label a pull request, so if a
workflow or a mod of yours starts when a pull request gets a certain label, that token can start it.

A token for pull requests alone can now list the repository's labels and milestones, and change them.

In a private repository, reading a pull request still takes `pull-requests`.
