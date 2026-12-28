// What merging an agent's pull request says of its goal, for the pull request's own page (githost#1038): before the
// merge, that it tells the agent it's done; after it, that it did, with Not yet beside it. auth decides both.
// Usually the agent hasn't said it's done by then: the merge wakes it (githost#1039), and it finishes, or says so.
import * as Goal from "@githost/auth/goal";
import type { OpenQuestion } from "./account/agent-state.ts";

/** What an agent waits for its person to do: answer what it asked, allow what it wants to run, or sign in to Claude where it is. */
export type Needs = "answer" | "permission" | "sign-in";

export type GoalOnPull =
  /** Merging it now is the viewer's Done. */
  | { readonly kind: "tells" }
  /** Its goal is still open, by the viewer's setting: the agent goes on once it's merged. */
  | { readonly kind: "goes-on" }
  /** They merged it, and the goal is still open. `mine`: they set it, so what's left is theirs to hear of. */
  | { readonly kind: "going-on"; readonly mine: boolean }
  /**
   * They merged it, and the agent says it's done, and the merge doesn't answer it: they're to. `version`, where this is its
   * work on that goal: a Not yet names it, as asking it to put this online does.
   */
  | { readonly kind: "asks"; readonly version: number | undefined }
  /**
   * They merged it, and then asked its agent to put it online (AskOnline.astro): it's on that, or since then waits for them.
   * A real one asked something back within seconds, and its person read only that they had asked it (githost#1136).
   */
  | {
      readonly kind: "asked-online";
      readonly at: number;
      readonly needs: Needs | undefined;
    }
  /** Their merge was their Done, for this goal, or they called it done themselves, and nothing has come after it. */
  | {
      readonly kind: "told";
      readonly by: "merge" | "you";
      readonly sentence: string;
      /** Which setting of the goal it answered: a Not yet names it. */
      readonly version: number;
      /** They may still say Not yet. */
      readonly mayCall: boolean;
    };

export interface GoalsPull {
  /** `owner/name`. */
  readonly repo: string;
  readonly repoId: number;
  readonly number: number;
  /** When the reader last commented on it; undefined where they haven't. */
  readonly saidAt: number | undefined;
  /** When it was opened. */
  readonly openedAt: number;
  /** When it was merged; null while it isn't. */
  readonly mergedAt: number | null;
  /** The commit its merge made; null while it isn't merged. */
  readonly commit: string | null;
}

/**
 * Since `at`, it asked `me` something in a comment or a message, and can't go on without the answer. auth counts an answer
 * once the agent has read it, which one that's away does much later: one given on this page is seen here, so it counts now.
 */
const asksSince = (
  rest: Goal.Read["rest"],
  me: number,
  at: number,
  { repoId, number, saidAt }: GoalsPull,
): boolean =>
  rest !== null &&
  rest.what.some(
    (w) =>
      w.asks === true &&
      w.account === me &&
      w.answeredAt === undefined &&
      (w.at ?? rest.at) > at &&
      !(
        saidAt !== undefined &&
        saidAt > (w.at ?? rest.at) &&
        w.repoId === repoId &&
        w.thing?.split("/")[1] === String(number)
      ),
  );

/** What a question open in its session needs of the reader; undefined where it isn't theirs to answer. */
export const needsOf = (q: OpenQuestion | null): Needs | undefined => {
  if (q === null || !q.mine) return undefined;
  if (q.signIn) return "sign-in";
  return q.permission ? "permission" : "answer";
};

/** What auth's answer says of `pull` to `me`. */
export function goalOnPull(
  view: Pick<
    Goal.Read,
    "goal" | "lastCall" | "met" | "mayCall" | "asked" | "rest"
  >,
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
        ? {
            kind: "asks",
            version: goal.setAt <= pull.openedAt ? goal.version : undefined,
          }
        : null;
    if (lastCall?.version === goal.version && lastCall.at > mergedAt)
      // Sent back since: they know it goes on. Asked to put it online, what it was told names the commit (ask-online.ts).
      return commit !== null &&
        lastCall.by === me &&
        lastCall.verdict === "not_yet" &&
        lastCall.reason.includes(commit)
        ? {
            kind: "asked-online",
            at: lastCall.at,
            needs: asksSince(view.rest, me, lastCall.at, pull)
              ? "answer"
              : undefined,
          }
        : null;
    return { kind: "going-on", mine: goal.setBy === me };
  }
  if (met === null || lastCall?.verdict !== "done" || lastCall.by !== me)
    return null;
  const on = lastCall.pull;
  const merge =
    on?.what === "merged" &&
    on.number === pull.number &&
    on.repo.toLowerCase() === pull.repo.toLowerCase();
  // Done said on its page names no pull request. This one is its work on that goal where it opened it while it had it:
  // seven of nine real agents gave something besides the pull request, or nothing, to show that they were done (githost#1136).
  const { asked } = view;
  const itsWork =
    asked?.ended === "done" &&
    asked.version === lastCall.version &&
    asked.setAt <= pull.openedAt &&
    pull.openedAt <= lastCall.at;
  return merge || itsWork
    ? {
        kind: "told",
        by: merge ? "merge" : "you",
        sentence: met.sentence,
        version: lastCall.version,
        mayCall,
      }
    : null;
}
