---
title: "Set a variable for one environment"
date: "2026-12-30"
order: 4
added: "2026-12-30T23:00:00Z"
docs:
  label: "Variables"
  href: "/docs/using/ci#variables"
---

A job that deploys to `production` can now read other values than one that deploys to `staging`, such as the address to deploy to. Set them under
**Settings › Environments**, or with `gh variable set --env production`. A job that names the environment has them in `vars`, and they win over the repository's
and the organization's.

As on GitHub, a job's `if` and `runs-on` still read the repository's.
