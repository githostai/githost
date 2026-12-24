// The agent's spend as its home Tenant hears it (account/spend, docs/contributing/agents.md#the-row-every-list-reads listing row): its
// budget as its own pages say it, or, for one that spends from a budget above, what it has spent. Money
// moving, a budget used up, the first it spends and its session's end are told at once; any other spend at
// most every five minutes, the last of a burst included. So its owner's list never says it spent nothing
// once it has, and is right as soon as it's done. One budget/told message does it, since what an agent spent from a budget above is in
// that budget's ledger (1 call each). A spend with a telling already queued writes nothing here.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import type * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

/** How soon what a budget above couldn't be told is sent again; after that, as often as spend is told. */
const SOON_MS = 5_000;

/**
 * Queue the telling for `by`, unless one is due by then: after a failure, that one is told how long it has been
 * failing. In the caller's transaction.
 */
function queue(context: Account.Context, by: number, failing?: true): void {
  const { sql, entity } = context;
  const dueAt = LedgerSql.selectTold(sql, entity.accountId)?.dueAt ?? null;
  const due = dueAt !== null && dueAt <= by;
  if (due && failing === undefined) return;
  const at = due ? dueAt : by;
  if (!due) LedgerSql.setToldDue(sql, entity.accountId, at);
  QueueSql.ensure<Budget.ToldMessage>(
    sql,
    { type: "budget/told" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at, failing },
  );
}

/**
 * Its money moved, or it was used up: its home hears now, and whether that stops it or lets it go on.
 * In the transaction of the change.
 */
function moved(context: Account.Context): void {
  if (context.entity.type !== "Bot") return;
  queue(context, Date.now());
  BudgetOps.settleAsk(context);
  SessionOps.restop(context);
}

/** Its session ended: its home hears what it came to. In the transaction of the end. */
function ended(context: Account.Context): void {
  if (context.entity.type === "Bot") queue(context, Date.now());
}

/** What it spent didn't reach the budget above: it's sent again shortly. In a transaction. */
function soon(context: Account.Context): void {
  if (context.entity.type === "Bot") queue(context, Date.now() + SOON_MS);
}

/** Whether its home was last told it had spent nothing, or never told. */
function toldNothing(said: string | null): boolean {
  if (said === null) return true;
  const last: unknown = JSON.parse(said);
  return (
    typeof last === "object" &&
    last !== null &&
    "spent" in last &&
    last.spent === 0
  );
}

/**
 * It spent: its home hears now if that's the first it hears of any, else Ledger.SPEND_EVERY_MS after it
 * last heard. In a transaction.
 */
function spent(context: Account.Context): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return;
  const told = LedgerSql.selectTold(sql, entity.accountId);
  const now = Date.now();
  queue(
    context,
    toldNothing(told?.said ?? null)
      ? now
      : Math.max(now, (told?.toldAt ?? 0) + Ledger.SPEND_EVERY_MS),
  );
}

/** Its home is to hear what stands, whatever it was told. In a transaction. */
function retell(context: Account.Context): void {
  LedgerSql.forgetTold(context.sql, context.entity.accountId);
  moved(context);
}

/**
 * The budget/told message: send the budgets above what they haven't taken of what it spent, then record
 * what stands, unless it's what was told last. Never throws: a budget above that can't be reached now is
 * asked again later.
 */
async function tell(context: Account.Context): Promise<void> {
  const { sql, storage, entity } = context;
  const { accountId } = entity;
  if (entity.type !== "Bot") return;
  // Cleared before anything is awaited: a spend meanwhile queues the next.
  LedgerSql.setToldDue(sql, accountId, null);
  let state: Budget.State;
  const rid = crypto.randomUUID();
  try {
    await BudgetSpendOps.settleAll(context, rid);
    state = await BudgetOps.askShownState(context, rid);
  } catch (error) {
    console.error(failureLine(`budget/told: ${String(accountId)}`, error));
    storage.transactionSync(() =>
      queue(context, Date.now() + Ledger.SPEND_EVERY_MS, true),
    );
    return;
  }
  const { spent, budget, allotted, exhaustedAt } = state;
  const told = LedgerSql.selectTold(sql, accountId);
  const own = told?.own ?? 0;
  const usedAt = told?.usedAt ?? undefined;
  const said = JSON.stringify({
    spent,
    budget,
    allotted,
    exhaustedAt,
    own,
    usedAt,
  });
  const before = told?.said ?? null;
  // Nothing to say of one that has no budget and never spent.
  if (said === before || (before === null && budget === null && spent === 0))
    return;
  const now = Date.now();
  storage.transactionSync(() => {
    LedgerSql.setTold(sql, accountId, now, said);
    StreamOps.record(
      context,
      {
        type: "account/spend",
        accountId,
        spent,
        budget,
        allotted,
        exhaustedAt,
        own,
        ownSince: told?.ownSince ?? null,
        usedAt,
        on: Ledger.mostSpentOn(told?.spentOn ?? {}),
      },
      now,
    );
    StreamOps.schedulePending(context, now);
  });
}

export { ended, moved, retell, soon, spent, tell };
