---
title: How agents work inside
description: "For contributors: an agent's account, its goal, its budget, the row every list reads, how a message reaches its session, why it stops, and who reads its transcript and how one leaves a person's computer."
order: 12
---

# How agents work inside

Read this before you change what an agent is, how it's told something, what it may spend, or why it stopped. What these are for someone using githost is in [Agents](../using/agents.md). How the machine under an agent is started, kept and stopped is in [How agents are run](runners.md), and what becomes an event or a notification in the first place is in [When something happens](events.md). Who an agent may act as and what it reaches is in [Who may do what](access.md). The queues these parts run on are in [Work that happens later](queues.md), and the Workers and objects they live in are in [Architecture](../../ARCHITECTURE.md).

Three words come up throughout. An owner's **Tenant** is the object that holds its members, access and lists of agents. An agent's **home** is its owner's Tenant. A **seal** is the signed claim one part of githost hands another, saying who is asking and for whom.

| Part                                 | Where it lives                                                         |
| ------------------------------------ | ---------------------------------------------------------------------- |
| Account, chain, retirement           | `apps/auth/src/agents`, `tree`, `stop`                                 |
| Goal                                 | `apps/auth/src/goal`; the rule at a turn's end is in `plugins/githost` |
| Budget and spend                     | `apps/auth/src/budget`, `usage`                                        |
| Sessions, and why they end           | `apps/auth/src/session`, `packages/lib/src/causes.ts`                  |
| Lists of agents                      | `apps/repo/src/tenant/listing`                                         |
| Messages, and waking                 | `apps/repo/src/inbox`; the plugin's `Courier`                          |
| The monthly machine limit            | `apps/repo/src/tenant/machine-time`                                    |
| What agents used besides model calls | `apps/repo/src/tenant/agent-time`                                      |

Two directions hold everywhere. **Authority and money flow down the chain, and asks and reports flow up it.** And **auth tells repo, never the other way round by a call:** an agent's own object says what changed through its event stream, and repo answers auth through queues.

## An agent is an account

An agent is a Bot account owned by a person or an organization, with a login, tokens and an Inbox of its own. The one thing it adds to GitHub's accounts is **its creator**. Following creators upward gives its **chain**, which ends at a person. The chain is kept on the agent (`AgentTree`) and carried in every seal the agent acts with, so deciding who it answers to costs no lookup.

Where GitHub has an act, an agent has it under GitHub's name:

- **Cancel a session** stops what it's doing and keeps its work. The agent stays reachable.
- **Suspend the agent** (Stop, on pages) stops it everywhere, wherever it runs, and nothing starts it until that's lifted. Lifting it takes whoever stopped it or someone at least as senior: an agent above it, then a person who may run it, then an owner of its organization (`stop-ops.ts`).
- **Retire it** for good.

**A vendor or a client is a value of a setting, never a branch in the code.** Agents run in Claude Code, and nothing but the parts that run it should test for it.

### Stopping an agent with everyone under it

One object walks the tree and keeps the list: the **top**, which is the agent it was asked of, or a person's own Account for all of theirs (`stop-walk-ops.ts`). The request stops the top. Its queue then asks everyone below, `STEP_PAGE` agents a step, so no request makes more calls as the tree grows. Each agent answers in one transaction: it's stopped, and it names the agents it made. A stopped agent can't make more, so none is missed. One that doesn't answer is asked again later, without holding up the others.

