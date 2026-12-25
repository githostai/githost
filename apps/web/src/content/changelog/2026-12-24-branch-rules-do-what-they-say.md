---
title: "Branch rules hold whom they say they hold"
date: "2026-12-24"
order: 29
added: "2026-12-24T22:00:00Z"
docs:
  label: "Protect a branch"
  href: "/docs/using/access#protect-a-branch"
---

If **Administrators follow this rule too** is unticked, nothing in the rule holds administrators now. Until now, a lock
or a refusal to delete the branch still stopped them. This goes for rules you already have, so tick it on any rule that
should hold everyone.

A rule that refuses merge commits now refuses them when a pull request is merged too, and one that asks for approval of
the last push always needs that approval. If a rule no longer takes the way a pull request was set to merge by itself,
auto-merge turns itself off and says why.
