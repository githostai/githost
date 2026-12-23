// The views aspect's queued work: a home's deliveries, joined to one waiting at the same attempt
// (views-ops.ts scheduleDelivery).
import * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as AgentReachOps from "./agent-reach-ops.ts";
import { MAX_RECEIVE_ITEMS } from "../tenant-routes.ts";
import * as ViewsOps from "./views-ops.ts";

/** Deliver what `home` hasn't acked; `attempt` counts the failures before it. */
interface ViewsDeliverMessage {
  readonly type: "views/deliver";
  readonly home: number;
  readonly attempt: number;
}

/** Write the marked agents' repository counts to the directory (agent-reach-ops.ts). */
interface ViewsAgentReachMessage {
  readonly type: "views/agent-reach";
}

/** Tell a page of those with standing here that the organization is deleted, or restored. */
interface ViewsDeletionMessage {
  readonly type: "views/deletion";
  /** The last account told. */
  readonly after: number;
}

type ViewsMessage =
  | ViewsDeliverMessage
  | ViewsAgentReachMessage
  | ViewsDeletionMessage;

const viewsPolicies: Queue.Policies<ViewsMessage> = {
  "views/deliver": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The items wait in views_out until acked, and nothing else delivers them if this is lost: a home would keep reading an org its account left. The receiver never throws: a failed call queues its own successor with backoff.",
    cost: 1,
    // Its own queue row and the retry's look (the queue's), then each item it sends read once and
    // deleted once its home acks it: measured 4 and 1 for one item, 22 and 10 for ten, 201 and 100
    // for a full page.
    rows: {
      read: 12,
      written: 6,
      each: { read: 2, written: 1, most: MAX_RECEIVE_ITEMS },
    },
  },
  "views/deletion": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with the mark it tells of: lost, its members' Home would go on asking a deleted organization, or never ask a restored one again. It makes no call, and queues its own successor.",
    cost: 0,
    // A full page: DELETION_PAGE (50) accounts, each its login row, its standing and its home read, an
    // item and its delivery written. Measured: 401 read, 202 written.
    rows: { read: 450, written: 250 },
  },
  "views/agent-reach": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The marks wait in agent_reach_marks until written, and only this writes them: lost, an agent's count on the administrators' list stays stale until its next grant change. The receiver never throws: a failed write marks them again and queues its own successor a minute on.",
    cost: 1,
    // A full page by construction (the wiki's What-githost-may-cost, rule 1: a use over a list is priced per page): REACH_PAGE
    // (50) agents at about 10 rows read and 2 written each (its mark read and cleared, its account,
    // its count), and a fixed 20 read. A batch holds as many as coalesced, so the round's read 15 to
    // 42. An agent's count reads its own grants, so this holds while an agent reaches few repositories.
    rows: { read: 520, written: 100 },
  },
};

async function receiveViewsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ViewsMessage,
): Promise<void> {
  switch (message.type) {
    case "views/deliver":
      return ViewsOps.deliverQueued(
        access.context,
        message.home,
        message.attempt,
      );
    case "views/deletion":
      return ViewsOps.tellDeletion(access.context, message.after);
    case "views/agent-reach":
      return AgentReachOps.write(access.context, Date.now());
    default:
      return Queue.unknownMessage(message);
  }
}

export type { ViewsMessage as Message };
export { viewsPolicies as policies, receiveViewsMessage as receive };
