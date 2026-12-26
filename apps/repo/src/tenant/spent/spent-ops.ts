// Where the money went (githost/githost#388): the listing/spend step (listing/spend-ops.ts) adds what each
// agent spent itself, and on what, as it adds up Home's days, so the two always agree. GET /agents/spent
// answers a period of the reader's days: the team's, the agents that spent most and what on, and what most
// was spent on over them all.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CreatorPath from "@githost/lib/creator-path";
import { HttpError } from "@githost/lib/http-error";
import * as SpendSql from "../listing/spend-sql.ts";
import * as StatusOps from "../status/status-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as Spent from "./spent.ts";
import * as SpentSql from "./spent-sql.ts";

/** Agents, and goals over the whole team, one read answers. */
const SHOWN = 25;
/** What an agent spent most on, as one read answers it. */
const ON_SHOWN = 3;
/**
 * The rows a read picks those from. An agent, or a goal, that spent enough to be answered for a week, yet
 * isn't in the first 100 over the month nor the first 50 of either of the last two days, is counted with
 * the rest: the team's sum is never short of it.
 */
const LOOK: SpentSql.Look = { kept: 100, recent: 50 };
const LOOK_ON: SpentSql.Look = { kept: 6, recent: 3 };
/** The agents heard of lately that a read looks at to say who is spending now. */
const LOOK_NOW = 200;
/** How many of those spending now it names. */
const NAMED = 50;
/** Days a read answers, at most. */
const MAX_DAYS = 31;
/** Rows of each table a step lets go of. */
const PRUNED = 50;

/** The most GET /agents/spent reads: each look, who is spending now, the names, the team's row, its money's, who has no limit, and the access. */
const READ_ROWS =
  2 * (LOOK.kept + 2 * LOOK.recent) +
  2 * LOOK_NOW +
  NAMED +
  SHOWN * (LOOK_ON.kept + 2 * LOOK_ON.recent + 1) +
  // Each looked at, and one agent under each that's stopped.
  2 * SpendSql.NO_LIMIT.look +
  23;

/** The most `heard` and `prune` read and write in a step of `n` listing rows. */
const stepRows = (n: number) => ({
  // The team's row, each agent's and those above it, each agent's goals and the team's for them, each found
  // and then written over; then the rows let go.
  read:
    2 * (n * CreatorPath.MAX_PATH_DEPTH + 1 + 2 * n * Spent.MAX_TOLD) +
    4 * PRUNED,
  written:
    4 * (n * CreatorPath.MAX_PATH_DEPTH + 1) +
    4 * 2 * n * Spent.MAX_TOLD +
    8 * PRUNED,
});

/**
 * What each of some agents spent itself since the last step, by what for, and what those below each agent did
 * (`below`): in the step's transaction.
 */
function heard(
  sql: SqlStorage,
  spent: readonly {
    readonly accountId: number;
    readonly microUsd: number;
    readonly on: readonly Spent.On[];
  }[],
  below: ReadonlyMap<number, number>,
  now: number,
): void {
  const own = new Map(spent.map((s) => [s.accountId, s.microUsd]));
  for (const id of new Set([...own.keys(), ...below.keys()]))
    SpentSql.add(
      sql,
      id,
      { own: own.get(id) ?? 0, below: below.get(id) ?? 0 },
      now,
    );
  const goals = new Map<string, number>();
  let team = 0;
  for (const { accountId, microUsd, on } of spent) {
    team += microUsd;
    // As the row was told it; a row whose spend came without what for has it all UNNAMED.
    for (const o of Spent.shared(on, [], microUsd)) {
      SpentSql.addOn(sql, accountId, o.goal, o.microUsd, now);
      goals.set(o.goal, (goals.get(o.goal) ?? 0) + o.microUsd);
    }
  }
  if (team === 0) return;
  SpentSql.add(sql, SpentSql.TEAM, { own: team, below: 0 }, now);
  for (const [goal, microUsd] of goals)
    SpentSql.addOn(sql, SpentSql.TEAM, goal, microUsd, now);
}

