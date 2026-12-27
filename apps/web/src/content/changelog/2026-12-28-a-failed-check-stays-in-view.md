---
title: "A test that failed overnight stays on Home until it passes"
date: "2026-12-28"
order: 2
added: "2026-12-28T14:00:00Z"
docs:
  label: "Give it work"
  href: "/docs/using/agents#give-it-work"
---

When a check fails on a repository's default branch, Home now says so until that same check passes. Until now, a smaller check
that passed on a newer commit could hide a failure from the night before. Where more than one check failed, Home says that too.

Home also says when the check hasn't run since it failed, because what it found may be fixed already. And before you
choose who should fix it, you see what each agent last said, in case one is on it.
