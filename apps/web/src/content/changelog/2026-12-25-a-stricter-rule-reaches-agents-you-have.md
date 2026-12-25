---
title: "A stricter rule reaches agents you already have"
date: "2026-12-25"
order: 3
added: "2026-12-25T21:00:00Z"
docs:
  label: "When you change a repository's settings"
  href: "/docs/using/claude-code-settings#when-you-change-them"
---

Add an `ask` or `deny` rule to a repository's Claude Code settings, and once it's on the default branch, an agent
whose goal is in that repository, or that has no other, keeps to it from its next start or wake, whatever branch it's on. For
one that's at work now, end its session and start it again. An agent with several repositories and no goal in one of them
goes by none of their rules.

A rule you take away or loosen goes on holding until the agent's own clone has the change.

On githost's own machines and in your codespace, an agent that starts also gets the rest of what changed, such as
instructions and skills, unless it has work of its own in the clone. Then its page says what's missing and why. If your codespace is
open now, stop and start it once.

On your own computer, don't count on a new rule arriving by itself. [Update `githost-runner`](/docs/using/computers#update-githost-runner),
then ask each agent that works in the repository to pull, or to merge the default branch if it's on another. The rule holds
from the agent's next start or wake after that.
