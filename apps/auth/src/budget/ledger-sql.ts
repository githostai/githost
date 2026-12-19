// The ledger aspect's DO SQL (migrations/ledger/0001-ledger.sql), at an agent's own object: its
// budget's entries, and whose budget it spends from. The entries are added up in memory (ledger.ts)
// the first time they're asked for after the object wakes, and kept added up as more are written: a
// budget is asked before every call its agents make, and reading it whole each time would cost more
// than the calls.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import migration0001 from "../../migrations/ledger/0001-ledger.sql";
import migration0002 from "../../migrations/ledger/0002-spend-told.sql";
import migration0003 from "../../migrations/ledger/0003-ledger-order.sql";
import own0001 from "../../migrations/ledger-own/0001-own.sql";
import runs0001 from "../../migrations/ledger-runs/0001-runs.sql";
import * as Ledger from "./ledger.ts";

/** The ledger aspect's migrations, spread into the Domain's list. Append only. */
const ledgerMigrations: readonly Migration[] = [
  { aspect: "ledger", version: 1, name: "ledger", sql: migration0001 },
  { aspect: "ledger", version: 2, name: "spend-told", sql: migration0002 },
  { aspect: "ledger", version: 3, name: "ledger-order", sql: migration0003 },
  // Columns of SpendTold: an aspect of its own, after the table it adds to.
  { aspect: "ledger-own", version: 1, name: "own", sql: own0001 },
  { aspect: "ledger-runs", version: 1, name: "runs", sql: runs0001 },
];

const COLUMNS =
  "id, kind, at, lastAt, microUsd, agentId, otherId, byId, session, goal, rule, model, uncached, cached, output";

type EntryRow = {
  id: string;
  kind: string;
  at: number;
  lastAt: number | null;
  microUsd: number;
  agentId: number;
  otherId: number | null;
  byId: number | null;
  session: string | null;
  goal: string | null;
  rule: string | null;
  model: string | null;
  uncached: number;
  cached: number;
  output: number;
};

const KINDS = ["open", "transfer", "close", "spend"] as const;

function fromRow(row: EntryRow): Ledger.Entry {
  const kind = KINDS.find((k) => k === row.kind);
  if (kind === undefined) throw new Error("a ledger entry's kind doesn't read");
  return { ...row, kind };
}

/** What the agent's home was last told of its spend, and when the queued telling is due. */
interface SpendTold {
  readonly toldAt: number | null;
  readonly said: string | null;
  readonly dueAt: number | null;
  /** What the agent itself has spent, wherever it was charged, since githost counted it. */
  readonly own: number;
  /** When `own` began; null: nothing spent yet. */
  readonly ownSince: number | null;
}

