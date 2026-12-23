// The claude-saved aspect's queued work (githost#744): a person saved a Claude secret, and the agents asleep for
// want of one are told, a page at a time, so the save costs the same however many wait. Each agent's Account
// decides whether it goes on (auth's POST /session/claude-saved, through githost-session-moved).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ListingSql from "../listing/listing-sql.ts";
import type * as Tenant from "../tenant.ts";

interface ClaudeSavedMessage {
  readonly type: "claude/saved";
  /** Who saved it: the wake is made by them. */
  readonly by: { readonly id: number; readonly login: string };
  /** The one agent it was given to; null: every agent of the account's that waits. */
  readonly agent: number | null;
  /** When it was saved, ms: an agent that fell asleep since had the new one. */
  readonly at: number;
  /** The last agent told. */
  readonly after: number;
}

/** Agents told in one run, in one call. */
const PAGE = 50;

const claudeSavedPolicies: Queue.Policies<ClaudeSavedMessage> = {
  "claude/saved": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Agents stopped for want of a Claude secret go on by themselves once their person saves one, and nothing else starts them. Queued because any number may wait, and the save shouldn't wait for them. A send that fails throws, and the drain tries it again.",
    cost: 1,
    // A page off the partial index, each with its row, and the next page's message.
    rows: { read: 2 * PAGE + 10, written: 6 },
  },
};

/** Tell those who wait. In the caller's transaction. */
function queue(
  sql: SqlStorage,
  saved: Omit<ClaudeSavedMessage, "type" | "after">,
): void {
  QueueSql.enqueue<ClaudeSavedMessage>(
    sql,
    { type: "claude/saved", ...saved, after: 0 },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

async function receiveClaudeSavedMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ClaudeSavedMessage,
): Promise<void> {
  const { entity, env, sql } = access.context;
  const { by, agent, at, after } = message;
  const waiting = ListingSql.selectClaudeWaits(sql, agent, after, PAGE);
  const last = waiting.at(-1);
  // Its owner hears too, once: agents that have never run wait there, with no session to be asleep in (githost#870).
  const hears = after === 0 ? [entity.tenantId, ...waiting] : waiting;
  if (hears.length === 0) return;
  const told = hears.map((agentId): Inbound.ClaudeSavedMessage => ({
    kind: "claude/saved",
    agentId,
    by,
    at,
  }));
  await env.SessionMovedQueue.sendBatch(told.map((body) => ({ body })));
  if (agent === null && last !== undefined && waiting.length === PAGE)
    QueueSql.enqueue<ClaudeSavedMessage>(
      sql,
      { ...message, after: last },
      { priority: Queue.PRIORITY_FOREGROUND },
    );
}

export type { ClaudeSavedMessage as Message };
export {
  PAGE,
  claudeSavedPolicies as policies,
  queue,
  receiveClaudeSavedMessage as receive,
};
