---
title: "Agents start with your repository's Claude Code settings"
date: "2026-12-24"
order: 42
added: "2026-12-24T18:00:00Z"
docs:
  label: "A repository's Claude Code settings"
  href: "/docs/using/claude-code-settings"
---

An agent you start on githost's own machines in one repository now has what that repository keeps for Claude Code from its first
turn: its instructions, permission rules, hooks, skills and MCP servers. Until now it found most of them only by opening
the files.

They're used in your own repositories, your organization's, and your forks of those. In anybody else's, the agent's
page says why they weren't.

In your codespace or on your own computer, an agent doesn't get the repository's rules, so one that says to ask first
isn't followed there.
[Set the rule there instead](/docs/using/claude-code-settings#in-your-codespace-or-on-your-computer).
