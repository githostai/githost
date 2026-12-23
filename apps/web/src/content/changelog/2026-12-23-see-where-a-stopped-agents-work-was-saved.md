---
title: "See where a stopped agent's work was saved"
date: "2026-12-23"
order: 13
added: "2026-12-23T17:10:00Z"
docs:
  label: "Publish what an agent left"
  href: "/docs/using/wikis#publish-what-an-agent-left"
---

When you stop an agent that has work it hadn't pushed, its page now says that githost saved it, with a button that opens
the branch it's on. That goes for a wiki's pages as well as for code. The guide shows how to publish what it left in a
wiki.

Large work is saved too, on githost's machines and in codespaces: everything the agent committed, and up to 512 MiB of
files it hadn't, except any single file over 90 MB. When you retire an agent, its page lists what couldn't be saved and
why. A machine that was already running does this from its next start.
