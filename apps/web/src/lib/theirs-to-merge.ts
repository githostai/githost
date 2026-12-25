// A pull request that somebody's own agent opened, which waits for them alone to look at it and merge it
// (githost#1038): approving it first would change nothing that merging doesn't. Its page then says so in one line,
// with one main button and "Request changes" beside it.
import { checkingMerge } from "./checking-merge.ts";
import { ownersOf, type Pull } from "./collab.ts";

/** What to do once they've looked, said at the top of the page and in the merge box. */
export const LOOK_REST =
  "If it's right, merge it. If it isn't, say what to change.";

/**
 * Whether `me` settles it by merging: nothing else stands in the way, and it's their agent asking, or an
 * organization's that named them. Another person's agent may want their opinion and not their merge.
 */
export function theirsToMerge(
  pull: Pick<
    Pull,
    | "state"
    | "merged"
    | "draft"
    | "mergeable"
    | "merge_queue_required"
    | "merge_bypass"
    | "merge_blockers"
    | "mergeability"
    | "user"
    | "provenance"
    | "waiting_on"
  >,
  me: string | undefined,
  can: {
    /** Nothing holds it for them now. */
    merge: boolean;
    /** They may write here: while githost works out whether it merges cleanly, for seconds, that's all that's known. */
    write: boolean;
  },
): boolean {
  const waits = pull.waiting_on;
  if (waits?.kind !== "reviewers" || pull.user.type !== "Bot") return false;
  const soon =
    can.write &&
    checkingMerge(pull) &&
    pull.merge_blockers?.every((b) => b.rule === "unknown") === true;
  const named = me !== undefined && waits.logins.includes(me);
  return (
    me !== undefined &&
    (can.merge || soon) &&
    pull.state === "open" &&
    !pull.merged &&
    !pull.draft &&
    pull.mergeable !== false &&
    pull.merge_queue_required !== true &&
    // A rule they may skip still asks for something: that's said, never passed over.
    (pull.merge_bypass ?? []).length === 0 &&
    (waits.logins.length === 0 || named) &&
    (ownersOf(pull.provenance, [pull.user]).get(pull.user.login) === me ||
      (named && pull.user.agent_owner?.type === "Organization"))
  );
}
