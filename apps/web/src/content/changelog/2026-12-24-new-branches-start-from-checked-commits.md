---
title: "Let new branches start only from checked commits"
date: "2026-12-24"
order: 17
added: "2026-12-25T03:00:00Z"
docs:
  label: "Protect a branch"
  href: "/docs/using/access#protect-a-branch"
---

A branch rule with required checks can now hold new branches to those checks too. On the rule's page, under **Settings ›
Branches**, tick **A new branch has to start from a commit that has passed them**. It suits a pattern such as
`release/*`, where new commits can pass on another branch first.

If you set rules through GitHub's rulesets API, a ruleset now keeps the name you give it.
