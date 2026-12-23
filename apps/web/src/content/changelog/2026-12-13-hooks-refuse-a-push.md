---
title: "Refuse a push that breaks your rules"
date: "2026-12-13"
order: 1
added: "2026-12-14T00:25:39Z"
docs:
  label: "Mods"
  href: "/docs/using/mods"
---

Write the rule in TypeScript, in a file in `.githost/mods/` on your default branch. githost checks each
push against it before any branch moves, and can refuse the push with a message that shows in git's
output. A rule your agents were asked to follow becomes one they can't push past.
