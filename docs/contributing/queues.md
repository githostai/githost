---
title: Work that happens later
description: "For contributors: a Durable Object's own queue: which call to use, what happens when a handler fails, and what to check again after an await."
order: 7
---

# Work that happens later

Each Durable Object has a queue in its own SQLite, for work that must be ordered or must wait: telling another object something, retrying a call, sweeping at a set time. A change queues its work in the same transaction, so neither happens without the other. The object's alarm is the queue's only consumer and runs one message at a time. Work that needs neither order nor a schedule stays off the queue.

The rules are at the top of `packages/lib/src/queue.ts`. The rows are in `queue-sql.ts`, and running them is in `queue-ops.ts`.

## One row per message, not per request

A message is its type and its payload, and that pair is its key. Asking again for work that's already waiting joins the row that waits, usually without writing anything. So the payload decides what counts as the same work:

- **Work that covers everything up to now,** such as checking a pull request again, keeps the same payload each time, and one run answers every request.
- **Work where each request matters,** such as a charge, puts an id in the payload.

| Call       | When the same message already waits                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `enqueue`  | It runs at the earliest time asked, and once more at the latest. A time between the two gets no run of its own                   |
| `ensure`   | It runs at the earliest time asked. For work whose own row says when it's due: run early, its handler asks again                 |
| `replace`  | It runs at exactly this time, earlier or later. For work whose due time can move later                                           |
| `delete`   | The waiting message is taken back                                                                                                |
| `together` | Runs a transaction, and puts what it queues for now in one row. Each message still runs, fails and is budgeted as one of its own |

A message asked for while it runs goes again afterward, because what it read may be out of date.

## Adding a message type

