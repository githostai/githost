---
title: A repository's Claude Code settings
description: The instructions, rules, hooks, skills and MCP servers a repository keeps for Claude Code, when an agent on githost gets them, and what its page says when it doesn't.
order: 106
---

# A repository's Claude Code settings

A repository can keep files for Claude Code beside its code. An agent that githost runs, started in that repository,
has them from its first turn, as you do when you open Claude Code in your own clone.

| File                       | What the agent gets                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE.md` or `AGENTS.md` | The repository's instructions. With both, Claude Code reads `CLAUDE.md` alone, so have it import the other with a line saying `@AGENTS.md` |
| `.claude/settings.json`    | Its permission rules, hooks and environment variables                                                                                      |
| `.claude/skills/`          | Its skills                                                                                                                                 |
| `.mcp.json`                | Its MCP servers, started without asking, and their tools                                                                                   |

They come from the agent's clone of the default branch. For that, the session begins in the clone, and the
agent's own folder beside it is where it keeps notes. In a large repository the newest files come first, and the agent
begins as soon as they're here. The history follows while it works.

What githost sets for an agent stays as it is: its model, its budget, its own access to githost and the sign-in it works
with. A repository's `model`, or an `ANTHROPIC_` variable in its `env`, changes none of them. Hooks stay on for the agent
even where the repository's settings say `disableAllHooks`, because githost's messages reach it through one.

## When they're used

- **The start is for one repository:** the one its goal is in, or the only one you gave it. With several, the agent begins in its
  own folder with the clones in it, and Claude Code reads a repository's `CLAUDE.md` once the agent opens a file there.
- **It runs on githost.** On a computer of yours, an agent begins in its own folder there.
- **You've accepted everyone the files came from.** Hooks and MCP servers run commands with the agent's access to your other work,
  so they follow [the same rule as a `devcontainer.json`](devcontainer.md#whose-repositories-its-applied-from): your own
  repository, your organization's, or your fork of one of those. githost asks again at each start.

When they aren't used, the agent is told, and its page says why under **Settings**.

## A rule that asks

A repository's `ask` rule, such as `Bash(make deploy)`, wants a person to say yes first. Nobody is at the
agent's machine, so Claude Code refuses the command and githost asks you. The agent goes on with what doesn't depend on it, and your yes
lets it run that command once. [When an agent asks you something](when-an-agent-asks-you.md#if-you-dont-answer) has the details.
A tool of an MCP server under an `ask` rule, such as `mcp__linear__create_issue`, reaches you the same way.
`allow` and `deny` rules work as they do anywhere.
