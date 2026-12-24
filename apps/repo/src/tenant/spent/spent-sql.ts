// The Tenant's spent aspect's tables (migrations/agent-spent): what each agent spent itself, and on what,
// by quarter hour over the last DAYS UTC days. TEAM's rows are the whole team's.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/agent-spent/0001-tables.sql";
import migration0002 from "../../../migrations/agent-spent/0002-below.sql";
import migration0003 from "../../../migrations/agent-spent/0003-last.sql";

/** After the listing's: it adds a column to agent_listing, and fills its tables from what that keeps. */
const spentMigrations: readonly Migration[] = [
  { aspect: "agent-spent", version: 1, name: "tables", sql: migration0001 },
  { aspect: "agent-spent", version: 2, name: "below", sql: migration0002 },
  { aspect: "agent-spent", version: 3, name: "last", sql: migration0003 },
];

const DAY_MS = 86_400_000;
const QUARTER_MS = 15 * 60_000;
const QUARTERS = DAY_MS / QUARTER_MS;
/** UTC days a row keeps, today's included: 30 of a reader's days, wherever their midnight is. */
const DAYS = 32;
/** The whole team's account_id. */
const TEAM = 0;

/** Micro-dollars by quarter hour: {quarters since 1970: microUsd}. */
type Quarters = Readonly<Record<string, number>>;

const dayOf = (at: number): number => Math.floor(at / DAY_MS);

/** The columns a row keeps of `held` with `microUsd` more at `at`, less the days past DAYS. */
function added(held: Quarters, microUsd: number, at: number) {
  const now = Math.floor(at / QUARTER_MS);
  const day = dayOf(at);
  const all = new Map(
    Object.entries(held)
      .map(([q, usd]) => [Number(q), usd] as const)
      .filter(([q]) => q >= (day - DAYS + 1) * QUARTERS),
  );
  if (microUsd > 0) all.set(now, (all.get(now) ?? 0) + microUsd);
  let kept = 0;
  let recent = 0;
  for (const [q, usd] of all) {
    kept += usd;
    if (q >= (day - 1) * QUARTERS) recent += usd;
  }
  return {
    quarters: JSON.stringify(Object.fromEntries(all)),
    kept,
    recent,
    day,
  };
}

/** Written by `add` and `addOn` alone. */
const quartersOf = (text: string | undefined): Quarters =>
  JSON.parse(text ?? "{}") as Quarters;

