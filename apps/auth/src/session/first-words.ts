// What a new session is told as it starts, from what whoever starts it says, the agent's goal, and the session it goes on
// from or replaces. Nothing here reads, writes or waits, so what each case hears is tested by itself
// (test/first-words.test.ts, githost#857). session-ops.ts reads what's asked for here, and records and sends the answer.

import { withBrief, withEarlierStart } from "@githost/lib/start-words";
import * as Goal from "../goal/goal.ts";
import * as Session from "./session.ts";

/** A session whose words may be told again: the last one, or a start that was to go on from it. */
type Spoken = Pick<
  Session.Val,
  "message" | "endedBy" | "goalVersion" | "goalSetBy" | "startedAt" | "doing"
>;

interface StartSaid {
  /** Who starts it. */
  readonly by: number;
  /** What they say, and the goal they give it, if any. */
  readonly message: string | null;
  readonly given: Session.Goal | null;
  /** The goal it starts on: the one given, or the one it had. */
  readonly goal: Session.Goal | null;
  /** The agent's own goal, as it stands. */
  readonly agentGoal: Goal.Val | undefined;
  /** The agent's goal was set before the person it answers to now took it over (githost#831). */
  readonly goalBeforeItsPerson: (setAt: number) => boolean;
  /** Its last session, whose role and goal it goes on with. */
  readonly last: Spoken | undefined;
  /** Its conversation goes on too. Without, a new one begins, which knows nothing of the last. */
  readonly goesOn: boolean;
  /** Somebody else answers for the agent now, and it's told nothing the last session was (githost#835). */
  readonly takenOver: boolean;
  /** The newest start that was to go on from the last session and never ran. Asked only where its words may be told. */
  readonly neverRan: () => Spoken | undefined;
}

/** What's told on a line of its own, after the start's words, as the words of whoever wrote it. */
interface OwnLine {
  readonly message: string;
  readonly by: number;
}

interface FirstWords {
  /** What it's started with; null: nothing. */
  readonly message: string | null;
  /** What an earlier session was told, that this one hears again. */
  readonly earlier: string | null;
  /** Whose words it's recorded with: who may read them goes by that, whoever starts it now (readsBrief). */
  readonly saidBy: number;
  /** A Not yet it hasn't heard, or its goal's brief where that's somebody else's and nothing is said beside it. */
  readonly line: OwnLine | undefined;
}

/**
 * Whether a turn of its began or ended after `at`, so what was said then should have reached its
 * conversation: the plugin says a goal between turns. One stopped just as that turn ended may not have
 * heard. Not known, no: said twice is better than never.
 */
const heardSince = (session: Pick<Spoken, "doing">, at: number): boolean =>
  session.doing !== null && session.doing.activitySince > at;

/**
 * The session whose words are told again. Given something new to do, the agent is no longer on them. A start that was to
 * go on from the last session and never ran leaves its words for this one. One that goes on with that conversation takes
 * only those, and not where somebody stopped that start, words and all: the conversation has heard its own.
 */
function toldAgain(start: StartSaid): Spoken | undefined {
  const { last, goesOn } = start;
  if (
    start.given !== null ||
    start.message !== null ||
    last === undefined ||
    start.takenOver
  )
    return undefined;
  return [start.neverRan(), goesOn ? undefined : last].find(
    (s) => typeof s?.message === "string" && (!goesOn || s.endedBy === null),
  );
}

function firstWords(start: StartSaid): FirstWords {
  const { by, goal, agentGoal, last, goesOn } = start;
  const heard = (at: number): boolean =>
    goesOn && last !== undefined && heardSince(last, at);
  /** The agent's own goal, where that's what it starts on. */
  const itsGoal =
    agentGoal !== undefined &&
    goal !== null &&
    Session.goalKey(Goal.toSession(agentGoal)) === Session.goalKey(goal)
      ? agentGoal
      : undefined;
  const beforeItsPerson =
    itsGoal !== undefined && start.goalBeforeItsPerson(itsGoal.setAt);
  // A Not yet that conversation may not have heard, or that this one, beginning anew, can't know of.
  const standing =
    itsGoal === undefined ? undefined : Goal.standingNotYet(itsGoal);
  const notYet =
    standing !== undefined && !heard(standing.at) ? standing : undefined;

  const again = toldAgain(start);
  // Words a goal or an answer brought are only as good as that goal: what it says now is told in their place.
  const earlier =
    again === undefined
      ? undefined
      : agentGoal === undefined ||
          (again.goalVersion === 0 && agentGoal.setAt <= again.startedAt)
        ? { words: again.message, by: again.goalSetBy }
        : // Going on, it's told the goal's brief below, if it hasn't heard it.
          notYet !== undefined || goesOn || !Goal.isHeld(agentGoal.state)
          ? undefined
          : { words: Goal.briefOf(agentGoal.body), by: agentGoal.setBy };
  const earlierWords = earlier?.words ?? null;
  const saidBy = earlierWords === null ? by : (earlier?.by ?? by);

  if (notYet !== undefined && itsGoal !== undefined)
    return {
      message: withEarlier(start, earlierWords, saidBy),
      earlier: earlierWords,
      saidBy,
      line: {
        message: Goal.notYetWords(
          notYet.reason,
          !goesOn && !beforeItsPerson ? Goal.briefOf(itsGoal.body) : null,
          itsGoal.setBy !== notYet.by,
        ),
        by: notYet.by,
      },
    };

  // Set before this start, its goal says only a sentence by itself: its brief goes too, to a conversation that
  // hasn't been told it, unless it's from before somebody else took the agent over (githost#831).
  const brief =
    itsGoal === undefined ||
    beforeItsPerson ||
    earlierWords !== null ||
    heard(itsGoal.setAt)
      ? null
      : Goal.briefOf(itsGoal.body);
  if (itsGoal === undefined || brief === null || brief === start.message)
    return {
      message: withEarlier(start, earlierWords, saidBy),
      earlier: earlierWords,
      saidBy,
      line: undefined,
    };
  // With words of whoever starts it, before them, saying where it's somebody else's. Alone, it's told as the words of
  // whoever wrote it: this start's, or its goal's, once this start is recorded.
  const theirs = itsGoal.setBy !== by;
  const saysMore = start.message !== null && start.message.trim() !== "";
  return theirs && !saysMore
    ? {
        message: start.message,
        earlier: null,
        saidBy,
        line: { message: brief, by: itsGoal.setBy },
      }
    : {
        message: withBrief(start.message, brief, theirs),
        earlier: null,
        saidBy,
        line: undefined,
      };
}

/** Going on, what a start that never ran was given to say is said with this one, as somebody else's where it is. */
const withEarlier = (
  start: StartSaid,
  earlier: string | null,
  saidBy: number,
): string | null =>
  !start.goesOn || earlier === null
    ? start.message
    : saidBy === start.by
      ? earlier
      : withEarlierStart(earlier);

export type { FirstWords, StartSaid };
export { firstWords };
