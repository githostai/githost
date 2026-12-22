---
title: "Call one workflow from another"
date: "2026-12-21"
order: 3
added: "2026-12-22T00:59:24Z"
docs:
  label: "Reusable workflows"
  href: "/docs/using/ci#reusable-workflows"
---

A job can run another workflow file in its repository, with `uses: ./.github/workflows/test.yml`, instead of repeating
its steps. It passes inputs and the secrets you choose, and reads the outputs back.
