---
title: "Your machine limit covers workflows too"
date: "2026-12-23"
order: 2
added: "2026-12-23T17:10:00Z"
docs:
  label: "Machine time in a month"
  href: "/docs/using/limits#machine-time-in-a-month"
---

The limit you set on githost's machines each month now counts workflows, beside agents and codespaces. At the limit, jobs
that are running finish, and new ones don't start: each check says why, and who can raise the limit. Jobs on a computer of
your own never count.
