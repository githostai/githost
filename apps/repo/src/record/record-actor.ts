// The record aspect's actor message (queue.ts's conventions): record/compute, one record pass. Armed by
// a branch update (RecordOps.refsMoved) through the aspect's mark, so a burst of pushes is one pass,
// and by a pass whose branches moved meanwhile.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as RecordOps from "./record-ops.ts";

interface RecordMessage {
  readonly type: "record/compute";
}

function receiveRecordMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: RecordMessage,
): Promise<void> {
  switch (message.type) {
    case "record/compute":
      return RecordOps.compute(
        { context: receive.context, claims: undefined, iss: undefined },
        Date.now(),
      );
    default:
      return Queue.unknownMessage(message.type);
  }
}

const recordPolicies: Queue.Policies<RecordMessage> = {
  "record/compute": {
    kind: "may-be-dropped",
    why: "Derived from git: a lost pass leaves the record at its last tips until the next branch update arms another (a mark older than a minute is taken as lost and replaced). The engine's record pass 1, the owner's login 1, and a directory batch for the logins authors name 1, or 2 where one names an agent alone.",
    cost: 4,
    rows: { read: 60, written: 12 },
  },
};

export type { RecordMessage as Message };
export { receiveRecordMessage as receive, recordPolicies as policies };
