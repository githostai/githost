// The replication aspect's queued work: the fan-out, one per repository while it waits (the queue
// coalesces it), and a destination behind's retry, one per destination object.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ReplicationOps from "./replication-ops.ts";

type ReplicationMessage =
  | ReplicationOps.FanoutMessage
  | ReplicationOps.RetellMessage
  | ReplicationOps.RetryMessage;

const replicationPolicies: Queue.Policies<ReplicationMessage> = {
  "replication/fanout": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The log waits past the fan-out's cursor until it runs, and nothing else sends it: lost, the Tenant and every Inbox miss what happened until the next write, and the delete saga waits on it. It never throws: a destination that fails is held behind and retried on its own.",
    cost: 24,
    // Its items are the log rows on its page, each read as what it sends: a pull request's row reads the
    // pull request. Holding items for a destination behind writes more, and no suite reaches it.
    rows: {
      read: 40,
      written: 12,
      each: { read: 20, written: 4, most: ReplicationOps.FANOUT_ROWS },
    },
  },
  "replication/retell": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A restored repository's labels, issues and pulls, and whom those have had comment and mentioned, reach its owner's lists and search only by it: lost, the entries stay missing there until each one next changes, and those people for good. It makes no calls, and a step that throws is tried again from its page.",
    cost: 0,
    rows: {
      read: 10,
      written: 10,
      each: { read: 4, written: 3, most: ReplicationOps.RETELL_PAGE },
    },
  },
  "replication/retry": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A destination behind holds its items in stream_held until this sends them, and nothing else does; the delete saga waits on it. The receiver never throws: a failed call queues itself again with backoff.",
    cost: 1,
    rows: { read: 70, written: 19 },
  },
};

async function receiveReplicationMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ReplicationMessage,
): Promise<void> {
  switch (message.type) {
    case "replication/fanout":
      return ReplicationOps.fanoutQueued(access.context);
    case "replication/retell":
      ReplicationOps.retellQueued(access.context, message);
      return;
    case "replication/retry":
      return ReplicationOps.retryQueued(access.context, message.dest);
  }
}

export type { ReplicationMessage as Message };
export {
  replicationPolicies as policies,
  receiveReplicationMessage as receive,
};
