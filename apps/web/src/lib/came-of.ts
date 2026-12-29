// What came of something the reader asked an agent for, in one set of words: first on that agent's own page, and against
// each of theirs on Home (githost#1130). Pure.
import { standingWords, type Stands, type Who } from "@githost/lib/standing";

/** Whose move it is: what only the reader can move, what stopped, what's going on, what the reader put aside, and what's done. */
export type Came = "waits" | "stopped" | "going" | "aside" | "done";

export interface CameOf {
  readonly came: Came;
  /** Plainly, with no full stop: "Ready for you to check". */
  readonly says: string;
}

/** Said to be done isn't done: "someone in a hurry would tell the meeting it's done, and it isn't". */
export const CAME = {
  check: { came: "waits", says: "Ready for you to check" },
  asks: { came: "waits", says: "Asks you something" },
  startWaits: { came: "waits", says: "Hasn't started, and waits for you" },
  waits: { came: "waits", says: "Waits for you" },
  stopped: { came: "stopped", says: "Stopped" },
  budget: { came: "stopped", says: "Stopped: out of budget" },
  /** Its goal is open, and it may have done all of it and said so in its own words: whoever asked can tell (githost#1199). */
  leftOff: { came: "waits", says: "Stopped, and waits for you to check" },
  /** Its goal is still in hand, though its own turn is over: in red, "Left off" made somebody think it was abandoned (githost#1164). */
  teamWorks: {
    came: "going",
    says: "Stopped for now, while agents it started work",
  },
  unstarted: { came: "stopped", says: "Hasn't started yet" },
  /** Somebody chose it, so it's no news of something gone wrong: in red, "yet" made the one who pressed doubt it (githost#1156). */
  calledOff: { came: "aside", says: "Called off before it began" },
  noSign: { came: "stopped", says: "No sign of work now" },
  /**
   * At rest since before it was asked: "Resting" right under a new request reads as "it stopped working on this". Or at work
   * on something else, and it hasn't read this: "Still being worked on" stood right above "Not read yet".
   */
  unbegun: { came: "going", says: "Hasn't begun on it" },
  going: { came: "going", says: "Still being worked on" },
  /** What it waited for is given, and it hasn't read that yet. */
  answered: { came: "going", says: "You answered" },
  closed: { came: "going", says: "You closed its question" },
  done: { came: "done", says: "Done" },
} as const satisfies Readonly<Record<string, CameOf>>;

/** What came of the goal an agent has now, to `viewer`, by id or login as `stands` has it: by how the agent stands, and when it was asked; null where nobody knows how it stands. */
export function cameOf<W extends Who>(
  stands: Stands<W> | null,
  viewer: W,
  askedAt: number | null,
): CameOf | null {
  if (stands === null) return null;
  const yours =
    stands.who !== null &&
    String(stands.who).toLowerCase() === String(viewer).toLowerCase();
  const { label } = standingWords(stands, yours ? stands.who : viewer);
  switch (stands.is) {
    case "says-done":
      return CAME.check;
    case "asking":
      return yours ? CAME.asks : { came: "going", says: label };
    case "working":
      return stands.unread ? CAME.unbegun : CAME.going;
    case "starting":
      return CAME.going;
    case "goal-not-done":
    case "ended":
      return stands.teamWorks === true ? CAME.teamWorks : CAME.leftOff;
    case "didnt-start":
      return stands.cause === "called-off" ? CAME.calledOff : CAME.unstarted;
    case "not-started":
      return CAME.unstarted;
    case "stopped":
      return CAME.stopped;
    case "stuck":
      return stands.cause === "budget"
        ? CAME.budget
        : { came: "stopped", says: label };
    case "waiting":
    case "goes-on":
    case "resting":
      return yours
        ? CAME.waits
        : askedAt !== null && stands.since !== null && stands.since < askedAt
          ? CAME.unbegun
          : { came: "going", says: label };
    case "retired":
      return endedWithout("retired", false);
    case "unheard":
    case "revoked":
    case "unavailable":
      return { came: "stopped", says: label };
  }
}

/** What the reader put aside themself. */
export const ASIDE = {
  replaced: { came: "aside", says: "You gave the agent another job" },
  "taken-away": { came: "aside", says: "You took the job back" },
  retired: { came: "aside", says: "You retired the agent" },
} as const satisfies Readonly<Record<string, CameOf>>;

/**
 * What ended without being done where nobody is known to have ended it, on the page with everything the reader asked for
 * (githost#1169): old, and nothing for them to find out, so it's folded there, in plain ink, with what they put aside.
 */
export const OVER = {
  "taken-away": { came: "aside", says: "The job was taken back" },
  retired: { came: "aside", says: "The agent has retired" },
  claimed: { came: "aside", says: "The agent said it was done, and retired" },
  revoked: { came: "aside", says: "The agent's access was revoked" },
} as const satisfies Readonly<Record<string, CameOf>>;

/**
 * How a request ended whose agent was taken off it. Said to be done and never answered (`claimed`) isn't "not done": nobody
 * looked. One the reader ended themself (`byYou`) went as they wanted, so it's no news of something gone wrong.
 */
export function endedWithout(
  ended: "replaced" | "retired" | "taken-away",
  claimed: boolean,
  byYou = false,
): CameOf {
  if (byYou) return ASIDE[ended];
  const says =
    ended === "taken-away"
      ? "Not done: the job was taken back"
      : ended === "retired"
        ? claimed
          ? "The agent said it was done, and retired"
          : "Not done: the agent has retired"
        : claimed
          ? "The agent said it was done, and was given another job"
          : "Not done: the agent was given another job";
  return { came: "stopped", says };
}

/** What came of a request that's over. Said to be done after the last answer, it was never looked at. */
export const cameOfOver = (a: {
  readonly ended: "done" | "replaced" | "taken-away";
  readonly byYou: boolean;
  readonly claimedAt: number | null;
  readonly call: { readonly at: number } | null;
}): CameOf =>
  a.ended === "done"
    ? CAME.done
    : endedWithout(a.ended, unanswered(a), a.byYou);

/** It said it was done, and nobody has answered that. */
export const unanswered = (a: {
  readonly ended: "done" | "replaced" | "taken-away";
  readonly claimedAt: number | null;
  readonly call: { readonly at: number } | null;
}): boolean =>
  a.ended !== "done" &&
  a.claimedAt !== null &&
  (a.call === null || a.claimedAt > a.call.at);
