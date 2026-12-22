// The needs aspect (githost#157): which of a person's agents can't go on without somebody, or wait for that
// person, however many organizations they're in. The Tenant that lists an agent keeps what it needs on its row
// (`needOf`), works out whose move it is when it tells a person (needs-ops.ts), and that person's own Tenant
// keeps the last word of each. So "none of your agents is stuck" rests on how things stand, never on a
// notice somebody can clear.
import { causeRow, isCause } from "@githost/lib/causes";

/**
 * What an agent needs:
 * - `stuck`: it can't go on until somebody acts.
 * - `asks`: it asked somebody, or says its goal is done, and waits for their word.
 * - `waits`: it goes on by itself, at `until` where that's known. Past `until` it's as good as stuck.
 * - `unheard`: its machine hasn't been heard from, so nobody knows whether it's at work.
 */
const NEEDS = ["stuck", "asks", "waits", "unheard"] as const;
type Need = (typeof NEEDS)[number];

const isNeed = (v: unknown): v is Need => NEEDS.some((n) => n === v);

/** What of a listing row says what its agent needs. */
interface NeedFacts {
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly incidentCause: string | null;
  readonly incidentUntil: number | null;
  readonly runState: string;
  readonly runAsks: number | null;
  /** The reason a start is held on somebody's machine, or what it asked on. */
  readonly runAsksOn: string | null;
  readonly runAsksThing: string | null;
  readonly goalState: string | null;
  readonly goalSetBy: number | null;
}

/** What it needs, and whom it asked, for `asks` alone. */
interface Needed {
  readonly need: Need | null;
  readonly who: number | null;
}

const NOTHING: Needed = { need: null, who: null };
const only = (need: Need): Needed => ({ need, who: null });

/** What an agent asks its goal's setter for, as `on` says it: whether the goal is met. */
const GOAL = "goal";

/** A start held on a machine that has no room (listing.ts ROOM): it starts when another finishes. */
const heldForRoom = (f: NeedFacts): boolean =>
  (f.runAsksOn === "codespace" || f.runAsksOn === "computer") &&
  f.runAsksThing === "full";

/**
 * What an agent needs, from its row: the one place that says so. Nothing, while somebody's own stop or
 * revocation stands on it, since they chose that.
 */
function needOf(f: NeedFacts): Needed {
  if (f.stoppedAt !== null || f.revokedAt !== null) return NOTHING;
  if (f.incidentCause !== null) {
    if (!isCause(f.incidentCause)) return only("stuck");
    if (causeRow(f.incidentCause).move !== "nobody") return only("stuck");
    // A usage limit that doesn't say when it lifts goes on by itself as far as anybody knows: not at all.
    return only(
      f.incidentCause === "limit" && f.incidentUntil === null
        ? "stuck"
        : "waits",
    );
  }
  if (f.runAsks !== null)
    return heldForRoom(f) ? only("waits") : { need: "asks", who: f.runAsks };
  if (f.goalState === "says_done" && f.goalSetBy !== null)
    return { need: "asks", who: f.goalSetBy };
  return f.runState === "unheard" ? only("unheard") : NOTHING;
}

/** Whether an agent can put right what one it made needs: it's there, nobody stopped it, and it can go on itself. */
const canAct = (f: {
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly needs: string | null;
}): boolean =>
  f.stoppedAt === null &&
  f.revokedAt === null &&
  (f.needs === null || f.needs === "asks");

/** One agent a person is told of: ids and reasons, never names or words, which are read as it's shown. */
interface NeedsAgent {
  readonly agentId: number;
  readonly need: Need;
  /** Why: a cause (lib's causes.ts), or for `asks` what it asked on ("goal" for whether its goal is met); null: not known. */
  readonly why: string | null;
  readonly since: number;
  /** When it goes on by itself, where that's known. */
  readonly until: number | null;
  /** The agent whose move it would be, if it could act: said once for all of those it made. */
  readonly lead: number | null;
}

/** How things stand for one person at one Tenant: whole each time, so the last one told is the truth. */
interface NeedsStanding {
  /** At most MAX_NAMED: those stuck first, then those that ask, and the longest first in each. */
  readonly agents: readonly NeedsAgent[];
  /** All of them, by what they need. */
  readonly counts: Readonly<Record<Need, number>>;
  /**
   * The first time one of those that wait should have gone on by itself, named or not, so that one still waiting
   * past it is never missed. Null where none says.
   */
  readonly waitsUntil: number | null;
  /** There are more than were counted (MAX_COUNTED). */
  readonly more: boolean;
}

/** GET /needs's answer: the last word of each Tenant that lists agents of the reader's. */
interface NeedsAnswer {
  readonly standings: readonly (NeedsStanding & {
    readonly sourceId: number;
  })[];
}

/** The most agents one telling names. */
const MAX_NAMED = 20;
/** The most agents one telling reads of each kind (theirs, and those that asked them). */
const MAX_COUNTED = 200;

const NO_COUNTS: Readonly<Record<Need, number>> = {
  stuck: 0,
  asks: 0,
  waits: 0,
  unheard: 0,
};

const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);

function agentOf(v: unknown): NeedsAgent | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string): unknown => Reflect.get(v, k);
  const agentId = f("agentId");
  const need = f("need");
  const why = f("why");
  const since = f("since");
  const until = f("until");
  const lead = f("lead");
  return isInt(agentId) &&
    isNeed(need) &&
    (why === null || typeof why === "string") &&
    isInt(since) &&
    isIntOrNull(until) &&
    isIntOrNull(lead)
    ? { agentId, need, why, since, until, lead }
    : null;
}

/** A standing as an outbox item or a row carries it; null when it doesn't read as one. */
function standingOf(v: unknown): NeedsStanding | null {
  if (typeof v !== "object" || v === null) return null;
  const list: unknown = Reflect.get(v, "agents");
  const counted: unknown = Reflect.get(v, "counts");
  const waitsUntil: unknown = Reflect.get(v, "waitsUntil");
  const more: unknown = Reflect.get(v, "more");
  if (
    !Array.isArray(list) ||
    list.length > MAX_NAMED ||
    typeof counted !== "object" ||
    counted === null ||
    !isIntOrNull(waitsUntil) ||
    typeof more !== "boolean"
  )
    return null;
  const agents: NeedsAgent[] = [];
  for (const one of list) {
    const agent = agentOf(one);
    if (agent === null) return null;
    agents.push(agent);
  }
  const counts = { ...NO_COUNTS };
  for (const need of NEEDS) {
    const n: unknown = Reflect.get(counted, need);
    if (!isInt(n) || n < 0) return null;
    counts[need] = n;
  }
  return { agents, counts, waitsUntil, more };
}

/** Whether there's nothing to tell. */
const isNone = (s: NeedsStanding): boolean =>
  NEEDS.every((n) => s.counts[n] === 0);

export type {
  Need,
  NeedFacts as Facts,
  Needed,
  NeedsAgent as Agent,
  NeedsStanding as Standing,
  NeedsAnswer as Answer,
};
export {
  GOAL,
  MAX_COUNTED,
  MAX_NAMED,
  NEEDS,
  NO_COUNTS,
  canAct,
  isNeed,
  isNone,
  needOf,
  standingOf,
};
