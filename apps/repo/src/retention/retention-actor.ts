// The repository's retention message: its daily step, behind repo_retention's mark.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as RetentionOps from "./retention-ops.ts";

interface RetentionStepMessage {
  readonly type: "retention/step";
}

type RetentionMessage = RetentionStepMessage;

const retentionPolicies: Queue.Policies<RetentionMessage> = {
  "retention/step": {
    kind: "may-be-dropped",
    why: "Scheduled, a day apart. Its mark is cleared in its first transaction, and the next event queues another, or does once the mark is a day overdue, so a dropped step is only a later one. Run twice, it has one successor waiting.",
    // The event log's segment put in R2, and the directory's read of who to warn.
    cost: 2,
    // Rows: a full page of each, PRUNE_PAGE annotations deleted and SEGMENT_ROWS of the log moved,
    // with the warning's probe of each table: 8,528 R / 2,007 W, the same with twice as much past
    // its window, and 552 R / 12 W with a few (retention.test.ts), and a quarter more.
    rows: { read: 10_700, written: 2_510 },
  },
};

/** One type, the step, which carries nothing beyond its type. */
function receiveRetentionMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: RetentionMessage,
): Promise<void> {
  return RetentionOps.step(access.context, Date.now());
}

export type { RetentionMessage as Message };
export { retentionPolicies as policies, receiveRetentionMessage as receive };
