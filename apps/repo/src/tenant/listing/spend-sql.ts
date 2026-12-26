// What each of the owner's agents and everyone below it spent, by quarter hour over the last DAYS UTC
// days, kept on its listing row (migrations/listing-spend-row), and the team's the same way beside its
// money (agent_spend_total). One row an agent, rolled forward in place: the step adds what the listing
// rows heard since it last ran, and a read takes one row for the team and one for each lead.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CreatorPath from "@githost/lib/creator-path";
import type * as Listing from "./listing.ts";

const DAY_MS = 86_400_000;
const QUARTER_MS = 15 * 60_000;
const QUARTERS = DAY_MS / QUARTER_MS;
/** Days a row keeps: an agent's own usage is the record past them. */
const DAYS = 9;
/** Quarters a row keeps. */
const WINDOW = DAYS * QUARTERS;

/** A UTC day's number. */
const dayOf = (at: number): number => Math.floor(at / DAY_MS);

/** DAYS days of quarter hours, micro-dollars, ending with the whole of day `through`. */
interface Window {
  readonly through: number;
  readonly quarters: readonly number[];
}

const zeros = (n: number): number[] => new Array<number>(n).fill(0);

/** A window as a row keeps it; an empty one ending `day` where it has none. */
function windowOf(
  through: number | null,
  text: string | null,
  day: number,
): Window {
  const q: unknown = text === null ? null : JSON.parse(text);
  return through !== null && Array.isArray(q) && q.length === WINDOW
    ? {
        through,
        quarters: q.map((n: unknown) => (typeof n === "number" ? n : 0)),
      }
    : { through: day, quarters: zeros(WINDOW) };
}

/** `w` ending with `day`: the days before its first fall out, and those after are empty. */
function rolled(w: Window, day: number): Window {
  const shift = day - w.through;
  if (shift <= 0) return w;
  if (shift >= DAYS) return { through: day, quarters: zeros(WINDOW) };
  return {
    through: day,
    quarters: [
      ...w.quarters.slice(shift * QUARTERS),
      ...zeros(shift * QUARTERS),
    ],
  };
}

/** `microUsd` added to the quarter of `at`, rolled to its day if that's later. Older than kept: as it was. */
function added(w: Window, microUsd: number, at: number): Window {
  const r = rolled(w, dayOf(at));
  const i = (DAYS - 1 - (r.through - dayOf(at))) * QUARTERS;
  const q = Math.floor((at % DAY_MS) / QUARTER_MS);
  if (i < 0) return r;
  const quarters = [...r.quarters];
  quarters[i + q] = (quarters[i + q] ?? 0) + microUsd;
  return { through: r.through, quarters };
}

const sumOf = (w: Window): number => w.quarters.reduce((a, b) => a + b, 0);

/** A window as its days, oldest first, each with its quarters. */
function daysOf(
  w: Window,
): { readonly day: number; readonly quarters: readonly number[] }[] {
  return Array.from({ length: DAYS }, (_, k) => ({
    day: w.through - DAYS + 1 + k,
    quarters: w.quarters.slice(k * QUARTERS, (k + 1) * QUARTERS),
  }));
}

/** Write `w` to `accountId`'s listing row, with its sum. */
function put(sql: SqlStorage, accountId: number, w: Window): void {
  sql
    .exec(
      "UPDATE agent_listing SET spend_through = ?, spend_quarters = ?, spend_total = ? " +
        "WHERE account_id = ? RETURNING account_id",
      w.through,
      JSON.stringify(w.quarters),
      sumOf(w),
      accountId,
    )
    .toArray();
}

/** Add `microUsd` at `at` to `accountId`'s row (read and written once). One with no row is let go. */
function add(
  sql: SqlStorage,
  accountId: number,
  microUsd: number,
  at: number,
): void {
  const held = sql
    .exec<{ through: number | null; quarters: string | null }>(
      "SELECT spend_through AS through, spend_quarters AS quarters FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  put(
    sql,
    accountId,
    added(windowOf(held.through, held.quarters, dayOf(at)), microUsd, at),
  );
}