function selectTold(sql: SqlStorage, accountId: number): SpendTold | undefined {
  return sql
    .exec<{
      toldAt: number | null;
      said: string | null;
      dueAt: number | null;
      own: number;
      ownSince: number | null;
    }>(
      "SELECT toldAt, said, dueAt, own, ownSince FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function setTold(
  sql: SqlStorage,
  accountId: number,
  toldAt: number,
  said: string,
): void {
  sql.exec(
    "INSERT INTO SpendTold (accountId, toldAt, said) VALUES (?, ?, ?) ON CONFLICT (accountId) " +
      "DO UPDATE SET toldAt = excluded.toldAt, said = excluded.said",
    accountId,
    toldAt,
    said,
  );
}

function setToldDue(
  sql: SqlStorage,
  accountId: number,
  dueAt: number | null,
): void {
  sql.exec(
    "INSERT INTO SpendTold (accountId, dueAt) VALUES (?, ?) ON CONFLICT (accountId) " +
      "DO UPDATE SET dueAt = excluded.dueAt",
    accountId,
    dueAt,
  );
}

/** The agent itself spent `microUsd` more. */
function addOwn(sql: SqlStorage, accountId: number, microUsd: number): void {
  if (microUsd <= 0) return;
  sql.exec(
    "INSERT INTO SpendTold (accountId, own, ownSince) VALUES (?, ?, ?) ON CONFLICT (accountId) " +
      "DO UPDATE SET own = own + excluded.own, ownSince = coalesce(ownSince, excluded.ownSince)",
    accountId,
    microUsd,
    Date.now(),
  );
}

/** Forget what was told, so the next telling is said whatever it says. */
function forgetTold(sql: SqlStorage, accountId: number): void {
  sql.exec(
    "UPDATE SpendTold SET toldAt = NULL, said = NULL WHERE accountId = ?",
    accountId,
  );
}

/** What the agent counts by: its running totals, and the last turns and calls counted. */
interface Counting {
  readonly runs: readonly Ledger.Run[];
  /** undefined: it has counted none. */
  readonly counted: readonly string[] | undefined;
}

/** What a change to the ledger writes with the sums, on their one row. */
interface Change {
  /** What the agent itself spent more. */
  readonly own?: number | undefined;
  readonly runs?: readonly Ledger.Run[] | undefined;
  readonly counted?: readonly string[] | undefined;
}

function selectCounting(sql: SqlStorage, accountId: number): Counting {
  const row = sql
    .exec<{ runs: string | null; counted: string | null }>(
      "SELECT runs, counted FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return {
    runs: JSON.parse(row?.runs ?? "[]") as readonly Ledger.Run[],
    counted:
      row === undefined || row.counted === null
        ? undefined
        : (JSON.parse(row.counted) as readonly string[]),
  };
}

/** Write what stands beside the entries, and `change`: one row. In the caller's transaction. */
function save(
  context: Account.Context,
  books: Ledger.Books,
  { own = 0, runs, counted }: Change = {},
): void {
  const now = Date.now();
  const { rev } = context.sql
    .exec<{ rev: number }>(
      "INSERT INTO SpendTold (accountId, own, ownSince, runs, counted, books, rev) VALUES (?, ?, ?, ?, ?, ?, 1) " +
        "ON CONFLICT (accountId) DO UPDATE SET own = own + excluded.own, " +
        "ownSince = coalesce(ownSince, excluded.ownSince), runs = coalesce(excluded.runs, runs), " +
        "counted = coalesce(excluded.counted, counted), books = excluded.books, rev = rev + 1 RETURNING rev",
      context.entity.accountId,
      own,
      own > 0 ? now : null,
      runs === undefined ? null : JSON.stringify(runs),
      counted === undefined ? null : JSON.stringify(counted),
      JSON.stringify(Ledger.standingOf(books, now)),
    )
    .one();
  kept.set(context.storage, { books, rev });
}

/** The ledger added up, as of its `rev`: while the table's is the same, the sums are the table's. */
interface Kept {
  readonly books: Ledger.Books;
  readonly rev: number;
}

/**
 * By the object's storage, which is there as long as the object is. A change in a transaction that was
 * rolled back leaves the table at another `rev`, and then the sums are read again.
 */
const kept = new WeakMap<object, Kept>();

/** This account's ledger, added up. A read of one row, or of the whole ledger once the object wakes. */
function booksOf(context: Account.Context): Ledger.Books {
  const { sql, storage } = context;
  const { accountId } = context.entity;
  const held = kept.get(storage);
  const row = sql
    .exec<{ rev: number }>(
      "SELECT rev FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  const rev = row?.rev ?? 0;
  if (held?.rev === rev) return held.books;
  const books = Ledger.newBooks(accountId);
  for (const row of sql.exec<EntryRow>(
    "SELECT " + COLUMNS + " FROM Ledger WHERE accountId = ? ORDER BY at, id",
    accountId,
  ))
    Ledger.add(books, fromRow(row));
  const was = sql
    .exec<{ books: string | null }>(
      "SELECT books FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0]?.books;
  // None from before they were kept: the entries still say it all.
  if (was !== undefined && was !== null)
    Ledger.restand(books, JSON.parse(was) as Ledger.Standing);
  kept.set(storage, { books, rev });
  return books;
}

/** One entry, by what it names; undefined when it hasn't happened here. */
function selectEntry(
  context: Account.Context,
  id: string,
): Ledger.Entry | undefined {
  const [row] = context.sql
    .exec<EntryRow>(
      "SELECT " + COLUMNS + " FROM Ledger WHERE accountId = ? AND id = ?",
      context.entity.accountId,
      id,
    )
    .toArray();
  return row === undefined ? undefined : fromRow(row);
}

/**
 * Add a spend to the entry `id` of many calls, begun at `since`, and to the sums, which the caller saves.
 * In its transaction: until it saves, the sums held are nobody's, in case it fails.
 */
function merge(
  context: Account.Context,
  books: Ledger.Books,
  id: string,
  since: number,
  e: Ledger.Entry,
): void {
  kept.delete(context.storage);
  context.sql
    .exec(
      "INSERT INTO Ledger (accountId, id, kind, at, lastAt, microUsd, agentId, session, goal, rule, model, uncached, cached, output) " +
        "VALUES (?, ?, 'spend', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, id) DO UPDATE SET " +
        "lastAt = max(coalesce(lastAt, at), excluded.lastAt), microUsd = microUsd + excluded.microUsd, " +
        "uncached = uncached + excluded.uncached, cached = cached + excluded.cached, " +
        "output = output + excluded.output RETURNING id",
      context.entity.accountId,
      id,
      since,
      e.at,
      e.microUsd,
      e.agentId,
      e.session,
      e.goal,
      e.rule,
      e.model,
      e.uncached,
      e.cached,
      e.output,
    )
    .toArray();
  Ledger.add(books, e, true);
}

/** Write an entry; false when it's here already, whatever it says. In the caller's transaction. */
function append(context: Account.Context, e: Ledger.Entry): boolean {
  const books = booksOf(context);
  const written = context.sql
    .exec<{ id: string }>(
      "INSERT INTO Ledger (accountId, " +
        COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, id) DO NOTHING RETURNING id",
      context.entity.accountId,
      e.id,
      e.kind,
      e.at,
      e.lastAt ?? null,
      e.microUsd,
      e.agentId,
      e.otherId,
      e.byId,
      e.session,
      e.goal,
      e.rule,
      e.model,
      e.uncached,
      e.cached,
      e.output,
    )
    .toArray();
  if (written.length === 0) return false;
  kept.delete(context.storage);
  Ledger.add(books, e);
  save(context, books);
  return true;
}

/** The ledger as it stood once `id` was written: its entries up to it, added up. */
function booksAt(
  context: Account.Context,
  e: Ledger.Entry,
  through: boolean,
): Ledger.Books {
  const books = Ledger.newBooks(context.entity.accountId);
  for (const row of context.sql.exec<EntryRow>(
    "SELECT " +
      COLUMNS +
      " FROM Ledger WHERE accountId = ? AND (at < ? OR (at = ? AND id " +
      (through ? "<=" : "<") +
      " ?)) ORDER BY at, id",
    context.entity.accountId,
    e.at,
    e.at,
    e.id,
  ))
    Ledger.add(books, fromRow(row));
  return books;
}

/** Spends from before `until` that aren't closed into their days yet. */
const OPEN =
  "accountId = ? AND kind = 'spend' AND at < ? AND id NOT LIKE '" +
  Ledger.CLOSED +
  "%'";

/**
 * Close the spends from before `until`: one entry for each day, agent, session, goal, rule and model,
 * in place of one a call. Nothing a page shows changes. For entries from before spends were added
 * together as they come (merge): it goes once none is left.
 */
function closeDays(context: Account.Context, until: number): void {
  const { accountId } = context.entity;
  context.storage.transactionSync(() => {
    context.sql
      .exec(
        "INSERT INTO Ledger (accountId, id, kind, at, lastAt, microUsd, agentId, session, goal, rule, model, uncached, cached, output) " +
          "SELECT accountId, '" +
          Ledger.CLOSED +
          "' || json_array(date(at / 1000, 'unixepoch'), agentId, session, goal, rule, model), 'spend', " +
          "min(at), max(at), sum(microUsd), agentId, session, goal, rule, model, sum(uncached), sum(cached), sum(output) " +
          "FROM Ledger WHERE " +
          OPEN +
          " GROUP BY accountId, date(at / 1000, 'unixepoch'), agentId, session, goal, rule, model " +
          "ON CONFLICT (accountId, id) DO UPDATE SET lastAt = max(coalesce(lastAt, at), excluded.lastAt), " +
          "microUsd = microUsd + excluded.microUsd, uncached = uncached + excluded.uncached, " +
          "cached = cached + excluded.cached, output = output + excluded.output RETURNING id",
        accountId,
        until,
      )
      .toArray();
    context.sql
      .exec("DELETE FROM Ledger WHERE " + OPEN, accountId, until)
      .toArray();
  });
  kept.delete(context.storage);
}

/** Whose budget this agent spends from; undefined: it isn't set up. */
function selectFrom(sql: SqlStorage, accountId: number): number | undefined {
  return sql
    .exec<{ budgetId: number }>(
      "SELECT budgetId FROM SpendsFrom WHERE accountId = ? ORDER BY since DESC LIMIT 1",
      accountId,
    )
    .toArray()[0]?.budgetId;
}

/** Whether whose budget this agent spends from is set up. */
const isSetUp = (context: Account.Context): boolean =>
  selectFrom(context.sql, context.entity.accountId) !== undefined;

/** Whose budget this agent spends from. 503 when it isn't set up: nothing is spent or moved. */
function from(context: Account.Context): number {
  const budgetId = selectFrom(context.sql, context.entity.accountId);
  if (budgetId === undefined)
    throw new HttpError({
      status: 503,
      type: "budget-not-ready",
      message: "This agent's budget isn't set up yet; try again shortly",
    });
  return budgetId;
}

/** From now on it spends from `budgetId`. */
function setFrom(
  sql: SqlStorage,
  accountId: number,
  budgetId: number,
  now: number,
): void {
  if (selectFrom(sql, accountId) === budgetId) return;
  sql
    .exec(
      "INSERT INTO SpendsFrom (accountId, since, budgetId) " +
        "SELECT ?1, max(?2, coalesce((SELECT max(since) + 1 FROM SpendsFrom WHERE accountId = ?1), 0)), ?3 " +
        "RETURNING since",
      accountId,
      now,
      budgetId,
    )
    .toArray();
}

/** Every budget it has spent from, the one it spends from now first. */
function selectAllFrom(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ budgetId: number }>(
      "SELECT budgetId FROM SpendsFrom WHERE accountId = ? GROUP BY budgetId ORDER BY max(since) DESC",
      accountId,
    )
    .toArray()
    .map((row) => row.budgetId);
}

export type { Change };
export {
  merge,
  save,
  selectCounting,
  forgetTold,
  selectTold,
  setTold,
  setToldDue,
  append,
  booksAt,
  booksOf,
  closeDays,
  from,
  isSetUp,
  ledgerMigrations as migrations,
  addOwn,
  selectAllFrom,
  selectEntry,
  selectFrom,
  setFrom,
};
