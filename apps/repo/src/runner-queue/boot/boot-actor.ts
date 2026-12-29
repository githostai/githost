// The boot aspect's messages. `boot/limited` tells a page of the jobs a month's limit holds why they wait.
// `boot/ask` asks the engine to have a cloud runner's container up
// while a job waits for it, or its person does for their codespace (the wiki's What-we-learned-about-Cloudflare-Containers).
//
// One ask isn't enough, because nothing here can see the container: it may have been exiting when it
// was asked for, or die before it takes the job. So while a job waits the message queues its
// successor, later each time, and a lease that lapses brings it back. The runner asking for work
// settles it (the take route). When nobody has asked for GIVE_UP_MS, or the engine says it never can,
// the waiting jobs fail with the reason, and it reaches the session as any runner's answer does: a
// start nobody can serve says so.
//
// Must not be lost: a job nobody boots for waits forever. So the receiver never lets a throw out (the
// port answers, never throws), and it clears its mark first, so a job queued during its await queues
// the next ask.
//
// Interleaving
// - await ports.askPlace (placed): requests run meanwhile; a container that asked for work since has
//   its place all the same, which it renews at its next report.
// - await ports.admitMinutes, on a wait's first ask: requests run meanwhile; a refusal holds what
//   waits then, which is what it would have started.
// - await ports.boot: requests run meanwhile; the container may take the job, or another may be
//   queued. After it, what waits is read afresh.
import { DEFAULT_AGENT_IMAGE } from "@githost/lib/agent-image";
import { wordsShown } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import type { Cause } from "@githost/lib/causes";
import type { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as HeldOps from "../held/held-ops.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as MachineOps from "../machine-ops.ts";
import type * as Ctx from "../runner-queue-context.ts";
import type * as MachineTime from "../../tenant/machine-time/machine-time.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import { isEnding, isHeld, isLocked } from "../codespace/standing-by.ts";
import { unwant, userOf, wanted } from "../codespace/wanted.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as BootSql from "./boot-sql.ts";
import * as Minutes from "./minutes.ts";

interface BootAskMessage {
  readonly type: "boot/ask";
}

/** The next page of what a month's limit holds is to hear why: past TAKEABLE, more than one run's. */
interface BootLimitedMessage {
  readonly type: "boot/limited";
  readonly why: string;
  readonly cause: LimitCause;
  /** The last job told, by seq. */
  readonly after: number;
}

type BootMessage = BootAskMessage | BootLimitedMessage;

/** What a first ask is followed by, doubling to ASK_MAX_MS. */
const ASK_FIRST_MS = 5_000;
const ASK_MAX_MS = 60_000;
/**
 * How long a job waits with nobody asking for work before it fails. It has to outlast a cold start
 * and putting an agent's saved folder back, neither measured yet, and a person is watching
 * "starting" meanwhile.
 */
const GIVE_UP_MS = 10 * 60_000;

const NEVER_ASKED =
  "its container started but didn't ask for its work within 10 minutes";

const COULDNT = "githost couldn't run it: ";

type LimitCause = "machine-limit" | "machine-minutes";

/** Which of the month's two limits refused a start (the Tenant's machine-time aspect). */
const limitCause = (refused: HttpError): LimitCause =>
  refused.planLimit?.code === "machine_time_limit"
    ? "machine-limit"
    : "machine-minutes";

/** Why a session sleeps at the cost limit: auth reads the cause from these words (session/ending.ts, `machine-limit`). */
const LIMITED =
  "its account's cloud machines reached their limit for the month";

/**
 * What a session a limit holds says of it. The Tenant's own sentence has what the account may spend on its
 * machines, which is its owners' to know, and whoever reads the session reads this.
 */
const limitWords = (refused: HttpError): string =>
  limitCause(refused) === "machine-limit" ? LIMITED : refused.message;

/** Queue an ask unless one is queued already (the mark), in the caller's transaction. */
function queueAsk(context: Ctx.Context, at: number, failing?: true): void {
  if (!RunnerQueue.isCloud(context.entity.kind)) return;
  BootSql.markAsk(context.sql);
  // One waiting for later (a lease's end, a backoff) comes forward: there's a job now.
  QueueSql.ensure<BootMessage>(
    context.sql,
    { type: "boot/ask" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at, failing },
  );
}

/**
 * The waiting jobs fail, and the wait is over; what's still open gets an ask of its own. Its machine
 * failed to start, which its codespace says (1 send).
 */
async function giveUp(
  context: Ctx.Context,
  why: string,
  nothingRuns: boolean,
  now: number,
  /** Why, as a key of lib's causes table, where what refused it named one. */
  cause?: Cause,
  forgotten = false,
): Promise<void> {
  console.error(
    JSON.stringify({
      event: "runner-queue/boot-failed",
      runner: context.entity.runnerId,
      why: wordsShown(why),
    }),
  );
  context.storage.transactionSync(() => {
    JobsOps.failWaiting(
      context,
      COULDNT + why,
      nothingRuns,
      now,
      cause,
      forgotten,
    );
    BootSql.settle(context.sql);
    unwant(context);
    if (JobsSql.anyOpen(context.sql)) queueAsk(context, now);
  });
  await MachineOps.noteFailed(context, now, why);
}

/**
 * A limit of its account's for the month holds what waits: nothing failed. What would run a session waits, told
 * when it lifts (limit/limit-ops.ts), and no ask is made meanwhile but for a job that ends something. Its
 * codespace is asleep, as it was (1 send). `goesOn`: it's still asked up for what ends something, whose wait this
 * is, and nothing held is handed there.
 */
async function hold(
  context: Ctx.Context,
  refused: HttpError,
  now: number,
  goesOn = false,
): Promise<void> {
  const why = limitWords(refused);
  const cause = limitCause(refused);
  console.error(
    JSON.stringify({
      event: "runner-queue/boot-limited",
      runner: context.entity.runnerId,
      why: wordsShown(why),
    }),
  );
  context.storage.transactionSync(() => {
    dropPages(context);
    tellHeld(context, { type: "boot/limited", why, cause, after: 0 }, now);
    holdStarts(context);
    HeldOps.limited(context);
    unwant(context);
    if (goesOn) return;
    BootSql.settle(context.sql);
    if (keeping(context) || endsAsk(context, now)) queueAsk(context, now);
  });
  await MachineOps.noteLimited(context, now);
}

/** The pages still to be told: what they'd say is over, or about to be said again. */
function dropPages(context: Ctx.Context): void {
  for (const page of QueueSql.messages<BootLimitedMessage>(
    context.sql,
    "boot/limited",
  ))
    QueueSql.delete<BootMessage>(context.sql, page);
}

/**
 * A container that isn't up is handed only what ends something, until letStart. One that's up goes on taking
 * its work: the limit holds what more would have started.
 */
function holdStarts(context: Ctx.Context): void {
  const { machineState } = context.entity;
  if (machineState === null || MachineOps.isDown(machineState))
    BootSql.setEndsOnly(context.sql, true);
}

/** It has its minutes and its place: a container that came up only to end something is handed the rest too. */
function letStart(context: Ctx.Context): void {
  if (!BootSql.isEndsOnly(context.sql)) return;
  context.storage.transactionSync(() =>
    BootSql.setEndsOnly(context.sql, false),
  );
  LinkOps.offer(context, Date.now());
}

/** A page of what waits hears why, and the next is queued. In the caller's transaction. */
function tellHeld(
  context: Ctx.Context,
  message: BootLimitedMessage,
  now: number,
): void {
  const { why, cause, after } = message;
  const next = JobsOps.limitWaiting(context, COULDNT + why, cause, now, after);
  if (next !== undefined)
    QueueSql.enqueue<BootMessage>(
      context.sql,
      { ...message, after: next },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** Whether a codespace has a keep its githostd hasn't taken (codespace-sql.ts setKeep). */
const keeping = (context: Ctx.Context): boolean =>
  context.entity.kind === "codespace" &&
  CodespaceSql.selectKeep(context.sql) !== undefined;

/** Whether what ends a session brings the container up: never a codespace that's resting. */
const endsAsk = (context: Ctx.Context, now: number): boolean =>
  !MachineOps.isResting(context) && JobsSql.anyQueuedEnd(context.sql, now);

async function receiveAsk(context: Ctx.Context): Promise<void> {
  const { sql, storage } = context;
  const now = Date.now();
  const { ownerId, runnerId, revokedAt, size, image } = context.entity;
  const user = userOf(context);
  const machine = Minutes.machineOf(context.entity);
  const asked = storage.transactionSync((): BootSql.Row | undefined => {
    BootSql.clearAsk(sql);
    if (revokedAt !== null) return undefined;
    // Locked, only its keep brings it up. What waits, waits for its person, whose start asks again.
    if (isLocked(context) && !keeping(context)) {
      const more = MachineOps.isOff(context) && JobsOps.stopsDone(context, now);
      BootSql.settle(sql);
      if (more) queueAsk(context, now);
      return undefined;
    }
    // What's held (codespace/standing-by.ts) starts no container: only its person's wanting it does, or an end.
    const waits =
      endsAsk(context, now) ||
      (!isHeld(context) && JobsSql.anyQueuedRun(sql, now));
    if (waits || wanted(context) || keeping(context))
      return BootSql.countAsk(sql, now);
    // None to take: the container holds what's open, and is asked for again if its lease lapses.
    BootSql.settle(sql);
    // A resting codespace isn't brought up for its ends: a stop has nothing left to stop, and a retire waits.
    if (MachineOps.isResting(context)) {
      if (MachineOps.isOff(context) && JobsOps.stopsDone(context, now))
        queueAsk(context, now);
      return undefined;
    }
    const lapses = JobsSql.selectNextLapse(sql);
    if (lapses !== undefined) queueAsk(context, lapses);
    return undefined;
  });
  if (asked === undefined || user === undefined || machine === undefined) {
    // What waited for a place was called off, or went another way: nothing waits for its machine now.
    if (context.entity.machineState === "Queued")
      await MachineOps.noteGone(context, false, now);
    return;
  }
  // The machine before is still saving its disk, however long that takes.
  const ending = isEnding(context);
  if (ending)
    storage.transactionSync(() => {
      BootSql.restartWait(sql, now);
    });
  else if (asked.since !== null && now - asked.since >= GIVE_UP_MS) {
    await giveUp(context, asked.lastError ?? NEVER_ASKED, false, now);
    return;
  }
  // Read before what follows waits: its githostd asking for work meanwhile clears it, and a stop under way
  // would then go on though its person's last press was start.
  const pressed = wanted(context);
  // A stop or a retire is never held up for its owner's minutes or for a place, nor is a codespace's keep: it's
  // its repository's owner's code going back to them. A container that isn't up is asked up for that alone, and
  // handed nothing else: what would start a session is asked about once the end is taken.
  const ends = keeping(context) || endsAsk(context, now);
  // What would start a session needs its owner's minutes, asked once a wait (its first ask) and as long as
  // the container may be handed only ends, then a place among its owner's agents running at once.
  let refused: HttpError | null = null;
  if (ends && !pressed) storage.transactionSync(() => holdStarts(context));
  else if (asked.asks === 1 || BootSql.isEndsOnly(sql)) {
    refused = await context.ports.admitMinutes(ownerId, runnerId);
    if (refused !== null) {
      await hold(context, refused, Date.now(), ends);
      if (!ends) return;
    } else storage.transactionSync(() => dropPages(context));
  }
  const presses = pressed && refused === null;
  if (!keeping(context) && (presses || !ends)) {
    // Up for somebody, or for an agent: one that dies is started again (codespace-ops.ts ended).
    if (
      context.entity.kind === "codespace" &&
      CodespaceSql.selectCrashes(sql) === null
    )
      CodespaceSql.setCrashes(sql, 0);
    if (!(await placed(context, runnerId, ownerId, machine))) return;
    letStart(context);
  }
  const answer = await context.ports.boot({
    runnerId,
    ownerId,
    ...user,
    ...(size === null ? {} : { size }),
    // An agent's is always said: the engine keeps the last it heard, which may be a base its repository no longer asks for.
    ...(image !== null
      ? { image }
      : context.entity.kind === "container"
        ? { image: DEFAULT_AGENT_IMAGE }
        : {}),
    ...(presses && !ending ? { pressed: presses } : {}),
  });
  const after = Date.now();
  if (answer.kind === "refused") {
    // The engine refuses only what isn't running (container-life.ts boot).
    await giveUp(
      context,
      answer.error,
      true,
      after,
      answer.cause,
      answer.forgotten === true,
    );
    return;
  }
  if (answer.kind === "up" && !ending)
    await (answer.stays === true
      ? MachineOps.noteStays(context, after)
      : MachineOps.noteAsked(context, after));
  storage.transactionSync(() => {
    if (!JobsSql.anyOpen(sql) && !wanted(context) && !keeping(context)) return;
    BootSql.recordAnswer(sql, answer.error);
    const wait = Math.min(ASK_MAX_MS, ASK_FIRST_MS * 2 ** (asked.asks - 1));
    queueAsk(context, after + wait, answer.error === null ? undefined : true);
  });
}

/** How long before its place runs out a container's report renews it. */
const RENEW_MS = 10 * 60_000;

/**
 * Whether the container has a place among its owner's agents running at once, or has just been
 * given one. Without, the wait is for a place: it's never given up on, and asks again each
 * ASK_MAX_MS, saying what it waits for. No answer from the Tenant is waited out the same way: every
 * agent of the payer's would boot past the cap for as long as it didn't answer. At the month's limit
 * it has none, and waits for that instead (at most 3 calls: the place, why, and the place back).
 */
async function placed(
  context: Ctx.Context,
  runnerId: string,
  ownerId: number,
  machine: MachineTime.Machine,
): Promise<boolean> {
  const { sql } = context;
  const asked = Date.now();
  const until = BootSql.selectPlaceUntil(sql);
  const holds = until !== null && until > asked;
  if (holds && !past(BootSql.selectLimitedAt(sql), asked)) return true;
  const answer = await context.ports.askPlace(ownerId, runnerId, {
    holds,
    wants: !holds,
    machine,
  });
  if (answer === undefined || !(holds || answer.granted.includes(runnerId))) {
    waitForPlace(
      context,
      answer === undefined
        ? "waiting for a place: githost couldn't ask how many of its owner's agents are running"
        : "waiting for a place: " +
            String(answer.taken) +
            " of its owner's " +
            String(answer.places) +
            " agents at once are running",
      answer === undefined ? true : undefined,
    );
    // What its session says it waits for: told once, however long it waits (1 send).
    if (answer !== undefined) await MachineOps.noteQueued(context, Date.now());
    return false;
  }
  const limitedAt = context.storage.transactionSync(() => {
    const at = limitOf(sql, answer.limitedAt ?? null, Date.now());
    BootSql.setPlace(sql, answer.until, at);
    return at;
  });
  if (!past(limitedAt, Date.now())) return true;
  // The month's limit was reached while it waited, after its first ask was let through. The engine
  // would refuse to start it, and nobody would know it waits: asked again, the Tenant says why, and
  // tells it when the limit is lifted.
  const refused = await context.ports.admitMinutes(ownerId, runnerId);
  if (!holds) await givePlaceBack(context);
  if (refused === null)
    waitForPlace(
      context,
      "waiting for a place: githost couldn't ask about its account's machine time",
      true,
    );
  else await hold(context, refused, Date.now());
  return false;
}

const past = (at: number | null, now: number): boolean =>
  at !== null && at <= now;

/**
 * When the month's limit is reached, as the Tenant just `said`. While it stays reached the time the
 * container was told stands: a later one would start its ten minutes again. One still to come says the
 * limit was raised or the month turned.
 */
function limitOf(
  sql: Ctx.Context["sql"],
  said: number | null,
  now: number,
): number | null {
  const told = BootSql.selectLimitedAt(sql);
  return past(said, now) && past(told, now) ? told : said;
}

/** What waits for the container waits for a place: the wait starts again, and asks in ASK_MAX_MS. */
function waitForPlace(context: Ctx.Context, why: string, failing?: true): void {
  const { sql, storage } = context;
  const now = Date.now();
  storage.transactionSync(() => {
    if (!JobsSql.anyOpen(sql) && !wanted(context)) return;
    BootSql.restartWait(sql, now);
    BootSql.recordAnswer(sql, why);
    queueAsk(context, now + ASK_MAX_MS, failing);
  });
}

/**
 * A container's report: its place renewed when it's near its end. The Tenant keeps whatever a holder
 * says it holds, whatever the number, so only a place this container still has is claimed that way.
 * One running without (booted to stop or retire, or its lease lapsed while the Tenant didn't answer)
 * may only take a free place: it runs on, since nobody's turn is cut short, and says so meanwhile.
 */
async function renewPlace(context: Ctx.Context, now: number): Promise<void> {
  const { ownerId, runnerId } = context.entity;
  const machine = Minutes.machineOf(context.entity);
  if (machine === undefined) return;
  const until = BootSql.selectPlaceUntil(context.sql);
  if (until !== null && until - now > RENEW_MS) return;
  // Up for what it's to keep, it asked for none, and is no agent's.
  if (until === null && CodespaceSql.isKeeping(context.sql)) return;
  const holds = until !== null && until > now;
  const answer = await context.ports.askPlace(ownerId, runnerId, {
    holds,
    wants: !holds,
    machine,
  });
  if (answer === undefined) return;
  context.storage.transactionSync(() => {
    const limitedAt = limitOf(context.sql, answer.limitedAt ?? null, now);
    const has = holds || answer.granted.includes(runnerId);
    BootSql.setPlace(context.sql, has ? answer.until : null, limitedAt);
    if (!has)
      BootSql.recordAnswer(
        context.sql,
        "running without a place: " +
          String(answer.taken) +
          " of its owner's " +
          String(answer.places) +
          " agents at once are running",
      );
  });
}

/** The container is gone: its place goes back for the next of its owner's agents. */
async function givePlaceBack(context: Ctx.Context): Promise<void> {
  const { ownerId, runnerId } = context.entity;
  const machine = Minutes.machineOf(context.entity);
  if (machine === undefined) return;
  // Gone here whether or not the Tenant hears: there it runs out within its lease. Kept, the next
  // start would go by it, and by a limit that may have been raised since.
  context.storage.transactionSync(() => {
    BootSql.setPlace(context.sql, null, null);
  });
  await context.ports.askPlace(ownerId, runnerId, {
    holds: false,
    wants: false,
    machine,
  });
}

async function receiveBootMessage(
  { context }: Queue.ReceiveAccess<Ctx.Context>,
  message: BootMessage,
): Promise<void> {
  if (message.type === "boot/ask") {
    await receiveAsk(context);
    return;
  }
  context.storage.transactionSync(() => {
    tellHeld(context, message, Date.now());
  });
}

const bootPolicies: Queue.Policies<BootMessage> = {
  "boot/ask": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A job for a container nobody starts waits forever. Queued so the start is off the request path and asked for again on a schedule.",
    // At the month's limit: may it start, its place, why it has none, the place back, and its
    // machine's state. An ordinary start is 4: may it start, its place, the boot and the state.
    cost: 5,
    // An ask reads a row or two of the jobs however many are open (JobsSql.anyQueuedRun, anyQueuedEnd):
    // 24 read and 6 written for a wait's first ask, 19 and 4 for the next, with 20 jobs open or 900
    // (measured 2026-12-20). Giving up costs most: it fails at most 20 waiting jobs a pass
    // (JobsSql.selectTakeable), each pruning as an answer does, at most 20 done jobs and 20 ended
    // sessions: 1828 read and 367 written with 900 open and jobs and sessions past their keeping to
    // prune, and the same with 40 open, and a fifth more.
    rows: { read: 2200, written: 440 },
  },
  "boot/limited": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "An agent held at its account's limit for the month would say it's starting for as long as it waits. Queued so a queue with many held tells them a page at a time.",
    cost: 0,
    // A page of what giving up fails, less what it prunes.
    rows: { read: 2200, written: 440 },
  },
};

export type { BootMessage as Message };
export {
  LIMITED,
  ASK_FIRST_MS,
  GIVE_UP_MS,
  NEVER_ASKED,
  bootPolicies as policies,
  givePlaceBack,
  dropPages,
  queueAsk,
  renewPlace,
  receiveBootMessage as receive,
};
