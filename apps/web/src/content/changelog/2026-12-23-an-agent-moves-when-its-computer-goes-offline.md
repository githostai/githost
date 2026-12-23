---
title: "An agent can move when its computer goes offline"
date: "2026-12-23"
order: 7
added: "2026-12-23T19:00:00Z"
docs:
  label: "When the computer stops or goes offline"
  href: "/docs/using/computers#when-the-computer-stops-or-goes-offline"
---

If the computer an agent works on goes offline, the agent waits 15 minutes for it. If you start the agent or write to it,
then or later, and the computer still isn't back, it starts somewhere else: on another computer of yours, or on githost
if you chose that. **Move it now**, on the agent's page, does it sooner.

The agent starts a new conversation on the same goal, with the repositories it was started with. If the old computer comes
back within a day, what the agent hadn't pushed there is saved to a branch, and you and the agent are told which.
