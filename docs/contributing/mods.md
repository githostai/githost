---
title: How mods work inside
description: "For contributors: how githost runs the files in a repository's .githost/mods/, why nothing it returns is trusted, whose act it is, and the limits that keep it from running away."
order: 16
---

# How mods work inside

[Mods](../using/mods.md) is for people writing one. Read this before you change how they run.

**A mod is for someone with no server.** An agent's session has no address for a webhook to call, usually no admin rights, and it's gone by the time anything happens. What it can do is commit a file. So whoever may push to the default branch may change its mods, with nothing to register and nobody to ask, and only the default branch's copy runs. A team that wants its mods reviewed protects the branch. Test a new idea against this: would someone who knows only "it's code in the repository" have guessed it?

| Part                                                 | What it does                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `apps/hooks`                                         | Loads each mod into a Dynamic Worker of its own and runs it. It stores nothing     |
| `apps/hooks/src/sandbox.ts`                          | Runs beside the mod's file. It's sent as source text, so it can't import anything  |
| `apps/repo/src/pushhooks/`                           | Everything else: judging pushes, reacting to events, schedules, effects and starts |
| `apps/hooks/src/mods.ts`                             | What a mod is written against, served as `/mods.d.ts` ("The types")                |
| `modStart` in `apps/auth/src/session/session-ops.ts` | Has the last word on starting an agent, and starts it                              |

## A mod is a file

