// What an agent's row says of how it stands, as lib's `standsOf` reads it (githost#981). It's the one reader of the
// row: the home works out its `needs` column with it as the row changes, and whoever shows a listed row works out how
// the agent is with it as it's shown. The agent's own account has a reader of its own; what the row doesn't have is
// `undefined` here, not known.
import { isCause } from "@githost/lib/causes";
import { asksNobody, saysToAll } from "@githost/lib/held-words";
import { waitsForPlace } from "@githost/lib/machine-state";
import {
  standsOf,
  type StandingFacts,
  type Stands,
} from "@githost/lib/standing";

import * as Listing from "./listing.ts";

/** What of a row says how its agent stands. */
interface RowFacts {
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly run: Pick<
    Listing.Run,
    "state" | "since" | "resting" | "rests" | "last" | "unbegun"
  > & {
    readonly session?: string | null | undefined;
    readonly cause?: Listing.Run["cause"] | undefined;
  };
  readonly asks: Pick<Listing.Asks, "account" | "at" | "on" | "thing"> | null;
  readonly held: {
    readonly state: Listing.GoalState;
    readonly setBy: number;
    /** Since when it's been idle with nobody it answers to having written; null where they have, or it isn't idle. */
    readonly idleSince: number | null;
    readonly claim: { readonly at: number } | null;
    /** The session that was at something else as it was set, until it has read it. */
    readonly unreadIn?: string | undefined;
  } | null;
  readonly stop: { readonly at: number } | null;
  /** What it last said: one that has said something has begun, whether or not the row knows a session of its. */
  readonly status?: object | null | undefined;
  readonly incident: Pick<Listing.Incident, "cause" | "since" | "until"> | null;
  /** The computer it sleeps on is offline. */
  readonly offline: { readonly since: number } | null;
  /** What githost tries again by itself. Absent where the row doesn't say. */
  readonly trying?: Listing.Trying | undefined;
  /**
   * Its machine, for whether its start waits for a place among those running. Absent as the home works out what the
   * agent needs: that wait is over as another finishes, and tells nobody anything.
   */
  readonly machine?:
    | Pick<Listing.Machine, "state" | "since">
    | null
    | undefined;
  /** The person it worked for has left its organization, which stops it. Absent on the home's own. */
  readonly creatorLeft?: boolean | undefined;
  /** Whether an agent below it is at work; absent where that wasn't looked up, as on the home's own (listing-sql.ts teamOf). */
  readonly teamWorks?: boolean | null | undefined;
  /** As a listed row says it: absent on the home's own, whose reader is told everything. */
  readonly unavailable?: boolean | undefined;
  /** The reader isn't told its goal or whom it asked, so null says nothing of either. Absent on the home's own. */
  readonly spendWithheld?: boolean | undefined;
  /** The reader isn't told its goal: so too one whose token doesn't read such words. Absent for whoever is told. */
  readonly heldWithheld?: true | undefined;
}

/** Asked in its session, as a question open there: its turn goes on, and does nothing until that's answered. */
const IN_SESSION = "session";

const SESSION: Readonly<
  Record<
    Listing.RunState,
    "starting" | "running" | "asleep" | "stopping" | "none"
  >
> = {
  starting: "starting",
  running: "running",
  // Up, and nothing takes what it's sent.
  unheard: "running",
  asleep: "asleep",
  stopping: "stopping",
  ended: "none",
  none: "none",
};

/** There's none, to a reader who'd be told of one; to any other, it isn't known. */
const noneTold = (r: RowFacts): null | undefined =>
  r.spendWithheld === true ? undefined : null;

/** Its start is held by what its person can't give, nor time: their access to its repository has ended. */
const barred = (asks: NonNullable<RowFacts["asks"]>): boolean =>
  Listing.isHeldOn(asks.on) && asksNobody(asks.thing) && !saysToAll(asks.thing);

function holdOf({
  incident,
  offline,
  trying,
  asks,
  run,
  machine,
}: RowFacts): StandingFacts["hold"] {
  if (incident !== null)
    return {
      cause: isCause(incident.cause) ? incident.cause : null,
      since: incident.since,
      until: incident.until,
    };
  if (asks !== null && barred(asks))
    return { cause: null, since: asks.at, until: null };
  if (offline !== null)
    return {
      cause: "machine-lost",
      since: offline.since,
      until: null,
      passes: true,
    };
  if (trying !== undefined) return trying;
  return machine != null && waitsForPlace(run.state, machine.state)
    ? { cause: "no-place", since: machine.since, until: null }
    : null;
}

