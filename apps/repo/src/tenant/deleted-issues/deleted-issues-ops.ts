// The deleted-issues aspect: what a Tenant does when an issue is deleted, restored or deleted for good
// in one of its repositories (githost#551). Its feed, its agents' activity and Home's outcomes keep a
// title and an excerpt on each row, so every read of them leaves out the rows about a deleted issue
// (deleted-issues-sql.ts without). They come back with a restore, and lose their words once it's for good.
//
// The repository says it as it says any issue's entry (ingest-ops.ts): `review/removed` for one that's
// gone, `review/upsert` for one that's there. An agent of another owner has its activity at its own
// home, so each home this Tenant sends to is told, in the order of what it was sent before.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as OutcomesSql from "../outcomes/outcomes-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as TenantSql from "../tenant-sql.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as DeletedIssuesSql from "./deleted-issues-sql.ts";
import type * as DeletedIssues from "./deleted-issues.ts";

/** Homes told a step, and rows looked at a step. */
const HOMES_PAGE = 50;
const CLEAR_PAGE = 500;

/** Tell the homes past `after` how the issue stands as the message runs. */
interface TellMessage {
  readonly type: "deleted-issues/tell";
  readonly repoId: number;
  readonly number: number;
  readonly after: number;
}

/** Clear the words of an issue deleted for good, from where the last page ended. */
interface ClearMessage {
  readonly type: "deleted-issues/clear";
  readonly repoId: number;
  readonly number: number;
  readonly at:
    | { readonly table: "feed"; readonly after: number }
    | { readonly table: "acted"; readonly after: DeletedIssuesSql.ActedAt };
}

type DeletedIssuesMessage = TellMessage | ClearMessage;

const deletedIssuesPolicies: Queue.Policies<DeletedIssuesMessage> = {
  "deleted-issues/tell": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the homes this Tenant sends agents' activity to, each told that an issue was deleted, restored or deleted for good (an outbox row each; the calls are views/deliver's). Lost, another owner's agent's page would go on showing a deleted issue's title.",
    cost: 0,
    // Each home: its cursor, an outbox row and the delivery queued.
    rows: { read: 10 * HOMES_PAGE, written: 8 * HOMES_PAGE },
  },
  "deleted-issues/clear": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the feed or of agents' activity: the rows about an issue deleted for good lose their title and excerpt. No read shows them meanwhile. Lost, the words would stay stored until the rows are pruned. Rows only, no calls.",
    cost: 0,
    rows: { read: 3 * CLEAR_PAGE, written: 2 * CLEAR_PAGE + 10 },
  },
};

const queue = (
  context: Tenant.Context,
  message: DeletedIssuesMessage,
): void => {
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
  });
};

/**
 * In the caller's transaction: how the issue stands now. Whether that's news here. The repository's
 * latest word wins, even over deleted for good: one brought back to an earlier time may have it again,
 * or another issue under its number.
 */
function stands(
  context: Tenant.Context,
  ref: DeletedIssues.Ref,
  state: DeletedIssues.State,
): boolean {
  const { sql } = context;
  const { repoId, number } = ref;
  const was = DeletedIssuesSql.select(sql, repoId, number) ?? "restored";
  if (was === state) return false;
  if (state === "restored") DeletedIssuesSql.remove(sql, repoId, number);
  else DeletedIssuesSql.put(sql, repoId, number, state === "purged");
  if (state === "purged") {
    OutcomesSql.reopened(sql, repoId, number);
    queue(context, {
      type: "deleted-issues/clear",
      repoId,
      number,
      at: { table: "feed", after: 0 },
    });
  }
  return true;
}

/** One of this Tenant's repositories says it, in the caller's transaction. Nothing where it's known. */
function changed(
  context: Tenant.Context,
  ref: DeletedIssues.Ref,
  state: DeletedIssues.State,
): void {
  if (!stands(context, ref, state)) return;
  // A page of the feed read before this mustn't answer for one after it.
  TenantSql.bumpEpoch(context.sql);
  // Its two ids by name: `ref` may be the whole event it came in.
  const { repoId, number } = ref;
  queue(context, { type: "deleted-issues/tell", repoId, number, after: 0 });
}

function tell(context: Tenant.Context, m: TellMessage): void {
  const { sql } = context;
  const { repoId, number } = m;
  const state = DeletedIssuesSql.select(sql, repoId, number) ?? "restored";
  const homes = DeletedIssuesSql.homesAfter(sql, m.after, HOMES_PAGE);
  for (const home of homes)
    ViewsOps.issueStands(context, home, { repoId, number, state });
  const last = homes.at(-1);
  if (homes.length === HOMES_PAGE && last !== undefined)
    queue(context, { ...m, after: last });
}

function clear(context: Tenant.Context, m: ClearMessage): void {
  const { sql } = context;
  // There again since: what's left of its words stays.
  if (DeletedIssuesSql.select(sql, m.repoId, m.number) !== "purged") return;
  const next = (at: ClearMessage["at"]): void => {
    queue(context, { ...m, at });
  };
  if (m.at.table === "feed") {
    const after = DeletedIssuesSql.clearFeed(sql, m, m.at.after, CLEAR_PAGE);
    next(
      after === undefined
        ? { table: "acted", after: [0, 0, 0, 0] }
        : { table: "feed", after },
    );
    return;
  }
  const after = DeletedIssuesSql.clearActed(sql, m, m.at.after, CLEAR_PAGE);
  if (after !== undefined) next({ table: "acted", after });
}

function receiveDeletedIssuesMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: DeletedIssuesMessage,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (message.type === "deleted-issues/tell") tell(context, message);
    else clear(context, message);
  });
}

export type { DeletedIssuesMessage as Message };
export {
  changed,
  deletedIssuesPolicies as policies,
  receiveDeletedIssuesMessage as receive,
  stands,
};
