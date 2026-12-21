// What the monthly limit on an account's cloud machines does to a container's sessions (the Tenant's
// machine-time aspect counts it). A new start is refused, and says why. A session that was working,
// or that something woke, keeps its wake queued and unasked for: nothing runs, nothing polls, and when
// the limit is raised or the month turns the Tenant says so (POST /limit/lifted) and it goes on.
//
// The caller's transaction. Synchronous, with no subrequest.
import * as BootActor from "../boot/boot-actor.ts";
import * as BootSql from "../boot/boot-sql.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

/** Why its session sleeps: auth reads the cause from these words (session/ending.ts, `machine-limit`). */
const LIMITED =
  "its account's cloud machines reached their limit for the month";

/**
 * Its container's end is heard after the limit: what was running is asleep, with a wake queued to go
 * on from where it stopped. However it ended: from the limit on the engine doesn't say it was cut. The ask that follows is refused at the Tenant, which then knows it waits.
 */
function stopped(
  context: Ctx.Context,
  now: number,
): RunnerQueue.QueueSession[] {
  const { sql } = context;
  const at = BootSql.selectLimitedAt(sql);
  if (!RunnerQueue.isCloud(context.entity.kind) || at === null || at > now)
    return [];
  const moved: RunnerQueue.QueueSession[] = [];
  for (const s of SessionsSql.selectLive(sql)) {
    if (s.state !== "running" || JobsSql.inFlight(sql, s.id)) continue;
    const agent = JobsSql.selectAgent(sql, s.id);
    if (agent === undefined) continue;
    const m = SessionsOps.moveSession(context, s.id, "asleep", now, {
      why: "failed: " + LIMITED,
      cause: "machine-limit",
    });
    if (m !== undefined) moved.push(m);
    JobsSql.insertJob(
      sql,
      {
        id: crypto.randomUUID().replace(/-/g, "").slice(0, 16),
        agentId: s.agentId,
        spec: { kind: "wake", agent, session: s.id, cut: LIMITED },
      },
      now,
    );
    BootActor.queueAsk(context, now);
  }
  return moved;
}

/** The limit is lifted: what waited on it is asked for again. */
function lifted(context: Ctx.Context, now: number): void {
  if (JobsSql.anyQueued(context.sql, now)) BootActor.queueAsk(context, now);
}

export { LIMITED, lifted, stopped };
