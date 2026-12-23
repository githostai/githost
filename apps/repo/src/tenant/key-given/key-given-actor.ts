// The key-given aspect's queued work (githost#757): a saved key was given to agents of this account, and each one's
// Account is told, so an agent at work has it without starting again (auth's POST /session/key-given, through
// githost-session-moved). What they were given comes a page at a time from the keys object (keys-homes.ts), so a key
// given to many agents costs one send a page.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";

type Given = Omit<Inbound.KeyGivenMessage, "kind">;

interface KeyGivenMessage {
  readonly type: "key/given";
  /** At most a page of the keys object's (keys-homes.ts MAX_WORDS), which is a queue's one batch. */
  readonly given: readonly Given[];
}

const keyGivenPolicies: Queue.Policies<KeyGivenMessage> = {
  "key/given": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "An agent that asked for a key waits to hear it has it, and nothing else tells it. A send that fails throws, and the drain tries it again.",
    cost: 1,
    rows: { read: 3, written: 3 },
  },
};

/** In the caller's transaction. */
function queue(sql: SqlStorage, given: readonly Given[]): void {
  if (given.length === 0) return;
  QueueSql.enqueue<KeyGivenMessage>(
    sql,
    { type: "key/given", given },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

async function receiveKeyGivenMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  { given }: KeyGivenMessage,
): Promise<void> {
  await access.context.env.SessionMovedQueue.sendBatch(
    given.map((one) => ({
      body: { kind: "key/given", ...one } satisfies Inbound.KeyGivenMessage,
    })),
  );
}

export type { Given, KeyGivenMessage as Message };
export {
  keyGivenPolicies as policies,
  queue,
  receiveKeyGivenMessage as receive,
};
