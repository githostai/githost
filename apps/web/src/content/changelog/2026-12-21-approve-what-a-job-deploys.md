---
title: "Approve what a job deploys"
date: "2026-12-21"
order: 23
added: "2026-12-22T08:00:00Z"
docs:
  label: "Approve what's deployed"
  href: "/docs/using/ci#approve-whats-deployed"
---

Name who approves an environment, such as `production`, and a job that deploys there waits for them. They're told, and
the run's page shows the commits that would go out. They approve or reject them there, with a note, and whoever
started the run hears a rejection and why. An environment can also keep to some branches or tags, wait a while first,
and hold secrets only its own jobs get.
