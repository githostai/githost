// What merging an agent's pull request says of its goal, for the pull request's own page (githost#1038): before the
// merge, that it tells the agent it's done; after it, that it did, with Not yet beside it. auth decides both.
import * as Goal from "@githost/auth/goal";

export type GoalOnPull =
  /** Merging it now is the viewer's Done. */
  | { readonly kind: "tells" }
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
  readonly merged: boolean;
}

/** What auth's answer says of `pull` to `me`. */
export function goalOnPull(
  view: Pick<Goal.View, "goal" | "lastCall" | "met" | "mayCall">,
  me: number,
  pull: GoalsPull,
  origin: string,
): GoalOnPull | null {
  if (!pull.merged)
    return Goal.mergeIsDone(view, me, pull, origin) ? { kind: "tells" } : null;
  const { goal, lastCall, met, mayCall } = view;
  const on = lastCall?.pull;
  return goal === null &&
    met !== null &&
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
