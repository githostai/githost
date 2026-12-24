// The waiting-start aspect's queued work (githost#870):
//
// - waiting-start/look: at the owner, a way to run its agents arrived, so each start that waited is tried again.
// - waiting-start/end: at the agent, a wait of its is over without a start, and its owner forgets it.
// - waiting-start/say, waiting-start/tell: at an organization, what waits changed, and its owners' one line with it.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as WaitingStartOps from "./waiting-start-ops.ts";
import * as WaitingStartLineOps from "./waiting-start-line-ops.ts";
import type * as WaitingStartQueue from "./waiting-start-queue.ts";

/** Agents tried in one run: one send of a queue's one batch. */
const PAGE = 50;

const policies: Queue.Policies<WaitingStartQueue.Message> = {
  "waiting-start/look": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Somebody wrote to these agents, or pressed Start, and was told each starts by itself once it can. Nothing else tries them. Queued because any number may wait, and saving a key or adding a computer shouldn't wait for them. A send that fails throws, and the drain tries it again: a start tried twice starts once.",
    cost: 1,
    // Three rows an agent at most, with its record, and the next page's message.
    rows: { read: 5 * PAGE + 10, written: 3 * PAGE + 4 },
  },
  "waiting-start/end": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The owner's pages would go on naming an agent that was stopped, or whose issue was closed, as one that's about to start. It couldn't start: the start is judged again. The receiver never throws; it queues its own successor with backoff.",
    cost: 1,
    rows: { read: 2, written: 3 },
  },
  "waiting-start/say": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Only an organization's owners can give its agents a way to use Claude, and this is how they hear that one waits, or that none does. Queued so that several starts at once say one thing. It reads what's so as it runs, so running again changes nothing.",
    cost: 0,
    // Every start that waits, to name the oldest, as GET /waiting-starts reads.
    rows: { read: 400, written: 4 },
  },
  "waiting-start/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "As notice/page: nothing else tells the owners. A page of them at a time, each its own message, and an Inbox or Tenant that's away is tried again with backoff. An Inbox ignores a saying it has, and older words are dropped once newer ones are said.",
    cost: NoticeOps.PAGE_COST,
    retry: { attempts: 16, baseMs: 5_000, capMs: 3600_000 },
    rows: { read: 4, written: 4 },
  },
};

async function receive(
  access: Queue.ReceiveAccess<Account.Context>,
  message: WaitingStartQueue.Message,
): Promise<void> {
  const { sql } = access.context;
  switch (message.type) {
    case "waiting-start/look": {
      const last = await WaitingStartOps.tryPage(
        access.context,
        message.after,
        PAGE,
      );
      if (last !== undefined)
        QueueSql.enqueue<WaitingStartQueue.Look>(
          sql,
          { type: "waiting-start/look", after: last },
          { priority: Queue.PRIORITY_FOREGROUND },
        );
      return;
    }
    case "waiting-start/end":
      try {
        await WaitingStartOps.tellOwner(access.context, message);
      } catch (error) {
        console.error(
          failureLine(
            `waiting-start/end: attempt ${String(message.attempt)}`,
            error,
          ),
        );
        QueueSql.enqueue<WaitingStartQueue.End>(
          sql,
          { ...message, attempt: message.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled:
              Date.now() + Math.min(10_000 * 2 ** message.attempt, 3_600_000),
          },
        );
      }
      return;
    case "waiting-start/say":
      WaitingStartLineOps.say(access.context, Date.now());
      return;
    case "waiting-start/tell":
      await WaitingStartLineOps.tell(access.context, message, Date.now());
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

export type { Message } from "./waiting-start-queue.ts";
export { PAGE, policies, receive };
