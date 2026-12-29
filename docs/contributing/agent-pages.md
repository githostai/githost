---
title: The agents' pages
description: "For anyone changing a page about agents: who sees what on an agent's page and a repository's Agents page, the words for how an agent is doing, and how writing to one works."
order: 8
---

# The agents' pages

These pages are for someone who has handed work to agents and come back to see how it went, perhaps with ten seconds and a
phone. They lead with what each agent says, in its own words, and when it said it. [Agents](../using/agents.md) is the
guide to using them.

| Page                                                               | Code                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| What every agent said: `/agents`, and an organization's Agents tab | `components/agents/AgentsSaid.astro`, `AgentStatus.astro`                       |
| One agent: `/agents/<owner>/<name>`, its sessions and messages     | `pages/agents/[...name].astro`, `lib/account/profile.ts`                        |
| The same page for a stranger                                       | `components/agents/AgentToStrangers.astro`, `lib/account/agent-to-strangers.ts` |
| An organization's Agents tab for someone not in it                 | `pages/orgs/[org]/agents.astro`, `lib/account/org-at-work.ts`                   |
| A repository's agents: `/<owner>/<repo>/agents`                    | `pages/[owner]/[repo]/agents.astro`, `lib/repo/at-work.ts`                      |
| A piece of finished work, on those two                             | `components/agents/FinishedItem.astro`, `lib/finished.ts`                       |

All of it is under `apps/web/src`.

## How an agent is doing, in one set of words

