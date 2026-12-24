// The needs aspect (githost#157): which of a person's agents can't go on without somebody, or wait for that
// person, however many organizations they're in. The Tenant that lists an agent keeps what it needs on its row
// (`needOf`), works out whose move it is when it tells a person (needs-ops.ts), and that person's own Tenant
// keeps the last word of each. So "none of your agents is stuck" rests on how things stand, never on a
// notice somebody can clear.
import { CAUSES, causeRow, isCause } from "@githost/lib/causes";

/**
 * What an agent needs:
 * - `stuck`: it can't go on until somebody acts.
 * - `asks`: it asked somebody, or says its goal is done, and waits for their word.
 * - `idle`: it stopped with its goal not met and nothing it waits on, and nobody has written to it since. Not while
 *   it's at work again, as when a timer or another agent woke it: its goal stays idle until it's worked a while.
 * - `waits`: it goes on by itself, at `until` where that's known. Past `until` it's as good as stuck.
 * - `unheard`: it's running, but nothing takes what's sent to it (auth's session.ts unheardAt). It may still be at work.
 */
const NEEDS = ["stuck", "asks", "idle", "waits", "unheard"] as const;
type Need = (typeof NEEDS)[number];

const isNeed = (v: unknown): v is Need => NEEDS.some((n) => n === v);

/** What of a listing row says what its agent needs. */
interface NeedFacts {
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly incidentCause: string | null;
  readonly incidentUntil: number | null;
  readonly runState: string;
  /** Since when it's between turns, while its session is up. */
  readonly runResting: number | null;
  readonly runAsks: number | null;
  /** The reason a start is held on somebody's machine, or what it asked on. */
  readonly runAsksOn: string | null;
  readonly runAsksThing: string | null;
  readonly goalState: string | null;
  readonly goalSetBy: number | null;
  /** Since when its goal has been idle, nobody it answers to having written to it. */
  readonly goalIdleSince: number | null;
}

/** What it needs, and whose word it is: whom it asked for `asks`, whoever set its goal for `idle`. */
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

/** Whether an agent is in a turn: one between turns, asleep or never started isn't. */
const inTurn = (f: {
  readonly runState: string;
  readonly runResting: number | null;
}): boolean => f.runState === "running" && f.runResting === null;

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
  // Not getting messages comes first: a word to it wouldn't arrive.
  if (f.runState === "unheard") return only("unheard");
  if (f.runState === "starting" || inTurn(f)) return NOTHING;
  return f.goalIdleSince !== null && f.goalSetBy !== null
    ? { need: "idle", who: f.goalSetBy }
    : NOTHING;
}

/** Whether an agent can put right what one it made needs: it's there, nobody stopped it, and it can go on itself, as one that's idle does when it's written to. */
const canAct = (f: {
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly needs: string | null;
}): boolean =>
  f.stoppedAt === null &&
  f.revokedAt === null &&
  (f.needs === null || f.needs === "asks" || f.needs === "idle");

/** One agent a person is told of: ids and reasons, never names or words, which are read as it's shown. */
interface NeedsAgent {
  readonly agentId: number;
  readonly need: Need;
  /** Why: a cause (lib's causes.ts), or for `asks` what it asked on ("goal" for whether its goal is met); null: not known. */
  readonly why: string | null;
  readonly since: number;
  /**
   * When it goes on by itself, where that's known. For `unheard`, until when it may come back by itself; null in a word
   * told before this was said. Past it, whoever reads this says so: nothing is told again as time passes.
   */
  readonly until: number | null;
  /** The agent whose move it would be, if it could act: said once for all of those it made. */
  readonly lead: number | null;
  /** For one that asked: whether it's in a turn, going on meanwhile. Null for any other need, and in a word told before this was said. */
  readonly working: boolean | null;
  /** The agent that started it; null where a person did. */
  readonly startedBy: number | null;
  /** For one that asked in a comment: the issue or pull request, as `issue/12` in a repository by id, which may not be the person's to read. */
  readonly on: { readonly repoId: number; readonly thing: string } | null;
  /**
   * For one that asked in a message, or says its goal is done: the message that says so, by its id in the person's own
   * Inbox, which has its words. Null for any other, where it isn't here yet, and in a word told before this was said.
   */
  readonly message: string | null;
  /** For one that asked: how many more of its questions the person hasn't answered. Absent in a word told before this was said. */
  readonly others?: number | undefined;
}

