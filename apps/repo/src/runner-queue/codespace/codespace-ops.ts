// A person's own codespace, as its queue has it (githost/program#474): a runner of kind `codespace`, which
// is its person's, runs any agent they put there, and has a cloud machine as an agent's container does.
// Its record is at its person's Account, which makes it, starts it and removes it here under auth's
// `codespace` seal, acting for that person. Nobody else is ever let into its machine (requireItsPerson).
//
// Its machine is started for a job, as an agent's is, and also because its person wants it up
// (`wanted_at`), with nothing to run.
import type { CodespaceShut } from "@githost/lib/codespace-shut";
import type { OpenedClaims } from "@githost/lib/claims";
import * as BootActor from "../boot/boot-actor.ts";
import * as BootSql from "../boot/boot-sql.ts";
import { RAN_WELL_MS } from "../boot/cut-ops.ts";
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

/** The crash in a row it isn't started again after. */
const MAX_CRASHES = 2;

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
 * Unlocked, each has its bound from now, as if it had just been asked. `shut`: why, which a start held there says.
 * What was stopped as its person's access ended goes on (`stopFor`).
 */
function setLocked(
  context: Ctx.Context,
  locked: boolean,
  shut: CodespaceShut | null,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    CodespaceSql.setShut(sql, shut);
    if (CodespaceSql.select(sql)?.locked === locked) return;
    CodespaceSql.setLocked(sql, locked, now);
    if (locked) unwant(context);
    else {
      UnansweredActor.queueOverdue(context, now);
      goOn(context);
    }
    BootActor.queueAsk(context, now);
  });
}

/**
 * In the caller's transaction: what its person's access ending stopped goes on, since nobody chose that: it's unlocked,
 * or its machine didn't take the stop. What their own Stop held before it stays held, and that Stop stands.
 */
function goOn(context: Ctx.Context): void {
  const { sql } = context;
  const { shutStop, stoppedAt } = CodespaceSql.select(sql) ?? {};
  if (shutStop === undefined || shutStop === null) return;
  if (stoppedAt === shutStop) CodespaceSql.setStopped(sql, null);
  CodespaceSql.setShutStop(sql, null);
  JobsSql.letGoFrom(sql, shutStop);
  HeldOps.queueSweep(context);
}

/**
 * In the caller's transaction: it's being stopped now. Answers when what that holds is held from. `pressed`: somebody
 * chose it, so it stands whatever their access does. Otherwise their access ended: remembered apart (`goOn`), beside
 * one they made before. Undefined: it's back already, so nothing is held and what's there goes on in its next machine.
 */
function stopFor(
  context: Ctx.Context,
  now: number,
  pressed: boolean,
): number | undefined {
  const { sql } = context;
  if (pressed) {
    CodespaceSql.setStopped(sql, now);
    CodespaceSql.setShutStop(sql, null);
    return now;
  }
  if (!StandingBy.isLocked(context)) return undefined;
  const row = CodespaceSql.select(sql);
  const at = row?.shutStop ?? now;
  if (row?.shutStop !== at) CodespaceSql.setShutStop(sql, at);
  if ((row?.stoppedAt ?? null) === null) CodespaceSql.setStopped(sql, at);
  return at;
}

/**
 * Its machine has ended: what waited for that is seen to, if it's locked, was unlocked meanwhile, or something was
 * to end there.
 */
function isOff(context: Ctx.Context, now: number): void {
  if (
    StandingBy.isLocked(context) ||
    wanted(context) ||
    (context.entity.kind === "codespace" &&
      JobsSql.anyQueuedEnd(context.sql, now))
  )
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
  if (refused !== null) {
    context.storage.transactionSync(() => HeldOps.limited(context));
    throw refused;
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    CodespaceSql.setCrashes(context.sql, 0);
    want(context, now);
  });
  if (StandingBy.isEnding(context)) return;
  // Up already, it takes what goes on now.
  LinkOps.offer(context, now);
  await MachineOps.noteStillUp(context, now);
}

/**
 * Its container ended, once for each: `crash` when nobody asked it to, which its person is told (1 send). Whether
 * to start it `again` by itself, as whoever was using it would do: not when the last such start ended the same way
 * before it had run RAN_WELL_MS, since what stops it would go on stopping it, nor when it was up only to hand its
 * work over (nobody may open it any more), nor while it's locked.
 */
