// The Inbox's retention: a thread goes 5 months (152 days)
// after its last update, read or not, as on GitHub, and so does a slot with nothing due and an
// involvement snapshot. A deliver
// arms the mark at the earliest anything it touched could expire; the prune deletes one page of
// threads, then re-arms at once when a page was full, else when the oldest left expires. No index says
// which slots are old, since every delivery and acknowledgment would write it: a walk reads them all by
// key, a page a turn, and begins again once the oldest it kept expires, at least a week on. So a slot may
// outlast its thread by that week, and nothing reads it. Pure SQL, no subrequest, no await.
import * as WakeSql from "../wake/wake-sql.ts";
import type * as Queue from "@githost/lib/queue";
import type * as Ctx from "../inbox-context.ts";
import * as InvolvedSql from "../involved/involved-sql.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import * as RetentionSql from "./retention-sql.ts";

/** A thread, or a slot with nothing due, is kept this long after its last update. */
const KEEP_MS = 152 * 86_400_000;
/**
 * Rows one prune deletes at most from each table: a full page queues the next turn at once, so a
 * smaller page costs no more in all, and keeps each turn's transaction short.
 */
const PRUNE_PAGE = 500;
/** The least time between one walk of the slots and the next: each reads every slot. */
const WALK_MS = 7 * 86_400_000;
/** The class a deliver arms under. */
const DELIVER_BIT = 1;

interface PruneMessage {
  readonly type: "retention/prune";
  /** The delay class that enqueued it (inbox-marks.ts). */
  readonly bit: number;
}

const pruneMessage = (bit: number): PruneMessage => ({
  type: "retention/prune",
  bit,
});

const prunePolicy: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why:
    "Pruning late costs only storage: the rows it deletes are past retention, which nothing reads. " +
    "It can throw only on a bug; dropped, the next deliver finds the mark unset and arms it again.",
  cost: 0,
  // A page of PRUNE_PAGE from each of threads (a row and its three indexes), slots (read by key, and
  // those gone with their asks) and involvement (a row, its indexes and its full-text entry).
  rows: { read: 4_500, written: 8_000 },
};

/** A cause: rows updated at `t` expire at `t + KEEP_MS`. Call inside the cause's transaction. */
function arm(context: Ctx.Context, t: number): void {
  armMark(
    context.sql,
    RetentionSql.PRUNE_MARK,
    t + KEEP_MS,
    DELIVER_BIT,
    pruneMessage(DELIVER_BIT),
  );
}

/**
 * One page of the walk of the slots, when it's due: those past KEEP_MS with nothing due go. Returns when
 * it goes on; null when no slot is left.
 */
function walkSlots(context: Ctx.Context, now: number): number | null {
  const { sql } = context;
  const walk = RetentionSql.selectWalk(sql);
  if (walk.at !== null && walk.at > now) return walk.at;
  const rows = SlotsSql.page(sql, walk.after ?? "", PRUNE_PAGE);
  // What's written behind the walk, or is still due as it passes, is newer than its start.
  let oldest = walk.oldest ?? now;
  const gone: string[] = [];
  for (const row of rows) {
    if (row.due !== null) continue;
    if (row.updatedAt < now - KEEP_MS) gone.push(row.key);
    else oldest = Math.min(oldest, row.updatedAt);
  }
  if (gone.length > 0) {
    SlotsSql.dropAll(sql, gone);
    AsksSql.forgetAll(sql, gone);
    WakeSql.forgetAcks(sql, gone);
  }
  const last = rows.at(-1);
  if (last !== undefined && rows.length === PRUNE_PAGE) {
    RetentionSql.writeWalk(sql, { at: now, after: last.key, oldest });
    return now;
  }
  const none = walk.after === null && gone.length === rows.length;
  const at = none ? null : Math.max(now + WALK_MS, oldest + KEEP_MS);
  RetentionSql.writeWalk(sql, { at, after: null, oldest: null });
  return at;
}

/**
 * retention/prune: one page each of threads, idle slots and involvement snapshots past KEEP_MS,
 * then the next mark.
 */
function prune(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: PruneMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  storage.transactionSync(() => {
    const go = takeMark(
      sql,
      RetentionSql.PRUNE_MARK,
      message.bit,
      now,
      message,
    );
    if (go !== "run") return;
    const before = now - KEEP_MS;
    const threads = ThreadsSql.prune(sql, before, PRUNE_PAGE);
    const slots = walkSlots(context, now);
    const involved = InvolvedSql.prune(sql, before, PRUNE_PAGE);
    const full = threads === PRUNE_PAGE || involved === PRUNE_PAGE;
    const oldest = Math.min(
      ThreadsSql.oldest(sql) ?? Infinity,
      InvolvedSql.oldest(sql) ?? Infinity,
    );
    const at = full ? now : Math.min(oldest + KEEP_MS, slots ?? Infinity);
    const next = at === Infinity ? null : at;
    if (next !== null)
      armMark(
        sql,
        RetentionSql.PRUNE_MARK,
        next,
        SUCCESSOR,
        pruneMessage(SUCCESSOR),
      );
  });
  return Promise.resolve();
}

export type { PruneMessage };
export { KEEP_MS, PRUNE_PAGE, arm, prune, prunePolicy };
