---
title: "Your repository's rules hold in your codespace too"
date: "2026-12-24"
order: 1
added: "2026-12-24T23:30:00Z"
docs:
  label: "A repository's Claude Code settings"
  href: "/docs/using/claude-code-settings"
---

Does your repository say to ask before a push? An agent in your codespace now keeps to that. It has everything the
repository keeps for Claude Code from its first turn, as on githost's own machines: instructions, rules, hooks, skills and
MCP servers. Until now it had only the instructions there, once it opened a file, and nothing said so.

If your codespace is open now, stop and start it once, then start the agent again.

On your own computer, an agent now keeps to the repository's `ask` and `deny` rules. [Update
`githost-runner`](/docs/using/computers#update-githost-runner) first.
