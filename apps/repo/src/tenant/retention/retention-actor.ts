// The Tenant's retention message: a scheduled prune, behind retention_state's mark.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import type * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as RetentionOps from "./retention-ops.ts";

interface RetentionPruneMessage {
  readonly type: "retention/prune";
  /**
   * Where the walk of old review entries goes on (ReviewsSql.pruneClosed). Absent: it starts; null: it
   * reached the end in this round, which goes on only for the other tables.
   */
  readonly reviews?: ReviewsSql.PruneWalk | null;
}

type RetentionMessage = RetentionPruneMessage;

const retentionPolicies: Queue.Policies<RetentionMessage> = {
  "retention/prune": {
    kind: "may-be-dropped",
    why: "Scheduled, a day apart, and at once while a step is full. Its mark is cleared in its one transaction, and the next write of anything prunable queues another, so a dropped prune is only a later one.",
    cost: 0,
    // One step deletes at most PRUNE_PAGE (1,000) rows of each of five tables, and walks a page of the
    // review index; a row deleted reads about five, for its indexes. Measured with a full page of each
    // but the waiting table (tenant-domain.test.ts, "holds one step"): 32,202 read, 6,005 written. The
    // waiting table's page is a delete like rejected's, 5,000 read and 1,000 written. The cost is the
    // deletes themselves, so it's earned: a smaller page would only take more steps for the same rows.
    // One part still grows: the walk of agents' activity visits every account that has any, a row or two
    // each.
    rows: { read: 38_000, written: 7_500 },
  },
};

async function receiveRetentionMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: RetentionMessage,
): Promise<void> {
  RetentionOps.prune(access.context, Date.now(), message.reviews);
}

export type { RetentionMessage as Message };
export { retentionPolicies as policies, receiveRetentionMessage as receive };
