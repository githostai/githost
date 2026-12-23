// refs/clear-titles: a commit was removed for good, so what every push here so far was titled goes, a page of the log
// at a time (githost/githost#929). Every one, and not only those that held the commit: which did is a walk of history,
// and a miss would leave words somebody asked to have gone. Older pushes show their ids again.
//
// refs/expire-kept: forget kept tips past the restore window, a page at a time, and schedule the next
// pass when the oldest left expires. Only refs' own SQL in one transaction, so nothing here can throw
// short of a broken database; the kept_expiry mark is cleared with the last kept tip, and the next
// kept tip arms it again (RefsSql.apply).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RefsSql from "./refs-sql.ts";

interface RefsExpireKeptMessage {
  readonly type: "refs/expire-kept";
}

interface RefsClearTitlesMessage {
  readonly type: "refs/clear-titles";
  /** Below this seq of the log: what's pushed after the removal keeps its title. */
  readonly before: number;
}

type RefsMessage = RefsExpireKeptMessage | RefsClearTitlesMessage;

/** Rows of the log one refs/clear-titles looks at. */
const CLEAR_PAGE = 500;

/**
 * Something here was removed for good, in the caller's transaction: every title in the log so far goes, and the
 * payer's Tenant is told to forget those its feeds were sent. Every recorded removal says it.
 */
function forgetTitles(sql: SqlStorage, now: number): void {
  clearTitles(sql);
  ReplicationOps.recordTitlesCleared({ sql }, now);
}

/** The titles in the log below seq `before` go, a page a step. */
function clearTitles(
  sql: SqlStorage,
  before = RefsSql.lastLogSeq(sql) + 1,
): void {
  QueueSql.enqueue<RefsClearTitlesMessage>(
    sql,
    { type: "refs/clear-titles", before },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

function receiveRefsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: RefsMessage,
): Promise<void> {
  const { context } = access;
  if (message.type === "refs/clear-titles") {
    context.storage.transactionSync(() => {
      const next = RefsSql.clearTitles(context.sql, message.before, CLEAR_PAGE);
      if (next !== undefined) clearTitles(context.sql, next);
    });
    return Promise.resolve();
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    const armed = RefsSql.selectKeptExpiryDue(context.sql);
    if (armed === undefined) return;
    if (armed > now) {
      // Brought forward for an ask that another pass has answered: the next is still owed at its time.
      QueueSql.ensure(
        context.sql,
        { type: "refs/expire-kept" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: armed },
      );
      return;
    }
    const { due, expired, asked } = RefsSql.expireKept(context.sql, now);
    // What only the expired tips reached is unreachable now: reclaim's scan is due, a day after the
    // last at most, or now when an administrator asked. Its own mark, which a scan in flight
    // doesn't clear (reclaim clears it as a job starts), so the purge isn't held a day.
    if (expired > 0)
      if (asked) ReclaimOps.askReclaim(context.sql, now);
      else ReclaimOps.noteReclaim(context.sql, now);
    if (due !== null)
      QueueSql.ensure(
        context.sql,
        { type: "refs/expire-kept" },
        {
          // The rest of what was asked for goes on ahead of background work, as this pass did.
          priority:
            asked && due <= now
              ? Queue.PRIORITY_FOREGROUND
              : Queue.PRIORITY_BACKGROUND,
          scheduled: due,
        },
      );
  });
  return Promise.resolve();
}

const refsPolicies: Queue.Policies<RefsMessage> = {
  "refs/expire-kept": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "It is the only pass that forgets kept tips: lost, the kept_expiry mark stays set, nothing arms another, and every tip kept from then on is kept (and its objects held from reclaim) forever.",
    cost: 0,
    rows: { read: 30, written: 12 },
  },
  "refs/clear-titles": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the ref log after a commit was removed for good: its titles go, since any may be that commit's words. Lost, somebody's removed words would stay on the repository's Activity. Rows only, no calls.",
    cost: 0,
    // Each row read by the page and again by its update (1,008 and 504 measured), and the queue's own.
    rows: { read: 2 * CLEAR_PAGE + 30, written: CLEAR_PAGE + 10 },
  },
};

export type {
  RefsMessage as Message,
  RefsExpireKeptMessage as ExpireKeptMessage,
};
export {
  forgetTitles,
  clearTitles,
  receiveRefsMessage as receive,
  refsPolicies as policies,
};
