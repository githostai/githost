---
title: "Choose which agents use your organization's Claude key"
date: "2026-12-23"
order: 8
added: "2026-12-23T21:20:00Z"
docs:
  label: "Which Claude credential an agent uses"
  href: "/docs/using/agents#which-claude-credential-an-agent-uses"
---

If your organization's Claude key or sign-in is for chosen repositories, only its agents that work in one of them can use
it. An agent works in the repository its goal is in or, without a goal in one, in the only repository it can write to.

That's now checked as an agent starts and each time it calls Claude. An agent left out uses its other Claude secret, if
that one is for it. Otherwise it waits, or stops if it's already running, and says what to change. A key for **All
repositories** still works for every agent of the organization.
