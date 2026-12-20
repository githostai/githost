// The deletion aspect's queued work: the directory's copy of an organization's deletion mark, written
// again until it holds (deletion-ops.ts told).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as DeletionOps from "./deletion-ops.ts";

/** Write the directory's copy of the mark as it stands when this runs. */
interface DeletionToldMessage {
  readonly type: "deletion/told";
}

type DeletionMessage = DeletionToldMessage;

const deletionPolicies: Queue.Policies<DeletionMessage> = {
  "deletion/told": {
    kind: "must-not-be-lost",
    why: "Queued with the mark's act: a directory write the request lost would leave the organization's login and repositories found while it's deleted, or not found once restored. It writes the mark as it stands, so a late one never undoes a newer act, and throws to be tried again.",
    cost: 1,
    // The mark's one row.
    rows: { read: 4, written: 0 },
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
  }
}

export type { DeletionMessage as Message };
export {
  deletionPolicies as policies,
  receiveDeletionMessage as receive,
};