/** Let go of rows past the days kept: whether there may be more. */
const prune = (sql: SqlStorage, now: number): boolean =>
  SpentSql.prune(sql, now, PRUNED) === PRUNED;

/** `?at=`, or `name`: 2 to MAX_DAYS + 1 rising instants on quarter hours, the first within the days kept. */
function boundsOf(
  params: URLSearchParams,
  now: number,
  name: "at" | "month" = "at",
): number[] {
  const at = (params.get(name) ?? "").split(",").map(Number);
  const ok =
    at.length >= 2 &&
    at.length <= MAX_DAYS + 1 &&
    at.every(
      (t, i) =>
        Number.isSafeInteger(t) &&
        t % SpentSql.QUARTER_MS === 0 &&
        (i === 0 || t > (at[i - 1] ?? 0)),
    ) &&
    (at[0] ?? 0) >= now - SpentSql.DAYS * SpentSql.DAY_MS;
  if (!ok)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        name +
        ": 2 to " +
        String(MAX_DAYS + 1) +
        " rising instants on quarter hours, within the days kept",
    });
  return at;
}

/** `?of=`: which of the days between `bounds` the agents and goals are of, the first 0; all of them without it. */
function ofDay(
  params: URLSearchParams,
  bounds: readonly number[],
): number | undefined {
  const text = params.get("of");
  if (text === null) return undefined;
  const day = Number(text);
  if (!Number.isSafeInteger(day) || day < 0 || day > bounds.length - 2)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "of: one of the days between at's instants, the first 0",
    });
  return day;
}

/** A row's quarters summed into the days between `bounds`. */
function sumIn(
  quarters: SpentSql.Quarters,
  bounds: readonly number[],
): Spent.Sum {
  const days = new Array<number>(bounds.length - 1).fill(0);
  let microUsd = 0;
  for (const [q, usd] of Object.entries(quarters)) {
    const t = Number(q) * SpentSql.QUARTER_MS;
    const i = bounds.findLastIndex((b) => t >= b);
    if (i < 0 || i >= days.length) continue;
    days[i] = (days[i] ?? 0) + usd;
    microUsd += usd;
  }
  return { microUsd, days };
}

/** The start of the last quarter hour something was spent in. */
const lastIn = (quarters: SpentSql.Quarters): number | null =>
  Object.entries(quarters).reduce<number | null>(
    (last, [q, usd]) =>
      usd > 0 ? Math.max(last ?? 0, Number(q) * SpentSql.QUARTER_MS) : last,
    null,
  );

/** The `limit` that spent most between `bounds`, the most first. */
const mostIn = <K>(
  rows: ReadonlyMap<K, SpentSql.Quarters>,
  bounds: readonly number[],
  limit: number,
): (readonly [K, Spent.Sum])[] =>
  [...rows]
    .map(([key, quarters]) => [key, sumIn(quarters, bounds)] as const)
    .filter(([, s]) => s.microUsd > 0)
    .toSorted((a, b) => b[1].microUsd - a[1].microUsd)
    .slice(0, limit);

/** What `accountId` (TEAM: everyone) spent most on between `bounds`. */
const goalsIn = (
  sql: SqlStorage,
  accountId: number,
  bounds: readonly number[],
  now: number,
  look: SpentSql.Look,
  limit: number,
): Spent.Goal[] =>
  mostIn(SpentSql.goals(sql, accountId, now, look), bounds, limit).map(
    ([goal, s]) => ({ goal, ...s }),
  );

/** `?spent_since=`: a quarter hour's start within the days kept. */
function sinceOf(text: string, now: number): number {
  const at = Number(text);
  if (
    !Number.isSafeInteger(at) ||
    at % SpentSql.QUARTER_MS !== 0 ||
    at > now ||
    at < now - SpentSql.DAYS * SpentSql.DAY_MS
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "spent_since: an instant on a quarter hour, within the days kept",
    });
  return at;
}

/**
 * What the agents below `accountId` spent since `at`, as spentSince counts it for the page that lists them. 2 rows
 * read. Who may read it is the caller's to say.
 */
