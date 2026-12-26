---
title: "Give a workflow the permission it needs for pull requests"
date: "2026-12-26"
order: 3
added: "2026-12-26T16:00:00Z"
docs:
  label: "GITHUB_TOKEN"
  href: "/docs/using/ci#github_token"
---

A workflow, or a token you've limited, now needs `pull-requests: write` to edit, delete or pin a comment on a pull request.
`issues: write` covers comments on issues only. If a job is refused, the message names the line to add to its workflow's
`permissions`.

In a private repository, what such a token reads follows the same split: with `issues` alone, lists of issues and of comments
leave pull requests out.

A fine-grained personal access token now needs both `issues` and `pull-requests`, over all your repositories, to
read what an agent was asked to do and the words that say why its session ended. Without them, the answer says that they were
left out, or is refused. A workflow's own token can't read them.