/**
 * All the agents a person is told of that need the same for the same cause, named or not, so that a hundred out
 * of budget are said as that. Those that wait for a lead that can't act are apart, by lead. Never more than MAX_GROUPS.
 */
interface NeedsGroup {
  readonly need: Need;
  /** Null for one that asks or isn't heard from, or where the cause isn't one of lib's. */
  readonly cause: string | null;
  readonly count: number;
  /** Since the first of them. */
  readonly since: number;
  /**
   * When the first and the last of those that wait go on by themselves, or of those unheard are late; null where none says. For one cause either
   * all of them say or none does (`limit` always, `no-place` never), so past `lastUntil` every one is late.
   */
  readonly firstUntil: number | null;
  readonly lastUntil: number | null;
  /** Who could put it right, where that's the same for all of them and is the person told or the agent that made them. */
  readonly about: number | null;
  /** The agent whose move it would be, if it could act, where that's the same for all of them. */
  readonly lead: number | null;
  /**
   * The computer that has to be put right, where it's one for all of them, and whose it is: the person's own, or the
   * organization's whose agents these are. Null for anybody else's, and in a word told before this was said.
   */
  readonly runner: { readonly id: string; readonly of: number } | null;
}

/** How things stand for one person at one Tenant: whole each time, so the last one told is the truth. */
interface NeedsStanding {
  /** At most MAX_NAMED of each need, so that many stuck leave none of the others unnamed: those stuck first, then those that ask, and the longest first in each. */
  readonly agents: readonly NeedsAgent[];
  /** All of them, each in one group; the most agents first. */
  readonly groups: readonly NeedsGroup[];
  /** There are more than were counted (MAX_COUNTED). */
  readonly more: boolean;
}

/** GET /needs's answer: the last word of each Tenant that lists agents of the reader's. */
interface NeedsAnswer {
  readonly standings: readonly (NeedsStanding & {
    readonly sourceId: number;
  })[];
}

/** The most agents one telling names of each need. */
const MAX_NAMED = 20;
/** The most agents one telling reads of each kind (theirs, and those that asked them). */
const MAX_COUNTED = 200;

/** The most groups one telling has: as many as each need with each cause, or none (groupsOf). */
const MAX_GROUPS = NEEDS.length * (CAUSES.length + 1);

/** What two of a group share: null once they differ. */
const shared = (a: number | null, b: number | null): number | null =>
  a === b ? a : null;
const least = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? (a ?? b) : Math.min(a, b);
const greatest = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? (a ?? b) : Math.max(a, b);

/** The lead a group's agents wait for: only what's stuck, asks or is idle is a lead's to act on. */
const waitsFor = (g: NeedsGroup): number | null =>
  g.need === "stuck" || g.need === "asks" || g.need === "idle" ? g.lead : null;

/**
 * Groups with the same need and cause made one; the most agents first, then the longest. Those that wait for a lead
 * that can't act are a group for each lead, apart from the person's own: made one, they'd hide that the rest are the
 * person's to put right. With more leads than MAX_GROUPS has room for, they're made one all the same.
 */
function groupsOf(groups: readonly NeedsGroup[]): readonly NeedsGroup[] {
  const kind = (g: NeedsGroup): string => `${g.need}/${g.cause ?? ""}`;
  const apart = madeOne(
    groups,
    (g) => `${kind(g)}/${String(waitsFor(g) ?? "")}`,
  );
  return apart.length <= MAX_GROUPS ? apart : madeOne(groups, kind);
}

function madeOne(
  groups: readonly NeedsGroup[],
  keyOf: (g: NeedsGroup) => string,
): readonly NeedsGroup[] {
  const by = new Map<string, NeedsGroup>();
  for (const g of groups) {
    const key = keyOf(g);
    const had = by.get(key);
    by.set(
      key,
      had === undefined
        ? g
        : {
            need: g.need,
            cause: g.cause,
            count: had.count + g.count,
            since: Math.min(had.since, g.since),
            firstUntil: least(had.firstUntil, g.firstUntil),
            lastUntil: greatest(had.lastUntil, g.lastUntil),
            about: shared(had.about, g.about),
            lead: shared(had.lead, g.lead),
            runner: had.runner?.id === g.runner?.id ? had.runner : null,
          },
    );
  }
  const before = (a: NeedsGroup, b: NeedsGroup): number => {
    if (a.count !== b.count) return b.count - a.count;
    if (a.since !== b.since) return a.since - b.since;
    if (a.need !== b.need) return NEEDS.indexOf(a.need) - NEEDS.indexOf(b.need);
    return (a.cause ?? "").localeCompare(b.cause ?? "");
  };
  return [...by.values()].toSorted(before);
}

