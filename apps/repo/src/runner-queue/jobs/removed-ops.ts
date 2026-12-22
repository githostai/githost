// A person's computer taken off githost (`POST /revoke`): nothing will run there or answer for it again,
// so its queue ends what it holds, all at once. Every session not ended ends, one asleep or still
// starting included, saying its computer was removed; left as they were, their agents looked asleep,
// with every wake refused and a start elsewhere refused as busy. What was said to a runner and never
// answered is over with them.
//
// Bounded: a queue keeps at most SessionsSql.MAX_LIVE_SESSIONS sessions and JobsSql.MAX_OPEN_JOBS jobs.
// No subrequest: each agent's Account hears from the outbox, as of any other move.
import {
  type DeletedWhy,
  foundThere,
  lostThere,
} from "@githost/lib/codespace-deleted";
import type * as Ctx from "../runner-queue-context.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as HeldOps from "../held/held-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

/** Why, as auth reads it for its cause (`computer-removed`, ending.ts) and a person reads it. */
const REMOVED_WHY = "its computer was removed";

/** The same of a codespace (`codespace-deleted`): its person chose that, and its disk went with it (githost#860). */
const DELETED_WHY = "its codespace was deleted";

/**
 * What went with a deleted codespace: a move's `deleted` for `s`, from the last look at that agent's folder. One that
 * never ran there, and has no folder, had nothing.
 */
function wentWith(
  context: Ctx.Context,
  why: DeletedWhy | undefined,
  now: number,
): (s: SessionsSql.SessionRow) => SessionsOps.MoveOptions["deleted"] {
  const folders = CodespaceSql.selectFolders(context.sql);
  const unpushed = CodespaceSql.select(context.sql)?.unpushed ?? null;
  return (s) => {
    const login = s.agentLogin.toLowerCase();
    const never =
      s.nativeId === null &&
      folders?.folders.some((f) => f.agent.toLowerCase() === login) !== true;
    return {
      why: why ?? null,
      at: now,
      found: never
        ? {
            lookedAt: now,
            commits: 0,
            files: 0,
            stashes: 0,
            loose: 0,
            whole: true,
          }
        : foundThere(s.agentLogin, folders, unpushed),
    };
  };
}

/**
 * An agent that had gone from here, and whose folder still held something saved nowhere, is told that's gone. 20
 * folders at most, a read or two each. In the caller's transaction, before anything here ends.
 */
function tellLeft(
  context: Ctx.Context,
  went: ReturnType<typeof wentWith>,
  now: number,
): void {
  const { sql } = context;
  const live = new Set(
    SessionsSql.selectLive(sql).map((s) => s.agentLogin.toLowerCase()),
  );
  for (const { agent } of CodespaceSql.selectFolders(sql)?.folders ?? []) {
    if (live.has(agent.toLowerCase())) continue;
    const last = SessionsSql.selectLastEndedOf(sql, agent);
    const deleted = last === undefined ? undefined : went(last);
    if (last !== undefined && lostThere(deleted?.found ?? null))
      SessionsOps.tellSaved(context, last.id, { deleted }, now);
  }
}

/** In the caller's transaction. `why`: a codespace's, as auth said it. Nothing for a computer not removed, or for an agent's container. */
function endAll(context: Ctx.Context, now: number, why?: DeletedWhy): void {
  const { sql, entity } = context;
  if (entity.revokedAt === null || entity.kind === "container") return;
  const went =
    entity.kind === "codespace" ? wentWith(context, why, now) : undefined;
  const said = went === undefined ? REMOVED_WHY : DELETED_WHY;
  if (went !== undefined) tellLeft(context, went, now);
  const open = JobsSql.selectOpen(sql);
  for (const job of open)
    if (job.kind === "stop" || job.kind === "retire" || job.kind === "save")
      // Someone asked for that end: it stays theirs, not confirmed, its folder kept. What was to be saved is gone.
      JobsOps.failUntaken(context, job, said, now);
    else {
      JobsSql.markDone(sql, job.id, { ok: false, error: said }, now);
      HeldOps.left(context, job.id);
      // A renewal under way: the session it was ending ends as its renewal asked.
      const { ends } = JobsSql.stored(job).spec;
      if (job.kind === "fresh" && ends !== undefined)
        SessionsOps.moveSession(context, ends, "ended", now, {
          why: "renewed",
          cause: "renewed",
        });
    }
  for (const s of SessionsSql.selectLive(sql))
    SessionsOps.moveSession(context, s.id, "ended", now, {
      why: said,
      ...(went === undefined
        ? {
            cause: "computer-removed",
            incident: "computer-removed:" + entity.runnerId,
          }
        : { cause: "codespace-deleted", deleted: went(s) }),
    });
  if (went !== undefined) CodespaceSql.clearFound(sql);
  const last = open.at(-1);
  if (last !== undefined) JobsSql.pruneDone(sql, last.seq);
}

export { DELETED_WHY, REMOVED_WHY, endAll };
