// The boot aspect's other message: `boot/forget`, which has the engine end a retired agent's container
// and delete its saved folder. The folder is the agent's whole conversation and its files, so it goes
// when the agent does: at once when the runner says the agent's work was kept (pushed to ended/…). When
// it couldn't be, the folder holds the only copy, so it stays KEEP_MS for someone to ask for.
//
// Must not be lost: nothing else deletes the folder. So a failed ask queues the next.
//
// Interleaving: the await changes nothing here. An agent is retired for good, so no job can make the
// folder wanted again.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import { userOf } from "../codespace/wanted.ts";
import * as BootActor from "./boot-actor.ts";
import * as Minutes from "./minutes.ts";

interface ForgetMessage {
  readonly type: "boot/forget";
}

/** How long a folder whose work couldn't be kept stays. */
const KEEP_MS = 30 * 24 * 60 * 60_000;
const AGAIN_MS = 10 * 60_000;

/**
 * In the caller's transaction: the agent's retire job is done, its work kept or not; or a person deleted
 * their codespace, whose disk goes with it (`workKept`: they said so).
 */
function queueForget(
  context: Ctx.Context,
  workKept: boolean,
  now: number,
): void {
  if (!RunnerQueue.isCloud(context.entity.kind)) return;
  QueueSql.enqueue<ForgetMessage>(
    context.sql,
    { type: "boot/forget" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: workKept ? now : now + KEEP_MS,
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
    console.error("runner-queue forget: its minutes", runnerId, error);
    return false;
  }
  await BootActor.givePlaceBack(context);
  return true;
}

async function receiveForgetMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  _message: ForgetMessage,
): Promise<void> {
  const { context } = access;
  const { ownerId, runnerId, kind, revokedAt } = context.entity;
  // A codespace's disk goes only once its person has deleted it.
  if (kind === "codespace" && revokedAt === null) return;
  const user = userOf(context);
  if (user === undefined) return;
  const deleted = kind === "codespace" ? { deleted: true as const } : {};
  const forgotten = await context.ports.forget({
    runnerId,
    ownerId,
    ...user,
    ...deleted,
  });
  if (forgotten !== undefined && (await settled(context, forgotten.ran)))
    return;
  QueueSql.enqueue<ForgetMessage>(
    context.sql,
    { type: "boot/forget" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + AGAIN_MS,
    },
  );
}

const forgetPolicies: Queue.Policies<ForgetMessage> = {
  "boot/forget": {
    kind: "must-not-be-lost",
    why: "A retired agent's saved folder is deleted by nothing else. Queued so it's off the request path, and waits when its work wasn't kept.",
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
  KEEP_MS,
  forgetPolicies as policies,
  queueForget,
  receiveForgetMessage as receive,
};
