---
title: "Call one workflow from another"
date: "2026-12-21"
order: 10
added: "2026-12-22T00:59:24Z"
docs:
  label: "Reusable workflows"
  href: "/docs/using/ci#reusable-workflows"
---

A job can run another workflow file instead of repeating its steps: one in its repository, with
`uses: ./.github/workflows/test.yml`, or one that a public repository on github.com shares. It passes inputs and the
secrets you choose, and reads the outputs back.
