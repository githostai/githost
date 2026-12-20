// The connector aspect's queued work, on the Account's actor queue: removing the connections that no
// longer stand, with their tokens, a page at a time (connector-ops.ts prune). Each way a connection
// ends queues it, and so does a new connection (connector-sql.ts ensurePrune). Nothing queues it at a
// deploy: connections that ended before this pass existed, or by time on an account nobody has used
// since, stay until that account's next connection is made or ended. Every route refuses them meanwhile.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as ConnectorOps from "./connector-ops.ts";
import * as ConnectorSql from "./connector-sql.ts";

/** One step of removing ended connections. */
interface ConnectorPruneMessage {
  readonly type: "connector/prune";
}

type ConnectorMessage = ConnectorPruneMessage;

const connectorPolicies: Queue.Policies<ConnectorMessage> = {
  "connector/prune": {
    kind: "may-be-dropped",
    why: "What it removes is already ended and refused. A dropped step leaves those rows for the next one, which the next connection made or ended queues.",
    cost: 0,
    // A full step, 1,000 tokens of ended connections deleted: 5,045 read and 1,010 written (oauth.test.ts), about
    // 5 read and 1 written a token, for its row and its two indexes. It reads the connections to find ended ones,
    // which are at most the 100 that may stand and those ended since the last step.
    rows: { read: 6_300, written: 1_300 },
  },
};

/** Its one message, connector/prune: a step, and the next queued while there's more. */
async function receiveConnectorMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  _message: ConnectorMessage,
): Promise<void> {
  const { context } = access;
  if (ConnectorOps.prune(context, Date.now()))
    ConnectorSql.ensurePrune(context.sql);
}

export type { ConnectorMessage as Message };
export { connectorPolicies as policies, receiveConnectorMessage as receive };
