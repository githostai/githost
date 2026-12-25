// What merging an agent's pull request says of its goal, for the pull request's own page (githost#1038): before the
// merge, that it tells the agent it's done; after it, that it did, with Not yet beside it. auth decides both.
// Usually the agent hasn't said it's done by then: the merge wakes it (githost#1039), and it finishes, or says so.
import * as Goal from "@githost/auth/goal";

export type GoalOnPull =
  /** Merging it now is the viewer's Done. */
  | { readonly kind: "tells" }
  /** Its goal is still open, by the viewer's setting: the agent goes on once it's merged. */
  | { readonly kind: "goes-on" }
  /** They merged it, and the goal is still open. `mine`: they set it, so what's left is theirs to hear of. */
  | { readonly kind: "going-on"; readonly mine: boolean }
  /** They merged it, and the agent has since said it's done, with more than this to show it: they're to answer. */
  | { readonly kind: "asks" }
  /** Their merge was their Done, for this goal, and nothing has come after it. */
  | {
      readonly kind: "told";
      readonly sentence: string;
      /** Which setting of the goal it answered: a Not yet names it. */
      readonly version: number;
      /** They may still say Not yet. */
      readonly mayCall: boolean;
    };

export interface GoalsPull {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  /** When it was merged; null while it isn't. */
  readonly mergedAt: number | null;
}

/** What auth's answer says of `pull` to `me`. */
export function goalOnPull(
  view: Pick<Goal.View, "goal" | "lastCall" | "met" | "mayCall">,
  me: number,
  pull: GoalsPull,
  origin: string,
): GoalOnPull | null {
  const { goal, lastCall, met, mayCall } = view;
  const { mergedAt } = pull;
  if (mergedAt === null) {
    if (Goal.mergeIsDone(view, me, pull, origin)) return { kind: "tells" };
    return goal !== null &&
      goal.started &&
      goal.setBy === me &&
      goal.state !== "says_done"
      ? { kind: "goes-on" }
      : null;
  }
  if (goal !== null) {
    // Set anew since, or answered since: what the agent does now isn't about this merge.
    if (
      !goal.started ||
      goal.setAt > mergedAt ||
      (lastCall?.version === goal.version && lastCall.at > mergedAt)
    )
      return null;
    if (goal.state !== "says_done")
      return { kind: "going-on", mine: goal.setBy === me };
    // Given this alone, auth takes the merge as their Done a moment later.
    return goal.setBy === me &&
      mayCall &&
      !Goal.mergeIsDone(view, me, pull, origin)
      ? { kind: "asks" }
      : null;
  }
  const on = lastCall?.pull;
  return met !== null &&
    lastCall?.verdict === "done" &&
    lastCall.by === me &&
    on?.what === "merged" &&
    on.number === pull.number &&
    on.repo.toLowerCase() === pull.repo.toLowerCase()
    ? {
        kind: "told",
        sentence: met.sentence,
        version: lastCall.version,
        mayCall,
      }
    : null;
}