1. **Declare its policy beside it:** its kind (below) and why, what it may mean to people if it's stuck (`ifStuck`, for one that must not be lost), the most subrequests one run makes (`cost`), and the rows it reads and writes (`rows`). An alarm runs a message only while its cost still fits the alarm's budget (`ALARM_BUDGETS` in its Worker's `src/routes.ts`). One that costs more than the whole budget would never run, and a test fails (`apps/repo/test/alarms.test.ts`, and auth's `spend.test.ts`).
2. **End the handler's `switch` in `default: return unknownMessage(message)`,** so a type left out doesn't compile.
3. **Ship the handler one deploy before anything queues the message.** For a few minutes after a deploy, objects on the old code [run beside the new](../../ARCHITECTURE.md#old-and-new-code-side-by-side).
4. **Test that running it twice ends the same as running it once.** A handler's writes commit at each await, and its message is deleted only after it returns, so an object that dies between the two runs it again. Where an effect must happen exactly once, call `QueueSql.finish(sql)` last in the transaction that has the effect, and the message goes with it.

To retire a type, stop queuing it first, and remove its handler a deploy later with a migration that deletes its waiting rows. Such a migration doesn't see messages inside a `together` row.

## When a handler fails

**Every type declares a kind:**

- **May be dropped:** losing it costs nothing the next cause won't redo, such as a pointer to rows behind a cursor. Its handler may throw.
- **Must not be lost:** its handler never lets a throw out. It records the failure in its own rows and arranges what comes next: a message scheduled for later, or moving past an item it records as refused.

**A throw is consent to be dropped.** A malformed payload or one bad item in a batch fails the same way every time, so check for it. The engine being down, or another object refusing, is something to expect and record. That leaves bugs, and a bug doesn't fix itself in an hour, so the attempts end after about a minute: six of them, the waits doubling from two seconds. Work that must not be lost then gets two more in the next half hour, because a whole minute of attempts can fall inside one deploy. A type whose work is worth a longer wait, such as a bill's, sets its own `retry` and says why.

| What happened                                   | What the queue does                                                                                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A handler throws                                | Its lane waits with it: every message of the same aspect, the part of the type before the `/`. Other lanes go on                                           |
| Its last attempt fails, and it may be dropped   | It's dropped, and logged `DROPPED`. If it was asked for again since it first failed, it runs again for that                                                |
| Its last attempt fails, and it must not be lost | It's kept, stops holding its lane, and is tried 5 and 30 minutes later, then every six hours until a deploy fixes it. Past half an hour it's stuck (below) |
| The object dies while running it                | That counts as an attempt, so a message that runs out of memory every time is bounded too                                                                  |
| The running code doesn't know its type          | It's kept, stops holding its lane, and is logged `NEVER RUNS` every six hours until code that knows it is deployed                                         |
| Its cost is over the alarm's whole budget       | It's kept and logged `NEVER RUNS`, and its lane waits with it until a deploy fixes the cost                                                                |

**A step that has failed for half an hour is stuck, and whoever runs the instance is told.** The queue keeps when each waiting message first failed (`failing`), and the object writes what it has stuck to the directory (`stuck_steps`), with what it may mean to people and no names. It says so again while it lasts and once more when it's over, and each row stops counting by itself, so an object that's gone leaves nothing behind. While nothing is stuck, none of this reads a row or makes a call. A handler that throws needs nothing for this. **One that catches a failure and queues its own next try says so,** or nobody would ever hear of it:

```ts
QueueSql.enqueue(sql, message, { priority, scheduled, failing: true });
```

- The time of the first failure goes from one try to the next, even when the payload changes.
- Leave it out for the next page, or for waiting on something that's only slow.
- `failing: "still"` is for a walk that comes back later to what failed: this step didn't meet it, and it isn't over.
- A step whose work goes on in a job after the step ends has nothing running when the job fails. Its aspect keeps since when in a mark, passes that time as `failing` on each step it queues, and keeps one waiting while a job runs, as `packs/reclaim` does (`failingSince` in `apps/repo/src/packs/reclaim-ops.ts`).
- An object with an alarm of its own and no queue (`ProjectDomain`, `KeysDomain`, `ContainerDomain`) says after each alarm which of its work is failing (`packages/lib/src/alarm-stuck.ts`). The engine has no database, so its container's goes to repo by a Cloudflare queue, `githost-stuck`.
- A Cloudflare queue's message that ends somebody's access is told the same way, from its seventh try (`apps/auth/src/stuck/stuck-queue.ts`).

**Order holds within an aspect, never between two.** A handler that needs another aspect's work done reads it again, or is queued by it. Don't loosen this by letting later messages pass a failed one, or by asking each type to say whether its order matters. Both were tried. The answer depends on what every other handler reads, and a wrong one passes the tests and corrupts state only when something fails in production.

**A mark for work that mustn't pile up** ("due at", or dirty beside a cursor) goes in the aspect's own row, and whatever sets it calls `ensure`. A handler that may be dropped clears the mark in its first transaction, before anything that can fail. Cleared only at the end, the mark would outlive a dropped message: every later cause would find it set, and the work would never run again.

## A message from one Worker to another

These go through Cloudflare's Queues, such as a session's move, which repo sends auth. A deploy replaces the Workers one after another, so for some seconds one can be sent a message it can't read yet. **A consumer retries what it can't read, and never acknowledges it.** The new version takes it up a moment later. One that nobody ever reads ends in `githost-dead`, which logs it.

**A start somebody asked for is tried for over two hours, and then they're told.** Assigning an issue, writing to an agent that has never run, pressing Start and a mod's `$.start` all go through `githost-mod-start` (`startDelay` in `apps/auth/src/queue-retry.ts`). When every try has failed, `githost-dead` tells whoever asked, in Notifications, what didn't start and how to ask again, or answers the hook's run (`apps/repo/src/dead/lost-starts.ts`).

**Work that ends somebody's access is never given up on:** ending a leaked token, or what follows when somebody leaves an organization, is made a member of it, or may no longer use a codespace. auth tries it for about three days. Then `githost-dead` logs it and puts it back on its own queue, marked `again`, for three days more. Such a message can be very late, so it carries the time of the change, and a token made since is left alone.

## An operation with several parts

It's one message pointing at a row that records which parts are done, as retiring an agent is (`apps/auth/src/tree`). As separate messages, one part could be dropped while the others went on, and nothing could undo the whole. If a part fails for good, the handler undoes what was done or, where that's impossible, drives the rest to the end.

A long operation either holds its lane or yields. **Holding,** it runs in one message, and everything in its lane waits. **Yielding,** it does one bounded step and queues the next, and whatever runs between the steps has to be right against the half-done state. Requests can see it half done either way.

## After an await, read again

An object does one thing at a time only until it waits for something other than its own storage. While it awaits another object, the engine, R2, D1 or `fetch`, any request and the alarm can run to the end. SQL statements and `transactionSync` never yield. githost doesn't lock an object around such a wait, because an engine call can take seconds and every push would queue behind it. So:

- **A write after an await relies on nothing read before it,** unless it reads it again in its own `transactionSync`.
- **That goes for cursors and marks too,** which is where it's most often missed. Write a cursor with a compare (`WHERE after = ?`), so a restart asked for meanwhile wins. If a mark set before a send says it was sent, clear it when the send fails.
- **Pass a value another call could change as an argument,** not in a field of the instance.
- **Use `blockConcurrencyWhile` only at start-up.** It stops every event, and resets the object after 30 seconds.

**One wait does hold others back.** Removing a commit for good ends by swapping the repository's storage, and the swap is refused if a branch moved meanwhile. So after two refusals, while a person waits for the removal, writes that move a branch wait for one swap, 30 seconds at most. The repository's queue waits too, because its messages can move branches. The wait is kept in memory, so it ends if the object restarts, and a change of visibility, a transfer or a deletion ends it at once. A new route that moves a branch in its own request is marked `movesRoots` in `routes.ts`; missing one costs a swap tried again, never a wrong one. The reasons are in `apps/repo/src/packs/swap-hold.ts`.

Where a file's awaits matter, it opens with an "Interleaving" comment: each await, what can run meanwhile, and what's read again after. Add yours to it. To test one, patch the binding so the competing call runs inside the await, and assert what must hold.

## The alarm

Every fetch and every alarm ends in `scheduleNextAlarm`, which sets the alarm for the first message due. Don't call `setAlarm` yourself. Moving an alarm that's already due cancels a delivery on its way, and Cloudflare retries a failed alarm only if nobody has moved it since.

**A few objects have no queue and set their alarm themselves:** the keys objects, Projects, the sign-in limits, an agent's MCP session, and the engine's own objects. Each has only a few kinds of later work, and what's left of it is already in rows of its own, so an alarm reads those rows and does a page of each. That's enough while no kind needs another done first. Once one does, or a kind needs a payload, give the object a queue. Where several kinds share an alarm, each one only ever brings it forward (`apps/repo/src/keys/keys-alarm.ts`). A kind that leaves an alarm where it is, or sets it later, waits out another's retries, which can be an hour.

The queue remembers in memory what's due and which alarm is set, so a request with nothing to queue costs no rows (`apps/repo/test/queue-rows.test.ts` holds what each step costs). A test that imitates a wake, or deletes the alarm, calls `QueueSql.forget(sql)` afterward, or the queue goes on believing in an alarm that's gone.
