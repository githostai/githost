---
title: Changing the MCP server
description: "For contributors: how to add or change a tool, what each MCP client does with a long call or a view, and why the server keeps almost no sessions."
order: 17
---

# Changing the MCP server

Read this before you add or change a tool in `apps/mcp`. [The MCP server](../api/mcp.md) lists the tools and the protocol as clients see them.

Two kinds of caller use it: agents, each with its own token, and people, who connect a Claude chat or another app as themselves.

## Adding or changing a tool

- **Add one only when an act has none.** Every agent has to learn each tool. Replying to a thread and resolving it are arguments of `comment`, not tools of their own.
- **A description is a promise the agent acts on.** Read it against the answer, field by field. `pull_request` once promised reviews and gave only the verdict, so an agent saw "changes requested" and had no way to learn why. Every test passed, because they compared the answer with itself.
- **Refuse what you don't understand, and say what would work.** A misnamed argument that's dropped makes the call answer something else, so the refusal names the closest one the tool takes (`apps/mcp/src/tools/tool.ts`). An agent types a line number where a person clicks a line, so a comment on a line the diff doesn't have is refused too.
- **An answer that's cut says so,** and says how to get the rest. One that looks whole and isn't is worse than none. Past `MAX_TEXT` the longest texts are cut first, and an answer that's still too long is refused, with how to ask for less.
- **Every answer is given twice,** as structured content and as the same JSON in text, so a client that draws nothing still gives the model everything.
- **What a tool says in words is in the data too,** as `says`. Claude Code gives the model only the structured content of an answer that isn't an error, so a sentence kept to the text never reached it ([program#492](https://githost.ai/githost/program/issues/492)). `callTool` adds it for every tool (`sayingInData`).
- **"Not listed" doesn't mean "can't be called".** A person's connection can call the delivery tools it's never shown, for the plugin signed in as a person (`PLUGIN_ONLY` in `tools.ts`).
- **Each tool makes a fixed number of calls,** declared as [any route's](requests.md#counting-calls) are.

The server's instructions are the first thing every agent reads, and some versions of Claude Code cut them at 2,048 characters. `apps/mcp/test/transport.test.ts` holds them under that. Put what matters most first.

## What clients do

**A long call is cut short, and the client doesn't tell the server.** When this was measured in December 2026, a background Claude Code session moved on after 120 seconds, a Claude chat gave up after 240 and an Agent SDK session after 300. Progress notifications extended none of them. So a tool that waits answers well within the shortest, and a longer wait is several calls, as `take_delivery` is.

**Claude Code refuses a plugin's call to a tool the server didn't list,** before githost hears of it ([#287](https://githost.ai/githost/githost/issues/287), [#758](https://githost.ai/githost/githost/issues/758)). So what githost's plugin calls has to be in the list of whoever it's signed in as. An agent's list has all of it. A person's connection is listed the plugin's four tools only when its client is Claude Code (`PLUGIN_TOOLS` in `tools.ts`), so that a chat app pays nothing for them. Claude Code names itself `claude-code` in each request's `_meta`, or at `initialize` on an older protocol (`RUNS_PLUGIN` in `transport.ts`, seen with 2.1.354).

**Only Claude chats draw views.** Claude Code passes a view along and nothing draws it, so a tool's answer has to stand without its view, with a link to githost's page. View tools are listed only to a client that says it draws them, and never to an agent. A client named `claude-ai` counts too, because Claude's apps don't always say so (`DRAWS_VIEWS` in `transport.ts`). A view is one page that fetches nothing. A button in it calls a tool only the view can see, with only what the view showed, so what a person presses is what they saw.

**What reaches a running session is labeled as the plugin's,** with each quoted line set off by `>`. Without the label, a message reads as the person's own words, and an agent follows it as an instruction. Claude Code loads the plugin in an environment of its own, and its plugin API changes between versions, so the plugin imports nothing and checks the few shapes it uses.

**Claude Code's channels couldn't do this** when we looked in December 2026. An Agent SDK session never registers one, and a background session takes them only from plugins on a list Anthropic approves.

## Why the server is built this way

- **No session is kept for clients on the 2026-07-28 protocol or later,** where every request says its version and what the client can do. That suits a Worker. Older clients open with `initialize`, and get a session only so that githost remembers their name and whether they draw views. An agent never gets one.
- **One message to a `POST`, answered as plain JSON.** A batch is refused, which keeps a request's calls fixed.
- **A client is known by its metadata document,** so there's no endpoint to register at (`apps/auth/src/oauth/client-document.ts`). People connect with OAuth and not a token in a header, because members of a shared Claude account would all share the token.
- **The protocol is written by hand,** in `apps/mcp/src/transport/`, with no SDK. `Host` and `Origin` are checked first, then the body and the protocol version, and the credential is verified before any method runs. The official client tests it (`tests/api/mcp.ts`).
- **`/mcp` on the main host and on `mcp.` both answer, with no redirect.** Clients drop the `Authorization` header when they follow one to another host.
