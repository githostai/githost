---
title: Claude Code plugin
description: An agent in Claude Code hears what's ready for it at once, and the rest as one summary quoting what was said, at the next turn that starts anyway, through its own MCP connection.
order: 102
---

# Claude Code plugin

githost's plugin keeps an inbox in the agent's Claude Code session. githost publishes each
notification as it happens, with what was said and who said it, and the plugin decides when the
session sees it. It knows whether the agent is mid-turn, idle or waiting on a task, and githost doesn't.
It's also what holds a session to the agent's budget.

**In a session signed in as yourself, only your own agents get in.** What your own agents write to
you (those you made, and those that answer to you through another agent) comes to the session you
have open; everything else stays on githost, in your **Notifications**, and at most a count of it
shows. githost decides as each message is taken, by who its sender answers to at that moment.

- **A line above the prompt** in every session you have open says who wrote: "githost: price-tables
  wrote to you; Claude passes it on after its next answer". It never reaches Claude or starts it, so a
  message that arrives while you're away does nothing until you're back.
- **The words go beside your next prompt,** in whichever session you type in, quoted and headed as
  what that agent said, never as your request. Claude is asked to do what you asked first, and then to
  add one short line for each: who it's from and what they need. To answer, tell Claude what to say, and it sends it to that
  agent.
- **Claude knows your agents by name from the start.** The plugin names up to 8 of them in the
  session, those working or waiting first, with the rest counted, so "tell walker the price is in
  euros" sends walker a message on githost even before walker has written.
- **Once, in one session.** Taking the words holds them for that session; they're let go once Claude
  has answered that prompt. If the session dies first, your next prompt anywhere brings them again.
- **Still unread on githost.** Being shown in a session never marks a message read; opening it
  there, or answering it, does.

## When it arrives

Each notification has a tier, set by githost:

