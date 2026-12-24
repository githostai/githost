// An agent's goals from the acts on them, newest first: one for each time a goal was set, with what came of it.
import type * as Goal from "@githost/auth/goal";

type Act = Goal.ActShown;

/** An answer to an agent that said its goal was done. */
export interface GoalAnswer {
  readonly verdict: Goal.Verdict;
  readonly reason: string;
  readonly by: number;
  readonly at: number;
  /** Nobody pressed Done or Not yet: they merged this, or asked for changes on it (githost#1038). */
  readonly pull: { readonly repo: string; readonly number: number } | null;
}

export interface GoalHad {
  /** Its act's number: the page's own anchor for it. */
  readonly seq: number;
  /** Null where it was only an issue the reader isn't told of. */
  readonly sentence: string | null;
  /** Null where the reader isn't told it. */
  readonly body: string | null;
  readonly issue: Goal.Issue | null;
  readonly setBy: number;
  readonly setAt: number;
  /** When the agent last said it was done; null: it never did. */
  readonly claimedAt: number | null;
  /** Newest first. */
  readonly answers: readonly GoalAnswer[];
  /** How it stopped being the agent's goal; null: it's the goal it has now. */
  readonly ended: "done" | "replaced" | "taken-away" | null;
}

/**
 * The goals in `acts` (newest first), and the `before` of the next page. The oldest acts of a page may be about a
 * goal set before them: those are left for the next page, so a goal is never shown without its words. `newest`: the
 * first of them is the last there is, so nothing was set after its goal.
 */
export function goalsOf(
  acts: readonly Act[],
  next: number | null,
  newest: boolean,
): { readonly goals: readonly GoalHad[]; readonly older: number | null } {
  const goals: GoalHad[] = [];
  let of: Act[] = [];
  for (const act of acts) {
    if (act.kind !== "set" || act.goal === null) {
      of.push(act);
      continue;
    }
    const answers = of.flatMap((a): GoalAnswer[] =>
      a.kind === "call"
        ? [
            {
              verdict: a.verdict,
              reason: a.reason,
              by: a.by,
              at: a.at,
              pull:
                a.pull === undefined
                  ? null
                  : { repo: a.pull.repo, number: a.pull.number },
            },
          ]
        : [],
    );
    goals.push({
      seq: act.seq,
      sentence: act.goal.sentence,
      body: act.goal.body,
      issue: act.goal.issue,
      setBy: act.by,
      setAt: act.at,
      claimedAt: of.find((a) => a.kind === "claim")?.at ?? null,
      answers,
      ended:
        of[0]?.kind === "set"
          ? "taken-away"
          : answers[0]?.verdict === "done"
            ? "done"
            : goals.length > 0 || !newest
              ? "replaced"
              : null,
    });
    of = [];
  }
  const left = of[0];
  return {
    goals,
    // Nothing but one goal's acts on the page: go on from its end, or the same page would come again.
    older:
      next === null
        ? null
        : left === undefined || goals.length === 0
          ? next
          : left.seq + 1,
  };
}
