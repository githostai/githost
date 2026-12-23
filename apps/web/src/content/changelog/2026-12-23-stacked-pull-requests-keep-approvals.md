---
title: "Stacked pull requests keep their approvals"
date: "2026-12-23"
order: 15
added: "2026-12-23T16:00:00Z"
docs:
  label: "Stack one on another"
  href: "/docs/using/pull-requests#stack-one-on-another"
---

When pull requests build on one another and the bottom one merges, the next one moves to the branch it merged into. It
now keeps its approvals and auto-merge if merging it still makes exactly the change that was approved, even after a
squash or a rebase. If it doesn't, or githost can't tell, the approvals are dismissed and the timeline says why.
