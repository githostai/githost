// The jobs aspect's message `jobs/key-there`: what became of a saved key given to an agent whose machine runs
// (githost#757), noted beside that giving in the keys object, so whoever gave it sees whether the agent has it.
//
// - await ports.keyThere: one call to a keys object.
//
// Must not be lost: whoever gave it would never see that the agent hasn't got it. A failed call is tried again with
// backoff.
import { failureLine } from "@githost/lib/failure-line";
import type * as Inbound from "@githost/lib/inbound";
import * as KeyPlace from "@githost/lib/key-place";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";

interface KeyThereMessage {
  readonly type: "jobs/key-there";
  readonly key: KeyPlace.Id;
  readonly agentId: number;
  /** null: it's set. */
  readonly notSet: Inbound.KeyNotSet | null;
  readonly attempt: number;
}

const FIRST_MS = 5_000;
const MAX_MS = 10 * 60_000;

/** In the caller's transaction. `id`: the key's as its job has it; one not given to an agent by name isn't noted. */
function queue(
  context: Ctx.Context,
  id: string,
  agentId: number,
  notSet: Inbound.KeyNotSet | null,
  now: number,
): void {
  const key = KeyPlace.parseKeyId(id);
  if (key === undefined) return;
  QueueSql.enqueue<KeyThereMessage>(
    context.sql,
    { type: "jobs/key-there", key, agentId, notSet, attempt: 0 },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

async function receiveKeyThereMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: KeyThereMessage,
): Promise<void> {
  const { context } = access;
  try {
    await context.ports.keyThere(message.key, message.agentId, message.notSet);
  } catch (error) {
    console.error(
      failureLine(
        "runner " + context.entity.runnerId + ": noting a key's job",
        error,
      ),
    );
    QueueSql.enqueue<KeyThereMessage>(
      context.sql,
      { ...message, attempt: message.attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() + Math.min(MAX_MS, FIRST_MS * 2 ** message.attempt),
        failing: true,
      },
    );
  }
}

const keyTherePolicies: Queue.Policies<KeyThereMessage> = {
  "jobs/key-there": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Whoever gave the agent the key sees here alone that its machine couldn't set it.",
    cost: 1,
    // As jobs/answer: nothing when it lands, its successor's row and index when it fails.
    rows: { read: 3, written: 3 },
  },
};

export type { KeyThereMessage as Message };
export {
  keyTherePolicies as policies,
  queue,
  receiveKeyThereMessage as receive,
};
