// What an agent's row says of how it stands, as lib's `standsOf` reads it (githost#981). It's the one reader of the
// row: the home works out its `needs` column with it as the row changes, and whoever shows a listed row works out how
// the agent is with it as it's shown. The agent's own account has a reader of its own; what the row doesn't have is
// `undefined` here, not known.
import { isCause } from "@githost/lib/causes";
import { saysToAll } from "@githost/lib/held-words";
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
    "state" | "since" | "resting" | "rests" | "last"
  >;
  readonly asks: Pick<Listing.Asks, "account" | "at" | "on" | "thing"> | null;
  readonly held: {
    readonly state: Listing.GoalState;
    readonly setBy: number;
    /** Since when it's been idle with nobody it answers to having written; null where they have, or it isn't idle. */
    readonly idleSince: number | null;
    readonly claim: { readonly at: number } | null;
  } | null;
  readonly stop: { readonly at: number } | null;
  readonly incident: Pick<Listing.Incident, "cause" | "since" | "until"> | null;
  /** As a listed row says it: absent on the home's own, whose reader is told everything. */
  readonly unavailable?: boolean | undefined;
  /** The reader isn't told its goal or whom it asked, so null says nothing of either. Absent on the home's own. */
  readonly spendWithheld?: boolean | undefined;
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

/** Whether its start is held on a codespace its person may no longer open: it's stuck, with nothing for them to answer. */
const isShutOut = ({
  on,
  thing,
}: Pick<Listing.Asks, "on" | "thing">): boolean =>
  Listing.isHeldOn(on) && thing === "access-ended";

function factsOf(r: RowFacts): StandingFacts<number> {
  const { run, held, incident } = r;
  const shutOut = r.asks !== null && isShutOut(r.asks) ? r.asks : null;
  const asks = shutOut === null ? r.asks : null;
  const { resting, rests } = run;
  return {
    retired: r.retiredAt === null ? null : { at: r.retiredAt },
    revoked: r.revokedAt === null ? null : { at: r.revokedAt },
    unavailable: r.unavailable === true,
    stopped: r.stop === null ? null : { at: r.stop.at },
    hold:
      incident === null
        ? shutOut !== null
          ? { cause: null, since: shutOut.at, until: null }
          : null
        : {
            cause: isCause(incident.cause) ? incident.cause : null,
            since: incident.since,
            until: incident.until,
          },
    ask:
      asks === null
        ? noneTold(r)
        : {
            who: asks.account,
            since: asks.at,
            holds: asks.on === IN_SESSION,
            // A start held for a reason that's nobody's to act on, such as no room, or a codespace being set up.
            endsByItself: Listing.isHeldOn(asks.on) && saysToAll(asks.thing),
          },
    goal:
      held === null
        ? noneTold(r)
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
        run.state === "none" && run.last === null
          ? "never"
          : SESSION[run.state],
      since: run.since,
    },
    // A rest is told once it has lasted most of a minute, so a turn just over still reads as one here. An unheard
    // session's turns aren't told at all.
    turn:
      run.state === "running"
        ? // When a turn began isn't told, only when the session came up.
          { in: resting === null, since: resting }
        : undefined,
    unheardSince: run.state === "unheard" ? (run.since ?? 0) : null,
    writtenSince: held?.state === "idle" ? held.idleSince === null : undefined,
    waits:
      resting === null || rests === undefined
        ? undefined
        : rests.on.length === 0 &&
            rests.until === null &&
            rests.started === null
          ? null
          : {
              since: rests.started?.since ?? resting,
              started: rests.started,
              on: rests.on,
              until: rests.until,
            },
  };
}

/** How a row's agent is at `now` and what it needs, as far as the row says. */
const ofRow = (r: RowFacts, now: number): Stands<number> =>
  standsOf(factsOf(r), now);

export type { RowFacts as Row, Stands };
export { factsOf, ofRow };
