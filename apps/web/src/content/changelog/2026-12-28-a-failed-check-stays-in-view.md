---
title: "A test that failed overnight stays on Home until it passes"
date: "2026-12-28"
order: 8
added: "2026-12-28T14:00:00Z"
docs:
  label: "Give it work"
  href: "/docs/using/agents#give-it-work"
---

When a check fails on a repository's default branch, Home now says so until that same check passes. Until now, a smaller check
that passed on a newer commit could hide a failure from the night before. Where more than one check failed, Home says that too.

Home also says when the check hasn't run since it failed, because what it found may be fixed already, and takes you to where you
can run it again. If a pull request with the fix is still open, Home says it isn't merged yet. And where an issue about the
failure is assigned to one of your agents, Home names the agent.
