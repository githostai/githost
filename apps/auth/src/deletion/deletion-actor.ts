// The deletion aspect's queued work: the directory's copy of an organization's deletion mark, written
// again until it holds (deletion-ops.ts told).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as DeletionEnd from "./deletion-end.ts";
import * as DeletionOps from "./deletion-ops.ts";

/** Write the directory's copy of the mark as it stands when this runs. */
interface DeletionToldMessage {
  readonly type: "deletion/told";
}

/** One step of the walk over the organization's agents. */
interface DeletionAgentsMessage {
  readonly type: "deletion/agents";
}

/** Its owners reminded that nobody can restore it soon. */
interface DeletionRemindMessage {
  readonly type: "deletion/remind";
  /** The mark it was queued with. */
  readonly at: number;
}

type DeletionMessage =
  | DeletionToldMessage
  | DeletionAgentsMessage
  | DeletionRemindMessage
  | DeletionEnd.EndMessage
  | DeletionEnd.PartMessage;

const deletionPolicies: Queue.Policies<DeletionMessage> = {
  "deletion/told": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Queued with the mark's act: a directory write the request lost would leave the organization's login and repositories found while it's deleted, or not found once restored. It writes the mark as it stands, so a late one never undoes a newer act, and throws to be tried again.",
    cost: 1,
    // The mark's one row, and this message's own.
    rows: { read: 4, written: 1 },
  },
  "deletion/agents": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "Queued with the act: nothing else stops a deleted organization's agents, or gives back a restored one's. OrgDeletionWalk keeps the cursor; the receiver never throws, and queues its own successor while agents are left.",
    cost: DeletionOps.STEP_COST,
    // Measured on a full page (deletion.test.ts): 20 read and 9 written at most, a restore's.
    rows: { read: 30, written: 15 },
  },
  "deletion/remind": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued with the act, for a week before nobody can restore the organization: its owners were told the day once, 90 days before, and once it's past nothing brings it back.",
    cost: 0,
    // The mark, and the notice with its delivery.
    rows: { read: 15, written: 10 },
  },
  "deletion/end": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Queued with the act, for when nobody can restore the organization any more: nothing else removes what it held or stops counting it as stored.",
    cost: 0,
    // Four parts begun, each with its row and its message (tests/system/org-removed.test.ts: 6 and 17).
    rows: { read: 12, written: 20 },
  },
  "deletion/part": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of what's removed for good. OrgRemovalPart keeps how far each part is; the receiver never throws, and queues its own successor until nothing of the part is left.",
    cost: DeletionEnd.PART_COST,
    // The most is a page of agents, each with its machine looked up, and each that's gone taken off the list.
    rows: { read: 60, written: 40 },
  },
};

async function receiveDeletionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: DeletionMessage,
): Promise<void> {
  switch (message.type) {
    case "deletion/told":
      await DeletionOps.told(access.context);
      return;
    case "deletion/agents":
      await DeletionOps.step(access.context);
      return;
    case "deletion/remind":
      DeletionOps.remind(access.context, message.at, Date.now());
      return;
    case "deletion/end":
      DeletionEnd.end(access.context, message.at, Date.now());
      return;
    case "deletion/part":
      await DeletionEnd.step(access.context, message.part, Date.now());
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

export type { DeletionMessage as Message };
export { deletionPolicies as policies, receiveDeletionMessage as receive };