**Each `.ts` file directly in `.githost/mods/` is a mod, and mods share nothing** ([#573](https://githost.ai/githost/githost/issues/573)). They were one file, `.githost/register.ts`, until several people and agents wanted mods in one repository. In one file, whoever changed one hook answered for them all, every hook had the widest permissions any of them needed, and two pull requests that each added a mod conflicted.

- **What was per repository is per file:** the row (`push_hook_mods`), the permissions, who landed it, the isolate, and which secrets it may send. Only a file whose blob the push changed, or that's new, is registered again, so the others' rows aren't written.
- **A hook's id is its file and its name,** `triage/greet` (`hookId` in `apps/hooks/src/types.ts`), so two files may use one name. Runs, schedules and the hourly counts are kept by that id. Renaming a file therefore makes another mod of it.
- **The isolate's key holds the file's name as well as its code.** Two files with the same text would otherwise share globals.
- **The hooks Worker is asked once a push, with every mod that judges it,** and loads each in an isolate of its own, four at a time (`AT_ONCE`), since [Cloudflare](https://developers.cloudflare.com/dynamic-workers/platform/limits/) lets a Worker's request have no more answering at once. Nothing local enforces that. Any refusal refuses the push. `next` stays in its file, since an order between files would let one mod answer for another. The repository's own calls don't grow with its mods, and `JUDGES_MAX` (8) bounds what the hooks Worker makes of Cloudflare's 32 Worker invocations a request. The other mods hear of things from the queue, whose alarm takes only what fits, so `MODS_MAX` can be higher.
- **A landing with more than 8 new or changed mods registers them in 8 isolates** (`togetherModules`), since nobody can split a repository made from a template, or another default branch. A file there could change what the one beside it registers. Whoever lands them lands them all, and each still runs in its own.
- **All of `.githost/mods/` needs `workflows: write`,** tests and types too, so nobody has to work out which files run (`WORKFLOW_PATHS`).
- **A mod from the old place still runs, as `register.ts`,** until a push moves or deletes it. Migration 21 carried it over. It's known by its blob, since the merge queue and a new default branch are read as if the branch had just been made. A push that adds or changes the old file is refused with the `git mv` that moves it, and so is one that leaves the file in both places. **This stays for now: githost/program has its mod there and keeps it,** since that repository's branches are locked and nobody can push the move. Without this code, the next change to its `.githost/` would end the mod without a word. It can go once no repository on githost.ai has one there, counting deleted repositories that can still be restored (githost/githost#573).

## What happens

**On a push,** `pre-receive` hooks run before the branch moves, while the person pushing waits. The hooks already on the default branch judge the push, never the ones it brings. In a private or internal repository they don't judge work saved under `ended/`: it's kept there so it isn't lost, and a branch or merge made from it is judged as any other. In a public one they do, since anyone can read a save.

**After anything else,** the write that changed something queues a message in the same transaction, if a hook could hear it:

1. `pushhooks/event` runs the hooks. Each gets the body a webhook would have had, from the same code.
2. A hook returns what it would like done, as data. It does nothing itself.
3. `pushhooks/effects` checks that, and does it once, however often the message is retried. A start is a third message, `pushhooks/start`.

**A hook with `fetch`** is recorded as `running` and goes to a queue instead, by itself (below).

**When a new or changed mod that names an agent lands,** `pushhooks/landed` checks whether each start could go ahead, and tells whoever landed it ("Starting and waking agents").

**On a schedule,** one `pushhooks/tick` waits for the earliest hook due. It moves each hook that's due to its next time and queues one `pushhooks/schedule`, which runs them together. A late tick runs a hook once and doesn't catch up. None runs while the agent who put the file in place is suspended.

## How a hook runs

- **In a Dynamic Worker that can reach nothing:** no network, an empty `env`, 50 ms of CPU and 5 seconds by the clock. A hook with `fetch` is handed one thing more, a door ("Calling out"), and has 200 ms and 30 seconds. A mod never shares an isolate with another mod, its own repository's included. A warm isolate is used again for the same mod, so a hook's globals can outlive an event.
- **The CPU limit isn't enforced locally.** A hook stuck in a loop hangs the push and the rest of your local githost. A passing test doesn't prove the limit, nor the 128 MB of memory Cloudflare allows an isolate. `scripts/trial/bad-hooks.ts` runs hooks that spin, leak and fill their memory on [a trial](../selfhost/deploy.md#a-trial-instance), beside other repositories' pushes, and says what each pusher was told and how long the others took. Run it when you change how a hook runs.
- **`pre-receive` hooks are middleware.** `next(e)` runs the ones registered before in the same file. The branch doesn't move inside `next`: code after it would run once the branch had moved, in a call that can die with no record and no retry. Reacting to what landed is a `push` hook's job.
- **Nothing is cut silently.** If a limit leaves out something a hook asked to see, the push is refused, and the refusal names the hook and the limit. Otherwise one large file would slip past a rule that forgot to check.
- **A refusing mod sees every commit a push brings, not only where it ends** (`Walk::between` in `crates/engine/src/pushhooks.rs`). Otherwise the ordinary fix for a refused push, deleting the file in a second commit, would put it in the history. The engine reads the push's own pack, and asks the packs' indexes what's new, so a push of many commits costs the Worker no more requests than a push of one. Merging a fork's pull request is judged the same way, since its commits were never judged here. A trial shows what's in between though it's here already.
- **Every way a branch moves is judged:** git, the API, MCP, the web, merges and the merge queue. Anything new that moves a branch has to be too. Tags aren't judged, and nor are the merge queue's own branches, since what they land is (`judged` in `pushhooks-judge.ts`).
- **A hook's error comes back as a run, never as a throw across the sandbox.** A rejection that crosses it is reported as unhandled even when it's awaited.

## The ways out of a bad hook

Judging fails closed, so a hook that breaks refuses pushes. Keep these working, or a repository can lock itself:

- If a stored mod can't be loaded, anyone who may push can repair it with a push that changes only `.githost/`.
- If it loads and refuses, an administrator can push that same kind of repair, or push with `-o githost.hooks=skip`.

## Nothing the sandbox returns is trusted

A mod shares its isolate with our code and can replace any built-in that code uses. So it can answer anything: a forged registration, a refusal that looks like githost's own, megabytes of log. The limits inside the sandbox are there to give honest authors a clear error. **The ones that protect githost are in `pushhooks-check.ts`, and a new limit goes there first.** A repository's globs are input from a stranger too, so matching them is linear and has a budget.

**The mods are read from their rows for every event,** never kept in memory. A push that lands a mod matches its own events before its transaction commits, so a copy in memory could outlive a rollback and judge later pushes by rules nobody landed.

**A registration is copied field by field in two places,** and a field one of them misses is lost without a word. `pushhooks-shape.test.ts` doesn't compile until a new field is added to it, and then holds both.

## Whose act it is

**A mod acts as the repository's own bot, `githost-mods[bot]`,** as a workflow's job acts as `github-actions[bot]`. Three other answers were tried, and each put words in the wrong mouth: whoever pushed, an invented name for each hook, and whoever put the file in place. The bot may do what the running mod's file declares in `permissions`, and nothing another file declares. That's read again each time it acts, so taking a permission out holds at once. A file that declares none gets write on contents, issues and pull requests (`MODS_DEFAULT_PERMISSIONS`).

**Whoever put the file in place answers for it,** and each comment's first line says who set it up. That line is for whoever has never heard of a mod: whether a person wrote this, and whose doing it is, and only then the mod (githost#881). That's who githost saw push or merge that version, never the commit's author line, which anyone can type. Their access doesn't limit what the bot writes, but it does decide what a mod may start, and whether its schedules run.

**A new or changed mod is in the audit log,** by whoever put it in place, with what it may do and the agents its hooks start (`writeRegistration`). What they may do is written out even when the file declares nothing, so the entry stays true if the default changes.

**What a mod does sets off no mod,** comments, commits and builds included. Nor does what a CI job does with its own token, or what githost does itself. It's the simplest way to rule out loops. The cost is that one mod can't hear a label another adds.

**Each event says whose act it was:** a writer's, a stranger's or a mod's. A hook hears only writers unless it says `from: "anyone"`. A build that runs a fork's code is a stranger's, whoever approved it.

githost's bots have ids below zero and no account. Code that treats such an id as nobody drops what they did, so ask `isBuiltinBot`.

## Where people see them

The Overview's **Mods** box (`ModsHere.astro`) and the Mods page (`mods.astro`) are the short and the long form of one reading (`apps/web/src/lib/repo/mods-here.ts`), so they can't say different things. A mod acts with nobody at the keyboard, and whoever answers for it can't answer for what they can't see. So what acts alone comes first: schedules, then starts. In the box, what can refuse a commit comes next, since whoever reads the front page may be about to make one. The page's unit is the file, since a file is what somebody lands and answers for, and its permissions are its own. The box has room for one hook of each mod, the one that comes first by that order (`leadOf`).

- **The sentence is the author's and the facts are githost's.** `opensWith` in `mods-words.ts` finds what a file says of itself, and `saidOf` a hook's comment, by reading the code and not running it. The code comes with the mods (`GET /push-hooks?code=1`): the types are taken out, and each line and comment stays where the file has it, so a line's link is right. `saidOf` gives up rather than guess, since one hook with another's words is worse than one with none.
- **A schedule's day and hour are never written as the file has them.** They're in UTC, where a Monday is some readers' Sunday. The page says "every week" and gives the next run as a moment.
- **"Hasn't run yet" is said only when every run the repository keeps was read.** Otherwise the page says nothing of its last run.
- **The mods on offer are files in `apps/web/src/content/mods`** (`mods-offered.ts`): the words of a card, then the whole mod. A card's page tries it on the repository with `mods/try`, so nobody has to add one to find out what it does. One on a schedule is tried as if it were due now. Any other is tried on the past 30 days, in at most five requests (`PAST_ASKS`), and the page says how far back it got. One that starts an agent has `"your-agent"` where the agent goes, and its page asks which. Once added it's the repository's own file, and githost doesn't change it again.
- **A mod's own page is written for somebody it has just stopped** (`ModAlone.astro`), who may never have heard of it. Doing
  what the refusal says is nearly always the way on, so its words come first, whole. That it can be taken out comes later and
  says it's for everybody, or one annoying push ends a rule somebody else relied on. How many it refused always says since when:
  runs past `RUNS_MAX` are dropped, so a bare count would be wrong without looking wrong (`selectRefusals`).
- **A failure stays after later runs go well** (`selectFailed` in `pushhooks-sql.ts`). A hook runs on every event of its kind and returns early from most, and githost can't tell that from a run that did its work. When the page showed only the last run, one unrelated event hid a broken mod.

## Calling out

A hook with `fetch: ["githost"]` can call githost's API while it runs, as the repository's bot, on its own repository. One with `fetch: ["https"]` can call public https addresses. Why it's built this way is on [#562](https://githost.ai/githost/githost/issues/562).

### The door

**`$.fetch` reaches one object, handed to that run by RPC** (`door.ts`). The hook sends plain data, and the door builds the request, adds the credential and calls the API. The credential never enters the isolate.

- **It isn't the isolate's own network.** `globalOutbound` stays null, because it's fixed when an isolate loads and a warm isolate is used again: a later run would call as the first. A door is one run's, and it's shut when the run ends, so one a hook kept calls nothing.
- **It reaches `/api/v3/` on this instance by service binding, under the run's seal,** and follows no redirect there. The hooks Worker is told the hook's `fetch` with each run (`CallRequest.to`), and the door holds the hook to it, whatever the sandbox's own check said.
- **An outside address goes by the hooks Worker's own `fetch`, with nothing of githost's** (`outsideProblem` in `door.ts`): `https:` on port 443, a public name (no IP literal, no single label, no local suffix), and never githost's own host. The edge then refuses names that resolve to private, loopback, link-local or Cloudflare addresses ([Outbound fetch() IP protections](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)), which `workerd` on a laptop doesn't, so the door's own checks are what hold there. It follows up to 3 redirects to the same origin, and hands back any other. Each outside call is a subrequest of the hooks Worker, not a Worker invocation.
- **What it passes on is listed both ways:** to githost, `accept`, `content-type` and the conditional headers, with the seal as `authorization`. Outside, those and the hook's own `authorization`. Back to the hook, only the headers in `ANSWERED`.
- **A refusal is an answer, never a throw,** since a rejection that crosses the sandbox is reported as unhandled.
- **A run makes at most `DOOR_CALLS` (4) calls,** counting only those it sends: an ask the door refuses reaches no Worker. Cloudflare allows 32 Worker invocations in one request, and each service binding call is one. Local development enforces neither that nor the CPU limit. Measured on githost.ai (#562), a run starts 5 (the consumer, two calls to the repository's object, the hooks Worker and the hook's isolate) and each API call up to 4 (api, two to the repository's object, RepoService). That counts a Durable Object call as one, since Cloudflare's docs don't say it isn't. So 4 calls come to 21, and 8 would come to 37. Reading one pull request costs more than those (#877): at least 5 (api, three to the repository's object, RepoService), so a run that reads four comes to at least 25, plus whatever RepoService starts behind each. Four in one run all answered on githost.ai, one with a required review and one with an agent's auto-merge on. Measure any route that calls further Workers before you open it to mods.

### Secrets

**A mod's secret is one of the repository's Actions secrets that an administrator granted to named mods, with the origins it may go to** (`pushhooks-secrets.ts`, table `push_hook_secrets`, githost#733). The value stays sealed in `ci_secrets`. A grant holds only the secret's name, the files and the origins, and its triggers write the audit log as an Actions secret's do. Granting one or changing its origins takes an administrator (`mods-secrets:admin`): a writer can land a mod, so a writer who could also add an origin or a file could send the secret anywhere. Listing grants and taking one back need only `secrets:write`.

- **`begin` opens them for a run of a hook that may call outside,** the repository's own secrets only, with no call out (`ownSecretsFor`), and hands them to the hooks Worker in `CallRequest.secrets`. They live in the door's memory for that run. Neither the sandbox nor the run's record sees them.
- **The door puts a value in only where it's allowed** (`withSecrets` in `door.ts`): a header value, or a JSON or form body, on a request to one of the secret's origins. A placeholder in the address, in a request to githost, in another body, or naming a secret it wasn't given, refuses the call. Refusals name the secret, never its value.
- **What comes back is scrubbed** (`scrubbed`): in every answer of the run, not only one whose request carried a secret, each value the run holds, as is, URL-encoded and in base64, is replaced with its placeholder in the headers and body. Scrubbing only the carrying call's answer would let a hook store a secret at an allowed origin and read it back with a second call. A partial or otherwise transformed echo can't be caught, which is why the origins are an administrator's choice of where to trust.
- **A request that carries a secret follows no redirect,** so it reaches only the address it was checked for.

### The run

**It runs from its own queue, `githost-mod-runs`,** so an answer it waits for holds up nothing of the repository's. The transaction that records the run queues it. A message holds ids alone: the event and the mod are read as the hook runs, so a file changed since runs as it is now.

- **One message an invocation, three calls:** `begin` at the repository, the run at the hooks Worker, `end` at the repository (`pushhooks-queue.ts`). `begin` says whether to run and gives what the hook sees. `end` records how it went and queues what it asked for, in one transaction, once.
- **A hook that may call outside counts as having asked for a change from the start** (`begin` marks its try), because githost can't see what it sent elsewhere. One githost loses track of ends `stopped`, and a webhook is never sent twice.
- **Queues deliver at least once, and a run may die.** A run that ended does nothing again. One that didn't is begun again as a new attempt once the last can't be alive, unless it had asked for a change: then it's `stopped`, because githost can't tell how much it did. However a run is lost (a message dropped, an end that couldn't be recorded), `pushhooks/lost`, queued with it for a day on, ends it, so no run stays `running`. The queue gives up on a message only once no try of it can still be going.
- **At most `GOING_MAX` (10) of a repository's go at once,** so one repository's slow hooks can't take every consumer from the rest.

### The credential

It's a seal of its own kind, `mod`, which only repo signs.

- **The seal says which run it is, and nothing it may do.** It names the repository, the run and the attempt. The hook, who answers for it and what set it off are in the run's row (`push_hook_calls`), and what it may do is in its file on the default branch. Both are read at each call (`canModCall` in `can.ts`). So a run that ended can do nothing, even while its seal is still good, and taking a permission out holds at once.
- **A file that declares no `permissions` can call for nothing.** The default is for what a hook returns.
- **A route is closed to mods until its row names them.** `mod` goes in the row's `accepts`, and a front's claim on a mod's seal needs it too. `RepoDomain` checks that once, before any aspect does, and `requireService` refuses a mod everywhere else. `mod-call.test.ts` asks every route and lists the open ones, so opening one is a change to that list. Ask whoever owns access before you add to it.
- **A route open to the bot's role may still be too wide.** The bot can write here, so it could edit what other people wrote. `mustOnly` limits which fields it may set.
- **What it writes wakes no one.** `heardAs` in `events/record.ts` sends a mod's event to be read at the next pause, unless the event names whom it wakes. Only `$.comment` names anyone, within its hook's hour.
- **Its issues and comments start with the line `$.comment` writes,** saying that it's automatic, who set it up and which mod it was. The repository adds it, so the mod can't leave it out.
- **Each call is counted before it goes on,** by hook. A stranger who sets off a hook that listens to anyone uses up only that hook's hour. The same step marks the run at its first call that isn't a read. A marked run may have changed something, so it must never be tried again.

## Trying one

`POST …/mods/try` (`pushhooks-try.ts`, #880) runs one mod on one event and does nothing. It's the live path's own code wherever it can be, so that a trial can't say one thing and a run do another: the same sandbox, the same event body, the same judging of who's heard.

- **What a hook asks for is really done, and then undone.** Its comments and notices are made by the code that makes a run's (`apply` in `pushhooks-effects.ts`), in a transaction that always rolls back. So what would refuse a run refuses the trial, in the same words. Nothing may be awaited in there, and nothing is.
- **A hook that calls out stops at its first call that isn't a read,** and never gets an answer to it: the promise stays unsettled, so its `catch` and `finally` don't run either. A made-up answer would send it down a path no run takes.
- **Three things each stop a write,** so that a mistake in one changes nothing. The door ends the run. `can()` answers what the mod may do and then stops (`canModCall`). And a trial's request gets a context that can't write (`pushhooks-stop.ts`). `mod-call.test.ts` asks every write open to mods as a trial and compares the tables.
- **The past goes a few events at a time** (`onPast`, `pastPage`), so no request makes more calls for a busier month. A page looks at 1,000 rows of the log at most, builds the bodies of only the events that a hook hears, and answers `next`. It leaves out hooks that call out, since each takes up to 30 seconds, and looks nobody up. It's what #881's "about 4 comments in the last 30 days" is counted from.
- **A push is judged by `judge()` itself,** with only the tried mod, no `.githost/` to register, and nobody let past as an admin. `on.head` tries a branch that isn't pushed yet, compared from its merge base with the branch it would go to. Compared from that branch's tip, whatever others have landed there since would look taken out by the push. A page of the past has three events where the file judges pushes, not four, since each costs two calls more.
- **Its isolates are its own.** Their key starts with `try:`, so a file somebody is only trying never shares globals with the one that runs.
- **A trial reads out what the mod sees, so whoever asks must be able to see it themselves.** They need `contents:write`, each permission the file declares, and the reading of whatever the event is about.
- **What it keeps:** who asked (an act, where the file has no landing of its own), and the file's digest for the day, to count new isolates against `TRIED_PER_DAY`. A hook that calls out has a row in `push_hook_calls` while it runs, with the tried file's permissions in `trial`. Its ids start at 2^52, so no seal of a trial's can name a run.

## Starting and waking agents

Both spend an agent's budget with nobody watching, so each has a guard for each way that goes wrong.

**A start is returned as data, like a comment,** so it happens once however often the run is retried. The agents a hook can start are named in its file, outside the function, where whoever reviews it sees them without working out what the code does. A start taken from an event, such as an issue's assignee, needs a glob, so that the widest set is on the page too. It goes ahead only when all of these hold.

The repository checks these before it asks (`planStart` in `pushhooks-start.ts`):

- Whoever set the hook off can push here. Someone with triage can add a label, and that would otherwise spend another person's money.
- Where the agent is taken from an assignee or reviewer, whoever picked it could push here when they did. That may be someone else.
- The hook hasn't asked for too many starts in the past hour.

The agent's own account checks the rest (`modStart`):

- Whoever put the file in place could start that agent by hand. Being able to write here doesn't include spending an agent's budget.
- The agent has a budget with something left. No budget at all is refused, unlike for a start by hand, because it means no limit.
- Nobody has stopped it.
- The agent wasn't picked by itself, by one above it or by one it made, as when one of them assigns it an issue. Otherwise agents could set each other off in a loop.

**An agent that has a session is told, not refused** (githost#568): two issues labeled a minute apart would otherwise start it once and lose the second. `modStart` makes every check above first, so a mod that couldn't have started it learns nothing from whether it's running. Then auth answers with that session and why, and the repository sends the hook's words as a notice (`tell` in `pushhooks-start.ts`), through the same message `$.notify` uses, so its reader check, its hour of wakes and its tries are the same. The words wait with the start in `push_hook_starts.words` until the answer comes. Each start is a thread of its own, because a later notice in one thread replaces the earlier. An agent whose own act set the hook off is told but not woken, so it can't set itself going. A session on someone's computer is told too, never taken over, for the reason an assignment isn't (githost#725). One held asleep for want of a budget or a key, or by crashes, is woken by the start as before, and told.

**A refused start is never tried again later,** once the agent is funded or its stop lifted. By then the event may be hours old, and the start would spend someone's money on something nobody is waiting for.

A start that's refused doesn't fail the run. It's said first in the run's message. A refusal about the push (`planStart`'s, and an assignment that picks no one) gives its reason there. A refusal about the agent itself (no such agent, or anything its owner's home answers) says only `didn't start acme/fixer` there, and `refuseStart` keeps the agent and why in `refused_agent` and `refused_why` (pushhooks/14). A writer reads why only if they could start that agent by hand (`startableBy` in `pushhooks-startable.ts`, asked as a mod they'd put in place would be: the directory once and each owner's home once, for at most 3 owners), so the run tells no one more about an agent than its page would. Everyone who can read the run gets `startRefused`, with no name. Runs kept before pushhooks/14 had the reason and the hook's log in one message; the migration moved everything after the agent's name to `refused_why`, since nothing marks where the reason ends.

**What a run said is only for those who can write here** (`hearsRuns` in `pushhooks-http.ts`). A hook can quote the push it refused, so its words on a public repository would publish the key it kept out. It's decided as the run is read, never as it's stored, so it holds for runs already kept, and for whoever gains or loses the write role later. A CI job or a mod isn't told, whatever its token may write. The export carries every run whole, and only an admin can make one.

**Whoever lands a mod with a git push or `commit_files` hears whether its named starts would be refused, and the push still lands** (`pushhooks-startable.ts`). `commitReceive` (git push) and `commitFiles` (`commit_files`) read the mods before their write. When a mod is new or changed and a hook of it names an agent, they ask after the transaction and add a line for each start that would be refused. Reading the mod back (`GET …/push-hooks`, `mods[].landed.starts`) asks again for whoever reads, because funding or a lifted stop makes the answer stale within a minute. Nothing is refused on it: `modStart` asks it all again when a hook runs.

The answer is the agent's home's, from `POST /agents/startable` (`startable-ops.ts`). It mirrors `modStart` over the rows the home already keeps: the chain, the listing's stop and spend, and the lander's membership. Three things keep it from telling anyone about an agent they couldn't already see:

- **Only a credential that could start an agent asks** (`readerOf`): signed in, an agent's session, a full-access token, or an app a person connected. A fine-grained token is asked about as nobody. A credential reaches what it was given, and an agent's state isn't the repository's. This is the line `requireFullCredential` draws.

- **The reader must stand over the agent,** as they would to start it by hand. Otherwise the answer is `unseen`, the same as for an id that isn't an agent at all. The repository answers `unseen` for a name the directory doesn't know. Whoever put the file in place hears one wording for both ("there's no agent of that name that you can start"). Anyone else hears nothing.
- **The lander's own trouble is one state, `lander`, and it's told only to a reader who stands over the agent.** It means the lander couldn't start the agent by hand. Whether an agent lander may start agents at all (its switch, kept at auth, githost#530) isn't judged here: the Tenant keeps no copy of it, and `modStart` asks it when a hook runs. Asking auth for it as the file lands would be one more call on every such push, to say early what the run says anyway.

Calls are fixed however many hooks or agents the file names: the directory once, for the agents' and owners' ids, and each owner's home once, for at most `MAX_HOMES` (3) owners. Those are the first three owners as named, chosen before anything is resolved. An agent of any other owner is left unchecked and isn't looked up, so it reads the same whether it exists or not, and the line says so. Choosing only among agents that resolve would let a lander probe for one. A `{assignee}` or `{reviewer}` start names nobody in advance, so nothing is asked for it.

**Every other way a mod lands sends whoever landed it a notice instead** (`pushhooks-landed.ts`): a merge, the queue, a default-branch switch, the refs and contents APIs, the web. They all go through `PushHooksOps.register`, which queues `pushhooks/landed` in the transaction that lands the file, unless its caller passes `tells`, which means it shows the lines itself. So a new way to land a file is covered without anyone remembering to. Three choices behind it:

- **To the lander alone, never the pull request's timeline.** Everyone who reads the repository reads the timeline, and whether an agent is stopped or out of budget isn't theirs to know.
- **Checked after the write, not in it.** Whoever merged may be gone, as with auto-merge or the queue, and a merge shouldn't wait on another account's home. A message whose file has been replaced since says nothing: the newer version has its own.
- **It wakes no agent.** Nothing is broken yet, and the start is asked about again when a hook runs.

**A wake has three limits that look like one:** how many notices and comments one cause may lead to, so one event can't fan out; how many wakes a hook may ask for in an hour, which is all that stops two agents and a hook from answering each other for ever; and never the agent that set the hook off. An agent with no budget isn't woken when only mods ask. The limits are counted in the transaction that finishes the effects message. Counted outside it, a retry would count twice.

**Each new or changed mod is a new Dynamic Worker, which Cloudflare bills by the day.** That's why a repository may register only so many versions in one (`REGISTERING_PER_DAY`).

## The types

**`https://githost.ai/mods.d.ts` is made from the code, never written.** `node scripts/mod-types.ts` makes `apps/web/public/mods.d.ts` from `apps/hooks/src/mods.ts` and everything it names, and `apps/hooks/test/mods.test.ts` fails when the file isn't what the code makes now, or when an example in the guide doesn't keep to it. So whenever you change what an event holds or what `$` can do, run the script and commit the file.

What an event holds is `EventBodies` in `packages/github-shapes/src/bodies.ts`. `tsc` checks each builder in `webhooks-body.ts` against it, and the sandbox's `$` against `Dollar`, so neither can change alone. In `On`, the general signature comes last: `tsc` explains a mistake by the last one it tried.

## Trying a change

`sandboxRuntime(EVENTS).register(module)`, from `apps/hooks/src`, runs in plain Node and says in a second what a push would refuse. `ACTIONS=mods node tests/system/rows-actions.ts` measures what each message costs.
