// What pushes were titled, forgotten in a Tenant's feed and in its agents' activity (githost/githost#929). A feed row
// for a push carries the first line of the commit it moved a branch to, which may be the very words somebody asked to
// have gone, so when a commit is removed for good its repository says `repo/titles-cleared` and every title its pushes
// had so far goes: which of them held the commit is a walk of history, and a miss would keep the words.
//
// An agent of another owner has its activity at its own home, so each home this Tenant sends to is told, after all it
// was sent before (`titles-cleared`, views.ts), and clears its own copies.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import * as TenantSql from "../tenant-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as FeedSql from "./feed-sql.ts";

/** Homes told a step, and rows looked at a step. */
const HOMES_PAGE = 50;
const CLEAR_PAGE = 500;

/** The pushes of a repository in one Tenant's feed, up to a row of it. */
interface PushesUpTo {
  readonly repoId: number;
  /** The Tenant whose feed `upTo` is a row of. */
  readonly tenantId: number;
  readonly upTo: number;
}

/** Tell the homes past `after`. */
interface TellMessage extends PushesUpTo {
  readonly type: "feed/titles-tell";
  readonly after: number;
}

/** Clear a page, from where the last ended: the feed first, then agents' activity. */
interface ClearMessage extends PushesUpTo {
  readonly type: "feed/titles-clear";
  readonly at:
    | { readonly table: "feed"; readonly after: number }
    | { readonly table: "acted"; readonly after: DeletedIssuesSql.ActedAt };
}

type FeedTitlesMessage = TellMessage | ClearMessage;

const feedTitlesPolicies: Queue.Policies<FeedTitlesMessage> = {
  "feed/titles-tell": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the homes this Tenant sends agents' activity to, each told to forget what a repository's pushes were titled (an outbox row each; the calls are views/deliver's). Lost, another owner's agent's page would go on showing words from a commit removed for good.",
    cost: 0,
    // Each home: its cursor, an outbox row and the delivery queued.
    rows: { read: 10 * HOMES_PAGE, written: 8 * HOMES_PAGE },
  },
  "feed/titles-clear": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the feed or of agents' activity after a commit was removed for good: its repository's pushes lose their titles. Lost, the removed words would show until the rows are pruned. Rows only, no calls.",
    cost: 0,
    // Each row read by the page and again by its update (1,017 and 508 measured), and the queue's own.
    rows: { read: 2 * CLEAR_PAGE + 50, written: CLEAR_PAGE + 20 },
  },
};

const queue = (sql: SqlStorage, message: FeedTitlesMessage): void => {
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_FOREGROUND });
};

/** One of this Tenant's repositories says it, in the caller's transaction. */
function cleared(context: Tenant.Context, repoId: number): void {
  const { sql } = context;
  const { tenantId } = context.entity;
  const upTo = FeedSql.selectHead(sql).seq;
  // A page of the feed read before this mustn't answer for one after it.
  TenantSql.bumpEpoch(sql);
  const pushes = { repoId, tenantId, upTo };
  queue(sql, {
    ...pushes,
    type: "feed/titles-clear",
    at: { table: "feed", after: 0 },
  });
  queue(sql, { ...pushes, type: "feed/titles-tell", after: 0 });
}

/** Another Tenant says it of a repository of its own: this one's agents acted there. In the caller's transaction. */
function clearedThere(context: Tenant.Context, pushes: PushesUpTo): void {
  queue(context.sql, {
    ...pushes,
    type: "feed/titles-clear",
    at: { table: "acted", after: [0, 0, 0, 0] },
  });
}

function tell(context: Tenant.Context, m: TellMessage): void {
  const homes = DeletedIssuesSql.homesAfter(context.sql, m.after, HOMES_PAGE);
  for (const home of homes)
    ViewsOps.titlesCleared(context, home, {
      repoId: m.repoId,
      upTo: m.upTo,
    });
  const last = homes.at(-1);
  if (homes.length === HOMES_PAGE && last !== undefined)
    queue(context.sql, { ...m, after: last });
}

function clear(sql: SqlStorage, m: ClearMessage): void {
  if (m.at.table === "feed") {
    const after = clearFeed(sql, m, m.at.after, CLEAR_PAGE);
    // Until its row's page was cleared a title could still be read, and kept, under the epoch `cleared` made.
    if (after === undefined) TenantSql.bumpEpoch(sql);
    queue(sql, {
      ...m,
      at:
        after === undefined
          ? { table: "acted", after: [0, 0, 0, 0] }
          : { table: "feed", after },
    });
    return;
  }
  const after = clearActed(sql, m, m.at.after, CLEAR_PAGE);
  if (after !== undefined) queue(sql, { ...m, at: { table: "acted", after } });
}

type Titled = { readonly titled: number };
const TITLED = "kind = 'refs.pushed' AND title IS NOT NULL";

/** A page of the repository's feed past seq `after`. The seq it ends at, or undefined at its end. */
function clearFeed(
  sql: SqlStorage,
  { repoId, upTo }: PushesUpTo,
  after: number,
  limit: number,
): number | undefined {
  const rows = sql
    .exec<Titled & { readonly seq: number }>(
      `SELECT seq, ${TITLED} AS titled FROM feed_events WHERE repo_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
      repoId,
      after,
      upTo,
      limit,
    )
    .toArray();
  for (const r of rows)
    if (r.titled !== 0)
      sql.exec("UPDATE feed_events SET title = NULL WHERE seq = ?", r.seq);
  return rows.length < limit ? undefined : rows.at(-1)?.seq;
}

/** As clearFeed, a page of every agent's activity kept here, in its table's order. */
function clearActed(
  sql: SqlStorage,
  { repoId, tenantId, upTo }: PushesUpTo,
  after: DeletedIssuesSql.ActedAt,
  limit: number,
): DeletedIssuesSql.ActedAt | undefined {
  const rows = sql
    .exec<
      Titled & {
        readonly accountId: number;
        readonly at: number;
        readonly tenantId: number;
        readonly seq: number;
      }
    >(
      "SELECT account_id AS accountId, at, tenant_id AS tenantId, seq, " +
        `(repo_id = ? AND tenant_id = ? AND seq <= ? AND ${TITLED}) AS titled FROM actor_feed ` +
        "WHERE (account_id, at, tenant_id, seq) > (?, ?, ?, ?) ORDER BY account_id, at, tenant_id, seq LIMIT ?",
      repoId,
      tenantId,
      upTo,
      ...after,
      limit,
    )
    .toArray();
  for (const r of rows)
    if (r.titled !== 0)
      sql.exec(
        "UPDATE actor_feed SET title = NULL WHERE account_id = ? AND at = ? AND tenant_id = ? AND seq = ?",
        r.accountId,
        r.at,
        r.tenantId,
        r.seq,
      );
  const last = rows.at(-1);
  return rows.length < limit || last === undefined
    ? undefined
    : [last.accountId, last.at, last.tenantId, last.seq];
}

function receiveFeedTitlesMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: FeedTitlesMessage,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (message.type === "feed/titles-tell") tell(context, message);
    else clear(context.sql, message);
  });
}

export type { FeedTitlesMessage as Message, PushesUpTo };
export {
  cleared,
  clearedThere,
  feedTitlesPolicies as policies,
  receiveFeedTitlesMessage as receive,
};
