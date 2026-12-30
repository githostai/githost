// The agents aspect's queued work: a member who left an organization, whose tokens for its agents
// end a page at a time (agents-left-ops.ts), under MemberLeft's cursor, and an owner made a member, under
// OwnerDemoted's.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Agents from "./agents.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";
import * as AgentsSql from "./agents-sql.ts";

/** One step of a member's leaving: a page of the organization's agents. */
interface AgentsMemberLeftMessage {
  readonly type: "agents/member-left";
  readonly memberId: number;
}

/** One step of an owner's being made a member: a page of the organization's agents. */
interface AgentsOwnerDemotedMessage {
  readonly type: "agents/owner-demoted";
  readonly memberId: number;
}

/**
 * One page of a subtree's move, at the owner: those still below `from` go below `to` (a retire's
 * children moving up, or a reassign). Rows only, no calls.
 */
interface AgentsRepathMessage {
  readonly type: "agents/repath";
  readonly from: string;
  readonly to: string;
}

type AgentsMessage =
  | AgentsMemberLeftMessage
  | AgentsOwnerDemotedMessage
  | Agents.MadeMessage
  | AgentsRepathMessage;

const agentsPolicies: Queue.Policies<AgentsMessage> = {
  "agents/member-left": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with the leaving's row: nothing else ends the tokens a departed member made for the organization's agents. MemberLeft keeps the cursor; the receiver never throws, and queues its own successor while agents are left.",
    cost: AgentsLeftOps.MEMBER_LEFT_COST,
    // Measured: 67 read and 7 written at most, the first step's notice included.
    rows: { read: 90, written: 12 },
  },
  "agents/owner-demoted": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with the demotion's row: nothing else ends the tokens a former owner made for agents they don't head. OwnerDemoted keeps the cursor; the receiver never throws, and queues its own successor while agents are left.",
    cost: AgentsLeftOps.MEMBER_LEFT_COST,
    // Measured: 30 read and 7 written at most, a finish's cleanup included.
    rows: { read: 45, written: 12 },
  },
  "agents/made": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with the mark that an organization's agent is made, when a walk for someone it answers to ran while it was being made: the walk passed it by, and nothing else asks it. An agent that doesn't answer throws, and the drain tries it again.",
    cost: AgentsLeftOps.MADE_COST,
    // Measured: 26 read and 5 written, with the owners told.
    rows: { read: 40, written: 8 },
  },
  "agents/repath": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with the move's mark: nothing else brings the paths below a moved agent under its new one, and the tree reads them in path order. A page per alarm, so a subtree of any size costs a fixed amount per invocation; the receiver queues its own successor while a page comes back full, and never throws (rows only).",
    cost: 0,
    // A full page of REPATH_PAGE (50), measured at 301 read and 152 written (agents-making-agents.test.ts):
    // each path found by the path index and rewritten with its entry there and in the one for its state, about 6 read and 3 written
    // apiece, then the next page queued. The same at any subtree's size.
    rows: { read: 360, written: 180 },
  },
};

async function receiveAgentsMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AgentsMessage,
): Promise<void> {
  switch (message.type) {
    case "agents/member-left":
      await AgentsLeftOps.step(access.context, "left", message.memberId);
      return;
    case "agents/owner-demoted":
      await AgentsLeftOps.step(access.context, "demoted", message.memberId);
      return;
    case "agents/made":
      await AgentsLeftOps.askMade(access.context, message);
      return;
    case "agents/repath": {
      const { sql } = access.context;
      if (AgentsSql.repathPage(sql, message))
        QueueSql.enqueue(
          sql,
          { type: "agents/repath", from: message.from, to: message.to },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
      return;
    }
    default:
      return Queue.unknownMessage(message);
  }
}

export type { AgentsMessage as Message };
export { agentsPolicies as policies, receiveAgentsMessage as receive };
