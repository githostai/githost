// The agent's own account as the facts its standing is worked out from (lib's standing.ts, githost/githost#981): the
// agent's page, its sessions and whatever else reads its account say how it is from here. Its owner's home has a reader
// of its own, for the lists. What a viewer isn't told is not known here, and never "no".
import * as Ending from "@githost/auth/ending";
import { isCause } from "@githost/lib/causes";
import {
  standingWords,
  standsOf,
  type StandingFacts,
  type StandingGoal,
  type StandingHold,
  type StandingWaits,
  type Stands,
} from "@githost/lib/standing";
import type { AgentSession, Budget } from "../sessions";
import {
  calledOff,
  didntStart,
  restingSince,
  workingSince,
} from "./agent-state.ts";
import type { HeldShown } from "./agent-header";
import type { LostComputer } from "./away-computer";
import type { AgentHalt } from "./profile";
import type { RestShown } from "./rest-words";
import { standsMark } from "./stands-mark.ts";

/** What its page read of it, as far as how it stands goes. */
export interface AccountRead {
  readonly retired: { readonly at: number | null } | null;
  readonly revoked: boolean;
  readonly unavailable: boolean;
  readonly halt: Pick<AgentHalt, "at"> | null;
  /** Whoever it answered to is no longer in its organization, which stopped it. */
  readonly personLeft: boolean;
  /** Undefined where the viewer isn't told. */
  readonly goal: StandingGoal<string> | null | undefined;
  readonly resting: RestShown | null;
  /** Its sessions; null where they aren't the viewer's to read. */
  readonly sessions: {
    readonly live: AgentSession | undefined;
    readonly newest: AgentSession | undefined;
    readonly budget: Budget | null;
    /** Since when a start of its waits for something to run on (githost#1194); null for none. */
    readonly waitsToStart: number | null;
  } | null;
  readonly neverRan: boolean;
  readonly lost: LostComputer | null;
  /** Its start waits on a machine, or gave up waiting (agent-header.ts heldOf, askedOf). */
  readonly held: HeldShown | null;
  /** Since when it's being woken, or funded and on its way up; null for neither. */
  readonly wakingSince: number | null;
  /** Somebody it answers to has written to it since its goal went idle; undefined where the page doesn't know. */
  readonly writtenSince: boolean | undefined;
  /** Whether an agent below it is at work, and whether it has yet to read its goal; undefined where the page doesn't know. */
  readonly teamWorks: boolean | undefined;
  readonly unread: boolean | undefined;
  /** Whoever answers for it, by login: whose answer a question open in its session waits for. */
  readonly person: string | null;
  readonly viewer: string;
}

const causeIn = (cause: string) => (isCause(cause) ? cause : null);

/** What's in its way: its budget first, since funding it is the one thing that starts it then. */
function holdOf(a: AccountRead): StandingHold | null {
  const { sessions, held, lost } = a;
  if (sessions === null || a.wakingSince !== null) return null;
  const { live, newest, budget, waitsToStart } = sessions;
  if (live === undefined && waitsToStart !== null && budget?.exhausted !== true)
    return { cause: "no-way-to-run", since: waitsToStart, until: null };
  if (held?.didnt === true)
    return {
      cause: "never-taken",
      since: newest?.endedAt ?? null,
      until: null,
    };
  if (live === undefined) {
    if (newest === undefined || newest.state !== "ended") return null;
    const ended = Ending.endedOf(
      newest.endedWhy,
      newest.endedBy,
      null,
      newest.place,
      newest.stopCause,
    );
    return ended === null
      ? null
      : { cause: ended.cause, since: newest.endedAt, until: null };
  }
  if (budget?.exhausted === true && live.state !== "stopping")
    return {
      cause: "budget",
      since: budget.exhaustedAt ?? live.since,
      until: null,
    };
  // A turn that has begun since is past what refused the one before.
  if (live.state === "running")
    return live.refused === null || workingSince(live) !== null
      ? null
      : {
          cause: causeIn(live.refused.cause),
          since: live.refused.at,
          until: live.refused.until,
        };
  // Its person lost their access to the codespace it's in: only whoever owns that can give it back.
  if (held?.waitsOn === "access")
    return { cause: null, since: live.since, until: null };
  if (live.queued) return { cause: "no-place", since: live.since, until: null };
  if (live.state !== "asleep") return null;
  if (lost !== null)
    return {
      cause: "machine-lost",
      since: lost.since,
      until: lost.movesAt,
      passes: true,
    };
  if (live.asleepWhy !== null)
    return {
      cause: causeIn(live.asleepWhy.cause),
      since: live.since,
      until: live.asleepWhy.until,
    };
  // Woken for what waits, and asleep again without having read it: githost tries again.
  return live.wokeUnread === null
    ? null
    : { cause: "unanswered", since: live.since, until: live.wokeUnread };
}

