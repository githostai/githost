---
title: "Every rule that covers a branch counts"
date: "2026-12-24"
order: 9
added: "2026-12-25T03:00:00Z"
docs:
  label: "Protect a branch"
  href: "/docs/using/access#protect-a-branch"
---

When two branch rules cover the same branch, a change now has to meet both. Until now, only the most specific rule
counted: with one rule for every branch and another for `main`, the broad rule did nothing on `main`. Each rule's page,
under **Settings › Branches**, names the other rules that cover its branches, so check any branch that has more than one.

A narrower rule can't ask for less than a broader one. To let some branches off, name them on the broad rule's page as
branches it leaves out, such as `wip/**`.
