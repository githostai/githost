// A person's computer taken off githost (`POST /revoke`): nothing will run there or answer for it again,
// so its queue ends what it holds, all at once. Every session not ended ends, one asleep or still
// starting included, saying its computer was removed; left as they were, their agents looked asleep,
// with every wake refused and a start elsewhere refused as busy. What was said to a runner and never
// answered is over with them.
//
// Bounded: a queue keeps at most SessionsSql.MAX_LIVE_SESSIONS sessions and JobsSql.MAX_OPEN_JOBS jobs.
// No subrequest: each agent's Account hears from the outbox, as of any other move.
//
// Run again wherever a removed computer's queue is asked for something, so one removed before githost
// ended its sessions is put right by whoever next needs one of its agents. Run twice, it finds nothing.
import type * as Ctx from "../runner-queue-context.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

/** Why, as auth reads it for its cause (`computer-removed`, ending.ts) and a person reads it. */
const REMOVED_WHY = "its computer was removed";

/** In the caller's transaction. Nothing for a computer not removed, or for an agent's container. */
function endAll(context: Ctx.Context, now: number): void {
  const { sql, entity } = context;
  if (entity.revokedAt === null || entity.kind === "container") return;
  const open = JobsSql.selectOpen(sql);
  for (const job of open)
    if (job.kind === "stop" || job.kind === "retire")
      // Someone asked for that end: it stays theirs, not confirmed, its folder kept.
      JobsOps.failUntaken(context, job, REMOVED_WHY, now);
    else {
      JobsSql.markDone(sql, job.id, { ok: false, error: REMOVED_WHY }, now);
      // A renewal under way: the session it was ending ends as its renewal asked.
      const { ends } = JobsSql.stored(job).spec;
      if (job.kind === "fresh" && ends !== undefined)
        SessionsOps.moveSession(context, ends, "ended", now, {
          why: "renewed",
        });
    }
  for (const s of SessionsSql.selectLive(sql))
    SessionsOps.moveSession(context, s.id, "ended", now, {
      why: REMOVED_WHY,
      incident: "computer-removed:" + entity.runnerId,
    });
  const last = open.at(-1);
  if (last !== undefined) JobsSql.pruneDone(sql, last.seq);
}

export { REMOVED_WHY, endAll };
