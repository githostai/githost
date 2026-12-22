// A person's own codespace, as its queue has it (githost/program#474): a runner of kind `codespace`, which
// is its person's, runs any agent they put there, and has a cloud machine as an agent's container does.
// Its record is at its person's Account, which makes it, starts it and removes it here under auth's
// `codespace` seal, acting for that person. Nobody else is ever let into its machine (requireItsPerson).
//
// Its machine is started for a job, as an agent's is, and also because its person wants it up
// (`wanted_at`), with nothing to run.
import { HttpError } from "@githost/lib/http-error";
import type { OpenedClaims } from "@githost/lib/claims";
import * as BootActor from "../boot/boot-actor.ts";
import * as BootSql from "../boot/boot-sql.ts";
import * as MachineOps from "../machine-ops.ts";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as StandingBy from "./standing-by.ts";

/** In the caller's transaction: its person wants it up, so its container is asked for. */
function want(context: Ctx.Context, now: number): void {
  CodespaceSql.setWanted(context.sql, now);
  CodespaceSql.setStopped(context.sql, null);
  BootActor.queueAsk(context, now);
}

/**
 * Its person's start: 403 `over-limit` when their account may start no machine now, said while they
 * wait for it rather than at its boot (1 call). One that's up already says so again (1 send).
 */
async function start(context: Ctx.Context): Promise<void> {
  const { ownerId, runnerId } = context.entity;
  const refused = await context.ports.admitMinutes(ownerId, runnerId);
  if (refused !== null)
    throw new HttpError({
      status: 403,
      type: "over-limit",
      message: refused.why,
    });
  const now = Date.now();
  context.storage.transactionSync(() => {
    want(context, now);
  });
  await MachineOps.noteStillUp(context, now);
}

/**
 * Its page's: the choice as its person's record has it, and what they pressed. A githostd that's up hears
 * at once, and what waited is started. Answers the choice as it stands. No call out.
 */
function press(
  context: Ctx.Context,
  known: RunnerQueue.StandingBy,
  pressed: boolean | undefined,
  now: number,
): RunnerQueue.StandingBy {
  const before = StandingBy.standing(context)?.choice;
  context.storage.transactionSync(() => {
    StandingBy.press(context, known, pressed);
    letGo(context, now);
  });
  const after = StandingBy.standing(context) ?? known;
  if (after.choice !== before) LinkOps.callBack(context, now);
  return after;
}

/** In the caller's transaction: nothing holds what waits any more, so its container is asked for. */
function letGo(context: Ctx.Context, now: number): void {
  if (!StandingBy.isHeld(context) && JobsSql.anyQueued(context.sql, now))
    BootActor.queueAsk(context, now);
}

/**
 * Before its machine is asked to stop: nobody waits for it any more, and it stays stopped (`asked`). Whether
 * there's a machine to ask: one that waits for a place has none, and says it's shut (1 send).
 */
async function stopping(context: Ctx.Context, now: number): Promise<boolean> {
  context.storage.transactionSync(() => {
    CodespaceSql.setWanted(context.sql, null);
    CodespaceSql.setStopped(context.sql, now);
    BootSql.settle(context.sql);
  });
  if (context.entity.machineState !== "Queued") return true;
  await MachineOps.noteGone(context, false, now);
  return false;
}

/** Its machine didn't take the stop. */
function notStopped(context: Ctx.Context): void {
  CodespaceSql.setStopped(context.sql, null);
}

/**
 * In an enqueue's transaction, before its container is asked for: whether what's queued undoes its person's
 * Stop. An agent stopped in the middle of its turn is woken for that, and for what it had been sent and
 * hadn't finished; either would start the codespace again seconds after they stopped it. So a wake undoes
 * it only when they have written to the agent since. Any other waits, with nothing lost, until the codespace
 * is up again, another agent's message too: it's the person's machine, and stopping it was their act. An end
 * is never held, and undoes nothing.
 */
function asked(context: Ctx.Context, body: RunnerQueue.EnqueueBody): void {
  const { kind } = body.spec;
  const { entity, sql } = context;
  if (entity.kind !== "codespace") return;
  if (kind === "stop" || kind === "retire" || kind === "remove") return;
  if (kind === "wake") {
    const stoppedAt = CodespaceSql.select(sql)?.stoppedAt ?? null;
    if (stoppedAt === null) return;
    if (body.asked?.by !== entity.ownerId || body.asked.at <= stoppedAt) return;
  }
  CodespaceSql.setStopped(sql, null);
}

/**
 * Its machine opens for its person alone: the seal acts for them, and the caller auth let in, named beside
 * it, is them. Anyone else, or nobody named, is answered as for a codespace that isn't there.
 */
function isItsPerson(
  row: RunnerQueue.Val,
  opened: OpenedClaims | undefined,
  by: string | null,
): boolean {
  const claims = opened?.claims;
  return (
    row.kind === "codespace" &&
    opened?.iss === "auth" &&
    claims?.kind === "service" &&
    claims.acting.kind === "for" &&
    claims.acting.id === row.ownerId &&
    by === String(row.ownerId)
  );
}

/**
 * Before a new idle limit is kept: a machine that's up goes by it from now on. Whether there's nothing to
 * tell, or it was told. One that's down, or never started, hears it at
 * its start (wanted.ts, userOf).
 */
async function idleTold(
  context: Ctx.Context,
  to: { readonly idleMinutes: number },
): Promise<boolean> {
  const { runnerId, ownerId, name, machineState, revokedAt } = context.entity;
  const kept = CodespaceSql.select(context.sql);
  if (
    kept === undefined ||
    kept.idleMinutes === to.idleMinutes ||
    revokedAt !== null ||
    machineState === null ||
    MachineOps.isDown(machineState)
  )
    return true;
  return await context.ports.idle({
    runnerId,
    ownerId,
    codespace: name,
    idleMinutes: to.idleMinutes,
  });
}

export {
  asked,
  idleTold,
  isItsPerson,
  letGo,
  notStopped,
  press,
  start,
  stopping,
};
