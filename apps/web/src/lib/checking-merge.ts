import type { Pull } from "./collab.ts";

/**
 * githost is still working out whether it merges, which takes seconds after a push: nothing holds it yet.
 * Not where it can't be worked out at all, which stands until the next push.
 */
export const checkingMerge = (
  p: Pick<
    Pull,
    "state" | "merged" | "draft" | "merge_blockers" | "mergeability"
  >,
): boolean =>
  p.state === "open" &&
  !p.merged &&
  !p.draft &&
  p.mergeability?.merge?.state !== "unavailable" &&
  p.merge_blockers?.some(
    (b) => b.rule === "unknown" && b.reason === "checking mergeability",
  ) === true;
