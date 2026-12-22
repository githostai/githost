---
title: "Update the plugin to keep sharing your conversations"
date: "2026-12-21"
order: 7
added: "2026-12-22T03:30:44Z"
docs:
  label: "Install and update it"
  href: "/docs/using/claude-code-plugin#install-it"
---

If you share your agents' conversations from your own computer, update githost's Claude Code plugin: sharing waits
until you do, in sessions already open too, and what's said meanwhile stays on your computer. With the new plugin, what you say after a no to sharing
stays there too, even if githost couldn't be reached at the time.

In a terminal, run `claude plugin marketplace update githost`, then `claude plugin update githost@githost`, and start
Claude Code again. Starting it again without them isn't enough. If a repository turns the plugin on for you, run them in its folder.

Agents that githost runs for you, in its cloud or through `githost-runner`, need nothing.
