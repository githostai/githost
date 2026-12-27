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
  /** They merged it, and the agent says it's done, and the merge doesn't answer it: they're to. */
  | { readonly kind: "asks" }
  /** They merged it, and then asked its agent to put it online (AskOnline.astro): it's on that. */
  | { readonly kind: "asked-online"; readonly at: number }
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
  /** The commit its merge made; null while it isn't merged. */
  readonly commit: string | null;
}

/** What auth's answer says of `pull` to `me`. */
export function goalOnPull(
  view: Pick<Goal.View, "goal" | "lastCall" | "met" | "mayCall">,
  me: number,
  pull: GoalsPull,
  origin: string,
): GoalOnPull | null {
  const { goal, lastCall, met, mayCall } = view;
  const { mergedAt, commit } = pull;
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
    // Set anew since: what the agent does now isn't about this merge.
    if (!goal.started || goal.setAt > mergedAt) return null;
    // Said done after the merge and still unanswered, the merge wasn't taken for it: it gave something else, was sent
    // back since, or this landed with another's merge. Said before it with this alone, auth takes it a moment later.
    if (goal.state === "says_done")
      return goal.setBy === me &&
        mayCall &&
        (goal.stateAt > mergedAt || !Goal.mergeIsDone(view, me, pull, origin))
        ? { kind: "asks" }
        : null;
    if (lastCall?.version === goal.version && lastCall.at > mergedAt)
      // Sent back since: they know it goes on. Asked to put it online, what it was told names the commit (ask-online.ts).
      return commit !== null &&
        lastCall.by === me &&
        lastCall.verdict === "not_yet" &&
        lastCall.reason.includes(commit)
        ? { kind: "asked-online", at: lastCall.at }
        : null;
    return { kind: "going-on", mine: goal.setBy === me };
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