/** Add `microUsd` at `at` to the team's window. */
function addToTeam(sql: SqlStorage, microUsd: number, at: number): void {
  const t = total(sql);
  const w = added(team(t, dayOf(at)), microUsd, at);
  sql
    .exec(
      "UPDATE agent_spend_total SET through = ?, quarters = ? RETURNING id",
      w.through,
      JSON.stringify(w.quarters),
    )
    .toArray();
}

/**
 * Roll forward to `day` at most `limit` rows that spent within their days and haven't been rolled to it:
 * the ones that stopped spending, whose sums would otherwise keep days gone by. Each such row is
 * written once a day for at most DAYS days, then leaves the index. How many it rolled.
 */
function roll(sql: SqlStorage, day: number, limit: number): number {
  const stale = sql
    .exec<{ id: number; through: number; quarters: string | null }>(
      "SELECT account_id AS id, spend_through AS through, spend_quarters AS quarters FROM agent_listing " +
        "INDEXED BY agent_listing_spend_through WHERE spend_total > 0 AND spend_through < ? LIMIT ?",
      day,
      limit,
    )
    .toArray();
  for (const r of stale)
    put(sql, r.id, rolled(windowOf(r.through, r.quarters, day), day));
  return stale.length;
}

/** A lead as a read shows it: its row's name, budget and window. */
interface Lead {
  readonly accountId: number;
  readonly login: string;
  readonly left: number | null;
  readonly window: Window;
}

/**
 * The `limit` agents at `depth` (0: made by a person) that spent most over their rows' days, most
 * first. Rows not yet rolled since the day turned keep a day gone by in their sums for the minutes until
 * the step reaches them, so the order can be a place or two out then; each window read is whole and
 * true, and a read shows only the days asked of it.
 */
function leads(sql: SqlStorage, depth: number, limit: number): Lead[] {
  return sql
    .exec<{
      id: number;
      login: string;
      spent: number | null;
      budget: number | null;
      allotted: number | null;
      through: number | null;
      quarters: string | null;
    }>(
      "SELECT account_id AS id, login, spent, budget, allotted, spend_through AS through, " +
        "spend_quarters AS quarters FROM agent_listing INDEXED BY agent_listing_spend_lead " +
        "WHERE length(path) = ? AND spend_total > 0 ORDER BY spend_total DESC LIMIT ?",
      CreatorPath.SEGMENT * (depth + 2),
      limit,
    )
    .toArray()
    .map((r) => ({
      accountId: r.id,
      login: r.login,
      left:
        r.spent === null || r.budget === null
          ? null
          : Math.max(0, r.budget - r.spent - (r.allotted ?? 0)),
      window: windowOf(r.through, r.quarters, r.through ?? 0),
    }));
}

/** A listing row with spend heard and not yet added. */
interface Pending {
  readonly accountId: number;
  readonly path: string;
  readonly pending: number;
  /** What for: JSON, as setSpend writes it (Spent.onOf). */
  readonly on: string | null;
}

function selectPending(sql: SqlStorage, limit: number): Pending[] {
  return sql
    .exec<{
      accountId: number;
      path: string;
      pending: number;
      goals: string | null;
    }>(
      "SELECT account_id AS accountId, path, spend_pending AS pending, spend_pending_on AS goals FROM agent_listing " +
        "INDEXED BY agent_listing_spend_pending WHERE spend_pending > 0 LIMIT ?",
      limit,
    )
    .toArray()
    .map(({ goals, ...row }) => ({ ...row, on: goals }));
}

function clearPending(sql: SqlStorage, ids: readonly number[]): void {
  for (const id of ids)
    sql
      .exec(
        "UPDATE agent_listing SET spend_pending = 0, spend_pending_on = NULL WHERE account_id = ? RETURNING account_id",
        id,
      )
      .toArray();
}

/** What one listing row adds to the team's money: what's left of its budget, and whether it has one. */
interface Money {
  readonly left: number;
  readonly limited: number;
}

const NO_MONEY: Money = { left: 0, limited: 0 };

/**
 * A row's share of the team's money. A revoked one has none: auth ends its every call, so what's left
 * of its budget can't be spent.
 */
function moneyOf(r: {
  readonly revokedAt: number | null;
  readonly spent: number | null;
  readonly budget: number | null;
  readonly allotted: number | null;
}): Money {
  if (r.revokedAt !== null || r.spent === null || r.budget === null)
    return NO_MONEY;
  return {
    left: Math.max(0, r.budget - r.spent - (r.allotted ?? 0)),
    limited: 1,
  };
}

