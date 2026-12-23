// The usage aspect's queued work: telling the payer's Account that its plan's storage, or this
// period's CI minutes, crossed 80% or 100%, so its people hear it (auth's notice aspect records it and delivers it to
// their Inboxes, as main's account notices did). Queued in the transaction that charged the
// crossing (usage-ops ciCharge records each level once a period) or settled it (settle), and sent on
// `githost-usage-notice`: repo tells auth by queue.
import type { UsageNoticeMessage } from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Tenant from "../tenant.ts";
import * as UsageOps from "./usage-ops.ts";
import type * as Usage from "./usage.ts";

/**
 * The payer crossed `level` percent of its storage, or of its CI minutes or machine time in `period`; 0: what
 * its people were told of it is no longer true.
 */
interface UsageNoticeQueued {
  readonly type: "usage/notice";
  readonly metric: UsageNoticeMessage["metric"];
  readonly period: string;
  readonly level: UsageNoticeMessage["level"];
  /** Used and included when that was so: bytes, the period's CI minutes, or micro-dollars. */
  readonly used: number;
  readonly included: UsageNoticeMessage["included"];
  readonly plan: string;
  /** machine: the agents that used the most. */
  readonly agents?: UsageNoticeMessage["agents"];
  readonly at: number;
}

/** More reservations expired than one reading of the meters releases: release the rest. */
interface UsageExpiredQueued {
  readonly type: "usage/expired";
}

type UsageMessage = UsageNoticeQueued | UsageExpiredQueued;

const usagePolicies: Queue.Policies<UsageMessage> = {
  "usage/notice": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued with the change that crossed the level, which happens once: lost, the payer's people never hear that they are near or past it, or go on being told so once it's over. A failed send throws, and the drain tries it again; auth keeps one notice per key.",
    cost: 1,
    // Measured in repo's own tests (rows-from-units.ts): at most 1 read and 1 written past the floor.
    rows: { read: 20, written: 4 },
  },
  "usage/expired": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "An expired reservation counts toward the payer's storage and repositories until it's released, so past a page of them a payer could be refused room nobody holds. Each reading of the meters releases RELEASE first; this releases the rest, a page at a time, when there are more. Queued so no call releases more than a page.",
    cost: 0,
    // A page of PRUNE_PAGE reservations released, the total's row, and the queue's own.
    rows: { read: 100 + 20, written: 100 + 6 },
  },
};

/** Stored bytes that crossed 80% or 100% of the plan, queued in the transaction that counted them. */
function enqueueCrossing(
  sql: SqlStorage,
  crossed: UsageOps.StorageCrossing | null,
  now: number,
): void {
  if (crossed === null) return;
  QueueSql.enqueue<UsageNoticeQueued>(
    sql,
    {
      type: "usage/notice",
      metric: "storage",
      period: UsageOps.periodOf(now),
      ...crossed,
      at: now,
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The payer's limits were `before` and just changed: what that eased is settled. In the caller's transaction. */
function enqueueEased(
  sql: SqlStorage,
  before: Usage.Limits,
  now: number,
): void {
  for (const e of UsageOps.eased(sql, before, now))
    QueueSql.enqueue<UsageNoticeQueued>(
      sql,
      { type: "usage/notice", level: 0, ...e, at: now },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

async function receiveUsageMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: UsageMessage,
): Promise<void> {
  const { context } = access;
  if (message.type === "usage/expired") {
    const { sql, storage } = context;
    storage.transactionSync(() =>
      UsageOps.releaseExpired(sql, Date.now(), UsageOps.PRUNE_PAGE),
    );
    return;
  }
  const sent: UsageNoticeMessage = {
    kind: "usage-notice",
    tenantId: context.entity.tenantId,
    metric: message.metric,
    period: message.period,
    level: message.level,
    used: message.used,
    included: message.included,
    plan: message.plan,
    ...(message.agents === undefined ? {} : { agents: message.agents }),
    at: message.at,
  };
  await context.env.UsageNoticeQueue.send(sent);
}

export type { UsageMessage as Message };
export {
  usagePolicies as policies,
  enqueueCrossing,
  enqueueEased,
  receiveUsageMessage as receive,
};
