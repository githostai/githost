// The stored aspect's messages: stored/settle, the payer's Tenant told the repository's stored total
// (a repeat is a no-op there, so a throw is left to the queue's retry), and stored/left, for a wiki
// whose repository changed owner: its old payer drops what it counted, and its new one is told.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "./stored-sql.ts";

interface StoredSettleMessage {
  readonly type: "stored/settle";
}

interface StoredLeftMessage {
  readonly type: "stored/left";
  /** The Tenant that paid before. */
  readonly tenantId: number;
}

type StoredMessage = StoredSettleMessage | StoredLeftMessage;

/** Queue stored/left and the new payer's stored/settle, in the transaction that changed the payer. */
function enqueueLeft(sql: SqlStorage, tenantId: number): void {
  QueueSql.enqueue<StoredMessage>(
    sql,
    { type: "stored/left", tenantId },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  QueueSql.ensure<StoredMessage>(
    sql,
    { type: "stored/settle" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
  );
}

async function receiveStoredMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: StoredMessage,
): Promise<void> {
  const { context } = access;
  const { repoId, tenantId } = context.entity;
  if (message.type === "stored/left") {
    // Back with that payer since: it's told the total, and counts it still.
    if (message.tenantId !== tenantId)
      await context.ports.tenant.settle(message.tenantId, {
        repoId,
        gone: true,
      });
    return;
  }
  const stored = StoredSql.selectTold(context.sql);
  if (stored !== undefined)
    await context.ports.tenant.settle(tenantId, { repoId, stored });
}

const storedPolicies: Queue.Policies<StoredMessage> = {
  "stored/left": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "A wiki's old payer drops what it counted for it: lost, that payer is charged for good for what isn't theirs. Queued so the change of owner makes no call.",
    cost: 1,
    rows: { read: 10, written: 4 },
  },
  "stored/settle": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "The payer's storage is the last total each repository told it: a lost one leaves the payer's wrong until the repository changes again. Queued so writes coalesce into one call, and ordered after the transaction that counted them.",
    cost: 1,
    rows: { read: 20, written: 7 },
  },
};

export type {
  StoredMessage as Message,
  StoredLeftMessage as LeftMessage,
  StoredSettleMessage as SettleMessage,
};
export {
  enqueueLeft,
  receiveStoredMessage as receive,
  storedPolicies as policies,
};
