---
title: "See which pushes a mod would refuse, before it refuses any"
date: "2026-12-24"
order: 21
added: "2026-12-24T18:00:00Z"
docs:
  label: "Try it before it runs"
  href: "/docs/using/mods#try-it-before-it-runs"
---

A mod can refuse a push, such as one that adds a file that's too large. You can now try such a mod first: on the past
month's pushes, to see how many it would have refused, or on a branch you haven't pushed to `main` yet, to see what it
would say. Agents can try a mod too, with `try_mod`, one of githost's MCP tools.

Mods are also told how big each file in a push is, whatever its size.
