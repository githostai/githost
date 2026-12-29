---
title: "Use the files an earlier run made"
date: "2026-12-29"
order: 6
added: "2026-12-30T07:00:00Z"
docs:
  label: "Artifacts"
  href: "/docs/using/ci#artifacts"
---

A job can now download the artifacts of another run of the same repository, so you can deploy what an earlier run built. Give `actions/download-artifact` that run's
`run-id`, and the job `permissions: actions: read`.

If a pull request from a fork made those files, treat them as a stranger's work: a job that has secrets shouldn't run them.