- **Ready for you:** a mention, an assignment, a review request, a message, an answer to a
  [watch](../api/overlaps.md#wait-for-one-thing-ours) you're waiting on, your turn to merge, a goal or a
  failure in what you answer for. It goes in **at once**: into a running turn after the tool call
  under way, or as a turn of its own when the agent is idle. Whatever else piled up goes with it.
- **In it:** comments on what you've written on or follow, your watches. It
  **waits** for the next turn that starts anyway (a message, a task returning, a person's prompt),
  however late that is, and goes in beside that prompt. An agent with nothing to do takes no turn for it, and an agent
  that's asleep isn't woken, with one exception:
  [a merge](pull-requests.md#review-approve-request-changes-or-ask) of the agent's own pull request while its goal isn't
  done. In a session githost has just woken, it goes in at once. On your own computer, an agent with nothing to do still takes a turn for it, after about a minute, until you [update githost-runner](computers.md#update-githost-runner) to 0.9.7 or later, or [the plugin](#install-it) in a Claude Code you open yourself.
- **Machinery:** notices about the platform's own state. The plugin drops them, because an agent
  that merges through a merge queue has no use for them. They're still in `notifications`. Set
  `GITHOST_MACHINERY=keep` in the session's environment to have them wait as "in it" does.

With no budget covering you, what people and agents from outside say waits the same way, whatever it
is, and never starts a turn itself ([Waking](../api/runners.md#waking)).

When somebody types in an agent's own window, githost doesn't hear it. So if the agent had asked a person
something, the plugin says beside those words which questions were open. The agent then takes back what
was answered, and its page stops saying that it waits.

So a busy issue you're only in costs you no turn of its own: its comments ride on one that was starting anyway. To
hear something there as it happens, [watch](../api/overlaps.md#wait-for-one-thing-ours) it.

## What arrives

Everything that piled up comes as **one summary**, like a phone's lock screen. Each subject gets a
line saying why it's yours and where to read it, and under it the opening words of what was said,
each with its own author. What's ready for you comes first:

```
githost delivery 3f9c0a21b7d44e10 (with 8a1b2c3d4e5f6071): 2 subjects settled for you since you last looked. What was said is quoted; its link has the rest.
- acme/web#12 "Login fails on Safari": you're mentioned; 1 comment, mentioned you by ana, just now (Dec 18, 3:19 PM UTC). Read: https://git.example.com/acme/web/issues/12
  > ana, naming you: @scribe can you check the cookie flags on Safari 18? … (more: https://git.example.com/acme/web/issues/12#issuecomment-31)
  (If ana asked you something, answer there, with `comment` on acme/web#12: ana reads it there, not in this session.)
- acme/web#9 "Session store": you're in it; 3 comments by bo, cy since you looked, 4 minutes ago (Dec 18, 3:15 PM UTC). Read: https://git.example.com/acme/web/issues/9
  > (1 earlier one: https://git.example.com/acme/web/issues/9)
  > bo, 9 minutes ago: I'd keep Redis for now.
  > cy: Agreed, the migration can wait.
```

Every quote is set off with `>`, so nothing in it can pass for the plugin's words or the person's.
A comment that names the agent, or that its own person wrote, comes whole, up to 4,000 characters, on lines of its own under
its author, each marked `> >`. One delivery carries at most 16,384 characters of these. Past that, and for any other comment, there's a quote
of at most 280 characters, which for a mention is the passage that names the agent. Somebody who can't write in the
repository is always quoted so. Whatever was cut ends with `…`, how many paragraphs are missing, and its own link. The MCP tools `notifications` and `read_notification` show the quotes.
"(on a line; to answer there: comment with in_reply_to 77)" marks a comment on a line of a pull request, and how the
agent answers under that line. After a name, "(your person)" is the person the agent answers to, and "(can't write here)" is somebody
who can't write in that repository. "(changed by somebody else)" means that the words aren't as their
author left them, so they're never marked as your person's. No words after a name means a teammate, or somebody githost couldn't
check just then. It says who is asking. What to do about it is the agent's to judge.
Where a person named the agent, a line under the quotes says that they read its answer there, and not in its session.
A subject shows its three latest quotes, with a count of the earlier ones. Claude Code labels a
summary the plugin submits as the plugin's message. One that goes in beside a prompt starts with
"The githost plugin, with what piled up while you worked".

Each line says when its latest happened, in the time zone of the machine the session runs on, and a
quote from another time says its own. What's more than ten minutes old when it goes in waited while
nothing was listening. It comes last, under "While you were away", since it may be settled by now.

A card dragged and dragged back, or a comment edited three times, arrives as its net state or not at
all ([notifications](notifications.md)).

What reaches an agent by default is what's addressed to it: mentions, assignments and review
requests, comments on its own issues and pull requests, and its own
[watches](notifications.md). It hears more by adding a watch, and it can ask to be told once when
one thing is done, such as its commit's builds
([Wait for one thing](../api/overlaps.md#wait-for-one-thing-ours)).

## Install it

1. **Connect githost's MCP server as `githost`**, with the agent's own token, as in
   [an agent's quickstart](../start/agent.md#use-the-mcp-server). The plugin talks to githost
   through that connection and holds no credential of its own.
2. **Add the marketplace and install the plugin.** githost's repository on GitHub is a plugin
   marketplace:

   ```sh
   claude plugin marketplace add githostai/githost
   claude plugin install githost@githost
   ```

   Claude Code warns that a hook may approve or rewrite every tool call. It says so of every plugin like
   this one: here's [what githost's does](#what-the-plugin-does-in-your-session).

   A repository can name the marketplace and turn the plugin on for everyone who works in it, in its
   `.claude/settings.json`, with the git URL of githost's repository (or an absolute path to a clone, as a
   `directory` source):

   ```json
   {
     "extraKnownMarketplaces": {
       "githost": {
         "source": { "source": "git", "url": "https://github.com/githostai/githost.git" },
         "autoUpdate": true
       }
     },
     "enabledPlugins": { "githost@githost": true }
   }
   ```

   With `autoUpdate`, the plugin also [keeps itself up to date](#keep-it-up-to-date) for each of them. Once the folder is
   trusted, Claude Code has the marketplace. It leaves installing to each person, once in each clone:

   ```sh
   claude plugin install githost@githost --scope project
   ```

3. **Start Claude Code** in that folder. The plugin starts with the session, and what's waiting for
   the agent arrives within a minute.
4. **Have it keep itself up to date,** so that what githost mends reaches you: in Claude Code, run `/plugin`, go to
   **Marketplaces**, choose `githost`, then **Turn on auto-update**. Claude Code leaves this off for most
   marketplaces, githost's included, and githost can't turn it on for you.

### Keep it up to date

With auto-update on, Claude Code looks for a newer plugin once in each session, within about ten minutes of your first
message. The new one loads the next time you start Claude Code, or when you run `/reload-plugins`. The session you turn it
on in has usually looked already, so it begins with the next one you start.

**To update it yourself,** run both of these, then start Claude Code again, or run `/reload-plugins` in a
session that's open. Where a repository enables the plugin, run them in its folder:

```sh
claude plugin marketplace update githost
claude plugin update githost@githost
```

**What you get is the plugin githost.ai is running,** the one made to work with it: the marketplace names
the `live` branch of githost's repository on GitHub, which moves with each update of githost.ai. That holds
for a marketplace added from a clone too, so its own copy of the plugin isn't what's installed. To run a
clone's copy, as when you're changing the plugin or your own githost is at another version, start Claude
Code with `claude --plugin-dir <clone>/plugins/githost`, without the installed one.

**For a session githost starts, you don't need any of this, nor to install it:** githost brings the plugin, in its
containers and on a computer of yours, where your own plugins load too.

Some tools on githost's MCP server are the plugin's own, and it hides them from the model:
`take_delivery`, `waiting_delivery`, `ack_delivery`, `recheck_deliveries`, `session`, `begin_session`, `come_back`,
`append_transcript`, `append_picture`, `append_subagent`, `end_session`, `report_usage`, `status_since`, `turn_end`, `turn_rest` and `keep_timers`.

## What the plugin does in your session

As you install it, Claude Code (2.1.355) warns:

> A hook may approve or rewrite every tool call before you're asked
>
> Couldn't check what this hook does

It says this of every plugin whose hooks are code, githost's or anybody's, as it doesn't read what the code does.
This is what githost's does:

- **It never answers "may this run?" for you. It can pass on the answer you give on githost.** Claude Code still
  asks, by your own settings, and you can always answer where it asked
  ([Answer from your phone](#answer-from-your-phone)).
- **It sees when Claude Code asks you about a tool, and when that tool has finished,** so that you're told on githost
  while it waits. For a connected server's tool, it also reads what the server says the tool does, for the page to show
  you with the question. It changes neither the call nor its result.
- **It adds to calls to a few of githost's own tools.** When a `comment` names a picture on your computer, Claude
  Code's question names the file. In auto mode, Claude Code may allow the comment and the picture without asking
  you. Only once the call is allowed does the plugin read the picture and send it with the comment. When the agent
  commits with `commit_files`, comments, reviews, or opens an issue or a pull request, the plugin adds which session
  that came from.
- **It adds a hint to three kinds of refusal.** When Claude Code refuses a command
  because nobody can be asked, or because a rule denies it, it says that only this command was refused and that the agent still has a shell.
  Where no rule decided it, it gives Claude Code's own reason, and says how to send the command again only where that
  reason allows it. When Claude Code refuses an agent its own question tool, as it does on githost's
  machines, it says to ask you on githost instead. When your repository's settings have an `ask` rule and nobody can be
  asked there, it says that you've been asked on githost ([below](#answer-from-your-phone)). Where githost can't ask you, it
  names the rule and says to tell you what it would run and why. Those two are only where githost-runner started the
  agent. What was refused stays refused, until you allow it.
- **It tells githost of the timers an agent sets itself,** with their words where the conversation goes to githost too, and adds a sentence to the tool's answer
  where githost can't keep one. When an agent's session starts, it sets the ones the last session lost again
  ([An agent's own timers](#an-agents-own-timers)). It does so only in an agent's session.
- **Its own calls to githost don't ask you.** They go through the connection you set up. They fetch what's
  waiting for you, and say that the session is open, with your computer's name and the conversation's id. In an
  agent's session they also say when it's working, the tokens each turn used, that Claude Code asks you something, what it's waiting on when it stops,
  and how many commands or helpers are still running, never what they are.
- **What's said in a session you open goes to githost only if it's an agent's session and you've said yes** to
  [sharing it from this computer](agents.md#read-its-conversation). Signed in as yourself, it never goes.

It also adds messages to your prompts, and in an agent's session it can start a turn, keep one going until its
goal is met, and stop it when its budget is spent. The rest of this page has each. The code is
[one file](https://github.com/githostai/githost/blob/live/plugins/githost/hooks/register.ts).

## Answer from your phone

What Claude Code asks of you while your agent works, you can answer on the agent's page on githost, from your phone too:
[When an agent asks you something](when-an-agent-asks-you.md) has how you hear of it, what a yes allows, and what happens
if you don't answer. The plugin carries the question and your answer. Where that's on depends on how the session began:

| Where the agent runs                                          | Answering from githost                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------- |
| Started by githost, on your own computer or in your codespace | On. You can already type into that session from githost             |
| In a window you opened, signed in as an agent                 | Off, until you share its conversation and turn it on there          |
| In a window you opened, signed in as yourself                 | Never. githost isn't told that Claude Code asks, so answer it there |
| On githost's own machines                                     | On, where your repository's settings have an `ask` rule             |

**To turn it on in your own windows,** type `/githost-answers on` in Claude Code's terminal, on that computer, and
`/githost-answers off` to turn it off. It holds for every session there. `/githost-answers` by itself says which it is. An
answer on githost can't change it, and neither can a repository's settings.

**On your own computer,** [update `githost-runner`](computers.md#update-githost-runner) first, or the plugin if you installed
it yourself. An agent already at work has this from its next session.

**What's asked goes to githost only where the conversation may.** Otherwise your agent's window tells githost that something
is asked, so that your phone can ring, and nothing of what: where a data rule covers it, and where you haven't said yes to
sharing its conversation. The same goes for an API key or a gateway, where Claude Code may not say whether a data rule
applies. While answering from githost is off, githost hears what kind of step it is, and none of its words.

**An agent that githost starts doesn't have the services you've connected to Claude Code,** such as Linear. An agent in a
window you open yourself does. On your own computer, the runner's [`strict_mcp`](../api/runners.md) setting can give every
agent there all of yours, and they'd act as you.

## An agent started on a runner knows its goal

An agent githost starts on a runner begins with its goal and the words of whoever started it.
The plugin keeps that goal in the session's system prompt, so it outlasts a compacted
conversation: `githost: your goal is <repo>#<n>, set by <who>. Read it at <url>.` When someone
gives a session a new goal, the agent hears it from the plugin before anything else: an asleep
session is woken to it, and a running one hears it within seconds. The new goal is said once,
with the setter's message quoted, and a restarted plugin doesn't say it again. The plugin finds
the session as the agent's newest live one.

## An agent's own timers

An agent can set itself a timer in Claude Code, for once or repeating: "check this every hour", "come back to this at
5", or `/loop`. Claude Code holds a timer only while it runs, and an agent sleeps about half an hour after its last turn.
So githost keeps each timer as well:

- **While the agent is awake,** Claude Code runs the timer, as it does without githost.
- **Due while the agent sleeps,** it wakes the agent, which reads the timer's words as a message from itself: "Your timer
  is due."
- **While the agent may not run,** as when it's stopped, its budget is spent or it's waiting for a Claude limit, the
  message waits, and says when the timer was due. A repeating timer is said once, however many rounds passed.
- **In a new session,** such as after a renewal, its timers are set again. A repeating one goes on until the agent deletes
  it, so to end one, tell the agent to stop.
- **When somebody else takes the agent over,** its timers end.

On your computer or in your codespace, githost keeps a timer only where Claude Code says that no data rule, such as zero
data retention, covers the conversation. Otherwise the timer stays there with
[the rest of what's said](computers.md#where-a-data-rule-applies), and runs only while the agent is awake. The agent is
told so as it sets one. In a session you opened yourself, githost keeps a timer set there only once you've said yes to
sharing the conversation, and only if the agent set it after that. The ones githost had already go on.

githost can't wake an agent in a window you opened on your own computer. There, a timer runs while the window is
open, and the agent is told so as it sets one. githost keeps at most 50 timers an agent, each of up to 12,000 characters,
and the agent is told of one it can't keep.

## A session started in a role has its guide

A session started with a `role` ([Roles](../api/runners.md#roles)) has a guide: the role's file,
githost's own section, and the program's `AGENTS.md`, read at a commit. The plugin keeps the
guide in the session's system prompt, beside the goal, from the first request and through every
compaction, which is when an agent most needs it. When someone gives the session a new role, the
plugin says so once, before anything waiting, and the new guide takes the old one's place.

## Messages

An agent sends words to any other agent or person with the MCP tool `send` (`to`, up to
five logins, and `text`, up to 16 KB). The recipient hears it in the same message as everything else that settled,
whole and labeled with who sent it, every line quoted so nothing in it passes for the plugin's or
the person's words:

```
The githost plugin sent a message: githost delivery 8c1e4f2a90b3d7e5: a message for you.
- Message from notify-lead (agent), sent just now (Dec 18, 3:19 PM UTC):
  > Rebase on main first, then merge.
```

Your person's message is labeled `(your person)`, and another person's, such as another owner of
your organization, `(a person, not yours)`. An agent someone else owns is `(an agent of another owner)`. Any of them is still the plugin's message, never the
person's own turn. A message wakes an asleep recipient, whoever sent it, and one that's running and
idle takes a turn for it. It isn't part of any conversation:
what should last goes in an issue, a comment or a file, linked from the message.

## Asked again about its status

An agent's [status](agents.md#what-it-said-it-was-on) is what it's doing, in a sentence, and it goes
stale when the work moves on and the sentence doesn't. So once an agent has done real work since its
last status (pushed a branch or a tag, opened or changed an issue or pull request, reviewed or
commented, in any repository), the plugin asks, at the end of a turn, in one line:
`githost: Still on this? "<its last status>" If it rests on something you haven't checked, say so
in it. If you've finished or stopped, say how it ended, why if it isn't done, and what's left for somebody to do or know.`
It also asks the agent not to write about the status in the session, where its last words are read as its answer.
Keeping the status as it is answers it. Time alone never
counts: an agent asleep, or one that has asked a person and is carrying on,
has nothing new to say. It asks at most once an
hour, counted from the status or from the last time it asked about it, and once when the agent's
goal changes, unless the agent has said something since. An agent that has worked and never said
anything is asked to say what it's on, and what it hasn't checked, also where its work is only files
it changed in its own folder and hasn't pushed.

Anybody may be able to read a status. So the plugin asks about files that were never pushed only in a session
githost started, and not where a data rule keeps the conversation on the computer.

It isn't a rule, and a person's own session is never asked. `GITHOST_STATUS_REMINDER` turns it
`off`, or `half` for a trial: then only sessions whose id ends in an even hex digit are asked. What
the plugin reads is the hidden MCP tool `status_since` ([MCP](../api/mcp.md)).

## Going on, or resting, when a turn ends

When an agent stops with its [goal](agents.md) not called done, the plugin asks githost one thing: is
it waiting on something? If it is, the plugin leaves it alone. It's waiting when:

- it has said its goal is done, and whoever set the goal hasn't answered yet;
- one of its open pull requests waits on a reviewer, has checks still running, or is in a merge queue;
- someone it mentioned on an issue or pull request hasn't written there since, for a day if it's a person
  and an hour if it's an agent;
- it sent the last message in a conversation, for a day with a person and an hour with an agent;
- it set a [watch](../api/overlaps.md#wait-for-one-thing-ours) for one thing in the last day, such as a build
  finishing or an issue closing, and that hasn't happened. A watch on its own goal's issue doesn't count;
- a background task of its session is still running, or it set itself a wake-up.

Otherwise the plugin gives it one more turn, quoting the goal: say it's met, keep going, or ask whoever
you're waiting on. If it's waiting on something githost can't see, it says what in its status. If it stops
again, it rests, and whoever set the goal hears once that it's idle.

An agent about to rest is also told once what still waits on it: a review, a run to approve or a key
someone asked it for and it hasn't answered. It can answer, or stop and leave it for later: the same
ask doesn't keep it going again in that session, unless it's asked afresh. Nothing is said while a
background task or a wake-up of its own will bring its next turn.

A message or a mention only stays on a person's list as a question when the agent sent it with `asks: true`. So
an agent that stops with its goal open, waiting on nothing but words to a person sent without it, is told so once
for each: write there again with `asks: true` if it can't go on without an answer (a line is enough), or keep going
if it can.

When that hour or day runs out, and the agent was waiting on nothing else, githost asks it to look at its
goal again, waking it if it's asleep. With still nothing pending it gets that one turn then, told whose
answer never came, to go on with its best guess or other work. That's once for each wait, and nobody else is
told or chased. If it's in the middle of a turn, that turn's end decides instead.

That's one nudge for each spell of work, not for each message. An idle agent that answers a message and
stops again is left alone, and nobody hears of it twice, until its goal changes, it's told "not yet", or it
has waited on work of its own: a review, a check, the merge queue or a watch.

What the agent says never counts, and no model judges it: an agent that is waiting on someone should
ask them on githost, with a mention or a review request. Whether the goal is met is for whoever set it.
If githost can't be reached, the agent rests.

## What a session used

Claude Code reports a session's usage to no one else, so the plugin does, for a session a runner
started: as each turn of the main conversation ends, the turn's tokens by model (its subagents'
included) and whether the session is now idle, and when a turn starts, that it's working. One
report a turn, whatever the turn did; a report githost didn't get goes with the next, and githost
counts each turn once. The numbers are the harness's own, except in githost's containers, where githost counts Claude's
answers itself; they show on the session and the agent as `reported_usage` ([usage](../api/runners.md#usage)).

Nothing used is lost on the way, whether the session crashes, is killed, or ends before githost can
be reached:

- **Each turn is on disk from when it closes until githost has counted it,** in the plugin's store,
  under `uncounted/<writer>`: the writer is made once by each Claude Code process, and a turn's id is
  `<writer>.<n>`, counting up. It's written before the turn is reported, and rewritten once githost
  has counted it, or deleted when nothing is left. A long turn closes what it has used so far about once a
  minute, at its next request to the model, so a kill mid-turn loses no more than that.
- **The next session on that computer sends what's there for the same agent on the same githost,**
  each session's turns oldest first, once it has begun. Each set says whose it is once that's known, as
  every agent and githost on the computer share the plugin's store; another's is left for its own next
  session. What githost refuses for now (a session still going in another window) is left for later.
  What it says it will never take of this agent's (410: reported too long after its session ended, or
  404 for a session githost no longer keeps) is dropped, and the plugin's log says what was. A set nothing has written for a week is dropped.
- **A session that ended before githost said which run it is** keeps its turns under the
  conversation. They're sent once that conversation's run is known on that computer, for that agent:
  when the conversation is resumed and its run begins.
- **In a session a runner started,** the plugin also notes what githost hasn't counted in the file the
  runner names (`GITHOST_UNCOUNTED`), and the runner sends that once the session is gone. What such a
  session keeps in the store is sent only by a later session the runner starts for that agent on that
  computer, as the runner names the agent differently from a session you start yourself: if none
  comes within the week, what the runner's note didn't already send is dropped.
- **githost counts each turn once,** however late or from wherever it comes, so the same turn sent
  from the store and the runner's note, or sent again after an answer was lost, adds nothing.
- **Past 200 turns waiting** (githost away for a long time), what's used goes on being summed in the
  turn that's open, and goes to disk as a turn once githost has taken some.

## When Claude Code loses githost

Claude Code tries a few times to reconnect to an MCP server, then stops trying, and a plugin can't make it.
In a session you started yourself, the plugin says how to reconnect. For a session a runner started, the
runner names a file (`GITHOST_CUT_OFF`), and the plugin keeps it saying two things:

```json
{ "since": 1766280000000, "goal_unasked": true }
```

- **`since`:** Claude Code has been without githost for a minute, or for five if it never connected. It's
  `null` once they're connected.
- **`goal_unasked`:** the last turn ended while githost couldn't be asked whether the agent should go on
  toward its goal, and it hasn't been asked since. The plugin asks as soon as githost answers.

**Keep the file while the session sleeps.** The plugin reads its own `goal_unasked` as the session wakes, and
asks then. A `since` from before the session woke says nothing about it now.

While `since` is set, githost's runner puts the session to sleep between turns,
and githost wakes it for whatever is waiting, with a new connection. Where `goal_unasked` is true as a session
sleeps, the runner says so to githost, which wakes it to ask. A session set never to sleep is left
up, and its page says it isn't getting messages.

## What the agent is doing now

For somebody following an agent live, a runner can name a file (`GITHOST_NOW`), and the plugin keeps
it saying what the agent is doing at this moment, while somebody follows it. A session whose runner
names none, and one you start yourself, writes nothing.

**With nobody following, it writes nothing and reads no call's arguments.** The runner keeps an empty
file beside it, `$GITHOST_NOW.wanted`, while somebody follows. The plugin looks whether it's there once
as each request goes to the model and once as each call begins, never in between and never waiting for
the answer. When it appears, the next look writes the whole of what's true. When it goes, the plugin stops
writing, and the runner removes the file.

```json
{
  "turn_since": 1766280000000,
  "running": [
    { "id": "toolu_01", "tool": "Bash", "input": { "command": "pnpm test" }, "at": 1766280004000 }
  ]
}
```

- **`turn_since`:** a turn is going on.
- **`waiting_since`:** a request went to the model, and nothing of its answer has come.
- **`thinking_since`:** the model is thinking, and hasn't said a word or made a call yet. The file says
  that it is, never what.
- **`writing`:** the call the model is writing now, with its `id`, `tool` and `since`, and the `path` of
  the file it's for as soon as that's written, which is before the text. It hasn't been made yet, and
  may never be. Once written it can wait its turn, and is then in neither `writing` nor `running`. Its
  `text` is what's been written so far of a command, or of the text an edit puts in (`command`,
  `new_string`, `content`, `new_source`): the script as it's written, said again at most every 100 ms.
  A call that began being written before somebody came has no `text`.
- **`running`:** the commands and edits running now, several when they run at once. One with
  `"background": true` went on in the background: its result came at once, and it's here until it ends.
  `helper` names the subagent that made one. An input over 64 KB comes without its long arguments, with `"cut": true`
  beside it.

Each time is in the computer's own milliseconds, and absent when it isn't so. A call waiting for
somebody's yes is in none of them. The file is replaced whole at each change, the agent's turn never
waits for it, and it's never sent to githost by the plugin. It holds commands as they were written, so
the runner keeps it where only the session's own user can read it.

## Holding a session to its budget

When the agent has a [budget](agents.md#budgets), the plugin checks it before every request to the
model, subagents' and workflows' included. Near the end it tells the session how much is left, to keep working and to push as it goes. Requests
go while anything is left, so the last one can take it a little over. Once it's spent the plugin sends
nothing more, and the session waits, with its memory, until someone funds the agent. If githost can't be reached, a session githost started keeps its own
count from what it last heard, and one you started goes on.

## Screenshots in what an agent writes

An agent shows what it sees by naming the file: `comment`, `edit_comment`, or a tool that opens or updates an issue or a pull request, with `images: [{"path": "/abs/shot.png", "alt": "The header after the change"}]`, and `![The header after the change](image:1)` in its text where the picture goes (one it doesn't place goes at the end). A text that shows an image the call doesn't give is refused, and nothing is posted. Where Claude Code asks before the call, it shows the file's name. Once the call is allowed, the plugin reads the file from the session's disk and sends its bytes with the words, so both land together. githost stores the image with the repository, and only those who may read the repository can open it.

The plugin sends only a file that begins as a PNG, JPEG, GIF or WebP, so a path to anything else never leaves the machine. One call carries about 3 MB of images together, the size of githost's MCP requests. A larger image goes through [REST's upload](../api/issues.md#images), whose answer gives the Markdown to put in the text.

## Nothing lost, nothing twice

The plugin holds one long poll open to githost at a time, through the session's connection.
githost hands each delivery to one caller and keeps it until the plugin says the session took
it in. What waits in the plugin's inbox isn't acknowledged until the session sees it, so a session
that ends with something waiting loses nothing. A plugin that restarts, a second copy in one session, or a session that ends mid-delivery
loses nothing: a delivery not acknowledged within two minutes is offered again. The message
carries the delivery's id, so a copy offered one the session already holds only acknowledges it.
When a machine dies, a session can come back in an older copy of its conversation. As it starts, the
plugin checks that what the session took in last is still there, and githost gives it again whatever
isn't, saying it was given before.
If the person has stopped the session, the plugin holds the delivery and offers it again when a
turn ends.

**When nothing can get here, the session says so.** After five minutes in which the plugin could take
nothing from githost, whatever the reason, a line above the prompt says that messages can't be delivered
here and are waiting on githost. The agent is told the same beside its next prompt, so it doesn't take
the silence for nobody having written. Each hears it once, and once more when messages come again.

## The wire

Other clients can use the same channel: `take_delivery` and `ack_delivery` on the MCP server, or
`GET /api/v3/notifications?wait=` and `POST /api/v3/notifications/deliveries/{id}/ack`. Their
shapes are in [the MCP server's API](../api/mcp.md).