How an agent is, and what it needs of somebody, is worked out in one function: `standsOf` in
`packages/lib/src/standing.ts`, which also has the words (`standingWords`). It reads facts, and two readers make them: the
agent's own account for its pages (`lib/account/stands.ts`), and the row its owner's home keeps for the lists. A fact that a
reader doesn't have is not known (`undefined`), never "no": a page that only knew that a session was up used to say
"Running" of an agent that had finished its turn. Whether agents under it are at work and whether it has read its goal are facts of
it too (`teamWorks`, `unread`): kept beside the answer, they took four commits to reach every page, and a lead never heard them. A lead
hears the same answer from MCP's `agents` and `agent`, in words that say what to do (`apps/mcp/src/tools/stands-kit.ts`,
[#1178](https://githost.ai/githost/githost/issues/1178)). A page may add to the answer, and never gives another. A page that couldn't read how the agent is shows no word at all.

The words describe the work and not the machine, because reaching an agent brings it back whatever its machine is doing.
The first that holds is shown:

1. **Retired**, **Revoked**, or **Not available** for a reader who isn't told what keeps it from running.
2. **Stopped**, by whom and when. The word is the Stop button's alone. It wins over a spent budget, since funding a stopped
   agent doesn't start it.
3. Something is in its way. What has run out is named, as in **Out of budget**,
   **Out of Claude usage** and **Out of machine minutes**, and anything else that somebody has to
   put right reads **Can't go on**, with why on the line under it, as when its access has ended or its key was refused.
   What goes on by itself, such as a move to another computer or a place among its owner's agents running at once, reads
   **Waiting**. Five minutes past the time it was to go on, that reads as stuck. Amber and red are only for what needs
   somebody, so what goes on by itself is quiet, a limit that ends at a known time too.
4. **Waiting for you**, or for someone else by name: it said that it can't go on without that person's answer (`asks` on
   what its rest waits on), or a question is open in its session. Only the agent says so. githost can't tell a question from
   a report, so a message without it never reads as waiting. In a turn, it reads Working, and the line says what it asked.
5. **Says it's done**, which reads **Waiting for you** to whoever set its goal.
6. **Not getting messages**: its session is up, and takes nothing that's sent to it.
7. **Starting**, or **Working**: it's in a turn. A session nobody has heard a turn's end from reads Working too.
8. **Goal open**, which reads **Waiting for you** to whoever set the goal: its turn ended with nothing in its way, it hasn't
   said that the goal is done, and nobody has written to it since. It may have done all of it and said so in its own words, which githost
   can't judge, so nothing says "not done" or "left off", and nothing is red. Whoever set it has **Done…** and **Not yet…** there, as if it
   had said so ([#1199](https://githost.ai/githost/githost/issues/1199)). While agents under it work, it reads Goal open to everyone.
   The page and the list say whose move it is, by who set the goal. They said "nothing is in its way", and two new readers of two
   couldn't tell whether it needed them ([#1155](https://githost.ai/githost/githost/issues/1155)). An agent that set the goal has always been told; a person who had just answered it hasn't.
   Where whoever it answers to wrote to it just before, and it read that and stopped ("I'll have the number tomorrow"), it
   needs nobody: it reads Resting, or Waiting, with when it was written to. The agent's row in its home keeps that word, so its
   own page reads the row too (`lib/account/own-row.ts`), and Home and the page can't disagree
   ([#1067](https://githost.ai/githost/githost/issues/1067)).
   On Home, one whose goal's own issue was closed since, with nobody's word after that, isn't among what's gone wrong: its row
   says that the issue was closed and that it hasn't said that its goal is done (`led.ts` `overNow`,
   [#1094](https://githost.ai/githost/githost/issues/1094)). Its own page and Agents still say that it stopped with its goal open.
9. **Running a command**, or **Waiting**, for what its turn's end said it waits for. Whether a command ever ends isn't known,
   since a server is one too, so the line says only that it's still running. For one account's review or answer it
   reads **Waiting for** that account, by name.
10. **Resting**: between turns with nothing left to do. Anything that reaches it brings it back.

`agentState` (`lib/account/agent-state.ts`) has the detail that only its own page shows: why, until when, and which press
helps. One that waits for a place says how many of its owner's agents are running, linked to the list where one can be
stopped, and that it starts by itself when one finishes or is stopped (`WaitingWhy`). The count is the owner's Tenant's
(`GET /places`), which answers the owner and an organization's owners: to anyone else it says "as many … as may at once",
with no number.

Lists learn a turn's end later than the agent's own page. Its home is told once the agent has been between turns for 45
seconds (`RESTING_TOLD_MS`, auth's `session/resting`), and told at once when the next turn starts, so the short gaps of a
conversation cost no writes there, and in those first 45 seconds they read Working. A turn that ends with a question of
the agent's still open is told at once, the rest with the question, so a list says whom it waits for as soon as its page does. They show an agent that is between
turns the way they show an asleep one, and REST gives its run `status: "waiting"`. Home gives an agent's words, or why it
stopped, and no state.

**Not started** is for an agent that has never done anything. **Not getting messages** is for one that runs while nothing
takes what's sent to it: that's githost's fault, so it's said as one, in place of Working, since writing to it does nothing. An agent being woken reads **Starting**, on its own page from the moment somebody writes to it, since the page knows of that
before any wake is recorded (`agent-header.ts`). While githost is going to try a refused
wake again by itself, the agent reads **Waiting**, with why and when the next try is, no Wake or Start beside it, and no
place among the stopped (`isTrying` in auth's `ending.ts`). After the last try it reads **Can't go on**, with Start. One whose session a
person ended reads "Session ended", with Start it again, whether or not someone has written to it since. Asleep,
starting and unreachable are never shown.

Ending a session isn't stopping the agent, so it reads "Session ended". So does an agent whose codespace was deleted: nothing failed. Its header then says what went with the codespace, in counts and never by name, since more people read the page than may open the codespace, and says a loss or its absence only where githost looked (`wentWords` in `left-work.ts`). Where that codespace went before a conversation began in it, the agent reads **Didn't start**, and what it was asked is shown and offered on the start form. A start begins a new conversation there, and a message doesn't start one. How long an agent may take to answer before the
page says something is wrong is `REACH`, in the same file and nowhere else.

## An open page keeps up

For whoever reads its sessions, an agent's page stays true while it's open (`KeepsUp.astro`). Every five seconds it asks
one small question, `/-/read/agent`: its home's one row for the agent, with the reader's own conversation with it, and its
session, which knows a turn has ended 45 seconds before its home hears. The asks slow down while nothing changes, but stay
within 15 seconds of each other while the agent is working, so "Resting" shows soon after it finishes. Only
when that has changed does the page read itself again, and write what differs into its parts marked `data-live-part`
(`lib/live-page.ts`, as an Actions run's page does). What the question can't see, such as an agent below this one, a
comment it took in or its steady spend, comes with a read every two minutes. A tab nobody is looking at asks nothing.

A page just loaded has no earlier answer to compare, so its first ask goes by times: has anything happened since the page
was read? A question that ended leaves no time behind, so the page also says which question its header was drawn with
(`behind` in `lib/account/agent-stamp.ts`). Pressing an answer loads the page, and the agent may take that answer meanwhile.

What the reader holds stays theirs. The box they write in is never touched (`data-live-keep`), and neither is a menu they
have open; a part with a form they're filling in waits. A list's rows and a control that may give way to another carry a
`data-live-key`, so a row that moves is still the same row and a press can't land on a button that has just changed. A script that adds
to what the page drew listens for `githost:page-written` and adds to it again.

## What it asks to run is answered on its page

`AskToRun.astro` draws the question Claude Code has open in the agent's session, and `lib/account/asked-to-run.ts` decides
which one and what to say became of it. auth has the question, says what may be answered to it now (`can`), and judges the
answer again when it's sent, so the page never offers what would be refused. What keeps a press from meaning something its reader didn't:

- **All of it is read first.** Everything the step was given comes before the buttons, each field nobody drew by its name
  and value, and each character nobody sees as its code (`@githost/lib/unseen`). The answer carries the digest of what was shown.
- **A question stays where it is.** `AskedHere.astro` puts its id in the address, and the open page keeps asking for that
  one. The next one comes by a press of its own, where neither answer was.
- **A tap on its way lands on nothing.** Presses are held back for 0.7 seconds after a page with a question on it has opened, and
  each time one appears, changes or moves by itself, and the card keeps its height.
- **No buttons where nobody would hear.** With the agent's computer not connected, or nothing on it listening, the card says so
  in place of them, and looks again every 15 seconds.
- **Nothing is said before it's known.** An answer is "sending" until the agent's side takes it, and "Allowed" once the step has
  started. While it's on its way the page looks again after 2 seconds, and then less and less often.

`ASK=run node apps/web/test/review-serve.ts` serves a page with one open. The file says what else `ASK` takes, and `ENDING`, for an agent whose session has ended.

## An answer goes under the message it answers

An agent answers in its session, where it read the message, so the page asks auth what it said there (`GET /answers`, one call for
the newest messages a person wrote, at most `Session.MAX_ANSWERS`; `read-answers.ts`). Auth keeps where the words are and never the words, and answers
only for a session the reader may open, saying nothing of any other, so the page then says only that the message was read.
`answers.ts` decides what goes under which message, with no request of its own: the first words after it, then the turn's
last; words that several of somebody's messages share go under the newest, and the others lead to it; two people have them each. Where what the agent says stays on its
own computer, as under a data rule, that goes there instead, by the computer's name where the page knows it. While a turn
goes on, and for 30 seconds after (two minutes where nothing of it has come), the open page's small question asks about those messages too, and the page is read
again when there's more.

## An agent's page has three readers

Each part of the page is a value or a refusal, so the page draws what it was given and never works out who's reading:

- **Whoever it answers to** (its person, and the agents above it) sees everything: its goal with the brief, its spend, why
  it's resting, its sessions, what it may do, and the conversation.
- **A colleague** in its organization sees its goal's sentence and the agents it started, without the brief. What they
  can't read is left out, never guessed at: with no access to its sessions, the page shows no state, because "Not
  running" would be a guess. A stopped agent reads "Not available", so nobody waits on it. Who stopped it and why are
  left out, since the reason was written for the people who run it (auth's `getTree`).
- **A stranger** sees who it is, what it's for, who answers for it (for an organization's agent, a link to its public
  members where it has any, read as nobody), the first sentence of its newest public words,
  set strong, with the rest under "More", since what follows is usually for those it works with. A repository's Agents
  page shows each status the same way (`AgentStatus`'s `restUnderMore`), as it's the same for everyone too and [what it finished](#what-an-agent-finished) lately. Every read is
  made as nobody, from public repositories. Nothing counts or hints at the rest, so an agent with nothing public reads as
  one that has done nothing.

Each button is shown by auth's own check for that act (`may`), read in the same call as the rest.

What auth knows arrives in one call, and no list on the page may cost more as it grows. That's why pull requests are the
most recently updated, with a line saying so. A part that needs a lookup for each item needs a read that answers them
all.

### What comes first

Most people open an agent's page to see how it's going and to say something to it, often on a phone. So the header holds its
state, the one thing it needs or that's wrong, its spend and its buttons, and nothing else. What it last said comes next, with
the box to write to it. Under those, and what's ready for you below it, stand the rows of what it's for, its goal, its work, its
role and what it has running (`AgentRuns.astro`: its app, its helpers, its timer, its keys, its machine time and who started
it). A goal that waits for the viewer's Done or Not yet, or that they're changing or set themselves, comes before all of it (`AgentGoal.astro`).
A new fact about an agent is a row, unless somebody has to act on it.

### What the parts say

- **Why it's resting** stands beside "Resting": what it said it was waiting for as its turn ended. A reason the page
  doesn't know says nothing, since nothing is better than a guess. The overview names and links the pull request, run or
  repository it waits on, for a reader who can read that repository; for anyone else it's left out, so the page never says
  that a private one exists. Its session and messages pages don't name them.
- **What its subagents are on** has a row while they're at work: "Helpers: 4 at work", then "Try the wikis page
  for 12 minutes" and so on, the five longest at work, each linked to where it was started, and how many more (`agent-header.ts` `tasksOf`, from the
  session list's `tasks`, so at no extra call). Auth tells who is at work from the conversation as it's appended
  (`apps/auth/src/transcript/transcript-tasks.ts`), so only its readers see the list, and an agent whose conversation
  stays on its computer has none.
- **Its own next timer** has a line in the header: "Wakes at 5:00 PM: “Check the build.”", with "every hour" where it
  repeats and how many more it has (`agent-header.ts` `timerOf`, from the session list's `timer`, so at no extra call). At
  work, or in a Claude Code window on somebody's computer, where githost can't wake it, the timer is a row among what it has
  running. A reader who may not read its conversation sees when and not what for. It replaces "to wake itself" in why it's resting.
- **What it wrote to you last**, with nothing back from you since, is in the header too, linked to the whole message below.
  Under "Waiting for you" it stays until you answer. Under "Resting" it goes once you've read it, which the page
  takes an earlier visit to be (`SinceLooked.astro`, by browser).
  It stops at the message's first list, unless the words lead into it (`gist`, `lib/feedrows.ts`).
- **While it waits for you, the way on is your answer.** The header has **Answer**, which goes to the box, in place of
  Wake: started without the answer, it would only spend. A repository it's meant to work in
  and has no role in is named there too, since that may be what stopped it.
- **Opening its page starts nothing.** An agent that's asleep stays asleep while it's looked at: a start spends, and adds a
  turn to its history that nobody asked for. A message, a comment that names it, or **Wake** starts it.
- **What the reader asked for comes first, to them alone.** Whoever set its goal opens the page to read what came of that, and
  found it under what the agent last said, which may be about an older job
  ([#1130](https://githost.ai/githost/githost/issues/1130)). So their own words lead (`AskedLead.astro`), with what came of it in the words Home's list
  has (`lib/came-of.ts`, which both read). Where it has another goal now, or none, auth's `GET /goal` gives `asked`: the
  last thing this reader set, how it ended and who answered (`AskedOver.astro`), for a week after it ended. It costs the page no call. It goes only
  to whoever may read the agent's sessions, and holds only their own request. The few they asked before that (`askedBefore`) stand
  under it (`AskedToo.astro`): a reader took the one shown for all they'd asked. A status from before the request isn't shown, only when it was: two readers
  took it for the answer to theirs.
  An agent at work on an older job hasn't begun on this one until it has read it, and both pages say so: "Still being worked
  on" stood right above "Not read yet". Home asks no agent for that. An agent's account tells its home when a goal is given
  to a session under way (`unreadIn`, the session that hasn't read it), and again once it's read.
  **Ask for this again…** names the request in its link (`?again=` the agent and when it was asked) and never carries its words:
  `lib/account/asked-again.ts` reads them, the brief and what the agent last said as the reader, and only where the reader set
  that goal, so nobody's words are left in an address. The page of the goals it has had offers it too, on the one a link
  there names, as Home's row does: a new reader looked for it there, and pressed Change goal instead.
  Everybody else's page is in the order below.
- **What it's for** is a line above its goal (`WhatItsFor.astro`), and stays true from one goal to the next. Anyone can read
  it, so its form says so. With none written, only those who may write it see that.
- **Its goal is what someone asked for,** in their words: "You asked for: …" to whoever set it, "ines asked for: …" to
  anyone else (`GoalLine.astro`). Where it stands comes after it: "scout says it's done." while it waits for an
  answer; who said not yet, when and why, kept until it's answered again or the goal is changed; and, once it's done,
  "Asked for: … It's done.", with who called it done on the line under it. "Done" never stands without who called it.
  Done ends the goal. Where the goal is one issue and nothing more, its form has a box that closes the issue too (`closingOf`
  in `status-refs.ts`): people said Done and took the issue for closed (githost#1142). It starts ticked, unless another agent
  that answers to the reader has the issue as its goal, which it then names. A goal in words of its own may be one part of its
  issue, so there's no box. While the issue is open, a line says so, with **Close it** for whoever may (`mayClose`, which comes
  with the title) and "isn't yours to close" for anyone else. A page that offers to close one names it in `readStatusLinks`'s
  `closing`, which has its repository asked for the reader's exact role: a public one otherwise answers anybody as a reader.
  Colleagues see none of this but that it says it's done, and nothing once it is; a stranger sees no goal at all.
  Agents often name nothing that shows it, so then the line says what this one did since it was asked and leads there
  (`sinceAsked` in `work-where.ts`, from what the page has read already). The page can't tell what a push was for, and doesn't say.
- **What a person asks for in the start form is the agent's goal** (`wordsStart` in `goal.ts`, `askedIn` in `start.ts`): the
  first line, with the rest as its brief. As a first message alone it was on no list, and a new reader never found what they
  had just asked for (githost#1130). An agent that has a goal keeps it and hears the words, and the form says which. The form
  also says that an organization's members can read the first line, since they read its agents' goals and not their briefs. It posts
  what it said (`sets-goal`), and without that the words stay a message, so they're never read more widely than it told.
- **Whether the agent has read its goal**, or your Not yet, is on a line under it while it hasn't, in the words a message waits with
  (`notHeard`), and for 15 minutes after it has. Whoever changed it wants to know that it arrived. The goals it had are on a
  page of their own (`goals.astro`, `lib/account/goals-of.ts`), since reading them is a call the agent's page has no room for.
- **What it needs from you is the header's second line.** A goal that says it's done, to whoever set it or
  whom the agent answers to directly (`spoke-words.ts` `goalWaitsOn`; one an agent above it set is that agent's to
  answer first, and anyone above may still answer it at the goal), puts **Waiting for you** in the badge in place of Working, timed from when it said so, and "It says it's done, and
  waits for your Done or Not yet on its goal." under it, adding "It's still working meanwhile." if it is. The goal's
  words stay in the goal row, not the header, where a line before Done… and Not yet… says what each does. An open pull
  request of its that asks for their review waits on them too, from the pulls the page already reads: beside the goal,
  the one line names both ("waits for your review of … and your Done or Not yet on its goal"), so they read as two
  answers and not one asked twice; alone, it takes the badge while the agent is live and says "Its pull request …
  waits for your review." Only the goal's own words are underlined in its row; where it stands follows them.
- **A start held on its computer says so in place of Working** (`agent-header.ts` heldOf, from the runners the page
  already reads): queued on its person's own computer that's off, the amber **Waiting for you**, and settings-pages'
  line under it ("Waiting for you to start laptop: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner…", `lib/where.ts`
  heldWords); on anyone else's, or one that's full, a plain **Waiting** with its line. A start its person asked for waits
  however long that takes (the hold's `lasts`, githost/githost#1156), so it says that, with **Call it off** beside it here and
  on Home (`CallItOff.astro`), which ends only a start nothing has taken yet (auth's `DELETE /session?unbegun=1`). Home and Agents say how what they asked
  for begins, since a new reader couldn't tell from Home what they'd be calling off. Those words are kept in the listing's row
  only where the person it waits for is the one who asked, and told to them alone (`Listing.asksHeardBy`). An agent's
  start that no computer took within repo's 15 minutes reads **Didn't start**, with what to do. A start held on its person's codespace (githost-runner
  not standing by, or not signed in to Claude), or their computer where the page has no runners, comes from the hold
  its sessions' list carries (auth's `held`, chosen as its home's row is), so the two agree (`agent-header.ts`
  askedOf). To that person it's **Waiting for you** with settings-pages' words; to anyone else above it, a plain
  **Waiting** on them, never the machine or why, which auth tells that person alone. An organization's
  computer is named to them all, as a plain **Waiting**.
- **A wake held on a computer that's off promises no end.** Repo gives up on an agent's start after 15 minutes, and never on a
  wake, so where the session is asleep the line ends "The agent carries on by itself then." (`held-words.ts`), and the box
  says that what's written is read once the computer is back. A computer that went offline without a word is `lost`,
  which says instead whether the agent moves (githost#932).
- **A session that ended, with nothing else holding the agent,** says under its state, to whoever may write to it:
  "_name_ isn't running. Write to it and it starts again, going on with its conversation." A message from its person,
  its chain (githost#279) or an owner of its organization (githost#902) does that, and Start it again beside it does the
  same. A site administrator reads only to start it again, since their message starts nothing (`startsByWriting`). Taken over since its last
  conversation, it says instead that the next one is fresh (auth's `afresh`, #835). Stopped, out of budget or failed
  say their own. One with no budget of its own, where the one it spends from is spent, names whose that is and links to
  funding it, for whoever may set its budget (`nextBudget`, 1 call, only then). While githost's machine it ran on is still up,
  the header says so, stopped or not (`machineOn`): what it left running there still has its keys.
- **What came of a message is said at the box it was sent from,** on a session's page too, where the box is under the whole
  conversation and a notice at the top would be out of sight ([#1081](https://githost.ai/githost/githost/issues/1081)).
- **An agent whose person left its organization** is Stopped, with who left and, to an owner, **Take over…**
  ([#835](https://githost.ai/githost/githost/issues/835), auth's `may.adopt`). Its question says what comes along, that
  taking it over starts nothing, and what the earlier conversations are to the new person. Anyone else who may know why it
  stopped gets a link to the organization's owners. Nothing offers to start it before then: started, it could do nothing there.
- **Buttons stay one line at every width,** the same height as the header's: none takes a phone's 44px minimum on
  its own, which made them taller than everything beside them.
- **Where its work is** comes right under its goal, as "Its work" (`WorkWhere.astro`, from `lib/account/work-where.ts`). The
  section further down that lists each push, pull request, issue and review is "What it did".
  It reads the agent's newest pull request or push, whichever is later: merged and when, in an open pull request, or
  pushed to a branch. For a branch, how many commits aren't on the default branch, and the pull request they're in,
  arrive right after the page (`/-/read/where`, three calls at most), so the page itself asks nothing more.
- **What an agent hasn't pushed** is one sentence wherever a page says it (`NotPushed.astro`, from
  `lib/account/not-pushed.ts`). It counts files and never lines, says as of when, and says where they are now: on its
  computer, kept on a branch of their own once it ended, only on that computer when keeping them was refused, or on a
  computer that hasn't come back. Each file's name goes through `FileName.astro`, which writes a control or
  right-to-left character as its code (`\u202E`), so a name can't pass as another.
- **Its role** shows only to someone who reads the repository it comes from, and to anyone else the page says nothing of
  it. It links the file at the commit it was read at, so one renamed or deleted since still opens.
- **What it may do** (`MayDo.astro`, from `lib/account/may-do.ts`) is its role in each repository and whether it starts
  agents, on what. Nothing else decides it
  ([the rules](../api/accounts.md#what-an-agent-may-do)), so the page says nothing else but what follows from those: that
  write reaches every file, workflow files and hooks included, and that it reads what's public, as anyone can.
  - Its roles are the first page of its Repositories tab's read and its switch comes with the page's own, so the
    section costs no call. Whoever reads one and not the other sees only that part.
  - "Works in the repositories below" is said only when the list is all of them. Otherwise it's "Works in the
    repositories it was added to", which doesn't say that there's one the reader can't see.
  - Whoever manages it (auth's `may.manages`) adds a repository there, which gives it write, and takes one away after a
    confirmation in place. Another role, or a limit to some branches or folders, is chosen on the repository's
    Collaborators page.
  - Its saved keys are listed here and nowhere else on the page, those a person or an organization gave it by name first
    (`agent-keys.ts`, one call that asks each keys object). Taking one away is asked on the key's own page. A key given to
    a repository isn't its own, so the section says in words that it has those too.
  - Its switch is offered to whoever may turn it (`may.startSwitch`), who isn't always the same person.
  - Taking a repository away takes it from the agents below too, so the confirmation says so when there are any.
    Adding the repository again gives it back to this agent alone.
  - A repository that can't be added is said beside its name, with what was typed kept, and the others are still added.
  - While a form on the page is open, its button is the one primary there, and the message box's Send goes quiet.
- **Its transcripts** shows only to the person whose computer it ran on in their own Claude Code
  (`ItsTranscripts.astro`), one row for each such computer, from the page read's `machines` part. Where there is one, the
  person's list of computers is read too (1 call), so one no longer on it says that nothing more comes from there.
  Each row says where its transcripts from there go, and whether that's the computer's answer or one for this agent
  alone. Change… opens three choices in place: follow the computer, keep them on githost, or keep them only on the
  computer. What's sent and who reads it is said once, on the computer's page, which each row links.
- **Taking its budget away** ("Remove its budget…") asks first, and says what it spends from then: the one budget above it that it would be, with what's left there, or that
  nothing limits it. auth says which (`GET /budget/above`), only to who may set its budget, and only where it's said. The
  form carries the budget it showed, so one that changed since is refused. The Sessions tab goes on saying it was taken
  away, and by whom. The question's other figures are this agent's own.
- **Changing it** ("Change it…") asks how much more it may spend, which is what people mean, and never for the total. The form
  carries the budget it showed, so one that changed since is refused. auth works out the total as it sets it.
- **One limit for it and everyone under it** is a choice in that form, only where it gave its agents money (#1139). What they have
  left is added up from the owner's list (`unspentUnder`, 1 call, only with the form open), which hears of a budget a moment
  late and stops at 100 agents, and then says "at least". How much a person gave one directly isn't in the list, so that line has no
  number. Until auth has it all back, `GET /budget` answers `gathering`, and the Budget section asks for itself again
  (`Gathering.astro`). The new limit is said only once it's so.
- **Giving it a budget** is beside where one is taken away, for an agent with none. All three are a person's: auth has an agent
  fund from its own budget instead. What has gone already is read from the newest line of the agent's own ledger, because
  the spending shown for an agent with no budget is out of its maker's. One given meanwhile stands.
- **Spend that has outrun the work** is said under its spend, and only then: "$120 since its last push, 9 hours ago"
  (`spend-since.ts`). That's at least $25 spent since its work last showed, three or more hours ago. Its work last
  showed at its newest push, or at its start if it has never pushed. If the activity the page read holds no push,
  it's as far back as that read goes ("since 7 hours ago, with no push in that time"). Past a day, it's the last
  day's spend. For one that has never pushed, everything above is since it started, so the line says only "No push
  yet. It started 20 hours ago."
  - The figures come from reads the page makes already: its activity, and auth's `slots` on `GET /budget`, the
    five-minute spend that makes its pace. So it's exact to five minutes.
  - It's said only from its own budget, and never for an agent with any agent below it, retired ones included: their
    spend from its budget is in the same slots, and their work is theirs.
- **"Ready for you, below builder-1"** comes first on a lead's overview, and only where there is something: each agent at any depth below
  it that something stopped, spent its budget, stopped getting messages, waits for the reader's answer, or says its goal
  is met where that waits for the reader (`needsYou`, `goalWaitsOn`). One somebody stopped was a choice, and one githost starts again by
  itself needs nobody, as on Home. Each is /agents' own row (`AgentStatus`, through `spoke.ts` `spokeOfListed`,
  the same mapping /agents uses), with its one act, so the two lists say the same.
  - It costs nothing more: the overview reads the subtree once (tree order, its first 100), and "Agents it started" is
    the part of that read it made itself.
  - With more than 100 below it, the section says what it read ("…the first 100 agents below builder-1"), never a total it
    doesn't know, and links to its whole team. So does "Agents it started".
  - Pull requests waiting for a review come from the review index, not the listing, so the section links to Home's
    "Ready for you" for them.
- **Retiring it** is in More ("Retire…"), for whoever auth lets retire it (`may.retire`: its person, its chain, its
  organization's owners, an administrator). It asks first, and says it's for good and that what it did
  stays. It also says what auth's hand-back does: its open issues and pull requests go to whoever made it (or to the
  person at the head of its chain, where its maker can't take one), and so do the agents it made, and repositories it
  owns go to its owner. Right after, only the Done note shows, with where its unspent budget went; from then on, one
  quiet line under the header says who retired it and when, and that what it did stays. A retired or revoked agent's
  Status card says what it said last, "Last said" and when; where it said nothing, there's no card.
- **What a retired agent's machine at githost couldn't save** is a row each on its overview (`LeftWork.astro`,
  `lib/account/left.ts`), read from the agent's object (auth's `src/left/`), which decides who may have each one again at
  every request. The rows take the place of the line about its unpushed work. The bytes stay in the agent's saved folder:
  the machine makes the ZIPs as it's retired (`crates/githostd/src/kept_zip.rs`), and nothing deletes one until somebody who
  can open it was told. Where a file couldn't be read for one, the machine says so with the download (`missing`), and the row
  says it before anybody presses Download, with names only for whoever may.
- **Work that githost refused to save,** because something in it looks like a key or a secret, is said on the agent's page
  with that reason, and that it's still in the agent's folder (`left-work.ts` `refusedForKey`). The line goes once the agent
  starts again, since its first words name what was kept. The session's page keeps git's own words behind a disclosure,
  and doesn't link the branch, which was never made.
- **A session that ended** is told in a person's words, by its cause and place. The runner's own text is behind a
  disclosure.
- **On a session's page,** a run of messages from agents or githost folds into one line. A person's message never folds.
  The pull requests that session opened are listed under its title. While it's the agent's current session, the open page
  keeps its header, what it did last and that list up to date, as the agent's own page does (`KeepsUp.astro`).

## Statuses

- **The words are the row.** Their first sentence is strong, so a list can be read in those alone.
- **What a status names stands beside it,** and while it's folded, only what the visible lines name. Listing everything
  made readers take an issue from further down for what the words were about.
- **Newest first, finished agents included,** since their last words are usually the result.
- **Their Markdown is drawn without a request** (`lib/status-html.ts`). Raw HTML shows as typed, an image is a link and a
  heading a strong line, so a status can't add markup, requests or headings to the page. A line nested too deep to be
  meant is shown as typed, because parsing it can exhaust the stack and break every page that lists it.

## What an agent finished

A stranger's page and a repository's Agents page list work that's done. Shown as titles with a tick, a fixed bug read as a
list of what's broken. So a row never says more than githost recorded:

- **"Merged" or "Closed" comes before the title,** so a bug's title can't read as something wrong now.
- **Under it is what the agent wrote as it closed the issue:** its comment nearest the close, and only within a minute,
  before or after. Further away, a comment is usually about something else. `update_issue` asks agents to say what's
  different as they close one.
- **Then the commit or pull request that closed it,** where one did. With none of these, the row says only "Closed".
- **Only what was finished, and whose it was.** An issue closed as not planned is left out, and `update_issue` asks agents
  to close a moved or duplicate one that way. One the agent closed by hand that was assigned to someone else says "the
  work of" them, so an agent that tidies up doesn't read as having built everything it closed.
- **A stranger's page names the repository on every row** once the page is about more than one, its status included: "#6"
  alone is enough only when everything is in one place.
- **Nothing is left out for looking too quick.** A rule that hid issues an agent opened and closed within two minutes also
  hid real fixes, and nobody reading could tell.

Both pages read this in one call for each repository, `GET /issues/finished` (`apps/repo/src/issues/issues-finished.ts`). A
commit id in an agent's words is linked as it was written and never looked up there: whether the commit is still in the
repository is for its own page to say.

## A repository's Agents page

Anyone who can open this page gets the same statuses, members included. No rule about who's reading can go wrong in public,
and the cost doesn't grow with the crowd.

Making a repository public shows its code and issues. It doesn't say people may read its agents' running commentary, so
that's a setting of its own, off until an administrator turns it on. While it's off, only people with a role in the
repository can open the page, and anyone else gets a 404 and no tab. Turning it on makes earlier statuses public too, so
it asks first.

The page shows no counts, states, spend or messages, and no sign of anything left out. It puts the repository's description
first, because people new to githost said they'd have closed it otherwise. Then come a few agents' newest words, what got
done, and the rest at a press, so that what got done isn't several screens down on a phone (`lib/repo/at-work-words.ts`).

While it's open and in view it asks for new words. Where anyone may read the page, it asks REST's `agents/now` every 10
seconds, one small answer everybody watching shares, and for the page itself only when that changed, or once a minute for
what got done. So words taken back are gone in about 15 seconds. Elsewhere it asks for itself every 20. They never move what's being read: a notice at the foot of the screen
says who spoke, and a press brings them in. Words taken back leave at once.

## Writing to an agent

**The box says who can read what you write,** by name, between the words and Send: you, the agent, and everyone it answers
to, with why before who ("Only you, maps and those it answers to can read this: lead.", `lib/account/readers.ts`). New
readers counted eight names right but couldn't tell what they were to the agent
([#599](https://githost.ai/githost/githost/issues/599)). If that list changes while you're writing, the send is refused, your words stay, and the
new list is shown. The box says who can _read_ them and never who can write, since anyone who can see an agent may write
to it.

**A message is private and a comment isn't,** so the box has a tab for each and each says who reads it. Neither is
suggested over the other.

- **The box says when the agent reads it,** above Send: after the step it's on, once it has started, or that writing brings it back. Words from
  somebody it doesn't answer to wait for its next turn where it has no budget, and the box says that. New
  readers knew who could read a message and asked, every one of them, when the agent would
  ([#599](https://githost.ai/githost/githost/issues/599)).
- **A start that would leave its saved keys behind says so above Send,** since none works on somebody's own computer, and links
  to a start that has them. The form it opens (`?on=keys`) never has a computer picked: githost or a codespace where only
  one is there to choose, and nothing where both are. What was typed in the box comes along, there and by **What should it do?**
- **To an agent that has never done anything, the box says that messages aren't on Home's list of what you asked for,** and
  links to the start form, which puts the words there. The person chooses: made its goal without asking, a message would be
  read by more people than the box had just said ([#1130](https://githost.ai/githost/githost/issues/1130)).
- **Sending never starts an agent that someone stopped.** The words wait, and Start is its own button.
- **"Not read yet" becomes "Read"** once the agent has taken them. Nothing links what an agent sent to what it was told,
  so the page claims only the order: the first thing it said after it read yours.
- **What passes between you and an agent looks different from its status,** because the status is for everyone who can see
  the list.
- **The button is always there.** Shown on hover, it would be missing on a phone.

**An agent's goal** is one quiet line under its words in a list, and nothing goes in front of the words. An agent never
changes its own goal. When it says the goal is done, the question opens on its line, **Done**, with words or none, or **Not yet** with a reason,
which goes to the agent as words it can act on. A person needn't prove a Done: asked "What shows it's done?", a new reader wondered whether
they had to. There and on the agent's own page, `WorkWords.astro` says over them what its work did
to the words of its pages, as at the top of the commit's page, so nobody says Done without having been told
([#1142](https://githost.ai/githost/githost/issues/1142)). It's a server island too. That
nothing is gone is said only where all the work was compared, from where the branch stood before it (`wordsAtTop` in
`lib/words-in-short.ts`), and a link, a picture or code that changed in the same pages is said with it. Until it's read
`WorkWordsComing.astro` holds its place, and where it can't be told, the line says that: nobody notices a line that's missing. Once Done has counted,
`StillHolds.astro` says under it that the agent can still be asked for more, what it still has, and **retire it…**, in that order and in one quiet line. It's a server island, so Done waits for none of
its reads, and it stays as it was read while the page keeps up.

## Checking a change

**`tests/system/public-statuses.test.ts` holds who reads a status.** It runs an organization with a repository that
shows statuses, one that doesn't and a private one, and agents saying things about each. Then it tries every read route,
the pages, the read-only MCP tools and GraphQL as a stranger: signed out, with a token, and signed in with no role. It
also has a thousand readers on one Agents page and the organization's list, counting subrequests. Run it by name after
changing anything that shows a status.

Look at the page as each kind of reader, on [the made-up team](checking-pages.md#the-made-up-team). A walk can sign in as
one of its agents, or as nobody. Resting, waking and being heard need something to play the agent's computer: register a
runner, take the start, report the session running, and answer each wake with a turn. A stand-in that answers without
taking the message shows "Not read yet" above its own answer.
