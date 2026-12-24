import type { Pull } from "./collab.ts";

/**
 * What marking this draft ready also does, where merging is on and nothing else holds it: it merges, or joins its
 * base's merge queue. Null where the press only asks for reviews, and while githost is still looking for conflicts:
 * a button that says it merges has to be right (githost#972).
 */
export const readyMerges = (
  pull: Pick<
    Pull,
    | "draft"
    | "auto_merge"
    | "mergeable"
    | "merge_blockers"
    | "merge_queue_required"
  >,
): "merges" | "queues" | null => {
  const queue = pull.merge_queue_required === true;
  const holds = pull.merge_blockers?.some(
    // Only what blocks everybody: that this reader can't merge it directly, as with a queue, holds nothing back.
    // A queue builds on the base as it is, so there being behind holds nothing either.
    (b) =>
      b.scope === "pull" &&
      b.rule !== "draft" &&
      !(queue && b.rule === "strict"),
  );
  if (
    pull.draft !== true ||
    (pull.auto_merge ?? null) === null ||
    pull.mergeable !== true ||
    holds !== false
  )
    return null;
  return queue ? "queues" : "merges";
};
