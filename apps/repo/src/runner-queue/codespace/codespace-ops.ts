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
import * as HeldOps from "../held/held-ops.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as UnansweredActor from "../jobs/unanswered-actor.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as StandingBy from "./standing-by.ts";
import { unwant, wanted } from "./wanted.ts";

/** In the caller's transaction: what its person's Stop held goes on, and the Stop is over. */
function letGoAll(context: Ctx.Context): void {
  CodespaceSql.setStopped(context.sql, null);
  if (JobsSql.letGo(context.sql) > 0) HeldOps.queueSweep(context);
}

/**
 * In the caller's transaction: its person wants it up, so its container is asked for. What their Stop held
 * stays held unless they asked for that too (`press`): opening it isn't starting its agents, and a way in that
 * says nothing only opens it. The Stop then stands until the machine is up (`isUp`), since what was cut off by
 * it may still be on its way here.
 */
function want(context: Ctx.Context, now: number): void {
  CodespaceSql.setWanted(context.sql, now);
  BootActor.queueAsk(context, now);
}

/**
 * Whether it's locked, as its person's Account says each time it says anything. Locked, nobody waits for it to
 * come up, and the ends that wait for its machine wait on, but for the stops of what isn't running (boot-actor.ts).
 * Unlocked, each has its bound from now, as if it had just been asked.
 */
function setLocked(context: Ctx.Context, locked: boolean, now: number): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    if (CodespaceSql.select(sql)?.locked === locked) return;
    CodespaceSql.setLocked(sql, locked, now);
    if (locked) unwant(context);
    else
      for (const end of JobsSql.selectQueuedEnds(sql))
        UnansweredActor.queueBound(context, end.id, now);
    BootActor.queueAsk(context, now);
  });
}

/** Its machine has ended: what waited for that is seen to, if it's locked. */
function ended(context: Ctx.Context, now: number): void {
  if (StandingBy.isLocked(context))
    context.storage.transactionSync(() => {
      BootActor.queueAsk(context, now);
    });
}

/**
 * Its person's start: 403 `over-limit` when their account may start no machine now, said while they
 * wait for it rather than at its boot (1 call). One that's up already says so again (1 send).
 */
async function start(context: Ctx.Context): Promise<void> {
  // Their Account asks for no locked one; one locked since it was asked stays down.
  if (StandingBy.isLocked(context)) return;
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
  // Up already, it takes what goes on now.
  LinkOps.offer(context, now);
  await MachineOps.noteStillUp(context, now);
}

/**
 * Its page's: the choice as its person's record has it, and what they pressed. A githostd that's up hears
 * at once, and what waited is started. `letGo`: what their Stop held goes on too. Answers the choice as it stands. No call out.
 */
function press(
  context: Ctx.Context,
  known: RunnerQueue.StandingBy,
  pressed: boolean | undefined,
  letGo: boolean,
  now: number,
): RunnerQueue.StandingBy {
  const before = StandingBy.standing(context)?.choice;
  context.storage.transactionSync(() => {
    StandingBy.press(context, known, pressed);
    if (letGo) letGoAll(context);
    ready(context, now);
  });
  const after = StandingBy.standing(context) ?? known;
  if (after.choice !== before) LinkOps.callBack(context, now);
  return after;
}

/** In the caller's transaction: nothing holds what waits any more, so its container is asked for. */
function ready(context: Ctx.Context, now: number): void {
  if (!StandingBy.isHeld(context) && JobsSql.anyQueued(context.sql, now))
    BootActor.queueAsk(context, now);
}

/**
 * Before its machine is asked to stop: nobody waits for it any more, and what's under way there is held, with
 * what comes for its agents until its person brings it up (`asked`). Whether there's a machine to ask: one that waits for a place has none, and says it's shut (1 send).
 */
async function stopping(context: Ctx.Context, now: number): Promise<boolean> {
  context.storage.transactionSync(() => {
    CodespaceSql.setWanted(context.sql, null);
    CodespaceSql.setStopped(context.sql, now);
    if (JobsSql.holdOpen(context.sql, now) > 0) HeldOps.queueSweep(context);
    BootSql.settle(context.sql);
  });
  if (context.entity.machineState !== "Queued") return true;
  await MachineOps.noteGone(context, false, now);
  ended(context, now);
  return false;
}

/** In the caller's transaction: its githostd asks for work. Its person waited for that, so their Stop is over. */
function isUp(context: Ctx.Context): void {
  if (wanted(context)) CodespaceSql.setStopped(context.sql, null);
  unwant(context);
}

/** Its machine didn't take the stop made at `at`: what that held goes on. */
function notStopped(context: Ctx.Context, at: number): void {
  context.storage.transactionSync(() => {
    CodespaceSql.setStopped(context.sql, null);
    JobsSql.letGoFrom(context.sql, at);
    HeldOps.queueSweep(context);
  });
}

/** The jobs that run a session. */
const RUNS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "wake",
  "resume",
  "fresh",
]);

/**
 * In an enqueue's transaction, before its container is asked for: how its person's Stop bears on what was
 * queued (`job`). An agent stopped in the middle of its turn is woken for that, and for what it had been
 * sent and hadn't finished; either would start the codespace again seconds after they stopped it. So what's
 * queued while it's stopped is held, another agent's message or start too: it's the person's machine, and
 * stopping it was their act. Nothing is lost, and opening the codespace leaves it held.
 *
 * What they ask of an agent themselves, after the Stop, lets that agent go on, and it alone; their Start
 * lets them all, if it says so (`press`). An end is never held.
 */
function asked(
  context: Ctx.Context,
  body: RunnerQueue.EnqueueBody,
  job: string,
): void {
  const { entity, sql } = context;
  if (entity.kind !== "codespace") return;
  const { kind } = body.spec;
  const stoppedAt = CodespaceSql.select(sql)?.stoppedAt ?? null;
  // A look into its machine brings it up, and nothing there goes on by it.
  if (kind === "open") CodespaceSql.setStopped(sql, null);
  if (!RUNS.has(kind)) return;
  const by = body.asked;
  if (by?.by === entity.ownerId && (stoppedAt === null || by.at > stoppedAt)) {
    CodespaceSql.setStopped(sql, null);
    const of = { agentId: body.agentId, before: by.at };
    if (JobsSql.letGo(sql, of) > 0) HeldOps.queueSweep(context);
  } else if (stoppedAt !== null && JobsSql.holdJob(sql, job, stoppedAt))
    HeldOps.queueSweep(context);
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
  ended,
  idleTold,
  isItsPerson,
  isUp,
  notStopped,
  press,
  ready,
  setLocked,
  start,
  stopping,
};