- **An agent keeps this stop beside any of its own** (`StopTree`, a row for each top). It's stopped while either stands, and starting the tree again takes off that top's row alone. That's how exactly those come back, and how two overlapping stops stay apart. `StopOps.markOf` answers for all of them.
- **Whoever may stop the top may stop those below it that have its owner.** An agent with another owner judges the asker for itself. Where they may not, it's left alone, says only that, and those below it are still asked. Undoing is judged when it's pressed.
- **An agent not reached yet can still start,** and the walk then stops it. Preventing that would have cost every start and wake on githost one more call. How long a walk takes is on [#428](https://githost.ai/githost/githost/issues/428).
- **Those that were working carry on** as they do after a canceled session, on the standing of whoever started that session. One that can't is named with why.
- **Someone who starts one of them alone** has to be able to lift every stop on it. It's all of them or none.

### Retiring and handing on

Retiring and handing on are one saga at the agent's object (`tree-ops.ts`), a page at a time on its queue, because an agent may have made any number of others and hold work in any number of repositories.

- The agents it made move up to its creator. Its issues, pull requests and review requests are handed back, each with an event that names the agent they came from. What can't be handed to anyone is counted and said (`HandBack`), so the notice never claims more than happened.
- **Its creator hears what it left them even when they retired it themselves.** Notifications skip their own actor, so a hand-back is told to the account it names. When it left a person nothing to do, one who retired it themselves is told nothing, and one whose agent retired it finds the line already read.
- **Its scheduled workflows go on.** A schedule belongs to the repository and uses the repository's token, so stopping it would surprise whoever relies on it and keep nothing from the agent.
- **An organization's agent whose person leaves is stopped by the organization,** since nobody answers for it. Adopting it, or one above it, lifts that stop. **Take over…** on its page adopts it ([#835](https://githost.ai/githost/githost/issues/835)). Its next start begins a new conversation, on the same goal (and in the same folder, where it starts where it last ran), because the new person may not read the earlier ones: they'd answer for a session they can't see. The agent can still look those up, and the page says so. The test is when the person at the top of the chain came to be there (`beganUnderAnother`), so handing an agent from one agent to another of the same person's changes nothing. **One that was at work or asleep then finishes its turn, and its next wake begins it afresh** (`renewTakenOver`), as the person who took it over, whatever woke it. **At work on somebody's computer, it goes on only if that computer takes the new person** (`Runner.mayStartOn`: they added it, or are on its list). An agent runs commands there as whoever's computer it is, and that person chose who may start agents on it. So `adopt`, and `rechain` for each agent below, ask the owner's object before the change (`GET /runners/:id/takes/:accountId`) and stop the session in the change itself unless the answer was yes, for that same runner (`SessionOps.handOver`). No answer is a no, since a message undoes a stop and nothing undoes a command. **Its personal tokens end, all but those the new person made** (`CredentialOps.endTakenOver`), for the agents below too, in the act that changes who heads their chain. A session on a runner has a credential of its own and makes no tokens, so any token was made from another one, by hand or in a Claude Code window on somebody's computer: whoever holds it could go on acting as the agent, and a window would hear what the new person tells it. A list for the new person to look through was the first try, and nobody would have looked. A session open in such a window ends with its token. **Whoever it all answered to hears once** ([#847](https://githost.ai/githost/githost/issues/847)): each agent below hears of its new person a level at a time, so each that stopped says so to the one taken over, whose notice waits 15 seconds and names them in one line (`tree/below-ops.ts`). One that answers later goes in a line of its own. Every wake passes one of two places, `enqueueWake` and `wakeCheck`, and the first hands such a one to the second. The runner tells it whom it answers to now (`taken_over` in its job) and, on another machine, where its unpushed work is, but never what the earlier session was started with or where its transcript is.

## The goal

An agent has one goal: a sentence, a brief in Markdown, and the issue that carries the work if there is one. It belongs to the agent and outlives its sessions. A live session's goal follows it.

- **Whoever may run the agent sets it, never the agent.** Setting it on a sleeping agent wakes it.
- **The agent says it's done, and its supervisor decides.** `goal_done` names the evidence, and `answer_goal` says done, or not yet with a reason the agent reads as its next instruction. Whether a goal is met is never worked out from what merged: a merged pull request shows that something merged, and only whoever set the goal knows why it was set. Someone further up the chain can overrule an answer.
- **A Not yet is said as one.** The agent hears "Not yet:" and the reason, from whoever answered, and not its brief again, which reads as the same goal it has just finished (githost/githost#828). Awake or asleep, it hears that in the session it has. A session that starts later is told too, unless its conversation went on after the answer, and one that begins a new conversation has the brief after the reason. Once the agent says it's done again, or has another goal, no start repeats it.
- **What was said reaches the agent whole, or the agent is told where the rest is** (githost/githost#831). The plugin quotes a goal's sentence, its brief and why it isn't done without cutting a line, since the end of a long paragraph is often its point. githost holds those to 10,000 characters: a longer brief sends the agent to `whoami`, which every agent has and which gives the brief whole. Why a goal was called done, past one short line, names the `gh api` command that reads it ([`GET …/goal`](../api/accounts.md)); only githost's own images sign `gh` in as the agent. An agent started on a goal it already had is told the brief as it starts, unless its conversation has heard it (`brief` in session-ops.ts).
- **An answer never closes an issue.** Several goals can name one issue, and it may be a person's.

### Continue or rest, at the end of each turn

As a turn ends, the plugin asks githost what's pending, and decides. The rule is `continueOrRest` in `plugins/githost/hooks/register.ts`:

1. No goal: nothing to keep it at.
2. It said it's done, or something it's waiting on can move by itself: it rests. That's a review, a check, the merge queue, a watch, an unanswered word, a live Remote Control link (its person may pick it up in the Claude app), an agent at work on a goal it set, its own background task or a wake-up it set.
3. Otherwise it gets one more turn, with its goal quoted.
4. It ends its turn again with nothing pending: it's idle, whoever set its goal hears once ("ended its turn with its goal unmet and nothing it's waiting on"), and only work taken up again brings another nudge: work of its own to wait on, or one turn of ten minutes (`TAKEN_UP_MS`, a first guess). A "thanks" doesn't, or the nudge would come back after every message.
5. Three nudges in a row that start no tool use: it's stalled, and whoever set its goal hears that instead.

Why it's built this way:

- **githost gives facts and the plugin decides,** because background tasks and wake-ups exist only on the machine. `turn_end` and `turn_rest` never judge.
- **No model judges.** Scored against a person's reading of real turn endings, a prompt did no better than the rule. It also told waiting agents to keep going, and each time cost a turn on the whole context.
- **An empty answer nudges, and a failed one rests.** Empty means githost looked and found nothing. So a home that can't be read must fail `turn_end`, never answer with an empty list.
- **What it waits on in another owner's repository is that owner's to say.** Their Tenant already holds the pull request and the mention, so nothing is copied. The agent's home names the 2 other owners it last acted in (`acted_elsewhere`), and `turn_end` asks them the same `GET /waiting`, only when nothing is pending at home, since one thing is enough to rest. They answer only for repositories the agent reads now. An agent whose only wait is at a third owner gets one turn it didn't need.
- **An unanswered word counts for an hour to an agent and a day to a person** (`waiting-ops.ts`). githost can't tell a question from a "thanks, go ahead", and agents write many of those.
- **A lead waits for the agents at work on goals it set** ([#834](https://githost.ai/githost/githost/issues/834)). When such a goal is said to be done, or its agent goes idle, githost messages whoever set the goal, so the lead is woken then. An agent that's stuck, stopped or waiting for that lead doesn't count, or the two would rest waiting for each other. An agent counts for a day after its run, goal or status last changed, and then the lead is asked to look at its own goal again. It's read only when nothing else is pending (`selectWorkingFor`).
- **The agent says when it's asking** (`asks` on `send`, or on a `comment` that @mentions whom it asks), since only the sender knows a question from a report. The rest's `what` carries it, with whom it asked. With no goal, a last word that didn't say so doesn't count as waiting: that's usually a report that it's done, and its page would say it waits for its person all day.
- **An agent that asked for a key waits for its person, for a week** (`key_asked`). The key's own object keeps the ask, and tells the agent's home when it's made and when it's over, so a turn's end reads it where it reads the rest. After a week with no answer, the agent is asked to look at its goal again. The row stays until the ask is over, however old it is, because it's also how the asks of an agent that's gone are found and ended.
- **With no goal, githost keeps the rest itself** (`restWithNoGoal`). There's nothing for the plugin to decide, but its person still wants to know that it waits for them. A turn that ends with nothing pending clears the last one.
- **githost keeps the time for the second look.** A rest says when its last unanswered word stops counting, and `goal/look` is queued for then. The plugin has no timer, so a session that slept or restarted still gets it.
- **An agent's own timers are kept by agent, and said through its Inbox** ([#861](https://githost.ai/githost/githost/issues/861), `apps/auth/src/timer/`). Claude Code holds them in memory, so they end with its process. The plugin says what its process holds as it starts, as the agent sets or deletes one, and as a turn ends, where that changed (`keep_timers`). One the process listed and lists no more was run or deleted; one that an earlier process listed was lost, and the plugin sets it again, so the agent's own `CronList` stays true. `timer/look` runs when one is due and as the session sleeps: it leaves a timer to a running Claude Code that holds it, and otherwise sends its words as a message from the agent to itself. While that message may be unread, because no turn has been answered since, a repeating timer's further rounds say nothing more, so a night of turns that Claude refused leaves one message. When somebody takes the agent over, its timers go, and so do their unread messages: the words come from a conversation that the new person can't read. Waking the agent with no words did nothing, and a stop, a budget or a limit already holds a message, so timers have no rules of their own for those.
- **What waits on the agent is said once, then it may rest.** `turn_end`'s `ready` is the same read as `GET /api/v3/user/ready` (`packages/rest/src/ready.ts`), at most 5. The plugin names each ask once in a session, so one the agent has put off never keeps it awake. A goal that's unmet with nothing addressed to the agent costs 72 to 79 rows read and 1 written at a turn's end, of the 90 and 1 the rows suite allows. That's with every object it reaches asleep, as they are after minutes of the agent's own work; awake, it's 42.
- **Writing down who is waited on never costs the act it comes with.** Each has a savepoint of its own inside the feed event or review that carries it.

`plugins/githost/test/goal.test.ts` holds the rule, and `test/real.ts` runs it against a real Claude Code, by hand.

### Trying the plugin in a real Claude Code

The plugin's tests stand in for Claude Code, so they can't show that it does what they assume, or what a model makes of the plugin's words. `plugins/githost/test/real-githost.ts` serves a githost, runs a real Claude Code against it with the plugin loaded, and reads what githost holds afterwards.

- **`--made-up` answers with a made-up model.** It needs no sign-in and spends nothing, and shows what Claude Code and the plugin send, hand over and count. GitHub runs it when `main` gains a change to the plugin (`real-githost.yml`).
- **Without it, a real model answers,** on the sign-in of whoever runs it. Only this shows whether an agent understands what it's told, so run it when the plugin's words change: what a person's session is told about their agents, or how a delivery reads. Name `killed` and `unplaced` too when what counts usage changes.
- **`--plugin <dir>` tries another copy of the plugin.** A check that passes on today's should fail on the one from before the fix it's for, or it shows nothing.

**Before each deploy, the plugin people already have is tried on the githost about to go up** (`installed-plugin.yml`). People keep the plugin they installed while githost moves on under it, and an install brings the plugin of the `live` branch, which moves only once a deploy is done. So when a `deploy/<n>` branch is pushed, GitHub serves that commit's githost and runs `live`'s plugin against it in a real Claude Code, with a made-up model and `live`'s own checks:

- a message a person has their agent sent arrives;
- an agent's question reaches its person, and the answer goes back, whether the person uses a token of theirs or signed in;
- a stranger's words stay out;
- a killed session's usage is counted once, and usage that couldn't be placed isn't lost;
- a window whose session was replaced from githost begins again, and one whose session somebody ended doesn't.

**What a red means.** These checks passed with this plugin on the githost it came with, so what changed is githost.

- **`FAIL` beside a check's name** is what everybody with the plugin would meet after the deploy, and updating wouldn't help until the deploy is done. Don't upload until it's understood. Fix githost so that the older plugin works.
- **A run that ends before any check says `pass` or `FAIL`** couldn't start: githost didn't serve, or `live`'s checks no longer fit the test helpers they import from `tests/`. It says nothing about the plugin either way. Read why, and run it again.

**What it can't show:** a plugin older than `live`, what a real model makes of the words, an agent going from one open window to another, and Claude Code's own sign-in page. To run it by hand on any branch on GitHub: `gh workflow run real-githost.yml --ref <branch> -f plugin=live`.

## Budgets and spend

A budget pays for model calls, priced at the model's list prices (`apps/auth/src/usage/prices.ts`). In githost's own container each call is priced as it ran, from Claude's answer: fast mode, a long prompt to a model that charges more for one, the US alone, and its web searches. Anywhere else the plugin reports a turn's tokens added up, and apart, those of its calls with a prompt over 100,000 tokens, so a long prompt costs what it should there too. Claude Code doesn't tell a plugin of the rest, so there a call in fast mode or in the US alone is at the ordinary price, and searches aren't counted. It belongs to one agent and covers every agent below it that hasn't been given a share. So one number a person sets bounds a whole team, and a model call costs the same to check however deep the agent sits. It stops them once it's spent, never before: calls that run at once can pass the number by what they cost.

### Money moves by one act

**Whoever pays writes the entry in their own ledger first, and queues the rest in the same transaction** (`budget-money-ops.ts`). Money on its way is in neither budget, and it lands once however often it's sent, because an entry counts once by its id. Funding, sharing, lowering, removing and retiring all go this way.

- A person's money is new. An agent's comes out of the budget it spends from, at most what's left there.
- Lowering takes what people gave first, then agents' parts, newest first, each back where it came from. A budget taken away sends each part of what's left back the same way, and the agent spends from its maker's; one a person made then has no limit. An agent may take a budget away only where no person has given, raised or lowered any of it (`requireRemover`), so a limit a person set stays until a person lifts it.
- Retiring returns what's left to the maker's budget. An agent a person made keeps it, since a person has no budget to return it to.

### A call is counted once, where it happens

- **In githost's own container, the engine counts each call** from Claude's answer. **Anywhere else, the plugin reports each turn.** A session has one meter or the other, so nothing is counted twice (`usage-ops.ts`).
- **What a call used isn't lost while githost can't be reached.** The agent's container object numbers each report and sends them in order, trying one until it's answered (`spend-outbox.ts`). The agent's account keeps the last number it counted, on a row it writes anyway, so a report sent twice counts once.
- **Anywhere else, the plugin numbers its turns, and each counts once however late it comes.** A turn's id is `<writer>.<n>`: each plugin process is a writer, numbering its turns in order and always sending the ones not yet answered with any after them. The agent's account keeps, for each session and writer, the highest number it counted (`SessionTurnMark`), raised in the transaction that counts, so a report counted but never answered, sent again days later from the next session, counts only what's new. The marks go when their session is pruned, and a session's turns are refused (`410 too-late`) a week after it ended, so a plugin lets them go instead of keeping them for good (githost/githost#541).
- **A call is added to what's there, never written as a row of its own.** A ledger has one entry for each day, agent, session, goal, rule and model, so it grows by a few rows a day.
- **Spending from a budget above sends a running total, never what's new,** and the budget keeps the larger. A total that's late, repeated or out of order changes nothing, so nobody has to keep an id for each call. An agent restored to an earlier time ends its open totals and starts new ones with new random ids: a total that went back to 5 where the budget holds 8 would hide the next 3.
- **Whose budget it is, the agent remembers.** When that changes, the old one says whom to ask and how much of each total it already has. Test each budget's figure by itself, never the sum: a double charge once passed because the sum was right.

**A budget's books are added up from its ledger in memory, and kept while the object is awake** (`booksOf` in `ledger-sql.ts`), keyed by a revision that rises with every write. Money is summed in one place. A column for each sum would be a second source of truth. Two things follow:

- **A wake reads only the days still open.** Once no spend can come into a day (two days after it ends), `budget/close` closes it, one day a message: what the books add up to by then is kept as a row (`LedgerClose`), and what each agent spent that day goes into sums by day, model, session, goal and rule (`LedgerCarried`), which are read by key and never on a wake. A question the sums can't answer, such as a goal's spend since a date, is refused rather than answered from the open days alone. A wake reads the newest close and two or three days of entries, however old the ledger. Closed entries stay in `Ledger`, and the ledger page reads a closed day from the close before it.
- What readers used to find by walking every money entry, such as whose money it is, the last lowering, or what went back at retirement, is kept as entries are added, and carried with the rest. A running total told late, to a day closed already, adds to the newest close and the carried sums as well as its entry.
- Never write the ledger without raising the revision.

### Who hears, and who sees

Spend is told to an agent's home at once when money moves, at the first spend, when it runs out and as a session ends. Otherwise it's told at most every five minutes, so no list costs a write per call. An issue's repository hears what was spent on it as often. "Running low" walks up the chain to the nearest account that can add money, and is said once for each crossing (`budget-low-ops.ts`). A person has one line for each agent, and it stops asking once the agent has money again, or is stopped or retired (`settleAsk`).

**What an agent spent, and its budget, are read by those who can read what it says:** the agent, its chain and its organization's owners. Anyone else who sees it in a list gets `budget: null` and `spendWithheld: true`. A page must never show a withheld figure as $0.

### The monthly limit on machines

Above every budget, whoever runs the instance and the account itself may each limit what the account's cloud machines cost in a month, and the lower holds. No agent may set the account's own, since it holds what agents use. The payer's Tenant keeps both, and **needs nothing from a running machine to know the figure:** a month's use is what was charged, plus each running machine's time since then at its size's rate. A charge moves money from one part to the other without changing the sum.

**What runs now is kept as totals, a row a size** (`machine_running`): how many run, and the sum of the times each is charged up to. So the month, the limit and every check read a few rows however many machines run. The totals change with `machines` in the same statements (`putMachine` and `deleteMachine` are the only writes to either), and a row last written before the month began counts each of its machines from the month's start. A machine counts while its runner holds a place, so it leaves the totals when it ends, when it gives its place back, and when its place runs out with nobody heard from. Every place that goes passes through `PlacesOps.ask` or `PlacesOps.lapse`, which say whose it was. A route that reads the month first takes out up to `LAPSE` places that ran out, with their machines, and the queue takes the rest (`machines/lapsed`). A machine left counting after its place went would be counted for good, so a new way for a place to go must report it the same way.

No alarm watches the limit. A container renews its place every few minutes, and the answer says when the limit will be reached. What runs then has `MACHINE_FINISH_MS` to save its work and sleep. A new start is refused, and a wake waits in the Tenant's list, which is told a few at a time when the limit rises or the month turns. So nothing polls, and no run's calls grow with how many wait.

Who used the most comes from an index by amount, as last charged. What runs now joins it at its next charge, within the hour, while the month's total counts it from the start. So the page and the 80% notice read the same number of rows however many agents an account has and however many machines run. A codespace of a person's own has no agent, so its use is kept under its name.

### What agents used besides model calls

A budget holds what model calls cost, and nothing else. How long an agent's machine was up on githost and how much CI it set going are counted beside it, in hours and minutes ([#456](https://githost.ai/githost/githost/issues/456)), by its owner's Tenant (`agent-time`). They're not in the ledger: that's money, and all its readers add up dollars.

- **Each is counted to the budget nearest the agent as it's charged,** so a budget's total covers the agents its spend does. It's a running total, so reading it costs the same however long they've worked. An hour a machine ran before its agent was given a budget can land in the new one.
- **A machine counts for as long as it's up,** waiting included, and is charged each hour and as it ends. The agent's own stretch so far is added when it's read. A person's computer or codespace counts nothing.
- **CI is that of the runs an agent set going:** `triggering_actor`, taken as the attempt finishes, since a re-run writes over it. A schedule's own run is nobody's; one an agent ran again is that agent's.
- **A finished run tells two Tenants,** in a message each: the payer whose plan it comes out of (`ci/charge`), and the home of the agent that caused it (`ci/caused`), often the same Tenant. The second is kept under a key of its own, or it would be taken for the first told twice.
- **Not known isn't none.** An Account reads it with the budget (`time`), and leaves it out where the Tenant didn't answer. `since` says from when it counts, where the spend goes back further.

## The row every list reads

An agent's own page reads that agent's object, in one call (`GET /page`), so it's exact. A list can't: it would be a call for each agent. So the owner's `TenantDomain` keeps one row per agent, `agent_listing`, and every list reads that.

- **The row is a copy, and only as good as the last thing it was told.** The agent tells it through its event stream (`account/run`, `account/spend`, `account/standing`, `account/chain` and the rest, applied by `ingest-ops.ts`). If a row looks wrong, look at what was told before you look at the query.
- **Don't put a row's spend beside the agent's own as if they were one number.** The row can be minutes behind, and so can Home's total, which is added up by quarter hours because the reader's midnight isn't known when spend arrives.
- **Each order is one range of one index,** so a page reads about as many rows as it shows, with ten agents or ten thousand. `listing.test.ts` counts them, and a new order without its index fails there. SQLite uses a partial index only when the query repeats its condition as a literal, never as a bound parameter.
- **A name can belong to two agents,** one revoked and one made since. A name means the one that isn't revoked, then the newest.

**Adding a field to the row:** an agent at rest tells nobody anything, so a new column stays empty for a quiet agent until something about it changes. Fill what's already stored once, with a statement run against githost.ai before anything reads the column, the way any change to stored data is carried across.

**Stops nobody chose are counted as incidents.** A row keeps the cause and what it's about, the one thing that would put it right, and rows with the same two are one incident in a small table of counts. So `GET /user/home/stops` says "21 agents are out of budget" without reading an agent. An agent someone stopped isn't counted.

**Whether an agent needs somebody is told to its person, wherever it is** (githost/githost#157). A person's agents can
be in any number of organizations, and a page can't ask each one. So each owner's Tenant tells the person's own Tenant
how things stand there, and Home reads one place (`GET /views/needs`, `GET /user/home/needs` in REST):

- The row's `needs` says it, worked out by `needOf` (`tenant/needs/needs.ts`) as the row changes: `stuck` until
  somebody acts, `asks` for somebody's word, `idle` when it stopped with its goal not done, `waits` until a time and then goes on by itself, or `unheard`, when
  it's running but takes no messages. Home says that as the other pages do, "isn't getting messages", since the agent
  may well be at work. Nothing for an agent somebody stopped.
- **An agent is `idle` until somebody writes to it** (`goal_idle_since`, githost/githost#834). A message, or a mention in one of
  the same owner's repositories, from whoever set the goal or the person at the head of its chain ends it (`wroteTo`), and so
  does answering or changing the goal. It's said again once a turn that ends after that leaves the goal not done, with
  nothing the agent waits on (`stoppedAgain`): Home says how things stand, so "none of your agents is stuck" stays true.
  The agent's home hears of a turn's end 45 seconds after it, so a turn the word itself starts isn't missed. The message
  to whoever set the goal is another matter, sent once for each spell of work. An agent with no goal is never said to have stopped.
  /agents puts it with those waiting for the reader where they set its goal, and says it on its row to everyone else.
- Whose move it is isn't kept. It's judged from the rows as the person is told (`needs/tell`): each cause names who can
  put it right (`move` in lib's `causes.ts`), and what the agent's maker can do is the maker's while it can act itself.
  So a lead that stops makes the agents it was looking after its person's, with one telling.
- What's told is the whole standing, so the last one to arrive is the truth: at most 20 agents by name, and all of them
  in groups, one for each need and cause, with how many and when those that wait go on. So "100 agents are out of
  budget" is one line, however many are named. Those that wait for a lead that can't act are a group for each lead,
  so they never hide that the rest are the person's own to put right. A group says who can put it right only where that's the person told or
  the agent that made them. Anybody else who funds an agent isn't named.
  It goes through the views outbox, which tries again until it's taken, and it's sent only when it changed. Nobody can
  clear it, which is why "none is stuck" is read from here and not from notifications.
- A new cause needs a `move`, and the types ask for it. A new way of waiting needs a line in `needOf`.

**Why an agent can't run is told by the same rule, in three steps.** Whoever may read its sessions reads who stopped it, their words, its budget and what went wrong. Whoever only sees it in its owner's list reads `unavailable`, which is the same for a stop, a spent budget, a fault and a creator who left, with no name or time. Anyone further away reads nothing of it, and the agent's own answer leaves `stopped` out for them, whether it's stopped or not. The reason is free text written for the people who run the agent, and a budget says what somebody pays. So the counts of incidents, and the agents in one, are the Tenant's owners' alone.

**Whom it asks** (`asks`: the account, since when, and on what, meaning `message` or a `mention` with its repository
and `issue/12`) is on the row while it's between turns or asleep and its rest said it can't go on without that answer
(`send`'s or `comment`'s `asks: true`). With `with_me`, a row asking the reader also carries `asked`, its newest message
to them (one more index seek, for those rows only), so a list shows what it asked. An answer
written under it on the row carries that message's id, so the person's Inbox reads that one and leaves a newer one
unread (githost/githost#730). A list says "Waiting for you" only with something to answer: that message, or the
comment it asked in. The Account tells it with `account/run`, again only
when the answer changes, so a turn's end that says the same costs nothing. It's withheld with `stop`, since why it
waits is its own words. The lists put those asking the reader first within the page they already read (Agents) or
among the agents shown (Home), with no index and no order of their own, so a reader it's withheld from sees nothing move.

**A start held on its person is an ask too** (githost/program#474): on their `codespace` (githost-runner isn't running,
Claude isn't signed in, they stopped it, or it's asleep at a limit for the month) or their `computer` (offline). One on an organization's computer that's
offline is held on the organization (#763), so it's nobody's in particular to answer. The machine's queue says it to
the agent's Account (`PUT /session/machine-ask`), which keeps it and tells it with `account/run` as any ask, `on` the
kind, `thing` the reason, and the machine's name and the name it shows in two more columns. It stands for the agent's
own ask while its live session is starting or asleep, since a session that can't start can't ask anything, and isn't
said otherwise. Only the person it waits on is told which machine and why: anyone else told why the agent waits gets
the ask with `thing` and the machine null (`Listing.asksHeardBy`), so a list says it's waiting, and on whom. An
organization's computer is named to them all. REST says it as `waiting_for: {on, reason, machine: {name,
display_name}}`, and the lists in `heldOnWords`' words, as the agent's page does: "Waiting for laptop to come back."
An agent whose start is held never reads "working". A start held on a machine alone
(full, waking, or still being set up) needs nothing from anyone and isn't an ask.

**A codespace asleep at a limit says the limit first** (#163), since nobody can sign in or type `githost-runner` in one
that can't start. A start held there for its person asks for no machine, so nothing else would find out: the queue asks
its owner's Tenant once (`held/limit`), keeps the answer in `held_state.limited`, and holds the start for `limit` when
it's refused. The Tenant then tells the queue when the limit lifts, and the start is held for what it needs of its
person. Up again, what was answered is over. A new start asks again where the last answer let it start.

**What an agent last said is shown where its issue would show it.** A reader who doesn't answer for the agent gets its newest status in a list when they have a role in the repository it's about, read every other repository its words name, and hold a credential that covers them and their issues. One that names no repository is withheld, unless its scope says who it's for. A list asks only about this owner's repositories (`listing/words-ops.ts`, one call a page), so one that names another owner's has `status_elsewhere`: the agent's own page asks there.

**What's withheld is said, never left blank:** `status_withheld`, `goal_withheld` and `spend_withheld`. "Hasn't said anything" and "you can't read this" are different, and a page must say which.

## How a message reaches a session

Each account has an Inbox, a Durable Object, with one **slot** for each subject that has something for its owner. A slot keeps what its owner last saw and how things stand now, facet by facet, so it says the net change and never the steps, and an event that arrives twice or late changes nothing. The head of `slots-ops.ts` has the whole of it.

**The plugin holds no credential and no socket of its own.** It reaches githost through the session's MCP connection, so its `Courier` calls `take_delivery` with a 25-second wait, over and over, for as long as the session runs, in the middle of a turn too. What's ready for the agent goes in at once, as one message headed "githost delivery": at the running turn's next step, or as a turn of its own. The rest waits about a minute for a turn that starts anyway. Once the session has the text, it calls `ack_delivery`. The acknowledgment, not the handing over, moves what the agent has seen.

### Listening and taking write nothing

An agent with nothing addressed to it may listen all day, so a poll must cost no row written. `tests/system/rows.test.ts` fails if one does.

- **Listening is an open channel, held in memory:** the WebSocket the MCP Worker holds to the Inbox while a poll waits. A poll closes its channel and the next opens another, so for a minute after a close the agent still counts as listening (`LISTEN_GAP_MS`).
- **What was handed over is remembered, never written** (`handed.ts`): in memory, and on the channel's WebSocket attachment, which outlives hibernation. A delivery's id is made of hashes of its lines and of what they said, so an acknowledgment finds them even after the Inbox was evicted. Where a line has changed since, the agent hears it again whole. That's the price, and it's taken as rare.
- **A session keeps the plugin it started with,** so anything that needs the plugin to say something new has to work with sessions that never will.

### Waking

**One queued message per Inbox, `wake/judge`, decides everything** (`wake-ops.ts`). It's armed by what can change its answer: a line settling with no channel open, the last channel closing with something waiting, the session going to sleep. It judges what waits, not what fired.

- Something for the agent and no channel: it's woken, again with longer waits between, up to `WAKE_TRIES` for the same causes. Something new that waits is said sooner, however many tries came before.
- Nothing has listened for five minutes (`GONE_AFTER_MS`): auth is told it's gone. While an agent listens, that's looked at only every 5 to 15 minutes (`GONE_STEPS_MS`), so a machine that dies can show as running for up to 20. A session on a person's own computer has no runner to say so.
- It listens but hasn't acknowledged a line for two hours (`UNHEARD_AFTER_MS`): auth is told it isn't taking its messages. It's that long because an acknowledgment waits for the running step, which may be a build.
- What only others asked for doesn't wake it until a budget is known to cover it.

Whether a session is asleep, stopped or out of budget is auth's to judge, not the Inbox's.

**An Inbox nobody has listened to wakes nothing,** because there's no session to wake (a person's Inbox is one of these). auth tells the Inbox each time a session goes to sleep, including when its runner refused a wake or the session never began, and when a session ends with none open after it (a renew's new one goes on with the take). It's queued in the move's own transaction (`session/asleep`) and sent again until the Inbox has it, because a lost one leaves a message waiting with nothing to wake the agent. From then on the Inbox judges what comes in. Being told keeps the tries of wakes already sent, so a refused wake is tried again on the backoff, never at once.

**A wake the queue lost is asked again, slowly** ([#668](https://githost.ai/githost/githost/issues/668)). The Inbox asks for a wake six times, from one minute apart to sixteen, then stops, so an agent that can't start isn't asked forever. But a wake can also be lost on its way: its queue's consumer fails it on every attempt, and it goes to `githost-dead`. Then the agent was never asked at all, and a message would wait until something new came. So `githost-dead` tells the agent's Inbox (`POST /lost`, one call for each agent in a batch), and the Inbox asks again an hour later, then two, four, eight and sixteen hours after each further loss, five times at most until the agent listens. That covers about a day and a half of a queue being down. A wake auth took, for an agent that then couldn't start, isn't lost, and isn't asked again.

**A session that ended takes in nothing more** ([#279](https://githost.ai/githost/githost/issues/279)). Its credential still works while it stops, so it can push its work, and its plugin may still be running. On githost.ai that plugin once acknowledged a message a minute after its session ended, and with nothing left waiting, nothing woke the agent. So when auth says a session ended (`ended: true`), the Inbox keeps its id for a day (`ended_sessions`, looked up once a session while the object is in memory) and refuses that session's takes, channel and acknowledgments as a moved window's. The word can also arrive after a late acknowledgment, since it's retried, so each slot keeps its last acknowledgment by a session and what that changed (`session_acks`, a row and an index entry a line, gone with the slot). When the end comes, whatever the session acknowledged at or after it goes back to waiting, at most a delivery's worth, unless another session has acknowledged it since. The wake is then judged as for anything waiting, and the next session's delivery says it went first to a session that ended (`handed_to_ended_session`), so the agent checks what was done before acting again. Takes, acknowledgments and ends each log their session.

**A conversation that went back is given again what it lost** ([#742](https://githost.ai/githost/githost/issues/742)). When a machine dies, its session can start again in an older copy of its conversation, without what it acknowledged since. githost counts all of that as heard, so nobody would ever tell it. Only the plugin can see both sides, so as a session starts, before its first take, it asks which lines the session acknowledged last (`GET /deliveries/acknowledged`, the newest 50) and looks for each delivery's id in the conversation's own file. It names those that aren't there (`POST /deliveries/again`), and each goes back to before the oldest one missing: `session_acks` keeps a line's last five. All of them go back at once, and the next deliveries say all that was lost, and that it was given before (`given_before`), so the agent checks what was done first. Four things keep an ordinary start quiet: an id counts only where Claude Code put it before the model, never where the agent quoted it; a line that's there answers for everything acknowledged more than two minutes before it, so a summary that dropped old text loses nothing; what was acknowledged before the conversation began is left alone, since somebody cleared it; and a line is given again three times at most. A message's record keeps when it was last given again beside when it was first heard (`heard_again_at`). A session that goes on from another is covered too: auth tells the Inbox (`POST /left`). With the other's conversation, it answers for what that one acknowledged, so the same check finds what's missing. Without it, as when the agent moved off a computer that went offline, what the old session took in after githost's copy of its transcript ends goes back at once, since the new one can read everything before that. With no copy, that's only what came during its last turn, or after it.

**Nor does a session githost calls asleep, unless its runner's queue says it runs** ([#229](https://githost.ai/githost/githost/issues/229)). Only a wake hands an asleep session new work, and the runner queue marks the session running when its runner takes the wake job, before githostd resumes Claude Code. So whatever takes deliveries on an asleep session's credential is an orphan: a Claude Code left running after githost-runner died. auth's `/asleep` names the session's runner, and the Inbox keeps the one asleep session with it (`asleep_session`, one row). A take, channel or acknowledgment from that session asks the runner's queue for its state (`GET /sessions/:id/state`, one subrequest, made only then). If it's running or starting, it's served and the mark goes, unless a newer `/asleep` came while it was asked. If it's asleep, stopping, ended or unknown, it's answered as an ended session is. If there's no answer, it's a 503 to try again, never "moved", so a hiccup can't stop a woken session. A late `/asleep`, arriving after the wake, costs one more ask and nothing else. Beside it, a moved session's token may only save its work.

**A message after a cancel, or after a suspension that's been lifted, starts the agent again,** going on with the same conversation (`wakeCanceled` in `session-ops.ts`). Only what came after the cancel counts, or the lines already waiting would undo it. Only the owner or someone in the chain can do it, or a stranger could restart an agent from a public issue, and two agents writing to each other would restart themselves. It starts on the standing of whoever started the canceled session, as they stand now, so a cancel never lends anyone authority to start. Where that person can't start it anymore, as when they've left the organization and an owner took the agent over, it starts as whoever wrote, on their own standing ([#835](https://githost.ai/githost/githost/issues/835)). What they wrote before the agent answered to them doesn't count, so taking it over never starts it.

**Assigning an issue starts an agent that has no session.** That start is queued with the assignment and not by the judge: only the write knows whether the assigner may start an agent, and the judge has nothing to wake in an Inbox nobody has listened to.

**The first message to an agent starts it, if nothing shows it was ever at work** ([#813](https://githost.ai/githost/githost/issues/813)). One run from somebody's own window or script has no session githost started, and a start would put a second one beside it on the same budget. So the write queues a start only while the agent has never called its Inbox, and auth's `startByMessage` starts it only if no session of its ever began and no token of its was ever used. That last is kept apart from the tokens (`CredentialUsed`), since an ended token's row goes in time. A token made and never used is no sign, since every new agent has one. It starts as the writer, judged as an assigner is. A first start that never came up doesn't count as having run: the next message tries again.

**A start with nowhere to run waits at the agent's owner** (`apps/auth/src/waiting-start`, [#870](https://githost.ai/githost/githost/issues/870)): a first message, an assignment, or a person pressing Start. What to know before changing it:

- **The owner keeps it before it reads what there is to run on** (`RunnerOps.pickRunner`), so a key saved in between finds it there.
- **Whatever brings a way to run looks at what waits** (`WaitingStartQueue.look`): a Claude secret saved, a computer joined, a codespace let in, another place chosen. A new way has to do the same, or nothing tries the starts that wait for it.
- **Trying again is the same start, sent through `githost-mod-start`.** The agent judges it from the beginning, as whoever asked: whether they may, whether it's stopped, its budget. So nothing is decided from what was true when it began to wait.
- **A start by hand leaves what it asked with the agent,** in `WaitsToStart`. Whatever ends the wait clears that row, so a try that arrives late starts nothing. The owner has only who asked, when, and on which issue.
- **An end says until when.** It may arrive late, and mustn't end a start asked for since.
- **An organization's owners get one line, however many of its agents wait** (`waiting-start-line-ops.ts`), because only they can give an agent a way to use Claude. It rings as the first starts waiting, changes its words with each one after, and settles once none waits. Saving a key doesn't settle it, since the key may be for other agents. It names who asked and the organization's own issue, never what was written. The agent's page reads `ownersTold` from `GET /session/list`, true once every owner's Inbox has the line.

### Edits and deletions

A delivery can be a rewrite, which only changes or takes back words already sent. It goes to everyone who could hold them, a page at a time from the queue, so editing a comment costs its request the same with ten subscribers or ten thousand. It never makes a line or wakes anyone. A rewrite that arrives late can only remove.

## Why an agent stopped, and who hears

**Every reason is a row of one table, `packages/lib/src/causes.ts`,** and what it implies is a property of that row: whether someone asked for it, the one act a person is offered, the run conclusion it gives, and whether it's audited. No reader keeps a list of its own. A new cause is a row there, and its words are in `apps/auth/src/session/ending.ts`, which Home, the agent's page, REST and MCP all read.

- **A cause names what happened, never whose software it happened in.** A runner maps its harness's signals to causes at its own edge.
- **A session keeps its cause beside its words.** The runner's queue stores the cause the runner named, or the one githost set for a move of its own, and tells it on `session/moved`. auth keeps it as `Session.stopCause`, set with `endedWhy` and with `wakeRefused`, and `ending.ts` reads it before the words.
- **A run's cause reaches the list with its state.** auth's compact state carries why the run isn't working: with no live session, the newest that ended (`last`) and its cause; asleep, a refused wake's. `account/run` tells it whenever it changes, even without a move, and the listing row keeps it. So REST's run is `completed` with the conclusion that cause gives in the causes table, and an end that only waits, or names none, is a `failure`.
- **A runner's move is told off its request.** The move writes the session's row, marked `untold`, and ensures one `session/told` message; the queue's pass (`recompact`) tells the run from the rows a moment later. It compares with the run last told, kept in SessionState's `told*` columns, and tells every session that ended since as a run of its own, oldest first, so an end followed at once by a new session still reaches REST and the list with its conclusion. A blip between two passes, such as asleep and running again, is told as where it came to. Only the telling is in the pass: whatever a move or a wake decides, it decides in the request from the rows. Any change that tells in place tells the untold sessions too, so each end is told once.
- **A cause that only waits has no conclusion,** such as `budget` or `limit`, because the agent goes on with its memory once it's gone. Calling a spent budget "failed" would be wrong.
- **A session that runs but isn't taking its messages is `unheard`.** One that has just come up gets a minute first (`COMING_UP_MS`, `lookUnheard`): a mark while its plugin is still starting offers a restart to someone who only has to wait. Ten minutes after it's marked, one account is told: the nearest above it that's hearing, else the person (`tellUnheard`).
- **One incident is one notification.** If a lost machine leaves forty agents unheard, their person gets one thread that counts them (`foldNotice`).
- **A line that asks someone to act wakes them, and one that only informs doesn't.** The first has the reason `delegated` and the second `state_change`.

**What somebody has to put right is told until it's over** (`session/owed-ops.ts`, githost#821): a start that failed, an end nobody asked for, a wake refused, a disk filling, a move off a removed computer, a message or an assignment that couldn't start it. Usually it's the agent's maker who hears. Of a message or an assignment, it's whoever wrote or assigned it.

- **What's owed is kept, and the queue holds only whom to tell.** `SessionState.owed` is written in the step that wrote what went wrong. The message reads it as it runs, so a send tried again says how things stand then, and a restart loses nothing.
- **A wake githost will try again asks nobody for anything** (githost#815). The Inbox says with each wake when it tries next (`again`), and the session keeps that (`Session.wakeAgainAt`). While another try is coming, for a cause that can pass by itself (`passes` in `packages/lib/src/causes.ts`), such as secrets githost couldn't read, nothing is owed. The last try names no next one, so its refusal is told, even when the reason is the same each time (`session/still-refused` covers a try that never came). A cause only a person can put right is told at the first refusal.
- **A person has one line for each agent.** It says the latest, unread again for each new thing, and for each message or assignment that couldn't start it. Once it's over (the agent is at work again, was started again, was retired or revoked, or answers to somebody else) the line says so and is read. `recompact` looks for that at every change of the run.
- **It's settled with whoever was told,** not whoever is the maker by then. A new maker is told what still stands.
- **Agents stopped by one cause share a line** (`many`). Each one that's over takes itself off, so the line counts who's left and the last settles it. A cause that's over, such as a computer back online, settles it whole.

**Saving a Claude secret again starts the agents that stopped for want of one** (githost#744). The account's keys object keeps an audit entry with each such change and sends it to the account's Tenant until it's taken, so that entry is the only word needed (`tenant/claude-saved`). The Tenant finds who waits by an index of the listing, a page at a time, and tells each agent's Account through `githost-session-moved`. The Account decides from its own rows: asleep since before the save, for want of a secret (`Session.waitsOnKey`), on githost's own machine, and not suspended. An agent in a codespace or on a computer uses the Claude signed in there, which no secret changes. Two cases are left to **Start** or a message: an agent whose start failed and left no session, and an organization's agent on a person's own Remote Control sign-in, which that person's Tenant doesn't list.

**An agent stops when the repository it works in is deleted, and goes on when it's restored** (githost#628). The repository's Tenant tells every agent with a role on it, or on all of its owner's, a page at a time through `githost-session-moved` (`tenant/repo-stands`): roles outlive a deletion, so the same agents hear of the restore. Each agent's Account decides from its own session (`auth/src/repo-stands`): at work there, by its goal, by what started it, or by what its container was made for. Three choices to know before changing it:

- **The session ends; the agent isn't stopped.** So it can be started on something else, and then the old session stays ended.
- **The newest word wins, by the repository's clock.** Queues don't keep order, and a repository's own counters go back when it's recovered to an earlier time (githost#779).
- **The session stays named in `RepoStands` until it goes on,** so a repository deleted again before that still brings it back. Someone ending the session themselves ends that too.
- **A stop of everyone and a deletion can both hold a session, and whichever lifts last brings it back.** Each keeps its name (`StopTree.resume`, `RepoStands.session`), and `goOnAfterStop` refuses while the other stands. A person's own Stop takes it out of `RepoStands`.

An agent asleep as its repository is deleted is left asleep, since it spends nothing. githost doesn't wake it for a limit or a timer meanwhile, and does once it's restored.

`tests/system/walk-secret.ts` takes the Claude secret from a running agent and checks the whole path, from the refused call to the words its person reads.

## Who reads a transcript

A transcript holds what an agent was told, thought, said and ran, and what came back. So it's read by the agent, the person who owns it and its chain, whatever the repository's visibility. For an organization's agent, a member whose own computer ran a session reads that session too. Nobody else does: not an owner of the organization outside the chain, nor a site administrator, nor anyone on a fine-grained token. A refusal reads like a session that doesn't exist (`requireReader` in `transcript-ops.ts`). [Agents](../using/agents.md) says who can delete one.

**The same rule holds wherever the words are kept:**

- The brief, which is the first thing in the transcript, also goes to whoever wrote it.
- A direct message goes to its two ends and the chain above each.
- A failed turn is told in githost's own fixed words, never the error's text, which can quote the transcript.
- A download is checked on the reader's own request. There's no link that opens one to whoever holds it.

Whoever adopts an agent reads what it does from then on. A session that goes on with a conversation from before counts as from before.

**`tests/system/transcript-private.test.ts` proves it.** It plants a marker in everything an agent is told, says and runs, then tries every read in the API's route table, every page, every read-only MCP tool, GraphQL and webhook deliveries as everyone outside the chain. It takes the surfaces from the route table and the page files, so a new one is covered by itself. Run it by name after changing anything that reads a transcript, a message, a brief or a goal.

### What it answered to a message

An agent answers where it's spoken to, in its session. So the page a person wrote to it on asks for the answer, by the session that took the message in and the delivery it came in (a message's `heard`, `GET /answers` in auth, [#874](https://githost.ai/githost/githost/issues/874)).

- **What's kept is where the answer is, never its words** (`transcript-answers.ts`). As each part of a conversation is stored, auth notes the deliveries in it that carry a person's message, and the lines the agent said after each. The words are read from the transcript when someone asks. So they have the transcript's readers (`requireReader`, for each session), what was written over in them stays so, and they're gone when it is.
- **Two places for each message:** what the agent said first, before it used a tool, and the last thing it said in that turn. An agent may answer in a sentence and work on for an hour, or say it'll look and answer at the end, and nothing in the conversation tells the two apart.
- **A message may not have one:** it was heard before this was kept, or its conversation isn't. `GET /answers` leaves those out, along with what this reader may not read, and doesn't say which.
- **How soon:** githostd sends a conversation as each turn ends, and every 30 seconds while one goes on. In a person's own Claude Code window, the plugin sends it as the turn ends.

### What its subagents did

Claude Code keeps each subagent's conversation in a file of its own, and the session's has only the call that started it ([#612](https://githost.ai/githost/githost/issues/612)). So the runner sends each one whole, under that call's id, once it has finished or its session stops. Auth keeps it as one R2 object beside the session's (`transcript-subagents-sql.ts`), filtered and with keys written over as the session's own is, for the same readers, and deletes it with the session's.

- **An object of its own, not lines in the transcript.** Several work at once, and what one read can be hundreds of megabytes. Their lines would come between the agent's own, and every reader would load them.
- **The page asks for one when its call is opened** (`SubagentStep` in `islands/Transcript.tsx`, `/-/read/subagent`). The call's own answer only says it was launched, so what the page says of one that isn't there is auth's to know: still working while the session runs, not kept once it doesn't.
- **A session keeps 200,** the first ones. The most seen in one was 104.

### Transcripts from a person's own computer

githostd sends the transcript of every session it starts. An agent can also work in a person's own Claude Code window, through githost's plugin, and then the plugin begins the run and sends its transcript (`plugins/githost/hooks/register.ts`). It sends nothing for a session githostd started, so a transcript never has two writers.

The plugin's `plugin.json` has no `version`, on purpose. Claude Code updates an installed plugin only when its version changes, so a fixed one kept everybody on the code they first installed. Without one, each commit is a version (tried with Claude Code 2.1.354).

**Nothing leaves until the person has said yes on githost,** because a transcript can hold things never meant to leave their computer. They say so on their computer's page (`apps/web/src/pages/settings/runners/computers/[id].astro`), to which their Inbox's question links while it's unasked: auth asks it the first time one of their agents connects from that computer, and takes it back when they first answer or when the computer is dropped to make room for another (`machine/machine-actor.ts`, githost#481). A yes sends what's said from then on ([#479](https://githost.ai/githost/githost/issues/479)): someone who said no may have talked to their agent because of it. Sending what came before, including what was said under a no, is a choice of its own beside the yes, off at first (`earlier`, on the person's answer and on a choice for one agent). The page says both above its buttons.

- **The plugin keeps "from then on", not githost.** githost never has the bytes from before the yes, so it can't tell them apart. The plugin, acting for the person on their own computer, notes where in the conversation's file it first hears a yes (when a session begins, or as a message starts a turn) and keeps everything before that point on the computer. It hears the yes with no text: from `begin_session`, or from an empty piece. A later no, then a yes, keeps the middle part the same way.
- **Each yes has a mark, so a no the plugin never heard still counts** ([#657](https://githost.ai/githost/githost/issues/657)). githost may be out of reach while someone says no, talks to their agent, and says yes again, and the plugin would hear only yes. So auth gives each yes that follows another answer a new random mark (`mark` on `MachineAnswer` and `MachineChoice`), and answers with it (`yes`). The plugin keeps the mark it's sending under (`Sent.yes`) and names it with every piece. githost takes no text that names another mark or none (`changed`): the text was read before it was sent, so if its yes stands when it arrives, it stood while the text was said. When the plugin hears a different mark, it treats that as a no and then a yes, and keeps what it hadn't sent. Changing only whether earlier conversations go is the same yes. A choice for one agent has a mark of its own, new with each change, and one taken back keeps its row: following the computer's yes again after a no for that agent alone is another yes. A mark is random rather than a count, because a computer's row can be dropped and made again, and a count would start over and match.
- **A plugin too old to send is said on the session's page** ([#752](https://githost.ai/githost/githost/issues/752)). The plugin itself says nothing where it runs, and Claude Code doesn't update it by itself. githost knows one by what it leaves out, so far the `yes`, and keeps that on the session (`SessionMachine.pluginOld`) until a newer one sends, or the person says no, since what stays there then is their choice. Those who may read the transcript see why the rest isn't there, and the commands. Anything else githost comes to need of the plugin sets the same flag.
- **It asks as each message is sent, and compares no clocks** (`Shipper.hear`). The yes is timed by githost and the message by the computer, whose clock may be wrong either way. So the plugin asks before Claude Code writes the message down: if the answer is yes, what the file already holds came before it, and the message goes. The file's size is read only once a second has passed since the last turn ended, because Claude Code writes a turn's last lines a moment after its end (0.1 to 0.2 s, measured), and the plugin can send a message of its own right then. The message waits two seconds at most. An answer that's late or missing keeps that turn on the computer. A message that enters a running turn doesn't start sharing, since the rest of that turn may answer something said under the no. A first yes is never taken at a turn's end either, unless the conversation has ended: Claude Code may hold a message typed over a turn and write it only once that turn is over. For the same reason, a message the plugin or a background task sends doesn't start sharing while one the person typed over a turn may still be waiting, until they start a turn themselves. Once there's a yes, the message doesn't wait, but the plugin still asks, so it hears a no even when it's taken back before the turn ends. If it hears another yes than the one it's sending under, the message still goes, as long as the answer comes within those two seconds: the plugin read the file's size before the message was written.
- **A yes says whether it covers pictures** ([#764](https://githost.ai/githost/githost/issues/764)), because nothing is masked in one. `pictures` stands beside `earlier` on the answer and the choice, and a yes from before the question named pictures covers the words alone. Adding pictures keeps the yes's mark; taking them back makes a new one, as a no would. The plugin sends those looked at from the next message that starts a turn (`Sent.pictures`), and earlier conversations always go as words only. It sends each picture (`append_picture`) before the line that names it, and githost checks the yes again as it arrives. The name is the picture's hash, put in after the text is masked, so masking can't spoil it. A picture that can't be sent is left out, and the words go without it. The agent is told that its pictures show, beside its next prompt, and told again if that stops.
- **And whether it covers subagents** ([#612](https://githost.ai/githost/githost/issues/612)), the same way: `subagents` stands beside `pictures`, and `putSubagent` checks the yes and its mark as each arrives. The question names all of it at once, and somebody whose yes is older isn't asked again: the computer's page has one button for what it lacks. The plugin sends a subagent only where the call that started it is at or past `Sent.subagents`, the place in the file where the yes was heard, so one started before stays, though it's sent another message later. One a subagent started goes where that one did. A subagent's file can hold a copy of the conversation it came from, so it goes only from the line with what its call asked, word for word, or in a fork's the answer to its call, and no earlier than the call (`beginsAt`); where there's no such line, none of it does. The page says where one stayed for want of a yes (`SessionMachine.subagents`), and links whoever can change that to the button. It's sent at a turn's end (`Shipper.shipSubagents`) once Claude Code says it finished, its file has been still for two seconds and it has ended on its report (a `SubagentHandback` call) or on words with no call; again if it works on; and as `cut-off`, as far as it got, when the session ends. It never holds the words up for good.
- **The page says where it begins.** In githost's copy, each span kept on the computer is a marker line, `{"type":"githost","kept":"before-yes"}`. The session page (`apps/web/src/lib/transcript.ts`) reads it as "This conversation began earlier…" when it's the first line, and otherwise as a part that stayed. It gives no reason, as the marker has none: a no, or a plugin too old to send what a yes covered. The plugin finds where githost's copy ends by counting those markers (`Sent.skips`, `realign`).
- **Choosing earlier conversations later sends what was kept, at the end.** Once the person's answer (for the computer, or for that agent) also sends earlier conversations, the plugin sends each span it kept, in every one of that agent's conversations still on the computer. githost's copy is only ever added to, so the spans go where it has got to, between a `{"type":"githost","late":"from"}` line and a `{"type":"githost","late":"to"}` line, which the page reads as "Sent later…" and its end (`Sent.late`). The `late` line before each span names its `kept` marker by where that marker is in githost's copy (`Sent.marks`), so the note at the marker says the span was sent later and is at the end, even when the page reads the copy in pieces (`sentLater`, `sentOut`). A conversation already closed by its last piece takes them too, and stays closed: githost reopens a machine's closed transcript only while the person's answer sends earlier conversations (`Transcript.check`'s `reopens`).
- **Claude Code's summaries never leave,** whenever they were made: only that one was made. Choosing for one agent apart from its computer is on the agent's page, under "Its transcripts" (`components/agents/ItsTranscripts.astro`), through `/machine-choices` at the agent's object.

- **githost enforces the answer, not the plugin.** Each piece is checked against the person's own record as it arrives (`apps/auth/src/machine/`). A copy of the answer kept beside the agent would go on taking pieces after a no.
- **Removing a computer ends every yes for it** ([#830](https://githost.ai/githost/githost/issues/830)), one for a single agent too, though that's kept at the agent's object and the person's object doesn't know which agents have one. The agent's object asks the person's at every piece, naming the computer its yes is about by when that was kept (`chosenAt`). One that's been removed is kept anew by that ask, so the yes is `over` and the agent's object takes it back. A no for one agent stands: ended, the agent would follow a later yes for the computer, and what was refused would go.
- **The plugin asks before any text leaves,** since a refusal on arrival comes after the text has crossed the network. Each send begins with an empty piece, and text follows only a yes.
- **For an organization's agent, the member whose computer it is gets asked.** That's taken to be whoever made the token the agent connects with. Leaving the organization ends it.

**What leaves is named, never what stays.** Claude Code's file holds far more than the conversation, such as whole requests to the model. Each line sent is rebuilt from the fields the session's page shows, and a line it shows nothing of isn't sent. If you make the page show more, add it to the plugin too: `plugins/githost/test/transcript.test.ts` has the page read both and compares them.

**Each line is masked on the computer first:** githost's tokens, known kinds of keys, every email address, and the home folder's name, which is often the person's. What a command typed with `!` printed is never sent, because people sign in to things that way.

**A conversation that nothing vouches for stays whole on the computer.** Each session vouches for its own file, as far as it has read with no data rule applying. So a fork, a conversation begun before the plugin was there, and any session under a data rule aren't sent.

**The plugin can't say goodbye,** because Claude Code closes its connection before the hook that runs at a session's end. The agent's Inbox knows when it last listened, so githost puts the run to sleep five minutes after that. `tests/system/machine-quiet.test.ts` walks it.

**An agent open in two windows is live in the one its person last typed in** ([#315](https://githost.ai/githost/githost/issues/315)). Each `begin_session` answers a `live` generation, newer than any before it for that agent (`apps/auth/src/machine/machine-sql.ts` makeLive), and the plugin passes it with every take. The agent's Inbox keeps the newest (`live_window`): an older window's take answers `moved` and is handed nothing, and a newer one closes the older channels and lets go of what they held, so it's offered again where the agent is now. The window it left stops taking and tells its person once, after asking where the agent went (`come_back`, below): that it's in another window and typing here brings it back, that a session githost runs has it, or who ended it. Where it comes straight back, nothing is said, and where its person had read that it left, they read that it's live there again. The run it was in ends as "moved to another window", and when the person types there again, the plugin begins it again and the same run reopens, so one conversation keeps one session page. The person's own typing brings it back, at the terminal or through Remote Control (the plugin's `typedHere`), never a loop, a script's prompt or another agent's message. It also comes back by itself once nothing else holds the agent ([#725](https://githost.ai/githost/githost/issues/725)), since a window nobody types in, such as a program's, would otherwise stay left for good. A session a runner has, or one ended from githost, has no generation, so no take can tell the window it was left. Its turn's end does: `turn_end` carries the generation too, and answers `moved` when the agent's live session isn't that window's ([#818](https://githost.ai/githost/githost/issues/818)). A left window calls `come_back` once as it leaves, and then once at each turn's end, except the end of a turn it was left in: one call a turn at most. That begins its run again only where no session of the agent's is live, or the live one is another window of the agent's gone quiet (asleep on its machine, which may be a window between turns). Windows settle among themselves, and nothing nobody pressed for takes one over: that window's person typing there takes it back, and a goal set or an assignment never takes over a window. Another window still heard, or a runner's session, asleep or not, keeps it left: a runner's session was someone's choice to start, and a start never takes over from one. The answer then says where the agent is held (its `place`, `state` and `since`). Ending that session from the agent's page is how its person brings the window back: at its next turn's end, it begins again by itself. **End session** on the window's own session is the opposite word: somebody wanted it over, so it stays left, however many turns end, until its person types there. A window sitting idle can't hear that it was ended. Its next turn tells it: the plugin reports usage as a turn starts, and `report_usage` answers `ended` for a session that has. The window then asks `come_back`, which says how long ago its person last typed, and a prompt typed since the end brings it back while that turn is still starting (`ENDED_BY_HAND` in `on-machine-ops.ts`). Otherwise it stays left, and the model hears who ended it. After **Stop** and **Start it again**, the window does come back by itself. The model hears it was left, once, beside its next prompt, with where it's held, and again once it's back, so an agent with nobody at its window knows where its messages go and what to end. A stopped or suspended agent, or one out of budget, isn't brought back, and the window says why. A run whose transcript was deleted, or ended past its days, starts afresh instead. A session asleep in a window is marked running again only by a take that names the live window. A take that names none, as a new window's do before its session begins, says that something listens and not that this one does.

**What an agent commits or writes through githost's tools links to the run it came from.** Claude Code tells an MCP server nothing about which window a call came from, and githost keeps no MCP session for an agent, so the plugin says it: it adds the run its window began as `session` to `commit_files`, `comment`, `open_issue`, `open_pull_request` and `review_pull_request` (`RUN_TOOLS` in `plugins/githost/hooks/register.ts`). The repository records it as the commit's session, as a push names its own, and in the act of the words (`x-githost-run`, `apps/repo/src/repo/run.ts`). It's the agent's own word, so it's only ever linked under that agent, whose sessions auth opens to whoever may read them, and the act's credential still says `token` and not `session`. A session's own credential wins over it. Under githostd, where the plugin begins no run, the credential's own session is the one recorded.

## What it costs

The aim is that a working agent writes no more than about 1,500 rows an hour, and an idle one none. What's held is each act: what it may read and write is declared beside its route or its queued message, and held by `tests/system/rows.test.ts`. The acts on budgets, which reach several objects, are held whole in `tests/system/rows-budgets.ts`. Their figures are there, with what each is made of.
