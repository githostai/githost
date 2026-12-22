// Why a pull request isn't in the merge queue any more, for its merge box and its conversation.
import type { IssueEvent } from "./collab";

/** Why the merge queue let a pull request go (GitHub's removal reasons), in words. */
export const LEFT_QUEUE_WHY: Readonly<Record<string, string>> = {
  CI_FAILURE: "checks failed on its queued merge",
  CI_TIMEOUT: "its queued merge's checks didn't report in time",
  MERGE_CONFLICT: "it conflicted with the pull requests ahead of it",
  ALREADY_MERGED: "it was merged",
  QUEUE_CLEARED: "the queue was turned off",
  // A rule of the repository: whoever queued it may no longer merge, or a push hook refused it
  // (the entry's detail says which).
  BRANCH_PROTECTIONS: "a rule of the repository refused it",
  UNKNOWN_REMOVAL_REASON: "its head changed",
};

/** What the queue itself found wrong. Any other removal was somebody's own act, or is over. */
const REFUSED_BY_QUEUE = new Set([
  "CI_FAILURE",
  "CI_TIMEOUT",
  "MERGE_CONFLICT",
  "BRANCH_PROTECTIONS",
]);

/** What makes an earlier refusal old news: it's in line again, or it isn't the same change any more. */
const SINCE = new Set([
  "added_to_merge_queue",
  "removed_from_merge_queue",
  "head_ref_pushed",
  "head_ref_force_pushed",
  "base_ref_changed",
  "automatic_base_change_succeeded",
]);

/**
 * Why the merge queue put a pull request out, in words, when that's the last that happened to it there. Its own
 * checks have passed all the while, so without this its page calls it ready, as if it had never been in line.
 */
export function refusedByQueue(
  events: readonly Pick<IssueEvent, "event" | "reason">[],
): string | undefined {
  const last = events.findLast((e) => SINCE.has(e.event));
  return last?.event === "removed_from_merge_queue" &&
    typeof last.reason === "string" &&
    REFUSED_BY_QUEUE.has(last.reason)
    ? LEFT_QUEUE_WHY[last.reason]
    : undefined;
}
