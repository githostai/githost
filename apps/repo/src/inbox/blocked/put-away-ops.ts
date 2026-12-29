// What already waits for a person when they block somebody (githost/githost#1176): the lines of that one's, and of their
// agents', that are unread, still settling, or ask something of them. Each is put away as Done puts one away: it's off
// their list and off what waits for them, and stays where they can look back. Nobody is told that it was, as a question
// closed by hand would tell whoever asked. A line that also holds somebody else's news stays, and so
// does one that may, and a watch's answer (SlotsOps.sayers): there only what the blocked one asked is over, and anybody
// else's question goes on waiting (githost/githost#1162).
import { blockedAmongLatest } from "@githost/directory/blocks";
import type * as Queue from "@githost/lib/queue";
import { PRIORITY_FOREGROUND } from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as AsksSql from "../asks/asks-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";

/** A page of the walk of the slots, after `after`. */
interface PutAwayMessage {
  readonly type: "blocked/put-away";
  readonly after: string;
}

/** Slots one turn looks at. */
const PAGE = 100;

const policy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why: "Queued when its person blocks somebody: until the walk is through, what that one had asked of them still waits on their Home. The directory's read throws where it fails, and the drain tries the page again; each page queues the next.",
  cost: 1,
  // Its items are the slots it walks: each and its thread read, and one put away written, with its indexes.
  rows: {
    read: 10,
    written: 6,
    each: { read: 6, written: 12, most: PAGE },
  },
};

/** `POST /blocked`: its person blocked somebody. From the first slot, a walk that's under way or not. */
function begin(context: Ctx.Context): void {
  queue(context, "");
}

function queue(context: Ctx.Context, after: string): void {
  QueueSql.enqueue<PutAwayMessage>(
    context.sql,
    { type: "blocked/put-away", after },
    { priority: PRIORITY_FOREGROUND },
  );
}

async function putAway(
  { context }: Queue.ReceiveAccess<Ctx.Context>,
  { after }: PutAwayMessage,
): Promise<void> {
  const { sql, directory, entity } = context;
  const page = SlotsSql.pageWaiting(sql, after, PAGE);
  countItems(page.walked);
  const by = new Map(
    page.waiting.map((slot) => [
      slot.key,
      [...SlotsOps.sayers(slot), ...SlotsOps.askers(slot)],
    ]),
  );
  // On the primary: this follows the block by moments, and no later turn would look at these again.
  const blocked = await blockedAmongLatest(directory, entity.accountId, [
    ...new Set([...by.values()].flat()),
  ]);
  const now = context.ports.now();
  context.storage.transactionSync(() => {
    for (const { key, threadId } of page.waiting) {
      // As it is now: somebody else may have written there since the page was read.
      const slot = SlotsSql.select(sql, key);
      if (slot === undefined) continue;
      const ids = SlotsOps.sayers(slot);
      if (ids.length === 0 || !ids.every((id) => blocked.has(id))) {
        const theirs = SlotsOps.askers(slot).filter((id) => blocked.has(id));
        if (theirs.length > 0) SlotsOps.endAsked(context, slot, theirs, now);
        continue;
      }
      if (threadId !== null) ThreadsSql.done(sql, threadId);
      AsksSql.forget(sql, key);
      SlotsOps.readSubjects(context, [key], now, true);
    }
    if (page.last !== undefined) queue(context, page.last);
  });
}

export type { PutAwayMessage as Message };
export { begin, policy, putAway };
