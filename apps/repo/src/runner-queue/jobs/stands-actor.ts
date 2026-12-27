// The jobs aspect's message: `jobs/stands`, whether the starts that waited for a computer are still wanted.
//
// A start a person asked for waits for their computer however long that takes (githost#1156), so by the time it's
// back the work may be done, closed or somebody else's. Only the agent's Account can say, so nothing is handed over
// before it has: when the computer is in touch again (held-ops.ts sweep), each start held so is asked about, in one
// sendBatch to githost-session-moved as `runner/stands`, and the Account answers `POST /jobs/:jobId/stands`
// (jobs-ops.ts stands).
//
// Must not be lost: nothing else begins or ends a start held so. It's queued again AGAIN_MS later while any is still
// held, so an answer that never came is asked for again, and one asked about twice is answered twice, which changes
// nothing the second time. Out of touch again, it stops: the sweep asks once the computer is back.
//
// Interleaving
// - await sendStands: a job may be answered, stopped or removed meanwhile, and its answer finds it so.
import type * as Inbound from "@githost/lib/inbound";
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as HeldSql from "../held/held-sql.ts";
import * as JobsSql from "./jobs-sql.ts";

interface StandsMessage {
  readonly type: "jobs/stands";
}

/** One sendBatch takes at most 100 messages. */
const SEND_BATCH = 100;
/** How long an answer is waited for before it's asked for again. */
const AGAIN_MS = 5 * 60_000;
const RETRY_MS = 30_000;

/** In the caller's transaction: its computer is in touch, so what's held there for it is asked about now. */
function ask(context: Ctx.Context): void {
  if (JobsSql.selectHeldStarts(context.sql).length === 0) return;
  QueueSql.ensure<StandsMessage>(
    context.sql,
    { type: "jobs/stands" },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

async function receiveStandsMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: StandsMessage,
): Promise<void> {
  const { context } = access;
  const { runnerId, name, kind } = context.entity;
  if (kind !== "local" || HeldSql.selectState(context.sql) === "offline")
    return;
  // At most a session each, and a runner keeps 200 (MAX_LIVE_SESSIONS): the rest go once these are answered.
  const held = JobsSql.selectHeldStarts(context.sql);
  if (held.length === 0) return;
  let sent = true;
  try {
    await context.ports.sendStands(
      held.slice(0, SEND_BATCH).map((h): Inbound.RunnerStandsMessage => ({
        kind: "runner/stands",
        agentId: h.agentId,
        runner: runnerId,
        name,
        job: h.id,
        session: h.session,
      })),
    );
  } catch (error) {
    sent = false;
    console.error(
      failureLine(
        "runner " + runnerId + ": asking whether its starts still stand",
        error,
      ),
    );
  }
  const soon = !sent || held.length > SEND_BATCH;
  QueueSql.ensure<StandsMessage>(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: Date.now() + (soon ? RETRY_MS : AGAIN_MS),
    ...(sent ? {} : { failing: true }),
  });
}

const standsPolicies: Queue.Policies<StandsMessage> = {
  "jobs/stands": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A start that waited for its computer stays held once that's back: nothing else begins it or ends it.",
    cost: 1,
    // The jobs held there, at most a session each (MAX_LIVE_SESSIONS, 200), and a fifth more.
    rows: { read: 480, written: 10 },
  },
};

export type { StandsMessage as Message };
export { ask, standsPolicies as policies, receiveStandsMessage as receive };