function factsOf(r: RowFacts): StandingFacts<number> {
  const { run, asks, held } = r;
  const { resting, rests } = run;
  // Asleep, it still waits for what it said as its last turn ended.
  const rested = run.state === "asleep" ? run.since : resting;
  return {
    retired: r.retiredAt === null ? null : { at: r.retiredAt },
    revoked: r.revokedAt === null ? null : { at: r.revokedAt },
    unavailable: r.unavailable === true,
    stopped:
      r.stop !== null
        ? { at: r.stop.at }
        : r.creatorLeft === true
          ? { at: null }
          : null,
    hold: holdOf(r),
    ask:
      asks === null || barred(asks)
        ? noneTold(r)
        : {
            who: asks.account,
            since: asks.at,
            holds: asks.on === IN_SESSION,
            // Room, which comes as another agent finishes, or a codespace's setup, which ends by itself.
            endsByItself: Listing.isHeldOn(asks.on) && saysToAll(asks.thing),
          },
    goal:
      held === null
        ? r.heldWithheld === true
          ? undefined
          : noneTold(r)
        : {
            state: held.state,
            setBy: held.setBy,
            since:
              held.state === "says_done"
                ? (held.claim?.at ?? null)
                : held.idleSince,
          },
    session: {
      state:
        run.state === "none" && run.last === null && r.status == null
          ? "never"
          : run.state === "none" && run.unbegun === true
            ? "unbegun"
            : SESSION[run.state],
      since: run.since,
      calledOff: run.cause === "stopped" || run.cause === "called-off",
    },
    // A rest is told once it has lasted most of a minute, so a turn just over still reads as one here. An unheard
    // session's turns aren't told at all.
    turn:
      run.state === "running"
        ? { in: resting === null, since: resting }
        : undefined,
    unheardSince: run.state === "unheard" ? (run.since ?? 0) : null,
    writtenSince: held?.state === "idle" ? held.idleSince === null : undefined,
    waits:
      rested === null || rests === undefined
        ? undefined
        : rests.on.length === 0 &&
            rests.until === null &&
            rests.started === null
          ? null
          : {
              since: rests.started?.since ?? rested,
              started: rests.started,
              on: rests.on,
              until: rests.until,
              who: rests.who,
            },
    teamWorks: r.teamWorks ?? undefined,
    // Another session since makes it old news.
    unread:
      held === null
        ? undefined
        : held.unreadIn !== undefined && held.unreadIn === run.session,
  };
}

/** How a row's agent is at `now` and what it needs, as far as the row says. */
const ofRow = (r: RowFacts, now: number): Stands<number> =>
  standsOf(factsOf(r), now);

/** Where an agent wrote to somebody: in a message, or in a comment that names them. */
type WroteIn = "message" | "comment";

/**
 * Where it wrote to `who` and ended its turn, with its goal open and nothing else to go on by; null where it didn't. It
 * never said that it can't go on without an answer, so nobody knows that it waits for them. But only they can tell, and
 * nothing else of it says so once they've read what it wrote (githost#1041). One that asked them for a review as well does
 * wait for them, and stands with what does: said here too, it'd be there twice (githost#1129).
 */
function wroteTo(r: RowFacts, who: number | null, now: number): WroteIn | null {
  if (who === null || (r.held?.state !== "working" && r.held?.state !== "idle"))
    return null;
  const stands = ofRow(r, now);
  if (stands.is !== "waiting" || stands.who !== who || stands.until !== null)
    return null;
  const on = stands.waits?.on ?? [];
  if (on.includes("review")) return null;
  return on.includes("message")
    ? "message"
    : on.includes("mention")
      ? "comment"
      : null;
}

/**
 * Whether one that wrote to somebody (wroteTo) goes on only once they write to it. One that also watches a build, or left a
 * command running, may wake by itself, so it can't be said of it (githost#1129).
 */
function restsOnThem(r: RowFacts, now: number): boolean {
  const { waits } = ofRow(r, now);
  return (
    waits !== null &&
    waits.started === null &&
    waits.on.every((on) => on === "message" || on === "mention")
  );
}

/** What one that opened a pull request may wait on and still have left it to its person: that, or a word of theirs. */
const LEAVES_IT: readonly string[] = ["watch", "message", "mention"];

/**
 * It has done what it could for now, and nothing but its person gets it going: its turn is over and it waits for no
 * check, review, time, agent or command of its own. What it opened and asked nobody to look at is then theirs to judge,
 * and nothing else says so (githost#1113). One that something holds, or that somebody stopped, isn't one: that comes first.
 */
function leavesTo(
  r: RowFacts,
  who: number,
  now: number,
  /** Waiting for a review leaves it too: no reviewer mends a conflict (githost#1197). */
  reviewed = false,
): boolean {
  const s = ofRow(r, now);
  switch (s.is) {
    case "goal-not-done":
    case "resting":
    case "ended":
    case "says-done":
      return true;
    case "asking":
      return s.who === who;
    case "waiting":
      return (
        s.waits !== null &&
        s.until === null &&
        s.waits.started === null &&
        (s.who === null || s.who === who) &&
        s.waits.on.every(
          (on) => LEAVES_IT.includes(on) || (reviewed && on === "review"),
        )
      );
    default:
      return false;
  }
}

export type { RowFacts as Row, Stands, WroteIn };
/**
 * It's at work, or goes on by itself: in a turn, starting, or waiting for a time or for a command or agent of its own. One that
 * waits for somebody's word isn't: two agents that each wait for the other move nothing (githost#1197).
 */
function atWork(r: RowFacts, now: number): boolean {
  const s = ofRow(r, now);
  switch (s.is) {
    case "starting":
    case "working":
    case "goes-on":
      return true;
    case "waiting":
      return s.until !== null || (s.waits !== null && s.waits.started !== null);
    default:
      return false;
  }
}

export { atWork, factsOf, leavesTo, ofRow, restsOnThem, wroteTo };
