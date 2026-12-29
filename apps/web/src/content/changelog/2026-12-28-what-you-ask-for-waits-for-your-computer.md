---
title: "What you ask an agent for waits until your computer is on"
date: "2026-12-28"
order: 4
added: "2026-12-28T15:00:00Z"
docs:
  label: "Choose where it runs"
  href: "/docs/using/agents#choose-where-it-runs"
---

Start an agent on your own computer while that's off, and the start now waits until the computer is back, however long that
takes. Until now, githost gave up after 15 minutes, so what you asked for at night was still undone in the morning.

While it waits, it's under **Waiting for you** on Home, with what you asked for in your own words. If you don't want it anymore, press **Call it off** there or on the
agent's page. Once `githost-runner` runs on your computer again, the agent starts. `githost-runner` doesn't start with the computer unless you've
set that up. githost also checks that the work is still wanted: if its issue was closed meanwhile,
the agent doesn't start, and githost tells you why.

If the start waited an hour or more, the agent is told when you asked, so it can tell that "tonight" may have passed. For that,
[update githost-runner](/docs/using/computers#update-githost-runner) on the computer. The waiting itself works without it.

An agent that another agent starts still waits 15 minutes.
