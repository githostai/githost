// Where a started program stands, for its own page (/new/program/<id>, githost/program#191): one answer from what the
// agent's page reads too (its session, its goal, and what it said it waits for as its turn ended), so the two agree.
import type * as Goal from "@githost/auth/goal";

/** How its session is; `needs` while its start waits for something to run on (githost#870), `unread` where it can't be read, and `asleep` between turns, still up or not. */
export type LeadIs =
  | "needs"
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
 * `asks`: it rests until its person answers. `works-and-asks`: it asked them something on the issue, and works on
 * meanwhile. `says-done`: it says it's finished, and that's theirs to answer.
 * `told`: its person has said something since, and it hasn't taken a turn on it yet: the next move is its own.
 * `silent`: its turn ended with nothing written to its person, and nothing brings the next one (githost#978).
 * `finished`: somebody who may say so did, and nothing is under way since but the turn it said so in, which it's ending. `waits`: it rests until something else
 * happens, and goes on by itself then. Otherwise as its session is; `asleep` is with nothing to wait for.
 */
export type Stands =
  | LeadIs
  | "asks"
  | "works-and-asks"
  | "told"
  | "silent"
  | "waits"
  | "says-done"
  | "finished";

export function standsOf(of: {
  readonly is: LeadIs;
  readonly goal: Pick<Goal.Read, "goal" | "met" | "rest"> | null;
  readonly viewerId: number;
  /** Something it started is still going, as its session says. */
  readonly started: boolean;
  /** A question to them is open in its session (agent-state.ts questionOf). */
  readonly question: boolean;
  /** Its person spoke last, and it has had no turn since it heard (toldSince). */
  readonly told: boolean;
  /** It has written something on the issue. */
  readonly wrote: boolean;
  /** Its turn under way is the one it was called done in (wrapsUp). */
  readonly wraps: boolean;
}): Stands {
  const { is, goal, viewerId, started, question, told, wrote, wraps } = of;
  if (question && (is === "working" || is === "reading" || is === "asleep"))
    return "asks";
  // Saying it's done waits for Done or Not yet, whatever else is said to it.
  if (told && is === "asleep" && goal?.goal?.state !== "says_done")
    return "told";
  // What stopped it, or that it hasn't begun, is said first: nobody's answer moves it on from there.
  if (goal === null || (is !== "asleep" && is !== "working" && is !== "ended"))
    return is;
  if (goal.goal?.state === "says_done") return "says-done";
  // A turn under way: what it said as an earlier one ended isn't so now. Being finished is its person's to say, so
  // that doesn't wait for the turn they said it in to end.
  if (is === "working" && !(wraps && goal.goal === null && goal.met !== null))
    return asksOf(goal.rest, viewerId) ? "works-and-asks" : is;
  if (goal.goal === null && goal.met !== null) return "finished";
  if (is !== "asleep") return is;
  if (asksOf(goal.rest, viewerId)) return "asks";
  if (started || waitsOn(goal.rest, viewerId).length > 0) return "waits";
  return wrote ? is : "silent";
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

/**
 * What it waits for besides its person, each once, in words that follow "waiting for". An answer none of which is the
 * viewer's to give is said to be somebody else's, so nobody looks for a question to them.
 */
export function waitsOn(
  rest: Goal.Read["rest"],
  viewerId: number,
): readonly string[] {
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
        if (words === undefined || over(on)) return [];
        const owed = rest.what.filter(
          (w) => w.on === on && w.answeredAt === undefined,
        );
        return owed.length > 0 &&
          words === "an answer" &&
          owed.every((w) => w.account !== null && w.account !== viewerId)
          ? ["somebody else's answer"]
          : [words];
      }),
    ),
  ];
}

/**
 * Whether it has asked the viewer something (`asks: true`) that still stands: they haven't answered, and it hasn't taken
 * it back (`asks: false`). A later turn doesn't end it, as on Home (githost#886).
 */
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

/**
 * Whether its person has said something the lead has had no turn on since its last one ended (`restedAt`): the last
 * thing said here, to the lead, or a Not yet on its goal (`notYetAt`).
 */
export function toldSince(
  last:
    | {
        readonly by: "lead" | "you";
        readonly toLead: boolean;
        readonly heardAt: number | null;
      }
    | undefined,
  notYetAt: number | null,
  restedAt: number | null,
): boolean {
  if (notYetAt !== null && (restedAt === null || notYetAt > restedAt))
    return true;
  if (last?.by !== "you" || !last.toLead) return false;
  return last.heardAt === null || restedAt === null || last.heardAt > restedAt;
}

/**
 * Whether the turn under way (`workingSince`, null where there's none or it isn't known) began before the lead was called
 * done (`doneAt`), with nothing said to it since: it's only ending that turn.
 */
export const wrapsUp = (
  workingSince: number | null,
  doneAt: number | null,
  remarks: readonly {
    readonly by: "lead" | "you";
    readonly toLead: boolean;
    readonly at: number;
  }[],
): boolean =>
  workingSince !== null &&
  doneAt !== null &&
  workingSince <= doneAt &&
  !remarks.some((r) => r.by === "you" && r.toLead && r.at > doneAt);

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

/** What an agent said it's on: its status, and the repository a `#12` alone in it is in, where that's known. */
export interface Doing {
  readonly text: string;
  readonly at: number;
  readonly home: string | null;
}

/** Where the lead goes on, or rests, with nothing asked of its person: there its own word on it says why (githost#996). */
const SAYS: ReadonlySet<Stands> = new Set<Stands>([
  "reading",
  "working",
  "works-and-asks",
  "waits",
  "asleep",
  "silent",
]);

/**
 * The lead's status, while it says more than its last comment does: that comment is written to its person, so one as new
 * as the status, or changed since, is what they read.
 */
export function doingNow(
  status: Doing | null,
  stands: Stands,
  remarks: readonly {
    readonly by: "lead" | "you";
    readonly at: number;
    readonly editedAt: number | null;
  }[],
): Doing | null {
  if (status === null || !SAYS.has(stands)) return null;
  return remarks.some(
    (r) => r.by === "lead" && Math.max(r.at, r.editedAt ?? 0) >= status.at,
  )
    ? null
    : status;
}

/**
 * Whether the lead rests with nothing written to its person since they last spoke. What it said last in its session may be
 * all there is to say why (githost#157); otherwise its comment has said it, and those words mostly repeat it. One that
 * waits counts too: told "tomorrow", it may answer only there and then watch the issue (githost#1067).
 */
export const restsUnsaid = (
  stands: Stands,
  remarks: readonly { readonly by: "lead" | "you" }[],
): boolean =>
  (stands === "silent" ||
    stands === "asleep" ||
    stands === "waits" ||
    stands === "failed" ||
    stands === "ended") &&
  remarks.at(-1)?.by !== "lead";

/**
 * What the lead pointed to as it said it's done, without what only leads back to the program's own issue (`issue`, a
 * path) or a comment there: the page shows what was said on it already. `here` is the page's own address.
 */
export const pointsElsewhere = <E extends { readonly href: string }>(
  evidence: readonly E[],
  issue: string,
  here: URL,
): readonly E[] =>
  evidence.filter(({ href }) => {
    const to = new URL(href, here);
    return (
      to.origin !== here.origin ||
      to.pathname.toLowerCase() !== issue.toLowerCase()
    );
  });
