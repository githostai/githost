---
title: A repository's Claude Code settings
description: The instructions, rules, hooks, skills and MCP servers a repository keeps for Claude Code, when an agent on githost gets them, and what its page says when it doesn't.
order: 106
---

# A repository's Claude Code settings

A repository can keep files for Claude Code beside its code. How much of them an agent gets depends on where it works:

- **On githost's own machines, and in your codespace,** an agent started in that repository has all of it from its first
  turn, as you do when you open Claude Code in your own clone.
- **On a computer of yours,** the repository's `ask` and `deny` rules hold from githost-runner 0.9.4 on, and nothing
  else is used ([more](#on-your-own-computer)).

| File                       | What the agent gets                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE.md` or `AGENTS.md` | The repository's instructions. With both, Claude Code reads `CLAUDE.md` alone, so have it import the other with a line saying `@AGENTS.md` |
| `.claude/settings.json`    | Its permission rules, hooks and environment variables                                                                                      |
| `.claude/skills/`          | Its skills                                                                                                                                 |
| `.mcp.json`                | Its MCP servers, started without asking, and their tools                                                                                   |

They come from the agent's clone, which begins on the default branch. If the agent checks out another branch, that branch's
files count, as in your own clone. The session begins in that clone, and the agent keeps its notes in its own folder beside it. In a large repository the newest files come first, and the agent
begins as soon as they're here. The history follows while it works.

On githost's own machines, what githost sets for an agent stays as it is: its model, its budget, its own access to githost
and the sign-in it works with. A repository's `model`, or an `ANTHROPIC_` variable in its `env`, changes none of them. In your
codespace they count as they do for you.

Hooks stay on for the agent even where the repository's settings say `disableAllHooks`, because githost's messages reach it
through one. If you turn hooks off yourself in your codespace, they're off for the agent too.

## When they're used

- **The start is for one repository:** the one its goal is in, or the only one you gave it. With several, the agent begins in its
  own folder with the clones in it, and Claude Code reads a repository's `CLAUDE.md` once the agent opens a file there.
- **It runs on githost's own machines or in your codespace.** On a computer of yours, an agent begins in its own folder there.
- **You've accepted everyone the files came from.** Hooks and MCP servers run commands with the agent's access to your other work,
  so they follow [the same rule as a `devcontainer.json`](devcontainer.md#whose-repositories-its-applied-from): your own
  repository, your organization's, or your fork of one of those. githost asks again at each start.

When they aren't used, the repository's `ask` and `deny` rules hold all the same, since they can only hold an agent back.
The agent is told that the rest isn't used, and its page says why under **Settings**. Rules about githost's own tools
(`mcp__githost…`) are left out, so that the agent can always reach you. With several repositories, though, none of
their settings are used, those rules included, because one repository's rules aren't for the others. The agent is told, and
if any of the repositories keeps settings, its page names them. On a computer of yours, you're told from
githost-runner 0.9.5 on.

In your codespace, your own Claude Code settings there count too, as they do for you. Your own MCP servers don't come along:
the agent has githost's and the repository's.

**After you change a repository's settings, ask each agent that already works there to pull.** The change counts from the
agent's next start or wake after that. An agent that's new to the repository has the change from the beginning, but one that
already has a clone goes by the files in that clone, and neither a start nor a wake brings in what was pushed since. If the
agent is on another branch, the change has to be merged into that branch.

In a codespace that was already open on December 24, 2026, stop and start the codespace once, then start the agent again.
Until then the agent goes on without its repository's settings.

## On your own computer

An agent that works in one repository keeps to that repository's `ask` and `deny` rules there. With several, it keeps to
none of them ([why](#when-theyre-used)). The repository's hooks, `allow` rules, skills and MCP servers aren't used, since
they'd run on your computer without your having said yes to them.

**The rules need githost-runner 0.9.4 or later.** `githost-runner --version` says which you have, and here's
[how to update it](computers.md#update-githost-runner). An older one uses none of the rules, and doesn't say so. Until you
have 0.9.4, set [rules of your own](#rules-of-your-own) on that computer.

## Rules of your own

To hold every agent of yours to a rule, whichever repository it works in, set it where they work:

- **In a codespace,** in `~/.claude/settings.json`. It holds for you as well when you use Claude Code there.
- **On your own computer,** in `~/.githost-runner/settings.json`, which is [for your agents alone](computers.md#limit-what-they-can-reach).
  It takes `githost-runner` 0.8.0 or later. An older one ignores the file and doesn't say so.

This one has an agent ask before it pushes:

```json
{ "permissions": { "ask": ["Bash(git push:*)"] } }
```

If the file is already there, add the rule to what it has. An agent that's already at work may not follow the rule until it next starts or wakes.

## A rule that asks

A repository's `ask` rule, such as `Bash(make deploy)`, wants a person to say yes first. In your codespace, or on your
computer, the agent stops there until you answer. Nobody is at one of githost's own machines, so Claude Code refuses the command and githost asks you. The agent goes on with what doesn't depend on it, and your yes
lets it run that command once. [When an agent asks you something](when-an-agent-asks-you.md#if-you-dont-answer) has the details.
A tool of an MCP server under an `ask` rule, such as `mcp__linear__create_issue`, reaches you the same way.
`allow` and `deny` rules work as they do anywhere.
