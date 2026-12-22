---
title: "Run workflow jobs on your own computer"
date: "2026-12-21"
order: 13
added: "2026-12-21T22:10:59Z"
docs:
  label: "On your own computer"
  href: "/docs/using/ci#on-your-own-computer"
---

A job with `runs-on: self-hosted` runs on a Mac or Linux computer you've added, for a build that needs your own
hardware or network. You offer the computer one repository at a time, on its page under **Workflows**. A job there can
reach what you can, so offer it only where you trust everyone who can push. A pull request from a fork never runs
there.
