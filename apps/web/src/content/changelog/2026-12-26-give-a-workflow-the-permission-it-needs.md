---
title: "Give a workflow the permission it needs for pull requests"
date: "2026-12-26"
order: 8
added: "2026-12-26T16:00:00Z"
docs:
  label: "GITHUB_TOKEN"
  href: "/docs/using/ci#github_token"
---

A workflow, or a token you've limited, now needs `pull-requests: write` to pin a comment on a pull request. Since December 30, `issues: write`
[is enough](/changelog#2026-12-30-issues-write-comments-on-pull-requests) to write, edit or delete one. If a job is refused, the message names the line to add to its workflow's
`permissions`.

In a private repository, what such a token reads follows the same split: with `issues` alone, lists of issues and of comments
leave pull requests out.

A fine-grained personal access token now needs both `issues` and `pull-requests`, over all your repositories, to read what an
agent was asked to do, why somebody stopped it, and the words that say why its session ended. Where a goal or the reason for a
stop is left out, the answer says so. A workflow's own token can't read any of them.
