// A job's packs/swap as the queue delivers it: a rewrite's checks its roots a page a message, and
// sends itself again until the last (JobsOps.swap), so a repository with more roots than a page
// ends its job several messages on.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { SwapMessage } from "../../src/packs/jobs.ts";
import * as JobsOps from "../../src/packs/jobs-ops.ts";
import type * as Repo from "../../src/repo/repo.ts";

/** Take the message the job's swap sent itself to go on with, if it did, out of the queue. */
function takeNextSwap(sql: SqlStorage, jobId: string): SwapMessage | undefined {
  const [row] = sql
    .exec<{ after: string }>(
      "DELETE FROM actor_queue WHERE type = 'packs/swap' AND payload ->> 'jobId' = ? AND payload ->> 'after' IS NOT NULL RETURNING payload ->> 'after' AS after",
      jobId,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { type: "packs/swap", jobId, after: row.after };
}

/** Swap a reported job, each message it sends itself delivered in turn. → how many there were. */
async function swapWhole(
  context: Repo.Context,
  jobId: string,
): Promise<number> {
  let messages = 0;
  for (
    let message: SwapMessage | undefined = { type: "packs/swap", jobId };
    message !== undefined;
    message = takeNextSwap(context.sql, jobId)
  ) {
    await JobsOps.swap(context, message);
    messages += 1;
  }
  return messages;
}

export { swapWhole, takeNextSwap };
