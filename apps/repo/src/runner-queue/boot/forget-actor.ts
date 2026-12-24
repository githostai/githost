// The boot aspect's other message: `boot/forget`, which has the engine end a retired agent's container
// and delete its saved folder. The folder is the agent's whole conversation and its files, so it goes
// when the agent does: at once when the runner says the agent's work was kept (pushed to ended/…). When
// it couldn't be, the folder holds the only copy, so it stays until the agent's account says it may go
// (DELETE /left): once its person has had the time to download it, or has deleted it (githost#780).
//
// Must not be lost: nothing else deletes the folder. So a failed ask queues the next.
//
// Interleaving: the await changes nothing here. An agent is retired for good, so no job can make the
// folder wanted again.
import { failureLine } from "@githost/lib/failure-line";
import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import { userOf } from "../codespace/wanted.ts";
import * as BootActor from "./boot-actor.ts";
import * as Minutes from "./minutes.ts";

interface ForgetMessage {
  readonly type: "boot/forget";
  /** A deleted codespace's: why, as auth said. */
  readonly why?: DeletedWhy | undefined;
}

const AGAIN_MS = 10 * 60_000;

/**
 * In the caller's transaction: the agent's retire job is done and its work kept, or its account says what couldn't
 * be may go; or a codespace was deleted, whose disk goes with it, and `why`.
 */
function queueForget(
  context: Ctx.Context,
  now: number,
  why?: DeletedWhy,
): void {
  if (!RunnerQueue.isCloud(context.entity.kind)) return;
  QueueSql.enqueue<ForgetMessage>(
    context.sql,
    { type: "boot/forget", ...(why === undefined ? {} : { why }) },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now,
    },
  );
}

/**
 * The end of a run nobody else will say: a codespace deleted while it's up, whose machine githost no longer knows
 * by then. Charged, once by its key, and its place given back, so it neither counts as running nor takes a place
 * from another. Whether it was charged; asked again, the engine answers the same.
 */
async function settled(
  context: Ctx.Context,
  ran: RunnerQueue.Ran | undefined,
): Promise<boolean> {
  const { ownerId, runnerId } = context.entity;
  const machine = Minutes.machineOf(context.entity);
  if (ran === undefined || machine === undefined) return true;
  try {
    await context.ports.chargeMinutes(
      ownerId,
      Minutes.minutesCharge(runnerId, machine, ran, true),
    );
  } catch (error) {
    console.error(
      failureLine(`runner-queue forget: its minutes ${runnerId}`, error),
    );
    return false;
  }
  await BootActor.givePlaceBack(context);
  return true;
}

/** Its container ended and its disk deleted, if it has them. Whether the engine took that; asked again, it answers the same. */
async function forgetNow(
  context: Ctx.Context,
  message: Pick<ForgetMessage, "why">,
): Promise<boolean> {
  const { ownerId, runnerId, kind, revokedAt } = context.entity;
  // A codespace's disk goes only once it's deleted.
  if (kind === "codespace" && revokedAt === null) return true;
  const user = userOf(context);
  if (user === undefined) return true;
  const deleted =
    kind === "codespace" ? { deleted: true as const, why: message.why } : {};
  const forgotten = await context.ports.forget({
    runnerId,
    ownerId,
    ...user,
    ...deleted,
  });
  return forgotten !== undefined && (await settled(context, forgotten.ran));
}

async function receiveForgetMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: ForgetMessage,
): Promise<void> {
  const { context } = access;
  if (await forgetNow(context, message)) return;
  QueueSql.enqueue<ForgetMessage>(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: Date.now() + AGAIN_MS,
    failing: true,
  });
}

const forgetPolicies: Queue.Policies<ForgetMessage> = {
  "boot/forget": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A retired agent's saved folder is deleted by nothing else. Queued so it's off the request path.",
    // The forget; and, for one that was up, its last minutes and its place back.
    cost: 3,
    // An ask the engine takes writes nothing; one it doesn't queues its successor (2 R, 2 W, measured
    // 2026-12-20: the row and its index), and a fifth more.
    rows: { read: 3, written: 3 },
  },
};

export type { ForgetMessage as Message };
export {
  AGAIN_MS,
  forgetNow,
  forgetPolicies as policies,
  queueForget,
  receiveForgetMessage as receive,
};