const belowSince = (
  sql: SqlStorage,
  accountId: number,
  at: number,
): Spent.Below => ({
  microUsd: sumIn(SpentSql.belowOf(sql, accountId), [
    at,
    Number.POSITIVE_INFINITY,
  ]).microUsd,
  since: SpentSql.since(sql),
});

/**
 * What everyone below `accountId` (TEAM: everyone) spent since `at`, whoever has retired included, and
 * what each of `listed` spent of it itself, for the page that lists them (githost#388). 2 rows read, and one each.
 * Who may read it is the caller's to say.
 */
function spentSince(
  sql: SqlStorage,
  accountId: number,
  listed: readonly number[],
  at: number,
): Spent.Since {
  const spent = (quarters: SpentSql.Quarters): number =>
    sumIn(quarters, [at, Number.POSITIVE_INFINITY]).microUsd;
  const own = SpentSql.ownOf(sql, listed);
  const quarters =
    accountId === SpentSql.TEAM
      ? SpentSql.team(sql)
      : SpentSql.belowOf(sql, accountId);
  return {
    microUsd: spent(quarters),
    own: listed.map((id) => spent(own.get(id) ?? {})),
    since: SpentSql.since(sql),
  };
}

/** GET /agents/spent: for the Tenant's owners, as Home's is. ≤ READ_ROWS read (spent.test.ts measures it). */
function read(
  access: Tenant.ContextAccess,
  bounds: readonly number[],
  day: number | undefined,
  now: number,
): Spent.Val {
  StatusOps.requireAll(access);
  return readOf(access.context.sql, bounds, day, now);
}

/** What the whole team spent on each day between `bounds`: a row read. */
const teamDays = (
  sql: SqlStorage,
  bounds: readonly number[],
): readonly number[] => sumIn(SpentSql.team(sql), bounds).days;

function readOf(
  sql: SqlStorage,
  all: readonly number[],
  day: number | undefined,
  now: number,
): Spent.Val {
  // The lists are of one day where one was asked; the team's days are always all of them.
  const bounds = day === undefined ? all : all.slice(day, day + 2);
  const agents = SpentSql.agents(sql, now, LOOK);
  const own = new Map([...agents].map(([id, a]) => [id, a.own]));
  const heard = SpentSql.heardSince(sql, now - Spent.NOW_MS, LOOK_NOW);
  const spending = new Set(heard.filter((h) => h.working).map((h) => h.id));
  const most = mostIn(own, bounds, SHOWN);
  return {
    team: sumIn(SpentSql.team(sql), all),
    since: SpentSql.since(sql),
    agents: most.map(([accountId, s]) => ({
      accountId,
      ...SpentSql.nameOf(sql, accountId),
      ...s,
      below: sumIn(agents.get(accountId)?.below ?? {}, bounds).microUsd,
      on: goalsIn(sql, accountId, bounds, now, LOOK_ON, ON_SHOWN),
      // One that hasn't spent since the moment was kept has its quarter hour's start.
      lastAt: agents.get(accountId)?.lastAt ?? lastIn(own.get(accountId) ?? {}),
      now: spending.has(accountId),
    })),
    // Fewer than the look over the month may find is every agent there is.
    agentsCount:
      agents.size < LOOK.kept ? mostIn(own, bounds, agents.size).length : null,
    spendingNow: {
      agents: spending.size,
      more: heard.length === LOOK_NOW,
      who: [
        ...new Set([
          ...most.map(([id]) => id).filter((id) => spending.has(id)),
          ...spending,
        ]),
      ]
        .slice(0, NAMED)
        .map((accountId) => ({
          accountId,
          login: SpentSql.nameOf(sql, accountId).login,
        })),
    },
    budgets: SpendSql.budgets(sql, SpendSql.total(sql)),
    goals: goalsIn(sql, SpentSql.TEAM, bounds, now, LOOK, SHOWN),
  };
}

export {
  belowSince,
  MAX_DAYS,
  READ_ROWS,
  SHOWN,
  boundsOf,
  heard,
  ofDay,
  prune,
  read,
  readOf,
  sinceOf,
  spentSince,
  stepRows,
  teamDays,
};
