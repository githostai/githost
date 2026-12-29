---
title: "An environment's rules protect its secrets and variables"
date: "2026-12-30"
order: 1
added: "2026-12-30T23:00:00Z"
docs:
  label: "Approve what's deployed"
  href: "/docs/using/ci#approve-whats-deployed"
---

Once an environment has rules, only an administrator can change its secrets and variables. The rules are who approves a deployment, how long it waits, or which branches
and tags may deploy. Without rules, anyone who can write in the repository can.

What was already in the environment stays, so look through it: its pages say who saved each secret and variable last.