/** How many need `need`. */
const countOf = (groups: readonly NeedsGroup[], need: Need): number =>
  groups.reduce((n, g) => (g.need === need ? n + g.count : n), 0);

const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);

/** Where one asked, as it was told; undefined for what isn't one. */
function onOf(v: unknown): NeedsAgent["on"] | undefined {
  if (v === null) return null;
  if (typeof v !== "object") return undefined;
  const repoId: unknown = Reflect.get(v, "repoId");
  const thing: unknown = Reflect.get(v, "thing");
  return isInt(repoId) && typeof thing === "string"
    ? { repoId, thing }
    : undefined;
}

/** The computer a group is stopped by, as it was told; undefined for what isn't one. */
function runnerOf(v: unknown): NeedsGroup["runner"] | undefined {
  if (v === null) return null;
  if (typeof v !== "object") return undefined;
  const id: unknown = Reflect.get(v, "id");
  const of: unknown = Reflect.get(v, "of");
  return typeof id === "string" && isInt(of) ? { id, of } : undefined;
}

function agentOf(v: unknown): NeedsAgent | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string): unknown => Reflect.get(v, k);
  const agentId = f("agentId");
  const need = f("need");
  const why = f("why");
  const since = f("since");
  const until = f("until");
  const lead = f("lead");
  const working = f("working") ?? null;
  const startedBy = f("startedBy") ?? null;
  const on = onOf(f("on") ?? null);
  const message = f("message") ?? null;
  return isInt(agentId) &&
    isNeed(need) &&
    (why === null || typeof why === "string") &&
    isInt(since) &&
    isIntOrNull(until) &&
    isIntOrNull(lead) &&
    (working === null || typeof working === "boolean") &&
    isIntOrNull(startedBy) &&
    on !== undefined &&
    (message === null || typeof message === "string")
    ? {
        agentId,
        need,
        why,
        since,
        until,
        lead,
        working,
        startedBy,
        on,
        message,
      }
    : null;
}

function groupOf(v: unknown): NeedsGroup | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string): unknown => Reflect.get(v, k);
  const need = f("need");
  const cause = f("cause");
  const count = f("count");
  const since = f("since");
  const firstUntil = f("firstUntil");
  const lastUntil = f("lastUntil");
  const about = f("about");
  const lead = f("lead");
  const runner = runnerOf(f("runner") ?? null);
  return isNeed(need) &&
    (cause === null || typeof cause === "string") &&
    isInt(count) &&
    count > 0 &&
    isInt(since) &&
    isIntOrNull(firstUntil) &&
    isIntOrNull(lastUntil) &&
    isIntOrNull(about) &&
    isIntOrNull(lead) &&
    runner !== undefined
    ? { need, cause, count, since, firstUntil, lastUntil, about, lead, runner }
    : null;
}

/** A standing as an outbox item or a row carries it; null when it doesn't read as one. */
function standingOf(v: unknown): NeedsStanding | null {
  if (typeof v !== "object" || v === null) return null;
  const list: unknown = Reflect.get(v, "agents");
  const grouped: unknown = Reflect.get(v, "groups");
  const more: unknown = Reflect.get(v, "more");
  if (
    !Array.isArray(list) ||
    list.length > MAX_NAMED * NEEDS.length ||
    !Array.isArray(grouped) ||
    grouped.length > MAX_GROUPS ||
    typeof more !== "boolean"
  )
    return null;
  const agents: NeedsAgent[] = [];
  for (const one of list) {
    const agent = agentOf(one);
    if (agent === null) return null;
    agents.push(agent);
  }
  const groups: NeedsGroup[] = [];
  for (const one of grouped) {
    const group = groupOf(one);
    if (group === null) return null;
    groups.push(group);
  }
  return { agents, groups, more };
}

/** Whether there's nothing to tell. */
const isNone = (s: NeedsStanding): boolean => s.groups.length === 0;

export type {
  Need,
  NeedFacts as Facts,
  Needed,
  NeedsAgent as Agent,
  NeedsGroup as Group,
  NeedsStanding as Standing,
  NeedsAnswer as Answer,
};
export {
  inTurn,
  GOAL,
  MAX_COUNTED,
  MAX_GROUPS,
  MAX_NAMED,
  NEEDS,
  canAct,
  countOf,
  groupsOf,
  waitsFor,
  isNeed,
  isNone,
  needOf,
  standingOf,
};
