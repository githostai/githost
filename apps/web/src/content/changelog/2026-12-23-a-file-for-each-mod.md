---
title: "Give each mod a file of its own"
date: "2026-12-23"
order: 6
added: "2026-12-23T06:49:21Z"
docs:
  label: "Write one"
  href: "/docs/using/mods#write-one-a-file-in-githostmods"
---

A repository can now have up to eight mods, each a file in `.githost/mods/`. Each mod has its own permissions, secrets and
schedules, and whoever landed its file answers for it. You can add, change or delete one without touching the others, and
two people can each bring a mod without a conflict. A mod you already have in `.githost/register.ts` keeps running. Move
the file into `.githost/mods/` the next time you change it.
