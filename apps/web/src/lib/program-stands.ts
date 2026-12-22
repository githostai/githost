// Where a started program stands, for its own page (/new/program/<id>, githost/program#191): one answer from what the
// agent's page reads too (its session, its goal, and what it said it waits for as its turn ended), so the two agree.
import type * as Goal from "@githost/auth/goal";

/** How its session is; `unread` where it can't be read, and `asleep` between turns, still up or not. */
export type LeadIs =
  | "starting"
  | "waiting"
  | "reading"
  | "working"
  | "asleep"
  | "spent"
  | "failed"
  | "ended"
  | "unread";

/**
 * `asks`: it rests until its person answers. `says-done`: it says it's finished, and that's theirs to answer.
 * `finished`: somebody who may say so did, and nothing is under way since. `waits`: it rests until something else
 * happens, and goes on by itself then. Otherwise as its session is; `asleep` is with nothing to wait for.
 */
export type Stands = LeadIs | "asks" | "waits" | "says-done" | "finished";

export function standsOf(of: {
  readonly is: LeadIs;
  readonly goal: Pick<Goal.Read, "goal" | "met" | "rest"> | null;
  readonly viewerId: number;
  /** Something it started is still going, as its session says. */
  readonly started: boolean;
  /** A question to them is open in its session (agent-state.ts questionOf). */
  readonly question: boolean;
}): Stands {
  const { is, goal, viewerId, started, question } = of;
  if (question && (is === "working" || is === "reading" || is === "asleep"))
    return "asks";
  // What stopped it, or that it hasn't begun, is said first: nobody's answer moves it on from there.
  if (goal === null || (is !== "asleep" && is !== "working" && is !== "ended"))
    return is;
  if (goal.goal?.state === "says_done") return "says-done";
  // A turn under way: what it said as an earlier one ended isn't so now.
  if (is === "working") return is;
  if (goal.goal === null && goal.met !== null) return "finished";
  if (is !== "asleep") return is;
  if (asksOf(goal.rest, viewerId)) return "asks";
  return started || waitsOn(goal.rest).length > 0 ? "waits" : is;
}

const WAITS: Readonly<Record<string, string>> = {
  message: "an answer",
  mention: "an answer",
  review: "a review",
  check: "a check to finish",
  merge: "a merge",
  watch: "something it's watching",
  background: "something it started",
  wake: "a time it set",
};

/** What it waits for besides its person, each once, in words that follow "waiting for". */
export function waitsOn(rest: Goal.Read["rest"]): readonly string[] {
  if (rest === null || rest.as !== "waiting") return [];
  // What only somebody who has answered was asked is waited for no more.
  const over = (on: string): boolean => {
    const asked = rest.what.filter((w) => w.on === on);
    return asked.length > 0 && asked.every((w) => w.answeredAt !== undefined);
  };
  return [
    ...new Set(
      rest.on.flatMap((on) => {
        const words = WAITS[on];
        return words === undefined || over(on) ? [] : [words];
      }),
    ),
  ];
}

/** Whether it said it can't go on without an answer of the viewer's (rest-words.ts `asking`), who hasn't given one. */
function asksOf(rest: Goal.Read["rest"], viewerId: number): boolean {
  return (
    rest !== null &&
    rest.as === "waiting" &&
    rest.what.some(
      (w) =>
        w.asks === true && w.account === viewerId && w.answeredAt === undefined,
    )
  );
}

/** Whether nothing more happens until its person does something: an open page needn't ask. */
export const restsWithPerson = (is: LeadIs, stands: Stands): boolean =>
  (is !== "working" || stands === "asks") &&
  (stands === "asks" ||
    stands === "says-done" ||
    stands === "finished" ||
    stands === "spent" ||
    stands === "failed" ||
    stands === "ended" ||
    stands === "unread");
