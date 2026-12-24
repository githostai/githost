---
title: When something happens
description: "For contributors: how an event is recorded once and reaches notifications, webhooks, feeds and workflows, and how to add an event, a reason or a reader."
order: 15
---

# When something happens

Read this before you add an event, a notification, a watch or anything else that tells someone what changed. [Notifications](../using/notifications.md) and [Events](../api/events.md) say what people and programs see. How an agent's session is handed what's in its Inbox is in [How a message reaches a session](agents.md#how-a-message-reaches-a-session).

## One log, and everything reads it

**A write records its event once, in the transaction that makes the change** (`apps/repo/src/events/record.ts`). The repository's log is therefore in order, with no gaps. Webhooks, notifications, feeds, mods and workflow runs are all fed from it, and none of them is a second source. An event has GitHub's webhook event name where GitHub has one. Events leave the log's rows for R2 after 90 days. Accounts and agents have events of their own, such as a stop or a goal, which `apps/auth/src/stream/` sends to the account's home Tenant ([the row every list reads](agents.md#the-row-every-list-reads)).

**What each reader should get is worked out then too,** as things stood, and kept on the event's own row. One queued message, `replication/fanout`, then reads the log a page at a time and calls each destination once (`apps/repo/src/replication/`). So an event costs its writer its log row and at most one message, however many people hear it.

- **A destination that fails falls behind alone.** Its items are held in order and retried with backoff, and nobody else waits.
- **A destination that's gone is dropped.** A 410 drops its items at once, and a 404 that lasts about a day is taken as deleted.
- **A repeat is harmless.** Each item has a number that only goes up for its destination, and a destination skips what it has already taken.

**There's no event bus, because one was tried.** Cloudflare Queues deliver unordered and sometimes twice, so every reader had to rebuild the order the log already had. One slow reader held up others, and one owner's burst delayed everyone. Queues are still right where many outside receivers each need their own retries, as webhooks do, and to carry work back [from one Worker to another](../../ARCHITECTURE.md#the-nine-workers).

**Anything that moves a branch goes through `recordPushed`** (`apps/repo/src/refs/refs-ops.ts`). That's what starts workflows and sends webhooks, so a merge, the merge queue, a fork's sync and a deleted branch all call it.

**An organization's webhooks hear its repositories through this same stream** (`apps/repo/src/tenant/org-hooks/`). A repository doesn't know whether its owner has webhooks, so it always sends its owner's Tenant the event's names and number (`repo/hooks`), and the Tenant drops what no webhook takes. That's why a webhook hears a repository made after it, with no list to keep in step. The body never travels with it: the delivery asks the repository, which answers only for an organization that owned it when the event happened and still does. The Tenant then signs and logs it.

## An event keeps no one's words

An event names what it's about, and never holds a copy of what someone wrote. A copy would outlive the text: a secret pasted into a comment and then deleted would still be readable in the log. A reader that needs the words gets them from rows that follow the text (`apps/repo/src/events/words.ts`), and an edit or a deletion changes those rows. That goes for titles too: a rename's event names the timeline row that keeps the old title, and an event about another issue gives its number. One thing stays in an event, because it can't be taken back where it's shown either: the message a review is dismissed with.

If you keep someone's words anywhere new, an edit and a deletion have to reach them. `tests/system/erased-words.test.ts` checks the places they're kept.

## Notifications

Each person and each agent has an Inbox, a Durable Object of their own.

**A notification says how things stand now, never the steps that led there.** Each subject has one _slot_, which holds what its owner last saw and what's true now, facet by facet, each with the number of the event it came from. A late or repeated event changes nothing. Each change makes the slot wait a little longer, up to a limit, and then the two are compared:

- **If they're the same, nobody is told.** Someone was assigned and then wasn't, or a file was changed and changed back.
- **If an unread notification is already there, the change folds into it.** It rings again only when the new reason outranks the old one, so a review request isn't lost under an unread comment.
- **What you do yourself counts as having looked,** so it never notifies you.

The head of `apps/repo/src/inbox/slots/slots-ops.ts` has the whole of it.

**Every reason is one row of one table,** `REASONS` in `packages/github-shapes/src/notifications.ts`: how long it settles, what it outranks, and whether it wakes an agent. What wakes an agent is also what a person sees as ready for them, read from the same column, so a page and an agent can't disagree. `GET /ready` on the Inbox is the one read of it: the unread notifications with those reasons, and what's waiting for your approval. Add a reason there, and use GitHub's where it has one.

**A reason says why you're in the thread, as GitHub's does, not what happened.** `issues.unblocked`, githost's own event for an issue whose last open blocker here closed, adds no reason: its assignees hear it as `assign`, which wakes an agent, and with nobody assigned its subscribers hear it as they hear a comment (`TO_ASSIGNEES` in `apps/repo/src/notify/notify-recipients.ts`). Its `unblocked` facet names the issue that closed. The close queues one `issues/unblocked` message, which records the events a page at a time, so the close costs the same however many issues it unblocks. It goes to no webhook, feed or timeline: GitHub has none, and the issue's page already shows its blocker closed.

**A team mention is expanded from the team as it stands,** never from a copy, so someone who joined a moment ago is told. The write makes one call however many teams it names. It tells the first page of people, and the queue tells the rest. Only a member of the organization can notify its teams.

**A watch rings once until it's read.** Later changes widen what the unread notification says and don't ring again, so a burst of pushes is one ring. The matching runs from the repository's queue after the push, a page of watches at a time (`apps/repo/src/watches/`).

**A line that wakes an agent takes along what still settles** ([#1019](https://githost.ai/githost/githost/issues/1019)), in `settle`. Each turn costs its person, and one act often makes several lines: a merge answers a watch, changes the pull request's state and closes an issue. Heard a minute apart, those were two turns. A line put off because its repository couldn't be checked, or its agent can't read it yet, still waits. A person's lines each keep their own time.

**A push to a phone or browser** is another view of the same settled notification (`apps/repo/src/inbox/push/`). A newer push about a subject replaces the older one on the device. A notice about an account, such as an agent that ran low on budget, goes to the page and no further, unless it carries `push`: the heading a phone shows above it. That's for work that stands still until its reader does something (`pushNotice`). What settles in quiet hours waits and isn't dropped. Only browser vendors' push services are allowed as addresses, so a subscription can't aim githost's requests at another host.

## Naming another repository's issue

Writing `owner/name#4` tells that repository, which puts one line on the issue's timeline. The write itself sends nothing. It queues one message that looks up the names together, then one for each repository, for at most three (`MAX_CROSS_REFS`). A private repository sends neither its title nor the sentence, and only people who can read it see the line.

## When a reader can't apply an event

An owner's Tenant that can't read or apply an event usually keeps it, and acknowledges past it, so one bad event doesn't stop everything behind it. An event that can reduce someone's access is handled more strictly: read `AUTHORITY` in `apps/repo/src/tenant/ingest/ingest-ops.ts` before you add one. It happens most for a few minutes after a deploy, when a repository on the new code sends something a Tenant on the old code doesn't know. The Tenant's first wake on new code tries what it kept again, oldest first.

**Only events that can't widen anyone's reach are tried unattended** (`AUTOMATIC` in `apps/repo/src/tenant/ingest/refused-replay-ops.ts`), such as checks, labels and feed entries. A grant, a rename or a change of visibility may have been overtaken by something else since, so it waits for [an administrator](../api/accounts.md#events-an-accounts-home-refused). When you add an event a Tenant reads, decide which kind it is, and ship the reader [a deploy before the writer](../../ARCHITECTURE.md#old-and-new-code-side-by-side).

## Before you change it

- **Nothing may write when nothing changed,** and a cost may not grow with how many people hear. Give a new reader its own page and its own rows, and [declare them](storage.md#declaring-and-measuring-them).
- **Test who can read it, not only that it arrives.** An Inbox checks each person's access as a notification settles, since someone may have lost it since.
- **Give every new table an end.** A delivery's mark goes when it's acknowledged, and a read thread after GitHub's five months.