async function ended(
  context: Ctx.Context,
  end: {
    readonly ran: RunnerQueue.Ran;
    readonly crash: { readonly savedAt: number | null } | undefined;
    readonly failed: boolean;
  },
  now: number,
): Promise<boolean> {
  const { crash, ran, failed } = end;
  if (crash === undefined) {
    CodespaceSql.setCrashes(context.sql, null);
    await MachineOps.noteGone(context, failed, now);
    return false;
  }
  const before = CodespaceSql.selectCrashes(context.sql);
  const crashes = ran.to - ran.start >= RAN_WELL_MS ? 1 : (before ?? 0) + 1;
  const starts =
    before !== null && crashes < MAX_CRASHES && !StandingBy.isLocked(context);
  CodespaceSql.setCrashes(context.sql, starts ? crashes : null);
  await MachineOps.noteCrashed(
    context,
    failed || crashes >= MAX_CRASHES,
    now,
    crashes < MAX_CRASHES
      ? null
      : "it stopped unexpectedly, and did again soon after githost started it",
    { at: ran.to, savedAt: crash.savedAt },
  );
  return starts;
}

/**
 * It's started again by itself. An agent's wake that comes too finds this start already asked for. The month's limit
 * is asked as for any start (boot-actor.ts), and one stopped or deleted meanwhile starts nothing.
 */
function again(context: Ctx.Context): void {
  context.storage.transactionSync(() => {
    if (CodespaceSql.selectCrashes(context.sql) === null) return;
    want(context, Date.now());
  });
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
async function stopping(
  context: Ctx.Context,
  now: number,
  pressed: boolean,
): Promise<boolean> {
  context.storage.transactionSync(() => {
    CodespaceSql.setWanted(context.sql, null);
    CodespaceSql.setCrashes(context.sql, null);
    const from = stopFor(context, now, pressed);
    MachineOps.noteStopping(context);
    if (from !== undefined && JobsSql.holdOpen(context.sql, from) > 0)
      HeldOps.queueSweep(context);
    BootSql.settle(context.sql);
    // Before it's asked, so its end can't come first.
    if (
      StandingBy.isLocked(context) &&
      context.entity.machineState !== "Queued"
    )
      CodespaceSql.setEnding(context.sql);
  });
  if (context.entity.machineState !== "Queued") return true;
  await MachineOps.noteGone(context, false, now);
  isOff(context, now);
  return false;
}

/**
 * In the caller's transaction: its githostd asks for work. Its person waited for that, so their Stop is over. The
 * first time since it came up, what waited to end there has its bound from now.
 */
function isUp(context: Ctx.Context, now: number): void {
  // The one that was up as it was locked: they wait for the next.
  if (StandingBy.isEnding(context)) return;
  if (CodespaceSql.select(context.sql)?.upAt === null) {
    CodespaceSql.setUp(context.sql, now);
    if (JobsSql.anyQueuedEnd(context.sql, now))
      UnansweredActor.queueOverdue(context, now);
  }
  if (wanted(context)) CodespaceSql.setStopped(context.sql, null);
  unwant(context);
}

/** What its machine said to being asked to stop: none was there, so nothing is to end before its next one works. */
async function stopHeard(
  context: Ctx.Context,
  answer: Response,
): Promise<void> {
  if (!StandingBy.isEnding(context)) return;
  const said: unknown = await answer.clone().json();
  if (Reflect.get(Object(said), "stopping") === false)
    CodespaceSql.setEnded(context.sql);
}

/**
 * Its machine didn't take the stop made at `at`: what that held goes on, and it's started again if it crashes. One
 * nobody pressed takes only itself back (`goOn`), as its person's own Stop before it stands.
 */
function notStopped(context: Ctx.Context, at: number, pressed: boolean): void {
  context.storage.transactionSync(() => {
    if (pressed) {
      CodespaceSql.setStopped(context.sql, null);
      JobsSql.letGoFrom(context.sql, at);
    } else goOn(context);
    CodespaceSql.setEnded(context.sql);
    CodespaceSql.setCrashes(context.sql, 0);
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
  again,
  asked,
  ended,
  idleTold,
  isItsPerson,
  isOff,
  isUp,
  notStopped,
  press,
  ready,
  setLocked,
  start,
  stopHeard,
  stopping,
};