/** Whose answer, sign-in or machine it waits for. */
function askOf(a: AccountRead): StandingFacts<string>["ask"] {
  const { sessions, held, resting, viewer, person } = a;
  if (sessions === null) return undefined;
  const { live } = sessions;
  // With no session its rest is only what it asked in a message that nobody has answered (githost#1017).
  if (live === undefined)
    return resting?.kind === "waiting" && resting.asking !== null
      ? {
          who: resting.asking,
          since: resting.asked?.since ?? resting.since,
          holds: false,
          endsByItself: false,
        }
      : null;
  if (
    live.asking !== null &&
    (live.state === "running" || live.state === "asleep")
  )
    return {
      who: live.asking.for === null ? person : viewer,
      since: live.asking.since,
      holds: true,
      endsByItself: false,
    };
  if (held !== null && !held.didnt && held.waitsOn !== "access")
    return {
      who: held.who,
      since: live.since,
      holds: true,
      endsByItself: held.waitsOn === "itself",
    };
  if (resting?.kind !== "waiting" || resting.asking === null) return null;
  const since = resting.asked?.since ?? resting.since;
  // Whoever it asked in an earlier turn may have answered in the agent's own window, which githost doesn't hear of.
  const turn = workingSince(live);
  return turn !== null && since < turn
    ? null
    : { who: resting.asking, since, holds: false, endsByItself: false };
}

/** What it waits for, as its last turn's end said. Its page has the words for the rest of it (rest-words.ts). */
function waitsOf(a: AccountRead): StandingWaits<string> | null | undefined {
  const { sessions, resting } = a;
  if (sessions === null) return undefined;
  const usage = sessions.live?.usage ?? null;
  // What it left running stops counting after two hours: it then rests on nothing (githost#1155).
  const counts = resting === null || resting.kind === "waiting";
  const own = counts && usage?.waits === "started" ? usage : null;
  // A word to another agent that asked nothing is no wait: its page says that it wrote (githost#1161).
  const clauses =
    resting?.kind === "waiting"
      ? resting.clauses.filter((c) => c.told === null)
      : [];
  const on = clauses.flatMap(({ kind }) =>
    kind === "background" || kind === "wake" ? [] : [kind],
  );
  const whose = new Set(clauses.flatMap((c) => c.from?.text ?? []));
  if (own === null && clauses.length === 0) return null;
  return {
    since: own?.started?.since ?? null,
    started:
      own === null
        ? null
        : own.started !== null
          ? { count: own.started.count, kind: own.started.kind ?? null }
          : // It said only that it waits for something of its own: a time it set, where it said one.
            own.wakeAt === null
            ? { count: 1, kind: null }
            : null,
    on,
    until: own?.wakeAt ?? null,
    who: whose.size === 1 ? ([...whose][0] ?? null) : null,
  };
}

function sessionOf(a: AccountRead): StandingFacts["session"] {
  const { sessions, neverRan, wakingSince } = a;
  const live = sessions?.live;
  if (wakingSince !== null) return { state: "starting", since: wakingSince };
  if (live === undefined) {
    const newest = sessions?.newest;
    if (newest !== undefined && calledOff(newest))
      return { state: "unbegun", since: newest.endedAt, calledOff: true };
    if (neverRan) return { state: "never", since: null };
    return {
      state: newest !== undefined && didntStart(newest) ? "unbegun" : "none",
      since: newest?.endedAt ?? null,
    };
  }
  const { state, since } = live;
  return {
    state: state === "ended" ? "none" : state,
    since,
  };
}

/**
 * Its goal, idle since its last turn's end where it has had one since the goal went idle: it answered a message and its
 * goal isn't done yet. Its owner's lists count from there too (the tenant's stoppedAgain).
 */
function goalOf({ goal, sessions }: AccountRead): AccountRead["goal"] {
  const usage = sessions?.live?.usage;
  const ended = usage?.activity === "idle" ? usage.activitySince : null;
  return goal?.state === "idle" &&
    goal.since !== null &&
    ended !== null &&
    ended > goal.since
    ? { ...goal, since: ended }
    : goal;
}

/** An agent's own account, as the facts its standing rests on. */
export function accountFacts(a: AccountRead): StandingFacts<string> {
  const live = a.sessions?.live;
  const inTurn = live === undefined ? null : workingSince(live);
  const rested = live === undefined ? null : restingSince(live);
  return {
    retired: a.retired,
    revoked: a.revoked ? { at: null } : null,
    unavailable: a.unavailable,
    stopped:
      a.halt !== null ? { at: a.halt.at } : a.personLeft ? { at: null } : null,
    hold: holdOf(a),
    ask: askOf(a),
    goal: goalOf(a),
    session: sessionOf(a),
    turn:
      inTurn !== null
        ? { in: true, since: inTurn }
        : rested !== null
          ? { in: false, since: rested }
          : undefined,
    unheardSince:
      a.sessions === null ? undefined : (live?.unheardSince ?? null),
    writtenSince: a.writtenSince,
    waits: waitsOf(a),
    teamWorks: a.teamWorks,
    unread: a.unread,
  };
}

/** How it stands, from its own account: for a reader who may read its sessions, or is told what became of it. */
export const standsHere = (a: AccountRead, now: number): Stands<string> =>
  standsOf(accountFacts(a), now);

/** How it stands as a StateLabel: amber where it needs somebody, and quiet where it goes on by itself. */
export function standsLabel<W extends number | string>(
  s: Stands<W>,
  reader: W | null,
  /** Whoever it waits for, where the reader knows them by id. */
  name: string | null = typeof s.who === "string" ? s.who : null,
): { readonly state: string; readonly label: string } {
  const { label } = standingWords(s, reader, name);
  const state = standsMark(s, reader !== null && s.who === reader);
  return { state, label };
}