/** Add to what `accountId` spent itself, and what those below it did. A row read, and one written with its 3 index entries. */
function add(
  sql: SqlStorage,
  accountId: number,
  { own, below }: { readonly own: number; readonly below: number },
  at: number,
): void {
  const held = sql
    .exec<{ quarters: string; below: string; last_at: number | null }>(
      "SELECT quarters, below, last_at FROM agent_spent WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  const w = added(quartersOf(held?.quarters), own, at);
  sql
    .exec(
      "INSERT INTO agent_spent (account_id, quarters, below, kept, recent, last_day, last_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET quarters = excluded.quarters, below = excluded.below, kept = excluded.kept, " +
        "recent = excluded.recent, last_day = excluded.last_day, last_at = excluded.last_at RETURNING account_id",
      accountId,
      w.quarters,
      added(quartersOf(held?.below), below, at).quarters,
      w.kept,
      w.recent,
      w.day,
      // The team's own is nobody's, and no page asks when.
      own > 0 && accountId !== TEAM ? at : (held?.last_at ?? null),
    )
    .toArray();
}

/** Add to what `accountId` spent on `goal`. A row read, and one written with its 3 index entries. */
function addOn(
  sql: SqlStorage,
  accountId: number,
  goal: string,
  microUsd: number,
  at: number,
): void {
  const held = sql
    .exec<{ quarters: string }>(
      "SELECT quarters FROM agent_spent_on WHERE account_id = ? AND goal = ?",
      accountId,
      goal,
    )
    .toArray()[0];
  const w = added(quartersOf(held?.quarters), microUsd, at);
  sql
    .exec(
      "INSERT INTO agent_spent_on (account_id, goal, quarters, kept, recent, last_day) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, goal) DO UPDATE SET quarters = excluded.quarters, kept = excluded.kept, " +
        "recent = excluded.recent, last_day = excluded.last_day RETURNING account_id",
      accountId,
      goal,
      w.quarters,
      w.kept,
      w.recent,
      w.day,
    )
    .toArray();
}

/** Let go of at most `limit` rows of each table whose last spend is past the days kept: how many went. */
function prune(sql: SqlStorage, now: number, limit: number): number {
  const before = dayOf(now) - DAYS + 1;
  const spent = sql
    .exec(
      "DELETE FROM agent_spent WHERE account_id IN (SELECT account_id FROM agent_spent " +
        "INDEXED BY agent_spent_recent WHERE last_day < ? LIMIT ?) RETURNING account_id",
      before,
      limit,
    )
    .toArray().length;
  const on = sql
    .exec(
      "DELETE FROM agent_spent_on WHERE (account_id, goal) IN (SELECT account_id, goal FROM agent_spent_on " +
        "INDEXED BY agent_spent_on_last WHERE last_day < ? LIMIT ?) RETURNING account_id",
      before,
      limit,
    )
    .toArray().length;
  return Math.max(spent, on);
}

/** Since when every amount is here; null before anything was heard. A row read. */
const since = (sql: SqlStorage): number | null =>
  sql
    .exec<{ since: number | null }>(
      "SELECT coalesce(spent_since, since) AS since FROM agent_spend_total",
    )
    .one().since;

/** The whole team's quarters. */
function team(sql: SqlStorage): Quarters {
  return quartersOf(
    sql
      .exec<{ quarters: string }>(
        "SELECT quarters FROM agent_spent WHERE account_id = ?",
        TEAM,
      )
      .toArray()[0]?.quarters,
  );
}

/** What those below `accountId` spent, all the way down. A row read. */
const belowOf = (sql: SqlStorage, accountId: number): Quarters =>
  quartersOf(
    sql
      .exec<{ below: string }>(
        "SELECT below FROM agent_spent WHERE account_id = ?",
        accountId,
      )
      .toArray()[0]?.below,
  );

/** What each of `ids` spent itself, those that spent nothing left out. A row read each, by its key. */
const ownOf = (
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, Quarters> =>
  new Map(
    sql
      .exec<{ id: number; quarters: string }>(
        "SELECT account_id AS id, quarters FROM agent_spent WHERE account_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => [r.id, quartersOf(r.quarters)]),
  );

/** How many rows a read looks at: those most was spent by over the days kept, and on each of the last two. */
interface Look {
  readonly kept: number;
  readonly recent: number;
}

/** What an agent spent itself, and what those below it did, and when its own was last heard of. */
interface Both {
  readonly lastAt: number | null;
  readonly own: Quarters;
  readonly below: Quarters;
}

/** The agents that spent most over the days kept, and most lately: ≤ kept + 2 × recent rows, and one. */
function agents(
  sql: SqlStorage,
  now: number,
  look: Look,
): ReadonlyMap<number, Both> {
  type Found = {
    readonly id: number;
    readonly quarters: string;
    readonly below: string;
    readonly lastAt: number | null;
  };
  const rows = [
    ...sql.exec<Found>(
      "SELECT account_id AS id, quarters, below, last_at AS lastAt FROM agent_spent INDEXED BY agent_spent_kept " +
        "WHERE account_id > 0 ORDER BY kept DESC LIMIT ?",
      look.kept,
    ),
    ...[dayOf(now), dayOf(now) - 1].flatMap((day) =>
      sql
        .exec<Found>(
          "SELECT account_id AS id, quarters, below, last_at AS lastAt FROM agent_spent INDEXED BY agent_spent_recent " +
            "WHERE last_day = ? ORDER BY recent DESC LIMIT ?",
          day,
          look.recent,
        )
        .toArray(),
    ),
  ];
  return new Map(
    rows
      .filter((r) => r.id !== TEAM)
      .map((r) => [
        r.id,
        {
          own: quartersOf(r.quarters),
          below: quartersOf(r.below),
          lastAt: r.lastAt,
        },
      ]),
  );
}

/**
 * The agents whose own spending was heard of since `since`, the latest first, and whether each may still be at it: in a
 * turn, and neither stopped, retired nor out of budget. ≤ 2 rows read each, `limit` of them at most.
 */
const heardSince = (
  sql: SqlStorage,
  since: number,
  limit: number,
): readonly { readonly id: number; readonly working: boolean }[] =>
  sql
    .exec<{ id: number; working: number }>(
      "SELECT s.account_id AS id, coalesce(l.run_state = 'running' AND l.run_resting IS NULL AND l.stopped_at IS NULL " +
        "AND l.revoked_at IS NULL AND l.exhausted_at IS NULL, 0) AS working " +
        "FROM (SELECT account_id, last_at FROM agent_spent INDEXED BY agent_spent_last " +
        "WHERE last_at >= ? ORDER BY last_at DESC LIMIT ?) s " +
        "LEFT JOIN agent_listing l ON l.account_id = s.account_id ORDER BY s.last_at DESC",
      since,
      limit,
    )
    .toArray()
    .map((r) => ({ id: r.id, working: r.working === 1 }));

/** What `accountId` spent most on, the same way. */
function goals(
  sql: SqlStorage,
  accountId: number,
  now: number,
  look: Look,
): ReadonlyMap<string, Quarters> {
  type Found = { readonly goal: string; readonly quarters: string };
  const rows = [
    ...sql.exec<Found>(
      "SELECT goal, quarters FROM agent_spent_on INDEXED BY agent_spent_on_kept " +
        "WHERE account_id = ? ORDER BY kept DESC LIMIT ?",
      accountId,
      look.kept,
    ),
    ...[dayOf(now), dayOf(now) - 1].flatMap((day) =>
      sql
        .exec<Found>(
          "SELECT goal, quarters FROM agent_spent_on INDEXED BY agent_spent_on_recent " +
            "WHERE account_id = ? AND last_day = ? ORDER BY recent DESC LIMIT ?",
          accountId,
          day,
          look.recent,
        )
        .toArray(),
    ),
  ];
  return new Map(rows.map((r) => [r.goal, quartersOf(r.quarters)]));
}

/** An agent's name, without its owner's, as the directory has it, and whether it's retired. None once it's deleted. */
const nameOf = (
  sql: SqlStorage,
  accountId: number,
): { readonly login: string | null; readonly retired: boolean } => {
  const row = sql
    .exec<{ login: string; retired: number }>(
      "SELECT login, retired_at IS NOT NULL AS retired FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? { login: null, retired: false }
    : {
        login: row.login.slice(row.login.indexOf("/") + 1),
        retired: row.retired === 1,
      };
};

export type { Both, Look, Quarters };
export {
  DAYS,
  DAY_MS,
  QUARTER_MS,
  TEAM,
  add,
  addOn,
  agents,
  belowOf,
  goals,
  heardSince,
  nameOf,
  ownOf,
  spentMigrations as migrations,
  prune,
  since,
  team,
};
