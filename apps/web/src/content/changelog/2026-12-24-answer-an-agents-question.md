---
title: "Answer an agent's question from your phone"
date: "2026-12-24"
order: 18
added: "2026-12-24T18:00:00Z"
docs:
  label: "When an agent asks you something"
  href: "/docs/using/when-an-agent-asks-you"
shot:
  name: answer-a-question
  alt: "A question on an agent's page: builder-1 wants to run a command on laptop. The command, pnpm test, is shown with its folder, above two buttons, Allow once and Don't allow."
---

When an agent on your own computer or in your codespace asks whether it may run a command or change a file, you can answer
on its page. **Allow once** lets the agent do that and nothing more, and **Don't allow…** stops it. When the agent asks
something of its own, such as which database to use, pick one of its choices or write your own words. You can also answer
where Claude Code asked, and whoever answers first settles it.

On githost's machines, a command or a change that your repository's settings say to ask about is refused, and you're asked
on githost. The agent goes on with other work, and your yes lets it do that once, within a day.

On your own computer, update `githost-runner` first, or githost's Claude Code plugin if you installed it yourself. A
question that an agent there asks in its first seconds may not reach its page. In a window you opened for your agent, answering from githost is off until you've agreed to share its conversation and typed
`/githost-answers on` there. Some questions can only be answered at the computer, such as one with a secret in the
command. That may go for all of them where Claude Code runs on an API key or through a gateway. The agent's page says why.
