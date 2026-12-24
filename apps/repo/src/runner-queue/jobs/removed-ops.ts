// A person's computer taken off githost (`POST /revoke`): nothing will run there or answer for it again,
// so its queue ends what it holds, all at once. Every session not ended ends, one asleep or still
// starting included, saying its computer was removed; left as they were, their agents looked asleep,
// with every wake refused and a start elsewhere refused as busy. What was said to a runner and never
// answered is over with them.
//
// Bounded: a queue keeps at most SessionsSql.MAX_LIVE_SESSIONS sessions and JobsSql.MAX_OPEN_JOBS jobs.
// No subrequest: each agent's Account hears from the outbox, as of any other move.
import { failureLine } from "@githost/lib/failure-line";
import { type DeletedWhy, foundThere } from "@githost/lib/codespace-deleted";
import {
  type MachineUnpushed,
  machineUnpushedOf,
} from "@githost/lib/machine-unpushed";
import type * as Ctx from "../runner-queue-context.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as MachineOps from "../machine-ops.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as HeldOps from "../held/held-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

/** Why, as auth reads it for its cause (`computer-removed`, ending.ts) and a person reads it. */
const REMOVED_WHY = "its computer was removed";

/** The same of a codespace (`codespace-deleted`): its person chose that, and its disk went with it (githost#860). */
const DELETED_WHY = "its codespace was deleted";

/** How long a delete waits for its look: one takes under a second, and what was last known does where it doesn't come. */
const LOOK_MS = 6_000;

/**
 * What no remote has in a codespace that's up as it's deleted, looked at now (1 call). What its person was shown before
 * they pressed was such a look, and nothing keeps those (githost#860). Undefined: it's down or removed already, or
 * didn't say. Never throws, and never wakes one (`auto`).
 */
async function lookNow(
  context: Ctx.Context,
): Promise<MachineUnpushed | undefined> {
  const { runnerId, ownerId, kind, revokedAt, machineState } = context.entity;
  if (
    kind !== "codespace" ||
    revokedAt !== null ||
    machineState === null ||
    MachineOps.isDown(machineState)
  )
    return undefined;
  const look = async (): Promise<MachineUnpushed | undefined> => {
    const answer = await context.ports.machine(
      { runnerId, user: ownerId },
      "unpushed",
      new Request("https://runner-queue.local/machine/unpushed?auto=1", {
        headers: { "x-githost-by": String(ownerId) },
      }),
    );
    if (answer.ok) return machineUnpushedOf(await answer.json());
    await answer.body?.cancel();
    return undefined;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), LOOK_MS);
  });
  try {
    const found = await Promise.race([look(), late]);
    // A look that ran out of time has found nothing, which says less than what was known.
    return found === undefined ||
      (found.clones.length === 0 && found.unread > 0)
      ? undefined
      : found;
  } catch (error) {
    console.error(
      failureLine("runner " + runnerId + ": a look as it's deleted", error),
    );
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * What went with a deleted codespace: a move's `deleted` for a session, from the last look at its agent's folder.
 * `live`: it hadn't ended, so a folder no look names may be newer than the look.
 */
function wentWith(
  context: Ctx.Context,
  why: DeletedWhy | undefined,
  now: number,
  looked: MachineUnpushed | undefined,
): (
  s: SessionsSql.SessionRow,
  live: boolean,
) => SessionsOps.MoveOptions["deleted"] {
  const { sql } = context;
  const folders = CodespaceSql.selectFolders(sql);
  const unpushed = CodespaceSql.select(sql)?.unpushed ?? null;
  const listed = new Set(folders?.folders.map((f) => f.agent.toLowerCase()));
  const ran = new Set(SessionsSql.selectLastRan(sql).map((s) => s.agentId));
  return (s, live) => {
    // The look named every folder there was, and none of this agent's: it never had one, or that was saved and let go.
    const none =
      folders?.more === 0 &&
      !listed.has(s.agentLogin.toLowerCase()) &&
      (!live || (s.nativeId === null && !ran.has(s.agentId)));
    return {
      why: why ?? null,
      at: now,
      found: none
        ? {
            lookedAt: now,
            commits: 0,
            files: 0,
            stashes: 0,
            loose: 0,
            whole: true,
          }
        : foundThere(s.agentLogin, folders, unpushed, looked),
    };
  };
}

/**
 * In the caller's transaction. `why`: a codespace's, as auth said it. Nothing for a computer not removed, or for an
 * agent's container. Asked again, as auth does until it's answered, it ends what the last try didn't; what it then says
 * again of a deleted codespace, auth has already (session-ops.ts noteDeleted). `looked`: lookNow's.
 */
function endAll(
  context: Ctx.Context,
  now: number,
  why?: DeletedWhy,
  looked?: MachineUnpushed,
): void {
  const { sql, entity } = context;
  if (entity.revokedAt === null || entity.kind === "container") return;
  const went =
    entity.kind === "codespace"
      ? wentWith(context, why, now, looked)
      : undefined;
  const said = went === undefined ? REMOVED_WHY : DELETED_WHY;
  const live = SessionsSql.selectLive(sql);
  // One still there hears of its folder by its live session. One that hasn't begun there yet left what it had by its last.
  const there = new Set(
    live.filter((s) => s.nativeId !== null).map((s) => s.agentId),
  );
  const left =
    went === undefined
      ? []
      : SessionsSql.selectLastRan(sql).filter((s) => !there.has(s.agentId));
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
  // Said by the move that ends it, or, once a job above or its agent had, after that.
  const told = new Set<string>();
  for (const s of SessionsSql.selectLive(sql)) {
    told.add(s.id);
    SessionsOps.moveSession(context, s.id, "ended", now, {
      why: said,
      ...(went === undefined
        ? {
            cause: "computer-removed",
            incident: "computer-removed:" + entity.runnerId,
          }
        : { cause: "codespace-deleted", deleted: went(s, true) }),
    });
  }
  if (went !== undefined) {
    for (const s of live)
      if (!told.has(s.id))
        SessionsOps.tellSaved(context, s.id, { deleted: went(s, true) }, now);
    for (const s of left)
      SessionsOps.tellSaved(context, s.id, { deleted: went(s, false) }, now);
    CodespaceSql.clearFound(sql);
  }
  const last = open.at(-1);
  if (last !== undefined) JobsSql.pruneDone(sql, last.seq);
}

export { DELETED_WHY, REMOVED_WHY, endAll, lookNow };
