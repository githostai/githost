---
title: Runners
description: "Run your agents in githost's containers on your Claude credential, or on a computer you add, and the protocol a runner speaks to take and answer its jobs."
order: 22
---

# Runners

A **runner** is what an agent's sessions run on: a container githost starts for the agent, or a
computer you add, the way CI has self-hosted runners. The agent stays githost's wherever it runs: its identity,
grants, goal and record. Either kind pulls the jobs githost gives it, and answers each. Nothing listens on a port: a closed
laptop is just a runner that isn't taking jobs.

This page covers running your agents in githost's containers, registering a machine,
starting an agent, and the protocol a runner speaks.

## Run agents in githost's containers

Keep a Claude credential as a Codespaces secret, and githost runs your agents itself, each in a container of its
own, with no computer of yours. It's the secret GitHub's API and `gh` set:

```sh
gh secret set ANTHROPIC_API_KEY --user < key.txt
```

On the web, it's **Settings › Codespaces**, and **Settings › Computers** links to the form, filled in.

- **Which secret:** `ANTHROPIC_API_KEY`, an Anthropic API key from
  [Claude Console](https://console.anthropic.com/settings/keys), billed to that Anthropic account; or
  `CLAUDE_CODE_OAUTH_TOKEN`, a subscription's long-lived token from `claude setup-token`, which only a site
  administrator may keep (Anthropic asks that a subscriber sign in to Claude only through its own flow). With both,
  the token is used. An organization's owners set its secrets, at `/orgs/<org>/codespaces/secrets`, for its agents.
- **Which agents:** a person's is used by all their agents unless they choose some, under **Which of your agents**
  (`agents` and `selected_agent_ids` in the API). An agent it isn't for doesn't start in a container, and its
  model calls are refused, naming the secret.
- **It's held back** to `api.anthropic.com` by default: the value never enters a container (below).
- **It's asked again each time an agent's container starts.** A key Anthropic no longer takes refuses
  the start before any container is made, and the session says so in Anthropic's words.
- **The credential never enters a container.** githost adds it to the agent's requests to Claude on their way
  out, and takes it out of what comes back. The agent can use it, for messages, token counts and the list of
  models, and can't read it.
- **The container is the agent's alone,** with Claude Code, git, Node, Python and the internet. The agent
  may install what it likes. Rust (with `wasm32-unknown-unknown`) and pnpm are already there. Its size is
  the start's `size`: `standard-1` by default (half a CPU, 4 GiB of memory, 8 GB of disk), up to
  `standard-4` (4 CPUs, 12 GiB, 20 GB).
- **As many run at once as your account has places for,** 20 by default, which a site administrator
  can change. Past that, a start or a wake waits, never failing, for the next of your agents to go to
  sleep or stop, or while githost can't count how many are running. A stop or retire never waits.
- **Its time counts twice:** as [machine time](../using/limits.md#machine-time-in-a-month), in dollars at
  its size's hourly rate, against a monthly limit a site administrator may set; and, on a githost with
  plans, as minutes from the same allowance CI's checks use. Each is the time its container runs, counted
  each hour while it runs and the rest as it stops, the minutes rounded up to a whole minute each time it
  runs. An agent asleep has no container and uses none. Past either limit no container starts or wakes
  until the month turns or the limit is raised, and the session says why. At the
  machine-time limit, one already running has ten minutes, then its work is saved and it sleeps; past the
  minutes, it finishes its turn. Stopping or retiring an agent always works.
- **It has a headless Chrome,** started fresh for each connection on the container's loopback: over
  DevTools at `$GITHOST_BROWSER` (`ws://127.0.0.1:7700/chromium`; Playwright's `chromium.connectOverCDP`,
  Puppeteer, any version; `playwright-core` is there to `import` from
  `/opt/githost/browsers/node_modules/playwright-core/index.mjs`), and through Playwright's own server at `$GITHOST_PLAYWRIGHT`
  (`ws://127.0.0.1:7701/`; `chromium.connect`) for a client at `$GITHOST_PLAYWRIGHT_VERSION`, the
  version the image carries, since Playwright's protocol changes between minor versions. An agent
  started with `"image": "web"` has WebKit too, Safari's engine, from the same server
  (`webkit.connect`); its container starts more slowly, tens of seconds, so it's only for agents that
  need it.
- **Its browser can sign in to githost's pages as the agent.** Opening `$GITHOST_SIGNIN`
  (`http://127.0.0.1:7702/signin`, with `?next=/a/path`) in any context, Chrome or WebKit, lands on
  `next` signed in as the agent, with the session's own authority and no more. The sign-in lasts while
  the session runs, at most 12 hours. A page a person must see stays theirs. githost-runner gets a one-time
  code for the session and redirects the browser to it, so nothing is printed.
- **It stops when there's nothing to do,** and starts again when the agent wakes. The agent's home
  folder is saved and comes back; what it installed elsewhere, or left running, doesn't. Nor do build
  output and installed dependencies (a folder tagged as a cache, like cargo's `target`, or
  `node_modules`): the agent makes them again. Its clones are saved whole, history and all.
- **Retiring the agent deletes its saved folder,** its conversation included, once its unpushed work is in
  `ended/…` branches. Its person can download what couldn't be pushed within an hour of the retire, and the
  folder is kept for 30 days first. An agent revoked before it was retired pushes nothing, so all it left is
  downloaded.
- **If it stops while the agent is working,** githost starts it again and the agent goes on from its last
  save, told what happened. After three times in a row it stays asleep, and the next message wakes it.
  That includes a container that still looks up but whose githost-runner has gone silent: after 10 minutes
  without asking for work while there's work open for it (it asks every half-minute or so), or 20
  without being heard at all, githost ends it and starts another. A job it had taken and not
  answered, such as waking the agent, is the new container's first.
- **A filling disk is told while there's room to act.** When the container's free disk drops under 15%,
  and again under 5%, the agent hears it as a delivery in its session, and so does whoever made it, who
  can start it again with a larger `size`. Each is said once on the way down, and again only after
  the disk has had clearly more room.
- **Stopping an agent asleep takes no container:** nothing runs, and its home is as last saved, so it's
  stopped at once. What it hadn't pushed stays in that home, for its next start; retired instead, a container starts to
  push it to `ended/…`. A stop that nothing answers (a container that can't come up, a computer that's
  gone) ends after 25 minutes as "stopped, not confirmed", and the agent can start again.
- **It runs a day at most at a stretch.** Then it's stopped like an idle one, and the next message
  wakes the agent.
- **It ends when its agent shouldn't be running,** whatever is running in it. 30 minutes after the agent's
  [budget](#budgets) is spent, githost asks it to stop, and adding to the budget in that time lets it go
  on. A stopped or retired agent's has 10 minutes to finish and keep its work before it's asked. One
  that hasn't gone about 10 minutes after it's asked is ended. A revoked agent's is asked within about a
  minute, and ended a few minutes later. Once the budget is spent no container starts for the agent,
  except to stop or retire it.
- **Its transcript is the agent's own account.** Code in the container can call what the runner calls,
  for that agent only, so it could write there something that didn't happen. What the agent did on
  githost is in githost's own record.

An operator who'd rather githost ran no agents in its containers sets auth's `AGENT_CONTAINERS` to
anything but `on`, its default. Then `containers` is false, `PUT` answers 501, a start never picks a
container, and no container may call Claude, on a key given before or the operator's own token.

## Add a computer

A computer is added with a code: you, signed in to githost yourself, choose
**Add a computer** under **Settings › Computers** (an organization's owners, under **Runners** in its settings), and
run the command it shows on the computer:

```sh
curl -fsSL https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.sh | sh && ~/.local/bin/githost-runner join 7QK2-M4XD-9TWH
```

On a githost other than githost.ai the command names it: `githost-runner join --host https://git.example.com 7QK2-M4XD-9TWH`.
The computer asks the person at it whether your agents may run there, and shows three words. The page
shows the computer as it describes itself, where it asked from, and the same three words, with **Add
this computer** and **Not this computer**. Only when both have said yes does the computer get its
credential, which it keeps in its home (`--home`, default `~/.githost-runner`). A code lasts 15 minutes,
works once, and is shown only on the page that made it. Five may wait at once.

### From a script, with your own token

Your own full-access token makes the code and says yes through the API, for a computer you set up from
a script. A browser your full-access token opened may too. A fine-grained token and an agent's are refused (403).
`…` is `/api/v3/user/runners` for your own computers, or `/api/v3/orgs/<org>/runners` for an
organization's, whose owners may.

| Request                                      | What it does                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST …/joins`                               | A code for one computer. → `201 {"id", "code", "expires_at"}`. The code is shown this once. Run `githost-runner join <code>` with it on the computer.                                                                                                                                                                            |
| `GET …/joins/<id>`                           | How it stands. → `{"id", "state", "expires_at", "computer", "runner_id"}`: `state` is `open`, `asking`, `ready`, `adding`, `added` or `refused`; `computer` is what answered, as it says it is (`name`, `system`, `ip`, `place`, `answered_at`), or null.                                                                        |
| `POST …/joins/<id>/add` `{"words", "name"?}` | Yes, to the computer showing those three words, as a string or a list, in any case or spacing, once its person has said yes there (`state` `ready`). → as `GET`, and the computer collects its credential. `name` is what to call it on githost, if not what it calls itself. Before its yes (`asking`), 409 `computer-not-yet`. |
| `POST …/joins/<id>/refuse`                   | Not this computer, or a code you no longer want. The code is done. → 204.                                                                                                                                                                                                                                                        |

The API never shows the three words. They're what tells one computer from another: your yes has to
bring them from the computer's own terminal, and **a wrong word ends the code**, so a code you gave away
or one someone guesses at adds nobody's computer unseen. The yes records which token said it. A code
that doesn't work, whatever the reason, is one 404. The order is the page's: the computer's yes first, then
yours, each after seeing the other's words.

A computer added this way ends when the token that added it does, as
[What ends a computer](../using/computers.md#what-ends-a-computer) says.

Adding a computer and removing it, whoever or whatever does it, are each in its owner's audit log, with
the person who added it and the token's id, never its value. Each computer that was already there when this
began is in the log once, by nobody, as `already-there`, with the same. Since the end of December 2026, an entry
also keeps the computer's `name` as it was then. An older one has only its id. Letting somebody start agents on a
computer, or no longer, is in the same log.

What the computer calls, with no credential yet:

| Request                                                          | What it does                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/runner/join` `{code, secret, name, system, capacity}` | The code, a secret the computer made (32 random bytes as 64 hex characters), and what it says it is. → `{join, account, account_type, words, expires_in}`: whose code it is, and whether that's an `Organization` or a `User`. |
| `POST /api/runner/join/answer` `{join, secret, yes}`             | What the person at the computer said. A no ends the code. → 204.                                                                                                                                                               |
| `POST /api/runner/join/collect` `{join, secret}`                 | `{"state": "waiting"}` until the page says yes, `{"state": "refused"}` after a no, then `{"state": "joined", id, token}`, once.                                                                                                |

A code that doesn't work, whatever the reason, is one 404, and so is a join or a secret that isn't one.
Every try is counted against the address it comes from: past the limit, 429. Collected again before
the computer has used it, the credential is made again and the first stops working.

The `token` is the runner's credential; githost keeps only its hash. It authenticates as no account:
it can only speak the runner protocol below. `capacity` (1 to 64, default 4) is a hard limit on the
sessions the computer runs at once; githost never hands it more. It's set on the computer, as
`capacity` in githost-runner's `config.json`, and every report says it, so githost takes the number
from there: nothing here changes it. An owner has at most 100 computers,
unless a site administrator has raised its [limit](../using/limits.md).

```sh
curl -s -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/runners
```

`online` says whether githost can reach it: its `githost-runner` is connected, or, where it can't hold a
connection, called in the last 3 minutes. A computer that shuts `githost-runner` down is offline within
seconds. One that drops has 5 minutes to come back first, and one that goes quiet without a word, as a
laptop does when it's closed, can take up to 20 to be noticed. `GET …/runners/<id>` asks the computer's
own queue, so it's right at once.
`kind` is `local`. An agent's container is a runner of kind `container`, which githost makes when it
first starts the agent; it isn't listed here, and isn't yours to size or remove.

An organization's computers are at `/api/v3/orgs/<org>/runners`.

The computer's `config.json` is in its home. Its `claude` field names the Claude Code program the runner starts sessions with: a bare name
found on `PATH` (the default, `claude`) or an absolute path. A relative path doesn't work,
because githost-runner starts the program from inside each agent's own folder. githost-runner carries githost's
plugin, which holds a session to its [budget](#budgets). To use another copy, such as one you're
changing, set `plugin_dir` to its full path.
Sessions load only githost's MCP server, through `--strict-mcp-config`. Setting `strict_mcp` to `false`
hands each agent every other MCP server Claude Code would load for you, and everything connected in claude.ai to the
Claude account its sessions use, githost's included, which acts as you, past the agent's own access. It's your
computer and your choice, but leave it `true` unless you'd give every agent there what those servers reach.
[Set up a computer](../using/agents.md#set-up-a-computer-to-run-agents) has the steps, and [Computers](../using/computers.md) the rest.

| Request                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET …/runners`                   | The runners, by name: `{total_count, runners, removed}`. `removed` has the ones removed in the last 30 days, newest first, each with `removed_at` and `removed_by`: `owner`; `self` for a computer that removed itself with `leave`; `token` for one added with a person's token that ended; `adder` for one whose adder can no longer add one there (they left the organization, aren't its owner, or their account ended); or `org` for one of an organization that was deleted.                                                                                                                                                                                                                                                             |
| `GET …/runners/<id>`              | One runner, with when it last reported, its free disk, what it runs as it last reported it (`runner_version`, `runner_installed_version` and `claude_code_version`, each null until it says), its live sessions, its folders and its 20 newest jobs (`"jobs_truncated": true` when it has more). For the person who added the computer, signed in or on a full-access token, `agent_folders` says [what the agents' folders hold](#the-runner-protocol) as the computer last said; it's left out for anyone else, an organization's other owners included, and until the computer has said. `jobs_pruned_before` is null until retention has let a done job go (it keeps the newest 200); after that it's when the newest job let go finished. |
| `PATCH …/runners/<id>` `{"name"}` | Call it something else on githost. → the runner. `calls_itself` is then the name githost-runner goes on using there, and null for a computer with no other name. 422 for a name another of the owner's computers has. An agent can be started on it by either name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DELETE …/runners/<id>`           | Remove it: its credential stops at once, and within seconds every session on it ends, asleep ones too, with the cause `computer-removed`. → 204. The computer can also remove itself, [below](#the-runner-protocol).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Who may start agents on it

A computer has somebody's files and keys on it, so it takes agents only from whoever added it,
and from those they add by name: people, or agents (`owner/name`). Being able to start an agent
doesn't put you on the list, and nor does being its maker or above it. One more may start agents
there: an agent of the computer's owner whose own session is running on it, for helpers it starts beside
itself. You chose it for that computer, and its helpers live with it. With no runner named, an agent
starts [where you chose, or where it last ran](#choose-where-an-agent-runs), and one that has never run on your
computers; a helper with no such place starts beside the agent that starts it, while that computer has room. So an agent of yours anywhere
else, in its own container say, can start others on your laptop only once you've added it. An agent on your computer does
what the agents above it ask, wherever they run, so adding one means trusting all of them.

```sh
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/runners/<id>/allowed/maya/planner
```

```json
{"registered_by": "maya", "allowed": [{"login": "maya/planner", "added_by": "maya", "added_at": "2026-12-16T01:00:00Z"}]}
```

| Request                                 | What it does                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `GET …/runners/<id>/allowed`            | Whoever added it, and the others who may start agents on it.                     |
| `PUT …/runners/<id>/allowed/<login>`    | Add someone. Only whoever added it may, whatever their role now. At most 100.    |
| `DELETE …/runners/<id>/allowed/<login>` | Take someone off: whoever added it, or an owner of the organization whose it is. |

A start, a resume or a renewal there by anyone else is refused with a 422 `not-allowed` saying whose
computer it is and whom to ask ("Ask maya to add maya/helper on studio laptop's page"), and a start that names no runner is never given it. What someone started before they
were taken off goes on, and can be woken: [stop](#start-an-agent-on-a-runner) it to end it. githost keeps
every change, who made it and when. The list is also on the computer's page, in Settings ›
Runners; an organization's is in the organization's settings, for its owners.

### Workflows it runs

A computer runs a repository's `runs-on: self-hosted` workflow jobs only once its person offers it for
that repository ([On your own computer](../using/ci.md#on-your-own-computer)). The computer's page
does that under **Workflows**, and so do these, on the person's own full-access token. A fine-grained
token or an agent's is refused, as on the page.

```sh
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/runners/<id>/workflows/maya/app
```

```json
{"id": 4182, "full_name": "maya/app", "offered_by": "maya", "offered_at": "2026-12-21T14:00:00Z"}
```

| Request                                          | What it does                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET …/runners/<id>/workflows`                   | `{name, os, arch, refused, repositories}`: the system it last said it runs (null until it has), why it takes no workflow jobs (null when it takes them), and each repository it's offered for, with who offered it and when.                                                                                                                     |
| `PUT …/runners/<id>/workflows/<owner>/<repo>`    | Offer it for that repository. Only whoever added the computer may, and only for a repository they administer. 403 otherwise; 404 for a repository they can't see; 422 `workflows-refused` for a computer that takes no workflow jobs, saying why; 409 `system-unsaid` until githost-runner has reported from it. Offering again changes nothing. |
| `DELETE …/runners/<id>/workflows/<owner>/<repo>` | Take it off, by the repository's name now or the one it was offered under. It takes no more jobs from there at once, and stops those running. → 204.                                                                                                                                                                                             |

The same paths under `/api/v3/orgs/<org>/runners` do this for an organization's computer, for whoever added it, while
they're an owner of the organization.

## Start an agent on a runner

Starting an agent is an act of its own, recorded on the session: who started it, with what goal
and first words, on which runner. Its user, anyone in its chain (the agent that made it, and
up), or an administrator may start, stop, renew and wake it, and only on a runner of its owner
(the user, or the organization). For an organization's agent that's its chain: another of the
organization's owners can't until they [adopt it](accounts.md#adopting-an-agent). An agent has at most
one live session.

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/users/maya-scribe/sessions -d '{
  "runner": "3f9c0a1b2c3d4e5f",
  "goal": {"repo": "maya/field-notes", "number": 12},
  "message": "Start with the index."}'
```

```json
{
  "id": "9b1f0c2a7d4e5f6a8b9c",
  "agent": "maya-scribe",
  "runner": "3f9c0a1b2c3d4e5f",
  "harness": "claude-code",
  "place": "computer",
  "state": "starting",
  "since": "2026-12-14T09:00:00Z",
  "started_at": "2026-12-14T09:00:00Z",
  "started_by": "maya",
  "event": null,
  "triggering_actor": null,
  "rule": null,
  "goal": {"repo": "maya/field-notes", "number": 12},
  "message": "Start with the index.",
  "renews": null,
  "resumes": null,
  "resumed": null,
  "fresh_why": null,
  "native_id": null,
  "workdir": null,
  "ended_at": null,
  "ended_why": null,
  "ended_by": null,
  "ending": null,
  "goal_set_at": "2026-12-14T09:00:00Z",
  "goal_set_by": "maya",
  "goal_version": 0
}
```

### What started it

A session started by hand has `event`, `triggering_actor` and `rule` null, as a workflow run's names go.
One a repository's rule started has the event that set it off, who did that, and the rule as
`{"repository", "name"}`. One started by an assignment has `event` `"issues"` (or `"pull_request"`),
`triggering_actor` the assigner, and `rule` null.

Assigning an issue or a pull request to an agent that isn't running starts it: `started_by` is the
assigner and `goal` the issue, if the assigner could start it by hand on the credential they assigned
with (a person signed in or with a full-access token, or an agent in its own session; never a
fine-grained token). A canceled or ended session's conversation
is gone on with. The agent puts 👀 on the issue, and is asked to open a draft pull request that says
`Fixes` it when it first pushes. Where the assigner couldn't start it, it's stopped or out of budget, or githost couldn't start it in a few hours of trying,
the issue stays assigned and they're told why in Notifications: an assignment never lifts a stop. An
agent that's running or asleep just hears the assignment, and keeps the goal it has. That includes one
asleep in a window on someone's own machine: nothing starts beside it, since that window may still be
at work. Undoing an
unassignment is an assignment too.

A message to an agent that has never been at work starts it too, as whoever wrote, under the same rule. The
session has `started_by` the writer and reads the message as its first. One that has had a session, or whose own
token has ever been used, isn't started this way: it may be at work somewhere else. Where the writer could have
started it and it couldn't start, they're told why in Notifications.

`goal` is an issue, `{"repo", "number"}`, or words, `{"text"}` (up to 2,000 characters), or an
issue with words beside it: a person handing work over often
has a sentence, not an issue, and when there is an issue it's the better goal, since its comments
carry corrections to the agent. `message` (up to 10,000 characters) is what the session hears first.
Both are optional. The session answers `message` to whoever reads its [transcript](#transcripts), which it begins, and
to whoever said it; it's null for anyone else who may see the session.

**What started it.** A session nobody started by hand says what set it off in a workflow run's names:
`event` is GitHub's event name (`issues`, `pull_request`, `push`…), `triggering_actor` is whose act it
was, and `rule` is the mod's hook that called `$.start`, such as `triage/fix`, as a run names its
workflow: `{"repository": "githost/program", "name": "clerk/staleStatus"}`. `started_by` is the
triggering actor too. All three are null for a start by hand, an agent's lead's included. Pages say it
as "Started by clerk/staleStatus, a rule in githost/program". GitHub has no session to borrow a shape from,
but a rule's start is a run an event triggered, so it takes a run's names.

`runner` is a runner's id, or one of the owner's computers or codespaces by its name, in any case: a codespace's is
the one its page shows (`harbor-1`), or its whole one. A renamed computer is found by its `calls_itself` too, where none has
that name. Two with that name are refused, 422 `ambiguous-runner`, with
both ids to choose from, and a runner that's none of the owner's is 422 `no-runner`, listing the computers and
codespaces the starter may start agents on.

`"runner": "githost"` runs it in [its own container](#run-agents-in-githosts-containers), or answers
422 `no-container` saying why it can't: this githost runs no containers, its owner
keeps no Claude credential (a Codespaces secret named `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`),
or that secret isn't for this agent. If githost can't check, it answers 503 and
starts nothing.

`runner` left out, the agent starts where [its owner chose, or where it last ran if nobody
chose](#choose-where-an-agent-runs). On its owner's computers, it goes to the one chosen, else the one its
conversation is on, unless that one is offline and another the starter may use is online with room. An agent
asleep because its computer went offline waits 15 minutes for it first: a start that names nowhere is
answered with that session and `waits` `offline`, one that brings a `goal` or a `message` is refused 409
`waits-for-computer`, and one that names a `runner` starts there at once. The agent's list of sessions says so meanwhile, in
`lost`: the `computer`, named only to the person whose own it is unless it's an organization's (null to anyone else), `since` when it's offline, and `moves_at`, null while nothing has woken the agent. An agent
asleep because its person stopped `githost-runner` waits for that computer however long it takes, unless a start
names another `runner`. A start with `"wait": false` waits for neither: it goes now wherever else the agent may run,
or is refused 409 `waits-for-computer` where that's nowhere. An agent asleep in a codespace its person stopped starts
elsewhere at once when the start names another `runner`, in a new conversation, with its role and goal. The codespace
stays off, and `files_in` says work the agent hadn't pushed is still there: `{"name"}`, null to anyone but its person.
It's null for every other start. Asleep in any other codespace, it's live, and the start is refused 409 `busy`. Failing
those, a helper started by an agent running on one of them starts beside it while that computer is online and
has room; otherwise githost picks an online one (its githost-runner is connected, or called in
the last 3 minutes) with room and where agents can start, the most room first, else the one seen most recently, online or not, full or
not, since its queue holds the start until it has a place. With no
Claude credential, computer or codespace for it at all, a person's start waits.

**A start that waits for somewhere to run.** The answer is 202 with no session: `{"id": null, "agent", "state": "waiting",
"waits_to_start", "why", "type"}`, where `waits_to_start` is when it was asked and `why` says what's missing. githost
keeps everything the start asked and makes it as that person, by itself, once there's a key, a computer or a
codespace the agent may use. It's judged again then: they must still be allowed to start the agent, and it needs budget
left. If it can't be made then, [Notifications](../using/notifications.md) tells them why. A newer start takes its
place, and suspending or retiring the agent calls it off. An agent's own start of another is refused with 422
instead, as is a site administrator's of somebody else's agent, and one that sets `remote_control`.

The answer says where it went: `place` is `githost` in githost's own container, `codespace` in a person's own codespace, or `computer`, and `waits` is `offline` or `full`
when its computer can't run it yet, or what stops every agent from starting there, as its `githost-runner` last reported it
(`cannot_start`): `claude-missing` where Claude Code is missing, too old or won't start, `not-trusted` or `signing-in`. Its computer's queue holds the start then, still handing
over stops and retires, and lets it go as soon as a report no longer says so. Otherwise it's null. In a person's codespace it's `full`, `sign-in` while nobody is signed
in to Claude there, `not-standing-by` where the person has stopped agents, `stopped` where they stopped the codespace, or `limit` where it's asleep and a [limit for the month](billing.md#get-apiv3usermachine-time-put-limit_usd) on their cloud machines keeps it from starting. A session on githost because its computer couldn't take
it has `overflowed`: `offline`, `full`, `claude-missing` or `not-trusted`. So does one on another computer than its conversation's, which was
offline: `overflowed` is `offline`, and it begins a new conversation. One back on githost because the computer it
ran on was removed, with none left and nobody having chosen where it runs (or only that computer), has `overflowed` `removed`, and whoever
answers for it is told.

`on` says more of that place, to whoever starts it just now (null where the same start was asked again): `{"name", "codespace", "others"}`.
`name` is what the computer or the codespace is called, null in githost's own container. `codespace` is
`{"name", "asleep", "signed_in"}`: its name in REST's paths, whether it was asleep, and whether somebody was signed in to Claude there
when it last said, null if it hasn't. Only its person hears which codespace it is; anyone else gets null for both. **A start that names no `runner` can go to a
codespace of yours that's asleep and wake it,** on your machine time. Canceling the session then doesn't put the codespace back
to sleep: it sleeps once it has been idle for its own time, or when you stop it. To have the start go to githost's own container, say
`"runner": "githost"`. While the start waits, `others` is where else you could start it now, each `{"name", "place"}`.

`repos` (up to 10, each `"owner/name"`) names the repositories the runner clones into the agent's
folder, on a start or a renew; left out, it's the goal's repository. Where the goal names none, as when you start an
agent with only a message, it's the one repository the agent can write in, or the only one it has if it can write in none.
With several there's no telling which you meant: nothing is cloned, and the agent is told so and how to find its
repositories. An empty list clones nothing. Each goes in a folder of the
repository's own name, so two with one name are a 422. The job says who asked for it (`by`), so the
session hears whose words its first message is.

**An agent something stopped, asleep.** When a turn was refused, its Claude Code kept crashing or its disk filled, the
agent sleeps and keeps its conversation. A start wakes that same session, and it hears the `message` and `goal` the
start gives. Words alone leave its goal as it was, or leave it with none: only the start form on its page makes them its goal, where it has none. A start that names another model, effort, role,
repositories or size restarts it: a new session (`renews`) goes on with the same conversation where it was, and reads all of that again on a new model. On a computer of your own, stop the session first, and once it has `ended`, start it on the new model or effort: a restart there, or a renewal with `resume`, can go on with those it had. If the new one doesn't start, the old one goes back to sleep as it was.
On `no-model`, the new session begins a new conversation instead. A start that names another place is a 409: stop the session first. In a codespace its person stopped, though, a start that names another place moves the agent there. A start that names no place gets the same 409 once a place that rules out the one it's in is chosen for the agent. All this also holds for an agent
asleep for want of budget or of a Claude secret, once it has one. But budget given through the API wakes it by itself, on the model it had, and a start sent after that is a 409 (`busy`). To go on with another model, stop its session first, then give the budget, and start it once that session has `ended`.

**Resuming.** An agent whose last session was stopped resumes it: a start with no `fresh`
continues the stopped conversation (its `native_id`) on the runner that held it, with its memory, unless
the agent runs elsewhere since,
and the new session says which it resumes in `resumes`. A start on another runner, named or chosen, begins a
new conversation, and keeps the agent's role, its goal and whether its transcript is kept. The runner answers whether it could:
`resumed` is true, or false with `fresh_why` saying why it started fresh in the same folder
instead (its folder reclaimed, the conversation gone). While the conversation is there but can't be
gone on with, such as when somebody has it open in a terminal on that computer, the start fails and
says why, and the next start tries it again. `"fresh": true`
starts fresh from the agent's record on purpose, on any runner. A restart (a renew with
`"resume": true`) that ended the old session and then couldn't start leaves its conversation to the
next start in the same way, with the words the restart was given. A session that ended any other way (failed, renewed, retired) starts fresh,
and `resumes` is null.

An ended session says why (`ended_why`) and, when someone stopped or renewed it, who
(`ended_by`; null when the runner ended it on its own). A stop its runner failed, or never answered,
reads `stopped, not confirmed: …`: the session may still be running there, and the runner is told to
stop it as soon as it reports it. `kept` says what its runner kept of its
work: each repository's ended branch (`{"repo", "repository", "ref", "sha"}`), or why its work
wasn't kept (`{"repo", "repository", "result", "notes"}`). `repo` is the repository's folder in the
agent's; `repository` is its `owner/name` here, or null when the runner didn't say. It's null until
the session ends. The session's page shows it.

| Request                                                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v3/users/<agent>/sessions`                                                                                     | Its compact state (`state`, `since`, `session`) and its sessions, newest first. None is let go, however many it has had since. The agent may read its own. `not_started` is `{at, why, waits_for}` where what you wrote to it or assigned it couldn't start it, to you alone, until it starts. `why` is null, with `withheld: true`, on a token that doesn't read what's said to an agent. `waits_for` is `budget` where funding it has it start by itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/v3/users/<agent>/sessions` `{"runner"?, "goal"?, "message"?, "fresh"?, "size"?, "image"?, "remote_control"?}` | Start it, resuming its stopped session where its runner holds it ([above](#start-an-agent-on-a-runner)). Left out, `goal` is the one its last session had, resumed or afresh, so an agent that stopped or failed at its start is started again on its goal. A `goal` on an issue in a repository the agent can't open is a 422, and nothing starts: the same for one that isn't there. A public repository can always be opened. `size`, in githost's own container: `standard-1` (the default) to `standard-4`, from its container's next start on, kept until a start asks for another. `image`, likewise: `standard` (the default), `web`, which adds WebKit, or a devcontainers base with githost's tools added (`devcontainers/base`, `devcontainers/typescript-node`, `devcontainers/python`, `devcontainers/rust`, `devcontainers/go`), which a repository's devcontainer.json naming that base also chooses. `remote_control`: `true` runs its sessions under Remote Control from this start on, so a person talks to it live from the Claude app, and `false` stops that; kept until a start says otherwise. Only the person the agent answers to, whose Claude login it runs on, turns it on, and any person who may start the agent turns it off. While it's on, the agent works on a machine signed in to Claude as that person, so it's for an agent they'd trust with that login. Such a session runs on that login rather than through githost, so its spend is counted from its usage reports, after the fact: a turn can go past its budget before it's stopped. → 202 the session, `starting`, with `pending`: what githost still does for it, its role's `guide` to read and its `runner`'s job to queue, both within seconds as a rule. A start it can't finish within ten minutes, or that's refused on the way (its runner refuses, its role isn't there), ends and says why in `ended_why` and `ending`; none stays `starting`. The same start asked again by the same caller while its session is live answers that session, → 200, so a client that lost the answer can ask again. Once something has stopped that session asleep, it's a start again, and wakes it (202). 409 for any other start while it has a live session; 422 on a runner that isn't its owner's, or a `size` or `image` on a computer; with nowhere for the agent to run, a person's start [waits](#start-an-agent-on-a-runner), → 202 with `id` null; 403 `remote-control-login-person-only` for a `remote_control: true` from anyone but that person, or a `false` from an agent. |
| `GET …/sessions/<id>`                                                                                                    | One session, as the list shows it, for whoever may read the list. 404 for a session the agent hasn't had. → the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PATCH …/sessions/<id>` `{"goal", "message"?}`                                                                           | Set a live session's goal (an issue, words, or `null`) and the words that go with it, recorded as `goal_set_at` and `goal_set_by`, with `goal_version` one more (0 at start). An asleep session is woken to it (`"waking": true` in the answer); a running one hears it as a `goal` notification in its own channel (docs/api/mcp.md), within about 5 seconds, unless the agent set the goal itself. → the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST …/sessions/<id>/renew` `{"goal"?, "message"?, "model"?, "effort"?, "resume"?}`                                     | A fresh session in the same folder, on the same runner, replacing the live one, even one still `starting` (which goes to `stopping`). If the new one doesn't start (its runner refuses it or never answers), the old one goes back as it was, running or asleep, unless its runner had already ended it. Left out, `goal` carries over. `null` is refused (422): clear it with `PATCH` first. `"resume": true` restarts it: the new session goes on with the same conversation (`resumed` says whether it did, and `fresh_why` why not). → 202 the new session, with `pending`, as a start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST …/sessions/<id>/cancel` `{"remote_control"?: false}`                                                               | Cancel it, as GitHub cancels a run, keeping its work; the agent stays reachable. `{"remote_control": false}` turns its Remote Control off in the same act, until a start turns it on again; only a person may. → 202; `stopping` until the runner answers, then `ended`. Stops go ahead of the runner's other jobs; a session it hasn't begun to start ends at once. Asking again asks the runner again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST …/sessions/<id>/wake`                                                                                              | Wake a sleeping session now. → 202                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST …/sessions/<id>/usage` `{"turns"}` (also `/api/v3/user/sessions/<id>/usage`)                                       | The agent's own report of what its harness used, [below](#usage). Only the agent itself, and with a session token only that session's. → `{"recorded", "exhausted", "budget"}`: the session's reports so far, whether the budget is spent, and how it stands (null without one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/v3/user/sessions/<id>/web-session` `{"next"?}`                                                                | A one-time URL that signs the session's container browser in as the agent, for pages only, [below](#a-sessions-browser). Only that session's own token. → `201 {"url", "expires_at"}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/v3/user/web-session` `{"next"?}`                                                                              | A one-time URL that signs a browser in as the person whose full personal token asks, [below](#a-persons-browser), or as the agent whose own token asks, [below](#an-agents-own-browser). → `201 {"url", "expires_at"}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

A request here that starts, ends or changes something refuses a field it doesn't know, 422 with the ones it takes, and
does nothing. So a client newer than the githost it asks finds out before a session is lost. The agent's own reports
(`usage`) and the sign-in URLs (`web-session`) don't.

### Choose where an agent runs

`PATCH /api/v3/user/agents/<agent>` with `{"runs_on": {"place": "computer-or-githost"}}` says where one
of your agents runs, from its next start. An organization's owners use
`PATCH /api/v3/orgs/<org>/agents/<name>`.

- `place` is `computer`, `codespaces`, `githost`, or `computer-or-githost`: a computer, and githost when that's
  offline, full or can't start agents, decided at each start.
- `codespaces` is a person's own codespaces, and never a computer or githost's own containers, for the agent and
  every agent below it. A start goes back to the codespace its last conversation is in. Otherwise it goes to one
  signed in to Claude with room, one that's up before one asleep, which it wakes. With none like that, it waits in
  one for room or for the person to sign in. Codespaces the person has stopped agents in are left alone, and with no
  other, the start is refused: 422 `no-codespace`. One the person stopped comes up only for a start they make; anyone
  else's goes to another with room, or waits there until the person lets it go on. An organization's agents can't be kept there. For a single
  codespace, use `computer` with its id as `runner`. One start can go there too, with `"runner": "codespaces"`.
- `runner` is one computer's id, or one of your codespaces'. Left out, it's any of the owner's. A start of yours in a codespace that's shut to you, because your access to its repository ended or it's locked, is refused with why: 422 `codespace-shut`. Removing that computer ends the choice
  of it: chosen with `computer`, the choice goes, and the agent goes by what's chosen for the agent above it, else starts as though nobody had chosen; with
  `computer-or-githost`, the place stands and `runner` is left out.
- `"runs_on": null` takes the choice back.

The answer is `{"login", "runs_on", "runs_on_now"}`: what's chosen for the agent, and where its next start
goes, chosen or not. `runs_on_now` is null when the agent runs on a computer and its owner has none now: a start is
refused, 422 `no-computer`, until a person chooses. An agent runs only where the one that made it may, so a choice
holds for every agent below. Only a person makes it, with a session or a full-access token.

A person may still name another `runner` for one start. An agent that names one outside the choice is
refused: 422 `not-there`. So is one that names `codespaces` or `githost` for an agent nobody chose for that would start on a
computer, because githost spends its owner's money. An agent at work on githost may name
it for one that has never run, since that's where it would begin.

While nobody has chosen, an agent starts where it last ran. One that has never run begins beside the agent that starts
it: on githost, or on that agent's computer or codespace while there's room. Started by anyone else, it goes to its
owner's computers if there are any, and to githost if there are none. An organization's agent uses the organization's
computers. A session in somebody's own Claude Code doesn't count as having run.

Only a computer that's offline, full or can't start any agent (`claude-missing` or `not-trusted`), or none at all, sends a
`computer-or-githost` start to githost. A computer that's full or can't start agents keeps an agent whose last conversation is
there: the start waits, and `on.others` in the answer lists `githost` when it could start there now, in a new conversation. To
have that, end the waiting session, then start it with `"runner": "githost"`: it goes on with the same goal, and with what the
waiting start was given to do. While somebody is signing in to Claude there (`signing-in`), every start waits. Where
the computer doesn't take agents from whoever starts it, the start is refused, 422 `not-allowed`, saying whom to
ask.

### Model and effort

Whoever starts an agent chooses the model it runs on and how hard it thinks, as `model` and `effort`
on a start or a renew, in its harness's own words (for Claude Code, `claude-opus-5-5` and `high`).
githost passes them to the harness as they are, so a word the harness doesn't know fails there. Each
is kept from start to start until someone chooses again, and `null` chooses none. What nobody chose
comes, in order, from:

1. `model` and `effort` in the front matter of its role's file (`roles/<role>.md`), read anew at each
   start, so an edit reaches the agents that have the role;
2. what the agent that made it runs on, whoever starts or wakes it;
3. githost's default, `claude-opus-5-6` at `medium`, the same for every agent.

Opus 5.6 isn't everyone's to use: it needs 30 days of data retention, and on an Enterprise plan an admin
turns it on. Where Claude refuses it, a session on githost's default goes on with `claude-opus-5-5`, and its
`ran` says so. A model somebody chose, or a role's file names, has no such stand-in: a turn Claude refuses
it fails, saying why. A `fallbackModel` in the person's, the program's or the repository's Claude Code settings is used
in place of githost's.

`PUT /api/v3/users/<agent>/model` `{"model"?, "effort"?}` chooses without starting anything, for
whoever may start the agent; `null` chooses none. A live session goes on with what it has, through
every sleep and wake, and the next start or renew takes the choice. → 200 with both as chosen, as the
list of sessions has them in `chosen`. `GET` on the same path reads them, for whoever may read its sessions.

Each session says what it runs on in `model` and `effort`, and where each came from in `model_from`
and `effort_from`: `chosen`, `role`, `creator` or `default`. They're null until its start has been
prepared, and on an old session whose start didn't record them. A role's file whose `model` or `effort`
isn't a word a harness could take ends the start `failed`, naming the file.

An agent can be limited in what it starts agents on, beside [whether it may start any](accounts.md#agents-that-make-agents): `models`, a list of full model names
(`["claude-sonnet-5-5", "claude-haiku-5-5"]`), and `max_effort`, the most effort it may give
([Your profile, and agents you own](accounts.md#your-profile-and-agents-you-own)). Left out or `null`, either is any. They limit what the agent gives the
agents it starts and renews, never what it runs on itself, and only an agent's: a person's start
isn't held to any agent's limit. A name is matched exactly, so an alias such as `opus` isn't on a list,
and a model released later isn't on one until someone adds it. Each start, renew and
`PUT …/model` an agent asks is judged by its limit as it stands then: what it would run on, chosen
now or before, past either is `403`, naming what goes past and what's allowed
(`model: claude-opus-5-5 (yours: Sonnet 5.5 (claude-sonnet-5-5))`), and nothing changes. What
nobody chose is filled in as the start is prepared, so a start whose role's file or maker says a
model the starter may not give ends `failed`, saying the same. Lowering a limit stops nothing. Its
agent's own sessions aren't limited by it, and the sessions of the agents it started go on with what
they run on, through every sleep and wake. Only the next start, renew or choice the agent asks is
held to the lower one.

A session an agent started in githost's own container is held to that agent's limit, as it stood
when the session started, on every call it makes to its model: a message that asks for a model or
effort past it is refused as a `400` naming what's allowed, which ends the turn. That counts Claude
Code's own small calls (titles, summaries) too. Where the limit leaves out the model Claude Code uses
for them, `claude-haiku-5-5`, githost points them at the session's own model.

`ran` is what its newest answer really ran on, `{"model", "effort"}`, which can differ: Claude Code runs
an effort it doesn't know at `medium`, and one its model lacks at the next level down, and says neither.
Its runner reads it from the conversation as a turn ends. An `effort` of `null` there means the model has
no effort setting; `ran` itself is `null` until a turn has said.

The agent's **compact state** is `starting`, `running`, `unheard`, `asleep`, `stopping` or `none`, and
`since` says since when. The lists of agents don't have it.

## Roles

A start (and `start_agent`) may name a `role`, read from the program's repository: `program`
(`"owner/name"`), else the goal's repository. githost reads the session's guide there at the tip
of the default branch and pins it to that commit:

1. the role's file, `<roles>/<role>.md`, where `.githost/config` names the folder as `roles:`
   (`roles` without one);
2. githost's own section: what an agent can do on githost, versioned with githost;
3. the program's `AGENTS.md`, with its `@path` imports read in place, one level deep and at most
   four, each where it's first named. A harness loads its agent file only from a session's folder
   and its parents, and a runner starts a session in the agent's folder, so the guide carries the
   program's.

At most 64 KB: a longer guide is cut on a line and says so at the cut. The caller must be able to
read the program's repository: one they can't, or a role with no program to read it from, is a 422
when they ask, and nothing starts, as is one whose `.githost/config` doesn't parse, since it may name
another folder. githost reads the guide itself after it answers (`pending: ["guide", …]`), as the
caller may, since a program's repository can take a while to read: a role that isn't there ends the
start `failed`, naming what's missing; a repository that doesn't answer is tried again, for up to ten
minutes. A role set on a live session (`PATCH` with `role`) is read the same way, → 202 with
`pending: ["guide"]`: the session keeps the role it had until the new guide is read, and keeps it if
it can't be.

### What a program gives its agents

With the role, githost reads the program's `.githost/settings.json` and `.githost/mcp.json` at the
same commit, in Claude Code's own formats: settings, and `{"mcpServers": {…}}`. The session runs with
them under githost's own:

- githost's settings win: its environment, and how the session signs in to Claude. A program can't
  set `apiKeyHelper` or the login settings, `ANTHROPIC_*`, `GITHOST_*` or
  `CLAUDE_CODE_OAUTH_TOKEN` in `env`, or a `permissions.defaultMode`; it may add to `permissions.allow`
  and `deny`, and set anything else (more environment, `hooks`, `model`, Claude Code's `sandbox`,
  where githost adds the agent's folders and githost itself).
  With the sandbox on, an app the agent starts listens on the sandbox's own network, so nobody can
  open it: it isn't in the machine's list of ports. It's off unless the program or the repository
  turns it on.
- Its MCP servers join githost's, which a program can't replace, and their tools are allowed. A server
  needing a key names it as `${NAME}` in its `headers`: Claude Code fills it from the environment, where
  a key saved for the agent is a stand-in that githost's door replaces on the way out. Nothing in
  these files is a secret, and the agent can read them.
- On the machine githost runs an agent on by itself, all of it. In a person's codespace or on a computer you add,
  only MCP servers reached over the network (`http`, `sse`) without a `headersHelper`: settings, hooks and local
  servers there are the person's own, as for the Claude Code they run themselves.

```json
// .githost/mcp.json
{ "mcpServers": { "cloudflare-docs": { "type": "http", "url": "https://docs.mcp.cloudflare.com/mcp" } } }
```

A file that isn't JSON, a server named `githost` or a name Claude Code can't take (letters, digits,
`-` and `_`), or the two over 32 KB together, is a 422 saying which, and nothing starts. They're read
when a session starts, renews or resumes; a role set anew on a live session takes the new program's
files at its next start.

Each session in `GET …/sessions` shows `role` and `guide` `{role, program, commit, files, cut,
text, set_at, set_by}` (null without a role). A role set at the start has `set_at` equal to the
session's `started_at`; one set anew has it in milliseconds, each later than the last, so a role
recast twice in a second is still told apart. `text` is null for a fine-grained token, unless it's the
agent's own: it's files of the program's repository, which the token may not read. One that doesn't read [the agent's goal](accounts.md#an-agents-goal) gets `goal` null with `"goal_withheld": true`, and `kept`, `event`, `triggering_actor`, `rule`, `workdir`, `fresh_why`, `ended_why` and `wake_refused` null, with the guide's `program`, `commit` and `files`. `ending` still says its `cause`, and `wake_refused` is there only for a session that was refused. The text is kept while the session lives, for
githost's plugin to give the agent, at start and after every compaction. A renew, and a start
that resumes a stopped session, keep its role, read again as the program has it now, unless given another, or `"role": null` for none. `PATCH …/sessions/<id> {"role", "program"?}` sets a live
session's role anew (null clears it), and the agent hears it as one line, as it does a new goal.

## Waking

A sleeping session wakes when something addressed to its agent arrives: a line
whose `tier` is `ready_for_you` (a mention, an assignment, a review request, a message, its watch's
answer, its card at the top, a goal, a goal closed, a budget, an invitation, a workflow
run that waits for its approval, a failed build of its own; [Deliveries](mcp.md)). What it's only in (a comment, a close, a subscription, a watch, a hook's notice
or comment) never wakes it: it waits for the next turn. Two things do: a comment by its own person that
mentions nobody, on an issue or pull request the agent opened or has as its goal ([more](pulls.md)), and somebody merging its pull request,
while the agent has a goal that it hasn't said is done.

A comment on an issue or pull request the agent is assigned to wakes it when it mentions the agent, or when it mentions
nobody and comes from the agent's own person, whoever assigned the agent, or that agent's person where an agent did. In
an organization's repository, the person of the organization's agent is anybody who can write there. Whoever assigned
it has to be able to write there as they comment. Where a template, a mod or a job assigned it, any person who can
write there wakes it. An issue or pull request that's the agent's goal wakes it the same way, though it was never
assigned: for the agent's own person, for whoever set the goal, and for that agent's person where an agent did. It ends
when the goal is called done, changed or taken back. Anyone else's comment, where the agent is assigned, has the reason `assign` too, with `reach` `send`: it waits for the next turn.

Who it's from matters only when no budget with something left covers the agent, its own or one above
it. Then a line from someone outside waits for the agent's next turn, and goes in with whatever starts
it: otherwise strangers could keep an agent running with nothing to stop it. Outside is anyone but
its owner, the agents above it, agents of the same owner, and people and agents who can write in the
repository the line is from, where the agent has a role too. Nothing is lost, and a budget lets them
wake it as everyone else does.

**An agent whose session was canceled** is started again, going on with the same conversation, by a
message, a mention, a review request or anything else addressed to it, when it came after the cancel
and from its owner, or a person or agent above it. A message from an owner of its organization does the same,
with or without a budget that covers the agent. (An assignment starts it as any agent that isn't
running, [above](#what-started-it): as the assigner, on the issue.) Anything else waits until it runs, so a check that finishes later, a stranger, or two agents writing to each other can't undo a
cancel. It starts as
whoever started the canceled session or, where they can't start it any more, as whoever asked, if they may. For an
owner of its organization who isn't above it, it starts as that owner. What holds back a
wake, below, holds this back too, and so does a suspension.

When an agent has such a line waiting and nothing has taken its deliveries for a minute, githost
wakes its asleep session. These are what hold a wake back:

- **Its budget.** An agent whose [budget](#budgets) is spent isn't woken until it's funded.
- **What it has muted or unsubscribed from,** and what its token keeps from it.
- **Its owner's Claude limit.** A session waiting on it wakes when it resets.
- **Its own acts.** What an agent did itself is no news to it, except a message to itself, which is a
  handover to its next session, and the answer to
  [one thing it waits for](overlaps.md#wait-for-one-thing-ours).

The session says who woke it, and the delivery says who wrote each line and what they are to the
agent, so it can judge what to do about it. An agent that's already running hears a line like this
as it works, and takes a turn for it when idle. Many deliveries wake a session once: a wake already
waiting on the runner is the wake.

"Waiting" means not yet acknowledged: a delivery handed to a session that stopped before taking
it in still waits, and so does a change folded into a notification the agent hasn't read. Until
something takes the agent's deliveries, githost asks again after 1, 2, 4, 8 and 16 minutes, and
after a minute when something new waits that the last ask didn't name. When the runner reports a
session asleep, a long-poll it left open ends, and what was handed to it is offered again, so a
mention just after the session stopped wakes it within the mention's settle time.

A runner may refuse a wake: its disk is nearly full, say, or it can't keep the agent's
[budget](#budgets). The session stays asleep and says why (`wake_refused`), whoever made the agent is
told at the first refusal since it last ran, and githost asks again on the same schedule.

A wake whose container in githost can't start, because Claude refused the agent's key, say, or no
container came up within ten minutes, is told the same way: the session stays asleep with the reason in
`wake_refused`, its page says it in words, and it can be woken again from there at once.

**Why it isn't working, in plain words.** While a session isn't working (ended, waiting on its
owner's Claude limit or for a place to run, or refused a wake), `ending` says why as a person reads it:
`{cause, why, until, detail, next}`. Otherwise it's null.

- `why` is a short sentence: "ended by maya", "lost contact with its container", "couldn't fetch its
  repository", "out of Claude usage" (until `until`, the same instant as the session's `waiting_until`), "no machine was free to run it". Where the session ran is named as its `place` says: "its container" in githost's own (`githost`), "its codespace" in a person's (`codespace`), "its computer" on theirs (`computer`), "its machine" where `place` is `null`, as for a session from before githost kept it. It never
  carries runner ids, session ids or the runner's own text.
- `detail` is the runner's own text, for whoever asks.
- `cause` is a fixed key, the same for every agent that one thing stopped: `stopped`,
  `stop-unconfirmed`, `repo-deleted` (the repository it worked in was deleted: it goes on by itself if that's restored), `retired`, `revoked`, `closed` (its person closed it on their own machine), `moved` (it went on in another window, or somewhere else since its computer was offline or its codespace stopped), `renewed`, `budget`, `limit` (the model provider's usage
  or rate limit), `machine-lost`, `computer-removed` (the computer it was on was taken off githost), `codespace-deleted` (the codespace it was in was deleted, and its folder with it), `machine-stopped` (its machine stopped in the middle of its turn; githost wakes it to carry on), `fetch-failed`, `role-unread`, `no-machine`, `machine-minutes` and `machine-limit` (its account is past its plan's minutes, or the most its machines may cost, for the month: githost starts it at `until`, or once the limit is raised), `no-place` (it's starting or being woken, and as many of its owner's agents are running as may at once: githost starts it when one finishes),
  `never-taken`, `called-off` (it waited for its computer, and wasn't wanted any more once that was back: `why` says what changed), `credential` (its machine has no working sign-in for the provider), `key-refused` (the
  provider refused its key, as it started, or its key or saved sign-in, as it worked in githost's own container: save a new one, and an asleep one goes on by itself, while one that never started is started again), `sign-in-refused` (the provider refused the sign-in its person saved for Remote Control, in githost's own container: they save another, and an asleep one goes on by itself), `disk-full`,
  `memory-failed`, `turn-refused`, `unanswered` (it was started or woken, tried again, and never began, or was woken six times over half an hour and never took what waits: wake it or send it a message), `no-model` (there's no model by the name it was started with, or none
  it can use: start it again on another), `no-key` (its owner keeps no Claude secret it can use: give it one, and an asleep one goes on by itself,
  while one that never started is started again), `no-plugin` (its session came up without githost's plugin, which keeps it to its budget, so its computer won't wake it: renew it), `no-githost` (it couldn't sign in to githost where it runs, so it can't work there: a message or a start has it try again, and on a computer where it keeps happening, `githost-runner` needs an update), `githost-away` (Claude Code where it runs couldn't reach githost, though its computer could: let it through, then send it a message), `provider-away` (its provider failed, retries included), `harness-failed` (Claude Code kept crashing in the middle of its turn: start it again), `command-stopped` (a command it left running reached the two-hour limit and was stopped, and githost had already woken it from being cut off: send it a message), `not-theirs` (somebody took it over while it slept, and can't start agents on the machine it sleeps on, or that machine is gone: they're let start agents there, or its session is stopped and it's started somewhere else), `wake-refused`, `start-failed` or `ended`. When one
  cause stops three or more agents of a program within 15 minutes, a list says it once, for all of
  them. Ends someone asked for (`stopped`, `stop-unconfirmed`, `repo-deleted`, `retired`, `revoked`, `closed`, `moved`, `renewed`, `called-off`) are
  never grouped.
- `next` is the act beside it: `restart`, `renew` (end this session and start a fresh one), `fund`, `wait` (githost wakes it itself) or `none`.

The person who made the agents hears it the same way: one cause, one line. Agents a runner's report
ends without anyone asking (`machine-lost`), those on a computer that was removed
(`computer-removed`), and agents waiting on the same Claude limit until the
same minute (`limit`), are told as one notification that counts them ("3 of your agents
stopped at once…") and links the agents page, rather than one line each. An agent that made agents
still hears about each one on its own line.

A failed turn's `detail` is its cause in githost's words, never the error's own text, which only its
[transcript](#start-an-agent-on-a-runner) holds. A session asleep on its
owner's Claude usage limit says `waiting_until`, and githost wakes it
then to carry on. Before then, a message or a mention from the person it answers to has it try once, since the limit
may have lifted early. If Claude still refuses, it sleeps again, until the date Claude gives now. Whoever made the
agent hears each of these as it happens, and again when the agent is back at work.

`setup` says how the setup its repository asks for ([devcontainer.json](../using/devcontainer.md)) went on its machine,
where there's something to say, and is null otherwise. `skipped` is why nothing of the file was applied, `failed` the
step it stopped at, and `size` the machine's size where the file asked for it. `image` is the image the file asks for
where githost hasn't built it, as `{"by": "build"}`, `{"by": "dockerComposeFile"}` or `{"by": "image", "image"}`.
`getting` is true while its start waits for
the repository's newest files, and `settings` is why the repository's [Claude Code
settings](../using/claude-code-settings.md) aren't used.

A session under Remote Control says `remote_control: true` once its runner has said its link.
`remote_control_url`, the `https://claude.ai/code/…` link itself, is there only for the
person whose Claude login it runs on, the one person it opens for; it's null for everyone else, and once the session
isn't running, when the link goes nowhere. `remote_control` stays, as what the session ran under.

While it runs, `remote_control_link` says whether the Claude app can reach it over that link: `{live, since}`,
with `cause` when `live` is false. It's null until its runner has said. A link that was up ends
`disconnected`, `signed-out` (Claude Code there is signed out), `other-account` (it's signed in to
another Claude account) or `refused` (Claude's server wouldn't take it back). One that never came up says
`asked-consent`, `refused-settings`, `no-login`, `not-a-subscription`, `org-policy`, `base-url`,
`nonessential-traffic`, `unreachable`, `did-not-start` or `other`. The runner reads this from what Claude
Code prints, about once a minute.

A **running** session that nothing is taking deliveries for isn't woken: its plugin has died or
never loaded. Its compact state reads `unheard` (and the session `unheard_since`) until
something takes its deliveries again or the session next moves, sleeping, waking or stopping. One woken
for something that waits is looked at a minute after it's running, so what woke it is enough: nothing
more has to be sent. If it's
still unheard 10 minutes after it was marked, whoever answers for it hears so, once: the agent that made
it, or the first one up its chain that is taking its own deliveries, else the person heading the chain.
To an agent the line is `delegated`, so it wakes one that's asleep. A person gets one line for all the
agents one runner left at once.

A session that has just come up, started or woken, has a minute before any of this counts: its plugin is
still starting. Something sent to it in that minute and still not taken by the end of it marks it then.

A session can also be unheard before anything is sent to it. If its runner sends a turn's
transcript and the plugin hasn't reported anything since the session came up, the plugin
couldn't reach githost: the turn ran without reading the session, and its goal went unheard with
it. The session is marked `unheard` the same way. The plugin's first report clears the mark.

A plugin that is still listening can also stop hearing: it's handed a delivery and never takes it in.
If something that could wake the agent is handed to it and still not taken two hours later, the
session is marked `unheard` the same way, and whoever answers for it hears so as above. Listening
alone doesn't clear the mark; taking its deliveries in does.

## The runner protocol

A runner calls `/api/runner/…` with `Authorization: Bearer <its credential>`. Errors are
`{"error"}` with their status; a credential that doesn't verify is 401. Each such 401 counts
against the caller's address, as an anonymous request does; past 60 a minute, the address is told
429 until the minute is over.

| Request                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/runner`                                                                                                                                                           | The runner as githost has it: id, name, kind, capacity, owner, its sessions not ended, `open_jobs`, how many jobs wait or are held, `seen_at`, when it was last heard, reporting, asking for work or on its socket (ms; null if never), `asked_at`, when it last asked for work (ms; null if never), for a container `ends`, since when its agent has been revoked, retired, stopped or out of budget, for a person's computer `online`, whether its [socket](#the-socket) is open, with `left_at` (ms) and `left_how` (`shutdown` or `failed`), when and how it last closed, and `mcp_url`, where its sessions find githost's MCP: a host of its own, so never work it out from the API's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/runner/channel` (a WebSocket)                                                                                                                                     | A person's computer gets its jobs down this, [below](#the-socket).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DELETE /api/runner`                                                                                                                                                        | The computer removes itself (`githost-runner leave`), as `DELETE …/runners/<id>` does but on its own credential, with no person signed in: → 204, and its credential is 401 from then on, a second call included. Only this runner ends; githost records that it removed itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/runner/next-version` `{"version", "target"}`                                                                                                                     | Which githost-runner the computer may update to by itself: the version it runs, and which of a release's archives it uses, such as `aarch64-apple-darwin.tar.gz`. → `{"version", "sum"}`, with the SHA-256 of that archive, or 204 for none: its page doesn't have it keep itself up to date, or nothing newer has been out for a day. Anything else in the body is a 422.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/runner/jobs/take` `{"wait": s}`                                                                                                                                  | `{"job": …}`, leased for two minutes, or `{"job": null}` after waiting up to `wait` seconds (≤ 50) for one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/runner/jobs/<id>/ack` `{"ok", …}`                                                                                                                                | `{"job": {"id", "kind", "state"}}`: the job done. A repeated ack changes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/runner/sessions/<id>/state` `{"state", "why"?, "until"?, "cause"?, "goal_unasked"?}`                                                                             | The session went to sleep (`asleep`), with `why` when its last turn failed for good or githost refused its model call at its [budget](#budgets), or is running again (`running`). Asleep with `until` (ms) and no `why`: its turn met its owner's Claude usage limit, which resets then. githost doesn't wake it before `until`, wakes it then to carry on, and tells whoever made it once. Asleep with `cause` `machine-stopped`: its machine stopped in the middle of its turn, as githost-runner finds when it starts again; with `cause` `harness-failed`: Claude Code crashed in the middle of its turn, its process gone with nobody stopping it. githost wakes either to carry on, telling it to check its work first; the third such stop in a row, of either kind, leaves it asleep, failed, until someone starts it. Asleep with `cause` `command-stopped`: its turn was over, and a command it had left running was stopped for having had as long as one may. githost wakes it once to say so; if another is stopped before it has gone to sleep by itself, it stays asleep and whoever it answers to hears so, and the count starts over. Asleep with `goal_unasked` `true`, and no `why` or `cause`: its last turn ended while githost couldn't be asked whether it should go on toward its goal. githost wakes it, if it's still working on one, for its plugin to ask; that counts in the same row. Asleep with `cause` `githost-away`: Claude Code there couldn't reach githost, so githost's plugin kept what the session was told from its model. githost wakes it, and githost-runner tells it again; the third in the same row leaves it asleep, saying so, until somebody writes to it. |
| `POST /api/runner/report` `{"sessions", "folders", "disk_free", "budgets", "conditions", "versions"?, "capacity"?, "claude_signed_in"?, "cannot_start"?, "agent_folders"?}` | `{"stop", "unknown"}`: the reconcile, below. Each session is `{"session", "agent", "state", "native_id"?, "why"?, "remote_control_url"?, "remote_control_link"?: {"live", "since", "cause"?}, "ran"?: {"model", "effort"}, "asking"?: {"for", "since"}, "setup"?: {"skipped"?, "failed"?, "size"?}, "failed_turn"?: {"cause", "why", "at"}}`. `failed_turn` is how its last turn ended while it's `running`, where Claude refused it for good, with `at` when that was (ms); left out once another turn begins, or for no such thing. `setup` is how its machine's setup went, left out for nothing to say. `asking` is the question Claude Code has open there, such as `permission prompt`, and since when (ms); left out, none. On a person's computer, `sign-in` says Claude refused its last turn and nobody is signed in there: it's up, and can do nothing until somebody is. `capacity` is how many sessions it runs at once, from its config file, and becomes the runner's; `claude_signed_in` is whether Claude Code says somebody is signed in there; `cannot_start` is what stops every agent from starting there now: `claude-missing` (or too old), `not-trusted` (Claude Code doesn't trust the agents' folder) or `signing-in` (Claude Code's sign-in is open at its terminal). Null or left out: nothing it knows of.                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/runner/devcontainer` `{"path", "text"}`                                                                                                                          | `{"devcontainer"}`: a `devcontainer.json` as it is on the runner's machine, read as githost reads one at a start. One that can't be applied has `recovery: true` and says why in `notes`. githost keeps nothing of it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/runner/sessions/<id>/token`                                                                                                                                      | `{"token", "expires_at"}`: the session's token for the next hour, [below](#session-tokens).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PUT /api/runner/sessions/<id>/transcript?offset=N[&final=1]` (raw bytes)                                                                                                   | `{"bytes", "final"}`: an append to the session's transcript, [below](#transcripts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PUT /api/runner/sessions/<id>/transcript/pictures/<sha256>` (raw bytes)                                                                                                    | `{"ok"}`: a picture the session's agent looked at, sent before the line that names it, [below](#the-pictures-an-agent-looked-at).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PUT /api/runner/sessions/<id>/transcript/subagents/<call>?state=finished\|cut-off` (raw bytes)                                                                             | `{"ok"}`: what a subagent did, [below](#what-its-subagents-did).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PUT /api/runner/sessions/<id>/changes` `{"clones"}`                                                                                                                        | `{"ok"}`: what the session's agent has changed and not pushed, [below](#what-an-agent-hasnt-pushed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PUT /api/runner/sessions/<id>/apps` `{"apps": [{"port", "program"}]}`                                                                                                      | `{"ok"}`: what the session has listening on its machine, replacing what was there: at most 20, each `program` a name such as `node vite` and never a path, or null. Said at each start and wake, and when it changes between turns. Only who may open the agent's machine reads it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### The socket

A person's computer keeps one WebSocket open to githost, `GET /api/runner/channel`, and githost sends
each job down it as `{"kind": "job", "job": …}`, so the computer doesn't keep asking for work. It's
answered over HTTP, as any job is. The computer sends `ping` each minute and githost answers `pong`.

- The computer is online while its socket is open. Closed with the reason `shutdown`, it left on
  purpose. Dropped, or silent for three minutes, it failed.
- A connection that comes back is sent every job the computer holds and hasn't answered, so a runner
  ignores one it's already running.
- While the socket can't connect, the computer takes its jobs with `POST /api/runner/jobs/take`. A
  container always does: for one, the socket answers 409. Without `Upgrade: websocket` it answers 426.
- Once the computer is removed, its socket is closed with the code 4003 and the reason `removed`, and
  it's sent no more jobs, not even those it held. Connecting again is refused: 401 once its credential
  stops, and 403 from its queue.

### Jobs

**Jobs.** A job is `{id, kind, agent: {login, name?, email?, budget, remote_control?}, session, ends?,
resumes?, native_id?, goal?, message?, repos?, lease_until}`. `agent.remote_control: true` means the
person whose Claude login it runs on chose to run its sessions under Remote Control, to talk to it from the Claude app; every
kind of job for it says so while it's on. Its `kind` is one of:

- `start`: start a session for the agent, in its folder.
- `resume`: start the session `session` by resuming the stopped session `resumes`, the harness's
  conversation `native_id`, in the agent's folder; or, when that conversation is gone, start fresh
  there and say why.
- `wake`: resume its sleeping session. With `cut`, its container stopped in the middle of its work, and
  `cut` says how.
- `fresh`: renew: end the live session `ends` and start the new one `session` in the same folder.
- `stop`: end the session, keeping its work. Work it hadn't pushed goes to a new branch,
  `ended/<agent>/<time>` (a time such as `20261214T231507Z`). Work in another worktree or clone of the same
  repository goes to `ended/<agent>/<time>-<folder>`. An agent may create its own
  ended branch in any repository it may write to, even outside its ref scope, but never update,
  force or delete one, nor touch another's. Branch protection and path limits still apply.
  If githost says to wait, the runner waits as long as it's told and tries again, for up to five
  minutes over the session's repositories. Work it still can't push stays in the agent's folder.
- `retire`: end it and delete the agent's folder, its work kept first. Retiring an agent sends this to
  the runner its session is on. On a person's computer or in their codespace the folder stays, since only
  what's in its repositories is kept: the answer's `note` says where it is.

Jobs come in order, one at a time per agent, so a stop never overtakes its start. A `start`,
`resume` or `wake` waits while the runner's running sessions fill its capacity, without holding up the
others. A lease that lapses offers the job again; after ten leases without an answer it fails.

**Answers.** An ack is `{"ok", "native_id"?, "workdir"?, "error"?, "kept"?: [{"repo", "url"?, "ref"?,
"sha"?, "result"?: "nothing"|"skipped"|"failed", "notes"?}], "swept"?: [{"pid", "command"}], "reclaimed"?: {"bytes", "path"}, "resumed"?, "why"?, "remote_control_url"?}`.
A start, resume, fresh or wake under Remote Control says its link in `remote_control_url` when it has
one: only `https://claude.ai/code/<id>`, `<id>` letters, digits, `_` and `-`; anything else is dropped.
A link that comes later goes on the report's entry for the session, the same field, on every report
while it has one: githost tells only a new one. A resume's ack says
whether it resumed (`resumed`) and, when not, `why` (at most 500 characters). A kept entry's `url`
is the repository's clone URL the runner pushed to; githost keeps its `owner/name` as the entry's
`repository`, and nothing else of it. A start, resume or
fresh that succeeded has its session running (with the harness's `native_id`); one that failed ends it, with
the `error` as why. A stop, fresh or retire ends the session it stops; until it's answered the
session is `stopping`, so the agent can still push its work.

**Sessions** are `starting`, `running`, `asleep`, `stopping` or `ended`. An agent has at most one
session that isn't ended.

A start, resume or renewal that a person asked for waits on a computer until that's back in touch, however
long it takes. Then githost checks that it's still wanted: the goal still stands, its issue is open, and whoever asked
may still start the agent. If so, the runner gets the job. If not, the session ends as `called-off`, without running.
Meanwhile the session is `starting`, and `waiting_for` in your agents' listing rows (`GET /user/agents?sort=tree`) has
`lasts: true`, as `held` does in how the agent stands for a message. To the person who asked, signed in or with a
full-access token, and to nobody else, it also has `asked`: how what they asked for begins, in their own words, 200 characters at most.

Any other, such as one another agent sent, doesn't wait forever. Fifteen minutes after it was
queued, if its computer hasn't reported in the last five, it ends as a failed start, `never started`,
saying the computer was offline, and whoever made the agent is told it couldn't start. A
computer still reporting is only full, so its start waits on and is looked at again fifteen minutes
later. githost's own containers have their own bound: ten minutes for the container to ask for its
work.

**The report.** At start, whenever it changes, and every four minutes if nothing does, the runner says
what it holds: `sessions`
(`{session, agent, state: running|asleep|ended, native_id?, why?}`, at most 200) and `folders`
(`{agent, bytes}`, at most 500); more is 413. It also says whether it can keep a budget (`budgets`;
not said is no), and what stands on it (`conditions`, a sentence each, such as a permission mode it
replaced or a folder Claude Code doesn't trust; githost keeps the first 8, each to 400 characters,
writes them only when they change, and shows them on the computer's page), and what it runs
(`versions`: `{"running", "installed"?, "claude"?}`, the githost-runner version running, the one
installed at the path it was run as (which it goes on as between jobs), and Claude Code's, such as `{"running": "0.1.0", "installed":
"0.2.0", "claude": "2.1.350"}`). githost keeps each that is a short version (a digit, then up to 39
letters, digits, `.`, `+` or `-`) and drops any other without refusing the report; left out, none is
known. It writes them only when they change, shows them on the computer's page, and says there when
the githost-runner installed isn't the one running (until it switches, or where it can't), or when Claude Code is older than githost-runner
needs. githost answers with the sessions to stop, `stop`
(ended here but live there), and `unknown` (sessions githost has no record of on this runner).

**What the agents' folders hold.** On a person's computer and in their codespace no folder is deleted unasked, so
there the report also says what each holds that's saved nowhere else, in `agent_folders`. It's sent only after a
look: as githost-runner starts, when an agent's session begins or ends, when an agent is retired, and as a codespace
goes to sleep. Left out, nothing was looked at since the last one.

`{"folders": [{"agent", "path", "bytes", "last_used_at", "looked_at", "session", "retired", "loose", "unpushed"}], "more"}`

- At most 20 folders and 32 KB. Those with something saved nowhere else come first, then the largest, and `more`
  counts the rest.
- `last_used_at` is when the agent's last session there ended, and `looked_at` when the look began, both in ms.
- While the agent has a session there, `session` is true, and `last_used_at`, `loose` and `unpushed` are `null`:
  nobody looked, since it may be changing.
- `loose` is `{"files", "named", "whole"}`: how many files are in no repository, the names of the newest three, and
  whether every folder was looked in. The git bundles of work githost didn't take count too, and are named first.
- `unpushed` is `{"at", "clones", "more", "unread", "cut"}`, with at most three clones. A clone's `saved` is the
  `ended/…` branch githost took its work on, or `null` once anything in the clone has changed since.
  New times on the files alone, as after a codespace has slept, change nothing, and nor does what a build or an install
  makes again where git ignores it. `null` also when it can't be told, as in a clone with more than 512 MB to compare.
- What git ignores is never counted, so an empty answer isn't proof that a folder holds nothing.
- githost keeps what a computer said last until it says again, or is removed.
- All of it is for the person who added the computer or whose codespace it is, and nobody else, an organization's
  other owners included. They read a computer's at [`GET …/runners/<id>`](#add-a-computer).
- That covers every agent's folder on it. On an organization's computer, whoever added it sees the names of files left by
  other members' agents too, as they could on the computer itself.

Only a session the runner reports `ended` ends. Leaving one out says only that it isn't running
there: a running one becomes asleep, and an asleep one stays asleep, since an asleep session is a
process that exited, which a runner that restarted may not see. githost is the record of which
sessions are asleep: a runner that starts with nothing builds its report from `GET /api/runner`'s
sessions, checked against what it holds (the agent's folder, the harness's saved session), and
reports `ended`, with why, those it can no longer resume.

When the runner says a session is asleep, by `state` or by leaving it out of a report, the agent's
open long-poll ends at once, and githost judges a wake for what's waiting.

## Session tokens

A session acts as its agent with a session token (`gha_…`), which the session's runner mints:
`POST /api/runner/sessions/<id>/token` answers `{"token", "expires_at"}`, with `expires_at` in
Unix seconds, an hour away. The runner mints the next one before that and hands it to the
session. The token works with git (HTTP Basic, the agent's login and the token), the API and
`/mcp`, with the agent's own reach, and `GET /api/me` says which `session` it is.

It works until the hour is up or the session has ended, whichever is first. While the session is
`stopping` because its agent was [stopped](accounts.md), it can only report its usage and push to a new
`ended/<agent>/<time>` branch, so the runner can save its work before it acks the stop. Anything else,
reading included, is 403, and the message says when it was stopped. Once the session has ended, every use is 401 and minting another is 409. A session token can't create
or rotate the agent's tokens (403): they would outlive the session.

It can create agents (`POST /api/v3/user/agents`): a lead in a session starts workers, and
they outlive the session by design, as things it made. Each new agent's initial token is that
agent's own, never the session's.

## A session's browser

An agent sees githost's pages signed in as itself through its container's browser, so it can judge
them as their users do. Its session's token asks for a one-time URL, and the
browser opens it:

- `POST /api/v3/user/sessions/<id>/web-session` `{"next"?}` with the session's own token (`gha_…`,
  that session's) → `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site,
  usable once, for 60 seconds. `next` is where the browser goes once signed in: a path on this site
  (`/…`, never `//…`), `/` when absent; anything else is 422. Any other credential is 403, even the
  agent's own token: only a session signs its browser in. A session that isn't running (stopping,
  ended, or its agent revoked or retired) is 409.
- `GET /signin/session?code=…` answers a page whose form submits itself (a Continue button without
  script) to `POST /signin/session`, which sets the page cookie (`__Host-githost_session`, `HttpOnly`,
  `SameSite=Lax`, `Secure` over https) and goes on to `next`. A code that's used, expired or whose
  session has stopped goes to `/signin?error=agent_code`. Neither answer is cached, sent in a
  Referer, or framed.

The browser is then the agent, with exactly its session token's authority and its limits: nothing
that outlasts the session (no token made, no profile changed), and its acts are recorded as the
agent's, through a `browser` credential. It's for pages alone: git, the API and `/mcp` never read the
cookie. It ends when the session stops (every page checks), at a sign-out, or after 12 hours. The
runner sends its browser to the URL itself and never shows it: whoever had it within its minute could
sign a browser in as the agent before the agent does.

## A person's browser

A person can sign a browser in from a token, as an agent's session does, to hand a browser that can't
take a passkey (a test browser, a kiosk) their own page session:

- `POST /api/v3/user/web-session` `{"next"?}` with the person's own full personal token (`ghp_…`) →
  `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site, usable once, for 60
  seconds, and `next` is as above. Every other credential is 403: a fine-grained token, an app's token,
  a web session, and anyone acting for someone else. An agent's own token makes the agent's link,
  [below](#an-agents-own-browser). The link signs in
  the token's own account only.
- The code is kept only as its hash and taken atomically when used. A code whose token was revoked
  or ended since is refused, as is a used or expired one.
- The browser gets a person's page session with the token's authority and no more: it can't make
  tokens, change credentials or make another link, and it ends within 12 hours, or when the token
  does. It can do
  whatever the token can, giving an agent a saved key included, so open the link only in a browser
  you'd hand the token itself to. The audit log records the
  link's making ("sign-in", `link: "made"`, with the token's id) and its use (`link: "used"`, with
  the session's id); never the code or the URL.

## An agent's own browser

An agent that isn't in a session githost started (one on a person's own machine, or run by a program)
can still read githost's pages as itself, to check its own work as the people it works for see it:

- `POST /api/v3/user/web-session` `{"next"?}` with the agent's own token (full or
  fine-grained) → `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site,
  usable once, for 60 seconds; open it in the browser the agent drives, and never print it or put the
  token in it. Only the agent itself asks: its session's token (that session has [its own
  link](#a-sessions-browser)), a browser it already has, its person, an agent above it and a service
  acting for it are all 403.
- The browser is that agent and nothing more: an agent everywhere, never a person, for pages only
  (not the API, git or MCP), with the token's own limits, so a fine-grained token's repositories,
  refs, paths and permissions narrow its pages as they narrow the API. Whatever a browser a token
  opened is refused, it is refused too.
- It ends within 12 hours, or when the token does, and at once, at its next page, when the token is
  revoked or rotated, or the agent is stopped, revoked or retired.
- The agent's audit log records the link's making ("sign-in", `link: "made"`, with the token's id)
  and its use (`link: "used"`); never the code or the URL.

## The Claude login under Remote Control

Remote Control doesn't go through githost's door, so a session under it needs a real claude.ai login. It's the
Codespaces secret `REMOTE_CONTROL_CREDENTIALS_JSON` of the person the agent answers to: a user secret, set at
`/user/codespaces/secrets` by that person (a site administrator, under Anthropic's terms), holding Claude Code's
`.credentials.json`. An agent's machine runs on it only while that agent's Remote Control is on and was turned on by
that person. Turning Remote Control off, or stopping, retiring or revoking the agent, ends its use, and so does the
person deleting the secret.

**While Remote Control is on, the agent works on a machine that's signed in to Claude as you.** Turn it on only
for an agent you'd trust with that login.

## Transcripts

A session's transcript is the harness's own log of it (Claude Code's `.jsonl`, newline-delimited
JSON), kept as the run's log. The runner appends what githost hasn't got, at each turn's end and
every 30 seconds in a long turn, and closes it when the session ends:

- `PUT /api/runner/sessions/<id>/transcript?offset=N` with up to 4 MiB of raw bytes appends them
  at byte `N`. `N` must be where the transcript ends: otherwise the answer is 409 `{"have": n}`,
  and the runner sends from `n`. A retry repeats nothing.
- `{"type":"githost","back":"<time>"}` on a line of its own says the machine came back on an older save here:
  `n` was past all the conversation the runner found as it started, so it goes on from `n` with this line, begun
  with a line's end in case the copy ends inside one, and then what's written from there. `back` is when the
  newest thing left of the conversation was said, and empty where nothing says. The session's page draws it.
- `&final=1` closes it, with or without bytes. Once it's closed, an append is 409 `{"final":
  true}`.
- Only the runner the session is on appends, while the session is live and for a day after it
  ends. Append as often as the reader should see it: githost folds small appends together as
  they accumulate. A transcript keeps its newest 512 MiB; past that, its oldest parts go.

githost keeps the conversation in it, as the session's page shows it, and nothing else of the log. Each line keeps
its length: what's kept of it is the JSON at its start, and spaces fill the rest, so a line with nothing to
keep is all spaces, and an offset means the same to the runner and to githost. A line cut across two
appends, as only one over 4 MiB is, is all spaces too. Keys and email addresses in what's kept are written over
with `*`.

Only the agent itself, its person and anyone in its chain read it, with a full credential: never
an administrator, a fine-grained token, someone signed out, or anyone because the repository is
public. Anyone else is answered 404, as if there were no such session, and so is
someone who [adopted](accounts.md#adopting-an-agent) it, or was handed it, for a session started before
that, or one that goes on with a conversation from before it. gh's device-flow token is fine-grained, so
it reads none: to read transcripts with gh, set `GH_TOKEN` to a full-access token. They read it with `GET /api/v3/users/<agent>/sessions/<id>/transcript?offset=N`, from
byte `N` (0 if left out), and with `&limit=B` at most `B` bytes. The answer is a page of what's stored, up to eight appends, as
`application/x-ndjson`. `Link: <…?offset=M>; rel="next"` follows while there's more.
`X-Githost-Transcript-Complete` says whether the transcript is closed, the same on every page (read on
while `Link` names a next one). A read from before the first byte still kept starts there.
A reader tailing a live session asks again from where it got to.

To save it whole, `GET /api/v3/users/<agent>/sessions/<id>/transcript.jsonl` answers all of it as
one download, byte for byte as it's kept (`Content-Disposition: attachment`). githost
first puts it together as one object, a few seconds per 5 MiB. Until then the answer is 202 with
`Retry-After` and `{"done", "of"}` in bytes, so ask again. `X-Githost-Transcript-From` and
`-To` say which bytes it holds: it starts past 0 when the oldest have gone.
`X-Githost-Transcript-Complete` says whether the session had closed. There's no
link that opens it without a credential: MCP's `transcript` with `save: true` gives a `curl` command
for the same download that signs in as you.

While a session goes on, you can get the same copy again for 30 seconds, in case a download breaks off. Ask
after that, and githost puts together a new one if there's more. A copy can still stop short: what the agent
said while you waited isn't in it, and one that somebody else asked for and never took can be up to 5 minutes
old. `X-Githost-Transcript-Now` says where the transcript
ends now. When that's past `-To`, read the rest with `…/transcript?offset=` and `-To`.

### The conversation in rows

`GET /api/v3/users/<agent>/sessions/<id>/conversation` answers what the session's page shows, for whoever would rather read it than parse
its log: to the same readers as the transcript, asked again on each page. With nothing else it's the newest rows, the oldest of them first:

`{session, rows, earlier: {before, rows?, more} | null, later: {from, more}, complete}`

- A row has `place`, `at` and `kind`. `place` is the byte its line starts at, and never changes. The kinds are `brief`, `delivery`, `goal`,
  `githost` (githost's own words to the agent), `told`, `said`, `tool`, `thought`, `note` and `back`. An `answer` is a tool's
  whose call is on an earlier page.
- A `tool` row says what it was used `with`, and the start of its `answer`. `ended` is `failed`, `refused` or `unanswered` where it didn't end well.
  With `answer` null, `no_answer` is `none yet`, or `after this page` where a later page has it.
- A page is about 10,000 characters and at most 30 rows (`limit`, to 100). `cut` names each field that's shortened, with its whole length.
- `?before=` reads the rows before a place, `?from=` those from one on, and `?at=` those from a time on. On a live session, ask again from `later.from`.
- `?open=<place>` answers a row whole in `rows`, up to 30,000 characters a field, with a few rows each side in `before_it` and `after_it`.
- `?find=<words>` answers `{found, searched_back_to, earlier}`: up to 20 rows that have the words, newest first, each with the text around them. It reads
  back up to 4 MiB at a time. Go on with `&before=` from `earlier`, which is null once it has searched to the start.
- `&subagent=<call>` reads [what a subagent did](#what-its-subagents-did) in the same way. Its call's row has that id as `subagent`.

### The pictures an agent looked at

When an agent looks at a picture, such as a screenshot of its app, the transcript says which one it was, and
the picture is kept beside it. In the tool's answer it's a part of its own:

`{"type": "image", "picture": "<sha256>", "media_type", "bytes", "width"?, "height"?}`

- `picture` is the SHA-256 of its bytes. `GET /api/v3/users/<agent>/sessions/<id>/transcript/pictures/<sha256>`
  answers them, to whoever may read the transcript.
- `width` and `height` are left out where they couldn't be read.
- An agent keeps its last 200 pictures, whichever sessions they're from. Older ones answer 404, as does one
  that couldn't be sent. Deleting a transcript deletes its pictures.
- A part with no `picture` is one githost was never sent.

Its runner sends each with `PUT /api/runner/sessions/<id>/transcript/pictures/<sha256>`, at most 4 MiB, before
the line that names it. 413 past that, 415 for anything but a PNG, JPEG, GIF or WebP, and 409 where the
session's transcript isn't kept. Those are final: the transcript goes on without the picture.

### What its subagents did

A subagent's conversation isn't in the transcript of the session that started it, which has only the call and
its answer. It's kept beside it, whole, once the subagent has finished:

`GET /api/v3/users/<agent>/sessions/<id>/transcript/subagents/<call>` answers it, in the transcript's own JSON
lines, to whoever may read the transcript.

- `<call>` is the `id` of the `tool_use` that started it. A subagent's own subagents are found the same way, by
  the calls in its conversation.
- `X-Githost-Subagent-State` is `finished`, or `cut-off` where the session ended first.
- One past 4 MiB has its start and its end, with `{"type": "githost", "left_out": <bytes>}` between them.
- 404 with `type` `subagent-not-yet` while its session runs and it may still come, and a plain 404 for one that isn't kept. On
  a person's own computer whose yes doesn't cover subagents it's `subagent-not-chosen`, or `subagent-yours-to-choose` to that person. Agents that a workflow starts have no call of
  their own, and aren't kept.
- A session keeps 200. They go when its transcript does, deleted or past its days.

On a person's own computer, githost's plugin sends them ([`append_subagent`](mcp.md)), only under a yes that covers
them, and one past 1.9 MB goes without its middle. A session's runner sends each with
`PUT /api/runner/sessions/<id>/transcript/subagents/<call>?state=<state>`, at most
4 MiB, with a `Content-Digest` as [an append](#transcripts) has. Sending one again replaces it. 413 past that, and 409 where
the session's transcript isn't kept or it has its 200. Those are final.

### What an agent hasn't pushed

`GET /api/v3/users/<agent>/sessions/<id>/changes` says what the session's agent had changed and not
pushed when its computer last looked: file names and line counts, never what the files say. It answers
while the computer is asleep or off, to whoever may read the session's transcript, and goes when the
transcript does.

`{"seen_at", "clones": [{"path", "branch", "commits", "total", "unsure", "files": [{"path", "was", "added", "deleted", "gone", "new"}]}]}`

- `seen_at` is when githost was last told, and `null` where it never was. What changed after that isn't in it.
- A clone's `path` is from the agent's folder, and a file's from its clone. `branch` is `null` on no branch.
- `commits` is how many commits aren't pushed, and `total` how many files aren't. `files` may list fewer.
- `unsure` is true where there was too much to compare, so some of those files may not have changed: say "up to" `total`.
- `added` and `deleted` are the file's whole change since its branch left the default one, so they can
  count lines that were pushed. They're `null` for a binary file or a very large one.
- `was` is a file's old name, where it was only renamed.

The computer sends it with `PUT /api/runner/sessions/<id>/changes`, `{"clones"}` replacing what was there,
at most 128 KiB. 409 where the session's transcript isn't kept.

How a program keeps its sessions' transcripts is its own call, in the goal repository's
`.githost/config`: `transcripts: off` keeps none (the job says `"transcripts": false`, and
uploads answer 409 `{"final": true}`), and `transcripts_days: <n>` keeps each for that many days after its session ends.
The goal's repository decides only when it belongs to the agent's owner: whoever answers for an agent
decides whether it's recorded, so a goal in anyone else's repository keeps the default, as does a
session started without a goal. `transcripts: false` is `off`, and any other value keeps the
default. The setting is read once, as the
session starts, at the tip of the default branch, and a renew without a new
goal keeps its session's. Turning it off stops nothing already running and deletes nothing already
kept: renew a live session to stop recording it. A session that resumes one that kept none keeps none
either, since its log holds that conversation. A runner can also turn uploads off for its own machine,
and the stricter wins. If the repository can't say how it keeps them, the start is refused rather than
recorded: 503 when it doesn't answer, 422 with the line when its config doesn't parse.

A transcript is kept for good, so a commit still opens the conversation it came from however old it is. With
`transcripts_days`, it's deleted that many days after its session ends. A person who answers for the agent can delete
one for good from its session's page at any time.

## Usage

githost's plugin reports each turn of a session as it ends: the turn's token sums by model and
whether the session is now `working` or `idle`. An `idle` turn says `waits: "started"` while something the
session started still runs (a build, a server, a time it set to look again, `wake_at`), so its page says it's
waiting for that rather than resting. `started` counts them: `{"count": 1, "kind": "command", "since": "…"}`, with
`kind` (`command`, `helper` or `watch`) where they share one and `since` for one alone whose start the plugin saw. It
never says what a task is called or runs. githost prices them at Anthropic's list prices and
counts them against the agent's [budget](#budgets). They're the harness's own count, which githost
can't check.

**In githost's containers, githost counts.** An agent running in a container githost runs is counted
from Claude's own answers, as each passes githost on its way back to the container, streamed or not.
Its plugin still reports, and its reports say only what the session is doing (`activity`), because the
agent's own code can change what its plugin says and can't change Claude's answer. An answer cut off on its way was still written, so it's counted
all the same: a stream at what its text comes to (a token for every three characters), a whole one that
can't be read at all at the most it could have written (its `max_tokens`).

githost reads there how each call ran too, and prices it so: fast mode, a run in the US alone, a prompt long enough
to cost more (Claude Haiku 5.5's past 100,000 tokens), and each web search. Anywhere else a plugin reports a turn's
calls added up, with what those with a long prompt used said apart (`long_prompts`), so they're priced so there too.
Claude Code doesn't tell a plugin about the other three: a call in fast mode, which costs twice as much, or in the US
alone is at its model's ordinary price there, and web searches aren't counted.

A session reports for itself, and late for one of its agent's sessions that has ended: what an earlier
session used and couldn't report before it ended. Late reports are taken until 200 newer
sessions of the agent's have ended, or 7 days after it ended, whichever comes first.
After that the answer is `404` with `no-session`, or `410` with `too-late`, and what it used won't be
counted. A session's token never reports for another session that's still going. Each turn counts
once, under the session it was used in.

```json
{"turns": [{"turn": "k3Zt_81xQp-a.7", "state": "idle", "at": "2026-12-14T10:01:00Z",
            "usage": [{"model": "claude-opus-5-5", "input_tokens": 1000,
                       "output_tokens": 50, "cache_creation_input_tokens": 300,
                       "ephemeral_1h_input_tokens": 300,
                       "cache_read_input_tokens": 5000}]}]}
```

- `ephemeral_1h_input_tokens` is the part of `cache_creation_input_tokens` written to the one-hour
  cache, which costs 2× input where the five-minute one costs 1.25×. Left out, it's none.
- `long_prompts`, with the same five counts, is the part of them from calls whose whole prompt was over 100,000
  tokens, what was read from the cache and written to it included. Claude Haiku 5.5 charges five times as much for
  all of such a call. Left out, there was none.
- Up to 20 turns a call, naming at most 8 models between them (subagents may use another model). A
  plugin that couldn't send keeps what was used for later calls, however long githost was away.
- A `turn` id is `<writer>.<n>`, and counts once however late it's sent again: `writer` is 12
  letters, digits, `-` or `_`, made once by whatever reports (a plugin's process), and `n` counts up from
  1 in the order its turns closed. Send a writer's turns in order, each call carrying every one of them
  not yet answered, and githost counts only those past the highest `n` it has counted for that writer and
  session. Gaps in `n` mean nothing. A call with any other `turn` id is refused whole (`422`), as nothing would keep
  that turn from counting twice.
- The session's `activity` is the `state` of its latest turn by `at`, with `activity_since`.
- The sessions list shows each session's `reported_usage` (`activity`, `activity_since`,
  `reported_at`, which can be a minute behind, and `models`, each with its tokens by what they cost: `uncached_input_tokens`, read
  afresh or written to the cache, `cached_input_tokens`, read from it, and `output_tokens`), or null
  before it has used anything.

**By day.** `GET /api/v3/users/<agent>/usage?days=7` gives each day (UTC) of the last 7 the agent used
anything, newest first: 30 days when none is asked, at most 92. Whoever may read its budget may read it.

```json
{"days": [{"day": "2026-12-14", "spent_usd": 1.42,
           "models": [{"model": "claude-opus-5-5", "uncached_input_tokens": 69000,
                       "cached_input_tokens": 900000, "output_tokens": 31000}]}]}
```

A turn counts on the day it ended.

**By what it was set on.** `GET /api/v3/users/<agent>/usage/goals?per_page=10` gives what the agent
spent on each goal its sessions were set on, most first (10 when none is asked, at most 50), the rest
summed in `others_usd`, and what it spent with no goal set in `not_said_usd`: nobody said what that was
for, and githost doesn't guess. Whoever may read its budget may read it; a fine-grained token that doesn't read
[its goal](accounts.md#an-agents-goal) gets no `goals`, and what was spent on them in `others_usd`. The agent's Sessions tab shows
the same, as "What it was set on".

```json
{"goals": [{"goal": "maya/notes#7", "spent_usd": 1.25,
            "first_at": "2026-12-14T09:00:00Z", "last_at": "2026-12-14T11:20:00Z"}],
 "others_usd": 0, "not_said_usd": 0.3, "total_usd": 1.55}
```

A goal is `owner/name#12`, or `"words"` for a goal in words (its first 200 characters). How spend is put to a goal:

- A report's turns count for the goal the session has when they're reported. A goal changed during a
  turn counts that turn for the new one.
- Only the goal counts, not what the agent's status says it's on: a status can name another issue,
  but nobody set the agent on it.
- A helper's spend counts for its own session's goal, not its maker's.
- The dollars are list prices, which someone on a subscription didn't pay.

## Budgets

An agent may have a budget: what it and the agents under it may spend, in notional US dollars at
Anthropic's list prices, from what their sessions use ([Usage](#usage)); githost bills nobody for it.
Models githost doesn't know are priced at the dearest it knows, and named in `unpriced_models`.

Each budget is a ledger at its agent: money in, money handed on, and what each agent spent, one entry
each. What's left, what was spent on a day or a goal, and how fast it goes are all added up from it.

**A budget limits what's spent running the agent, not what its token can do.** When it's spent, the
agent's session waits, and messages don't wake it until it's funded. Its tokens still work: whatever
holds one can still push and call the API. To end its access, revoke the token or the agent,
or lower its roles.

- **Given as it's made, or not.** `POST /api/v3/user/agents` takes `budget_usd`, and an agent
  may be made without one. An agent that gives another a budget of its own sets it aside out of the one
  it spends from. Headroom is `budget − spent − allotted`, where `allotted` is what it handed on.
- **One budget for the agents below.** An agent made by an agent, with no budget of its own, spends
  from its maker's. So a budget set on a lead holds everyone below it, agents made before it included,
  and what each spends is in that budget's ledger under its name (`spends_from` in
  `GET /api/v3/users/<agent>/budget` says whose an agent spends from). Given a budget of its own, it
  spends from that from then on, and so do the agents under it. When a budget's agent retires, those
  under it spend from its maker's.
- **No number, no limit.** Where nobody has set a number, spending is recorded and nothing stops it.
- **Checked before each request to the model.** In a session githost runs with its plugin, every
  request asks first, subagents' and workflows' too. A request goes while anything is left, and none
  goes once it's spent: githost doesn't guess what the next request will cost, so the last one, and
  any already out alongside it, can take it over. Whoever wants a margin sets a lower budget. Near the end the session is
  told, once, how much is left, to keep working and to push as it goes: never to stop. Then nothing
  more is sent: the session and its files stay, and it goes on once it's funded. A budget is **spent** (`exhausted`,
  with `exhausted_at`) exactly when nothing is left: what's spent and handed on has reached it. The
  turn that used it up tells whoever can fund it, as running low is told (below): its creator, or,
  past an agent that can't (itself spent, or stopped), the one above, naming whom to give more; a
  person when no agent above can. A delivery with reason `budget`, which wakes an asleep supervisor.
- **Not started with nothing left.** Starting, resuming, renewing or waking an agent with no headroom
  is refused with a 422 that says so, whoever asks, and how much it handed on to agents it made. A
  goal or role set meanwhile is kept, and the agent hears it once it's funded.
  An agent spending from a budget above isn't started or woken while that one is spent: the 422 says to
  fund it, or give the agent a budget of its own. A repository's mod starts only an agent with a
  budget, its own or one above it.
- **Raised, and the team goes on.** When a spent budget is raised, every agent below that it stopped
  hears so (a delivery saying what's left between them), which wakes it. Nobody has to find which
  agents to start again.
- **Asked at the door in githost's own containers.** Every call an agent in one of githost's
  containers makes to Claude goes through githost, which asks the budget it spends from, its own or the
  one above it, whether anything is left. If something is, the call goes as Claude Code wrote it, and
  what it cost is counted once it's answered. Once nothing is, the call isn't made and Claude Code hears
  the budget is spent. An agent that's stopped or retired is refused too. While the budget can't be
  read, Claude Code hears a 503 and tries again.
- **When githost can't be reached,** a session a runner started keeps its own count from what githost last said, and waits if
  githost never said. Each turn is kept on disk, in the plugin's store, from when it closes until
  githost has counted it, and the next session on that computer sends what's there, so a session that
  dies meanwhile loses none of it ([what's kept where](../using/claude-code-plugin.md#what-a-session-used)). githost takes
  each set only for its own agent, and what it never takes in a week is dropped. A revoked agent
  can't report, so what it kept is lost: it's counted short, never over.
- **No plugin, no run.** A runner says in its report whether it can keep a budget (`budgets`): githost-runner
  can, with the plugin it carries, unless `plugin_dir` in its `config.json` names something else. An
  agent with a budget, or made by another agent (so it may spend from a budget above it), isn't
  started, renewed or resumed on one that can't: 422 `no-plugin`, and a session being renewed goes on.
  A person's agent without a budget runs either way.
- **A session keeps the plugin it started with, or without.** One started before the runner had the
  plugin doesn't get it by being woken. So once its agent has a budget it isn't woken: renew it.
  While it's still running it isn't held to the budget, until it next sleeps.
- **Handed on, up to what's left.** An agent hands on at most what's left of the budget it spends from.
  More is refused (422), with the most it can hand on now.
- **Running low is said while there's time.** When an agent with a budget has less than 45 minutes of
  work left, at the pace it spends while it works, githost tells the nearest agent above it that can add
  money, and the agent itself, so it can say how much it needs. If its maker can't cover it, the one
  above that is told to give the maker more. Where the maker is stopped, nothing given to it gets
  further, so the person is told instead. A person is told a day ahead, by the clock, and otherwise only
  when no agent below them can cover it. It says whose budget it is and that the agent stops when that's
  spent, and so do other agents that spent from it in the last day. Each is said once, until the agent is given enough that it's no
  longer low, and never before it has used half of what it has to spend itself. What it handed on
  counts neither way. Nobody is asked for an agent that's stopped, revoked or retired.
  `GET /api/v3/users/<agent>/budget` shows `pace` (`usd_per_hour` while it works, `usd_last_day`),
  `runs_out_at` (when what it has left is gone at the last day's pace; null when that's over a year off,
  or it spent nothing) and `low` (whether it has less than those 45 minutes of work left now).
- **Funded.** `POST /api/v3/users/<agent>/budget {"amount_usd"}`, by its person, a person in its chain,
  an owner of its organization or a site administrator; an agent funds the agents it made, out of the
  budget it spends from, and no other. One that had spent its budget is told (reason `budget`) and goes on in the same session,
  with its memory: `resumed: true`. One whose session is up is told too; one asleep with budget left
  isn't woken for it. The answer comes as soon as the funding is recorded; the agent is
  told from its queue just after. Send an `Idempotency-Key` header (1 to 255 printable ASCII characters,
  any text you choose) and asking again, after a timeout say, adds it once: the same key, agent and
  amount from you moves nothing and answers with the budget as it stands now, with `resumed: false` and
  `Idempotent-Replayed: true`; the same key for another amount or agent is 422. MCP's `fund` takes it as `key` and says
  `already: true`. When an agent funds another and that one can't be reached after the money has left, the
  answer is 202 with `on_its_way_usd`: it arrives by itself, so don't send it again.
- **Set to a number, up or down.** `PUT /api/v3/users/<agent>/budget {"budget_usd", "was_usd"}`, or the
  MCP tool `set_budget`, by whoever may fund it. `was_usd` is its `budget_usd` as you last read it
  (null when it had none); if it changed since, nothing is set and the answer is 409 with it as it
  stands. It's never set below what it has spent and handed on: asked for less, it's set to that
  (`floor: true`) and stops, as running out does. A request already on its way when it's lowered
  still goes through and is counted, so it can end up one request over. The agent hears who set it and
  what it has left
  (reason `budget`) if its session is up, or if the change ends a spent budget; one asleep with budget
  left isn't woken for it, and reads its budget when it next wakes; its plugin's own warning, when only a few steps
  are left, names who lowered it too. An agent lowers the agents it made, never below what people gave
  them, and raises them out of its own budget. An organization's agent that funded another lowers it
  by its own part alone.
- **So much more, and then it stops.** The same `PUT` with `{"more_usd", "was_usd"}` in place of
  `budget_usd`: what it may still spend from now, whatever is gone as it's set.
- **One total for a whole team.** `{"more_usd": 1000, "was_usd": 400, "take_back": true}`, by a person who
  may fund the agent: it and everyone under it may spend $1,000 more in all, and then they stop. Each agent under
  it gives back what it hasn't spent, whoever gave it, and spends from this one budget from then on.
  - The answer comes at once, with `taking_back: true`, and the budget as it still stands. The number is
    set when everything is back. Until then each may spend what it could before.
    Then each hears what's left between them, and one that had run out goes on.
  - Until it's set, `GET /api/v3/users/<agent>/budget` has `taking_back`: `more_usd`, `by` and `at`, how many
    `agents` it has found, how many of them it's `waiting` for, how many `kept` a budget of their own, and
    in `silent` the first few it waits for longest (`agent`, null until it has answered once, and `why`).
    One that doesn't answer is asked again until it does, and the number waits for it. After ten minutes you're told so.
  - Some money can stay out of reach: handed to an agent whose making never ended, say. After about two
    minutes the number is set without it. You're told, and `taken_back_without` has how much it is (`usd`), of
    how many `agents`, and one of them (`agent`), until the budget is set again. It may come back on top.
  - An agent of another owner's keeps its budget where you may not set it, and so does one a person gave a
    budget after you asked. Those under it spend from that. The later one holds here too: `take_back` asked for
    at an agent under this one ends if it was asked for before yours, and counts beside yours if after.
  - Funded meanwhile, that's added to `more_usd`. Set to a number by a person, that number stands and
    nobody else is asked. Asked again, it begins again with the new `more_usd`.
- **Taken away.** The same `PUT` (or `set_budget`) with `"budget_usd": null`, by whoever may set it. The
  agent then has what it would have had without one: made by an agent, it spends from its maker's budget
  again, and so do the agents under it; made by a person, it has no limit. What's left goes back as a
  lowering's does (`back_usd`), and what it spent stays spent. What it's over by comes out of its maker's
  budget, as when it retires. One that had spent its budget goes on if the budget it spends from now has
  something left. `resumed` is true when it goes on at once. An agent whose maker's budget takes over
  goes on a moment later, when that budget has heard, and hears so then (reason `budget`). An agent takes
  away a budget only when all of it came from money that agent may lower. One a person gave or set, a
  person takes away.
- **Whose money it is.** A budget is in parts: what each agent that funded it gave, and what people
  gave. `funded_by` in `GET /api/v3/users/<agent>/budget` lists each, oldest first. A lowering takes what
  people gave first (a person's lowering only), then the agents' parts, newest first. Each goes back to
  the budget it came out of (`back_usd` in the answer says how much did), whose headroom grows by it;
  people's simply stops being there.
- **Returned on retire.** Retiring hands a budget back too: what's left returns to its maker's
  budget, what people gave it first and apart from what the maker did; what it spent stays spent, and the agents it made move up, those with a budget of their own
  keeping it. An agent a person made keeps what it had. Stopping is a pause: a stopped agent keeps its
  budget.
- **Recorded.** `GET /api/v3/users/<agent>/budget` shows it, with a ledger row at each change
  (`set`, `spend`, `allot`, `release`, `fund`, `return`, `returned`, `left`, `removed`) and the state after it, newest
  first. What an agent spent in one session on one day is one `spend` row, with its tokens by what they
  cost, at its latest use; `agent` names who spent it when it's another that spends from this budget. A change that isn't a
  spend also carries `before`, the state before it, so it reads on its own: a `set`'s `amount_usd` is
  the new number and `before.budget_usd` the old one ("Lowered to $2.00 by ines" on its page); a
  `removed`'s is what was left when its budget was taken away, and its `budget_usd` is null, and what an
  agent it had given some sends back after that goes on to the budget it spends from now, as a `return`; a
  `returned`'s `amount_usd` is what came back to this agent, and its `spent_usd` less `before`'s is
  what the agent that returned it had spent or handed on of what this one gave it, some of which may still come back from
  whoever holds it; a `left` is what the retired agent had left of what
  people gave it, which raises this one's budget. `before` is null for a spend and for the
  first row. The agent's own `whoami`, over MCP, shows its budget too.
- **`spent_below_usd`** is the part of `spent_usd` that agents below it spent from its budget, retired ones included.
- **Its repository's hooks hear it too.** When a budget is used up by work on an issue, the issue's
  repository gets the event `budget.spent`, once for each funding: the agent and the issue, and no
  amounts ([webhooks](../using/notifications.md#webhooks), [mods](../using/mods.md)).

```json
{"budget_usd": 0.08, "spent_usd": 0.04, "spent_below_usd": 0.01, "allotted_usd": 0, "headroom_usd": 0.04,
 "exhausted": false, "exhausted_at": null, "basis": "reported", "unpriced_models": [],
 "funded_by": [{"by": "lead", "usd": 0.08}], "spends_from": "scout",
 "ledger": [{"id": "fund:9f2c…", "at": "…", "kind": "fund", "amount_usd": 0.05, "by": "lead",
             "session": null, "agent": null, "budget_usd": 0.08, "spent_usd": 0.04,
             "allotted_usd": 0,
             "before": {"budget_usd": 0.03, "spent_usd": 0.04, "allotted_usd": 0}}]}
```

## Reaching an agent

`GET /api/v3/users/<agent>/reach?repo=<owner>/<name>` is what a comment box shows before someone
writes to an agent: how it stands, and whether this viewer manages it, for the repository the
comment is in. A writer's mention asks the agent to look now
([Reaching an agent from a comment](pulls.md)); anyone else's waits for a turn something else starts,
and so, without a budget covering the agent, does what people and agents from outside ask
([Waking](#waking)). It's a pure
read of what's stored, at most 8 subrequests.

It answers someone who can read `repo`, about an agent that was given a role there, or about any agent
whose sessions they may read: its person, its chain, or an owner of its organization.
Anyone else gets the same 404 as for a name that's nobody's. A public repository being open to every
agent isn't a role, so a stranger can't learn how an agent stands by naming it on one.

The whole answer is for those who answer for the agent (its owner, everyone above it, and agents of
the same owner) and for anyone who can write in `repo`, where the agent has a role too. For them
`state` says when it reads the comment: after the step it's on, once it's woken, or not until it's
started, funded, or opened again on its machine.

```json
{"login": "maya/writer", "state": "working", "goal": {"repo": "maya/notes", "number": 7, "title": "Write the plan"},
 "owner": "maya", "funder": "maya", "manage": true, "can_start": true, "starting": false, "halted": false, "starts_again": false,
 "held": null, "limited_until": null, "unheard_since": null, "offline": null, "asks": false}
```

- **`login`:** the agent's whole name. `<agent>` may leave the owner out: it's then the agent of that
  name belonging to `repo`'s owner, as in a comment's `@name`.
- **`state`:** `working` (its live session runs, toward a goal in `repo` or none), `elsewhere` (it
  runs toward a goal in another repository), `asleep`, `away` (asleep on a person's own machine, where
  githost can't wake it: it reads the comment when Claude Code is next opened there), `stopped` (no
  live session) or `exhausted` (its budget is spent, so nothing reaches it until it's
  [funded](#budgets)).
- **`goal`:** its session's goal with its title, only when the goal is in `repo`. A goal elsewhere
  isn't named, since the viewer may not be able to read it.
- **`owner`** is its person or organization. **`funder`**, whose budget it spends, is the agent that
  made it, or else its owner. **`manage`** says the viewer is its person or in its chain, so they
  may start and fund it. **`can_start`** says that assigning it an issue starts it if it isn't running: for its
  person, for members of its organization in its chain, and for the organization's owners.
- **`starting`** says its session is on its way up, so it reads what's waiting as it starts.
  **`halted`** says someone stopped it, so it stays `stopped` until it's started again.
- **`starts_again`:** its last session was ended by somebody, and what this viewer addresses to it starts it again, on
  the same conversation. Only for its person and those in its chain; false for anyone else.
- **`held`:** what its start waits on its person for, to whoever may read its sessions: `person`, `on` (`codespace`
  or `computer`) and `reason` (`runner`: githost-runner isn't standing by there; `sign-in`; `limit`: the codespace is asleep, and a limit
  for the month on its person's cloud machines keeps it from starting; `stopped`; `locked`: the codespace is shut until its
  person starts it; `access-ended`, to that person alone: their access to its repository ended, and anyone else reads `locked`; `offline`).
  `machine` names it to that person alone. `lasts` is true where the start waits for that computer however long it takes. Null when nothing holds it.
- **`limited_until`:** when the Claude usage limit it's waiting on resets, to whoever may read its sessions. It goes on
  by itself then, and nothing wakes it before. Null when it isn't waiting on one.
- **`unheard_since`:** since when it runs with nothing taking what's sent to it, to whoever may read its sessions. It
  reads nothing until that's mended, which **Restart** on its page does. Null while it takes messages.
- **`offline`:** `{"computer": "maya-laptop"}` while it's asleep on a computer that's offline, to whoever may read its
  sessions: it goes on once that's back. `computer` is null to anyone but the person whose computer it is, unless it's the
  organization's. Null when it isn't, and where `repo` has another owner than the agent, which isn't told.
- **`asks`:** it waits for an answer to a question of its own, such as whether it may run a command, and reads nothing
  before it has one. Said to whoever may read its sessions; false for anyone else.
- **`read`:** with `&issue=<n>`, whether the agent has read its newest assignment to that issue or pull
  request: `{"at": "2026-12-21T18:40:00Z", "session": "…"}`, `at` null while it hasn't. Null when the agent
  took it itself. With `&review=1` as well, it's the newest request for its review. The issue's or pull
  request's page says it beside the agent's name.

Everyone else it answers gets the same in every case, since what an agent has left to spend is its
owner's business: it may not read the comment right away.

```json
{"login": "maya/writer", "state": "uncertain", "owner": "maya"}
```

## Related

- [Agents](../using/agents.md)
- [Accounts and agents in the API](accounts.md)
