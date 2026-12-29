---
title: "A workflow with `issues: write` can comment on pull requests"
date: "2026-12-29"
order: 2
added: "2026-12-30T07:00:00Z"
docs:
  label: "GITHUB_TOKEN"
  href: "/docs/using/ci#github_token"
---

With `issues: write` alone, a workflow can now comment on a pull request, and label or lock one. Until now it was refused until you added
`pull-requests: write` to its `permissions`.

**Tokens you've already limited can do this too.** One that writes to issues can now label a pull request. So if a workflow or a mod of yours
starts when a pull request gets a certain label, that token can start it.

In a private repository, reading a pull request still takes `pull-requests`. A job that looks for its earlier comment there, to update it, needs that as well.

A token for pull requests alone can now read the repository's labels and milestones, and change them if it may write.
