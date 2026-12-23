// What the waiting-start aspect queues, and when: apart from its receiver (waiting-start-actor.ts), so each aspect that
// brings a way to run, or stops an agent, can say so without importing what the receiver calls.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as WaitingStartSql from "./waiting-start-sql.ts";

/** Try those past `after`, a page. */
interface LookMessage {
  readonly type: "waiting-start/look";
  readonly after: number;
}

interface EndMessage {
  readonly type: "waiting-start/end";
  readonly ownerId: number;
  /** The start it is; null: all of the agent's. */
  readonly key: string | null;
  /** One asked for since isn't over: an end that failed comes late. */
  readonly until: number;
  /** Failures before it. */
  readonly attempt: number;
}

type WaitingStartMessage = LookMessage | EndMessage;

/** Try what waits, if anything does. In the caller's transaction. */
function queueLook(sql: SqlStorage): void {
  if (WaitingStartSql.waitsAny(sql))
    QueueSql.enqueue<LookMessage>(
      sql,
      { type: "waiting-start/look", after: 0 },
      { priority: Queue.PRIORITY_FOREGROUND },
    );
}

/**
 * At the agent, in the caller's transaction: its waits asked for by `until` end, or the one of `key`, here now and at
 * its owner after.
 * `at`: the owner a start sent again says it waited at, which is told whether or not the agent has kept a wait: one
 * whose first refusal was lost on its way here is still named there.
 */
function queueEnd(
  context: Account.Context,
  key: string | null,
  until: number,
  at?: number,
): void {
  const { entity, sql } = context;
  if (entity.type !== "Bot") return;
  const kept = WaitingStartSql.endHere(sql, key, until);
  if (!kept && at === undefined) return;
  QueueSql.enqueue<EndMessage>(
    sql,
    {
      type: "waiting-start/end",
      ownerId: at ?? entity.ownerId,
      key,
      until,
      attempt: 0,
    },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

export type {
  LookMessage as Look,
  EndMessage as End,
  WaitingStartMessage as Message,
};
export { queueEnd as end, queueLook as look };
