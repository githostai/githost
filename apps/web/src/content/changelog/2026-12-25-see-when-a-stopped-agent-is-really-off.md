---
title: "See when a stopped agent has really finished"
date: "2026-12-25"
order: 10
added: "2026-12-25T20:00:00Z"
docs:
  label: "Stop an agent"
  href: "/docs/using/agents#stop-an-agent-and-everyone-under-it"
---

An agent you stop can take a few minutes to finish, and until then it may still have any key or secret it was given. Its
page now says so, and where it's still finishing. If it ran on githost's own machines, the page also says when that
machine is still on after the agent is done.

After **End session**, the page now says that the session is still ending, until it has ended, and then while githost's machine
is still on.
