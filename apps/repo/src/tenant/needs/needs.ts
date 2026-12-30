// The needs aspect (githost#157): which of a person's agents can't go on without somebody, or wait for that
// person, however many organizations they're in. The Tenant that lists an agent keeps what it needs on its row
// (listing/standing.ts), works out whose move it is when it tells a person (needs-ops.ts), and that person's own Tenant
// keeps the last word of each. So "none of your agents is stuck" rests on how things stand, never on a
// notice somebody can clear.
import { CAUSES } from "@githost/lib/causes";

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

/** What an agent asks its goal's setter for, as `on` says it: whether the goal is met. */
const GOAL = "goal";

/** Whether an agent is in a turn: one between turns, asleep or never started isn't. */
const inTurn = (f: {
  readonly runState: string;
  readonly runResting: number | null;
}): boolean => f.runState === "running" && f.runResting === null;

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
  /**
   * For one that's idle: the window it's asleep in on somebody's own computer, which githost can't open, so what's
   * written to it waits (githost#981). Its name is there only where the computer is the person's told, as
   * windowHeardBy has it. Absent where it isn't so, or isn't known.
   */
  readonly window?: NeedsWindow | undefined;
}

/** Whose computer a window is on, by account id, and that computer's name; null where it isn't theirs to read. */
interface NeedsWindow {
  readonly account: number;
  readonly computer: string | null;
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

/** An agent's pull request that waits for the person told: ids alone, since its repository says what it's called and whether they may merge it now. */
interface NeedsChange {
  /** Who opened it. */
  readonly agentId: number;
  readonly repoId: number;
  readonly number: number;
  readonly since: number;
}

interface NeedsToMerge extends NeedsChange {
  /** Who approved it: none named with `conflicts`. At most MAX_CHANGE_ACCOUNTS. */
  readonly approvers: readonly number[];
  /** It no longer fits what it goes into, since it was approved, or with only this person asked for a review. */
  readonly conflicts?: "approved" | "asked" | undefined;
}

interface NeedsStill extends NeedsChange {
  /** What it waits for: an agent's review, its author, or a merge that nobody in particular would do. */
  readonly waits: "review" | "author" | "merge";
  /** Whose review: none where nobody was asked. At most MAX_CHANGE_ACCOUNTS. */
  readonly on: readonly number[];
  /** With `author`: it conflicts with its base, and it was asked for changes. Absent where not. */
  readonly inConflict?: true | undefined;
  readonly sentBack?: true | undefined;
}

/**
 * The person's agents' changes in an organization's repositories that nobody else will move (githost#1207), by the rules
 * their own repositories have (listing/changes-ops.ts). Whether the person may merge one isn't here: its repository says so as it's shown.
 */
interface NeedsChanges {
  /** The latest MAX_TO_MERGE. */
  readonly toMerge: readonly NeedsToMerge[];
  /** The latest MAX_STILL that nobody has moved for an hour. */
  readonly still: readonly NeedsStill[];
  /** How many more of those there are. */
  readonly stillMore: number;
}

/** How things stand for one person at one Tenant: whole each time, so the last one told is the truth. */
interface NeedsStanding {
  /** At most MAX_NAMED of each need, so that many stuck leave none of the others unnamed: those stuck first, then those that ask, and the longest first in each. */
  readonly agents: readonly NeedsAgent[];
  /** All of them, each in one group; the most agents first. */
  readonly groups: readonly NeedsGroup[];
  /** There are more than were counted (MAX_COUNTED). */
  readonly more: boolean;
  /** Absent where no change waits for them there, and in a word told before this was said. */
  readonly changes?: NeedsChanges | undefined;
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

/** The most changes one telling names that wait to be merged, and that stand still: as Home shows of the person's own. */
const MAX_TO_MERGE = 10;
const MAX_STILL = 3;
/** The most accounts one names as having approved it, or asked to. */
const MAX_CHANGE_ACCOUNTS = 10;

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

/** The window one is asleep in, as it was told; undefined for none, or in a shape this doesn't know. */
function windowOf(v: unknown): NeedsWindow | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const account: unknown = Reflect.get(v, "account");
  const computer: unknown = Reflect.get(v, "computer");
  return isInt(account) && (computer === null || typeof computer === "string")
    ? { account, computer }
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
  const others = f("others");
  const window = windowOf(f("window"));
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
        ...(isInt(others) ? { others } : {}),
        ...(window === undefined ? {} : { window }),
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

const idsOf = (v: unknown): readonly number[] | null =>
  Array.isArray(v) && v.length <= MAX_CHANGE_ACCOUNTS && v.every(isInt)
    ? v
    : null;

function changeOf(v: unknown): NeedsChange | null {
  if (typeof v !== "object" || v === null) return null;
  const agentId: unknown = Reflect.get(v, "agentId");
  const repoId: unknown = Reflect.get(v, "repoId");
  const number: unknown = Reflect.get(v, "number");
  const since: unknown = Reflect.get(v, "since");
  return isInt(agentId) && isInt(repoId) && isInt(number) && isInt(since)
    ? { agentId, repoId, number, since }
    : null;
}

function toMergeOf(v: unknown): NeedsToMerge | null {
  const change = changeOf(v);
  if (change === null || typeof v !== "object" || v === null) return null;
  const approvers = idsOf(Reflect.get(v, "approvers"));
  const conflicts: unknown = Reflect.get(v, "conflicts");
  if (approvers === null) return null;
  if (conflicts === undefined) return { ...change, approvers };
  return conflicts === "approved" || conflicts === "asked"
    ? { ...change, approvers, conflicts }
    : null;
}

function stillOf(v: unknown): NeedsStill | null {
  const change = changeOf(v);
  if (change === null || typeof v !== "object" || v === null) return null;
  const waits: unknown = Reflect.get(v, "waits");
  const on = idsOf(Reflect.get(v, "on"));
  const inConflict: unknown = Reflect.get(v, "inConflict");
  const sentBack: unknown = Reflect.get(v, "sentBack");
  return on !== null &&
    (waits === "review" || waits === "author" || waits === "merge") &&
    (inConflict === undefined || inConflict === true) &&
    (sentBack === undefined || sentBack === true)
    ? {
        ...change,
        waits,
        on,
        ...(inConflict === true ? { inConflict } : {}),
        ...(sentBack === true ? { sentBack } : {}),
      }
    : null;
}

/** The changes as they were told: undefined for none, null for what isn't that. */
function changesOf(v: unknown): NeedsChanges | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return null;
  const merges: unknown = Reflect.get(v, "toMerge");
  const stills: unknown = Reflect.get(v, "still");
  const stillMore: unknown = Reflect.get(v, "stillMore");
  if (
    !Array.isArray(merges) ||
    merges.length > MAX_TO_MERGE ||
    !Array.isArray(stills) ||
    stills.length > MAX_STILL ||
    !isInt(stillMore) ||
    stillMore < 0
  )
    return null;
  const toMerge = merges.map(toMergeOf);
  const still = stills.map(stillOf);
  return toMerge.every((c) => c !== null) && still.every((c) => c !== null)
    ? { toMerge, still, stillMore }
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
  const changes = changesOf(Reflect.get(v, "changes"));
  if (changes === null) return null;
  return {
    agents,
    groups,
    more,
    ...(changes === undefined ? {} : { changes }),
  };
}

/** Whether there's nothing to tell. */
const isNone = (s: NeedsStanding): boolean =>
  s.groups.length === 0 && s.changes === undefined;

export type {
  Need,
  NeedsAgent as Agent,
  NeedsGroup as Group,
  NeedsStanding as Standing,
  NeedsChange as Change,
  NeedsChanges as Changes,
  NeedsStill as Still,
  NeedsToMerge as ToMerge,
  NeedsAnswer as Answer,
};
export {
  inTurn,
  GOAL,
  MAX_COUNTED,
  MAX_GROUPS,
  MAX_NAMED,
  MAX_CHANGE_ACCOUNTS,
  MAX_STILL,
  MAX_TO_MERGE,
  NEEDS,
  canAct,
  countOf,
  groupsOf,
  waitsFor,
  isNeed,
  isNone,
  standingOf,
};
