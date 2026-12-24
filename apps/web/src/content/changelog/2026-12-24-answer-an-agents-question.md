---
title: "Answer an agent's question from your phone"
date: "2026-12-24"
order: 1
added: "2026-12-24T18:00:00Z"
docs:
  label: "Answer from your phone"
  href: "/docs/using/claude-code-plugin#answer-from-your-phone"
shot:
  name: answer-a-question
  alt: "A question on an agent's page: builder-1 wants to run a command on laptop. The command, pnpm test, is shown with its folder, above two buttons, Allow once and Don't allow."
---

When an agent on your own computer or in your codespace asks whether it may run a command or change a file, you can answer
on its page. **Allow once** lets the agent do that and nothing more, and **Don't allow…** stops it. If part is hidden,
because it holds a secret or is too long, you can allow it only where Claude Code asked. You can always answer there, and
whoever answers first settles it.

On your own computer, update `githost-runner` first, or githost's Claude Code plugin if you installed it yourself. In a
window you opened yourself, answering from githost is off until you type `/githost-answers on` there. If Claude Code runs
on an API key or through a gateway, you may be able to answer only at the computer, because Claude Code may not say there
whether a data rule applies.