/** The team's money moves from `before` to `after`. */
function moveMoney(sql: SqlStorage, before: Money, after: Money): void {
  const d = {
    left: after.left - before.left,
    limited: after.limited - before.limited,
  };
  if (d.left === 0 && d.limited === 0) return;
  sql
    .exec(
      "UPDATE agent_spend_total SET left = max(left + ?, 0), limited = max(limited + ?, 0) RETURNING id",
      d.left,
      d.limited,
    )
    .toArray();
}

/** Counting began, if it hadn't. */
function began(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE agent_spend_total SET since = coalesce(since, ?) RETURNING id",
      at,
    )
    .toArray();
}

/** The team's row: its money, and its window as kept. */
interface Total extends Money {
  readonly since: number | null;
  readonly through: number | null;
  readonly quarters: string | null;
}

function total(sql: SqlStorage): Total {
  return sql
    .exec<{
      left: number;
      limited: number;
      since: number | null;
      through: number | null;
      quarters: string | null;
    }>("SELECT left, limited, since, through, quarters FROM agent_spend_total")
    .one();
}

/**
 * The agents nothing limits: a person made each and gave it no budget, whether or not it has spent anything yet. A
 * stopped one is there only while an agent under it is up with no budget of its own, however it was stopped. Named are
 * the `named` that spent most in the days kept, of the `look` looked at, those that are up first. At most `look` + 1 rows,
 * and one more for each that's stopped.
 */
function noLimit(
  sql: SqlStorage,
  look: number,
  named: number,
): Listing.NoLimit {
  const rows = sql
    .exec<{
      id: number;
      login: string;
      spent: number;
      stopped: number;
      counts: number;
    }>(
      "SELECT id, login, spent, stopped, stopped = 0 OR EXISTS (SELECT 1 FROM agent_listing AS b " +
        "INDEXED BY agent_listing_goes_on WHERE b.budget IS NULL AND b.revoked_at IS NULL AND b.stopped_at IS NULL " +
        "AND length(b.path) > 32 AND b.path > l.path AND b.path < l.path || ?) AS counts FROM (" +
        "SELECT account_id AS id, login, path, spend_total AS spent, stopped_at IS NOT NULL AS stopped " +
        "FROM agent_listing INDEXED BY agent_listing_no_limit " +
        "WHERE budget IS NULL AND revoked_at IS NULL AND length(path) <= 32 " +
        "AND (stopped_at IS NULL OR created > 0) ORDER BY stopped_at LIMIT ?) AS l",
      CreatorPath.RANGE_END,
      look + 1,
    )
    .toArray();
  const free = rows.slice(0, look).filter((r) => r.counts === 1);
  return {
    agents: free.length,
    more: rows.length > look,
    who: free
      .toSorted((a, b) =>
        a.spent === b.spent ? b.id - a.id : b.spent - a.spent,
      )
      .slice(0, named)
      .map((r) => ({
        accountId: r.id,
        login: r.login,
        stopped: r.stopped === 1,
      })),
  };
}

/** Of the agents nothing limits, how many are counted, and how many named. */
const NO_LIMIT = { look: 50, named: 3 } as const;

/** How the team's spending ends: what's left of its budgets, each dollar once, and who has no limit. */
const budgets = (sql: SqlStorage, t: Money): Listing.Budgets => ({
  left: t.limited === 0 ? null : t.left,
  noLimit: noLimit(sql, NO_LIMIT.look, NO_LIMIT.named),
});

/** The team's window, from its row. */
const team = (t: Total, day: number): Window =>
  windowOf(t.through, t.quarters, day);

export type { Lead, Money, Pending, Total, Window };
export {
  DAYS,
  NO_LIMIT,
  DAY_MS,
  NO_MONEY,
  QUARTER_MS,
  add,
  addToTeam,
  budgets,
  added,
  began,
  clearPending,
  dayOf,
  daysOf,
  leads,
  moneyOf,
  moveMoney,
  roll,
  rolled,
  selectPending,
  team,
  total,
  windowOf,
};
