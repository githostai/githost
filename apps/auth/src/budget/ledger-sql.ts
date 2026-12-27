// The ledger aspect's DO SQL (migrations/ledger), at an agent's own object: its
// budget's entries, and whose budget it spends from. The entries are added up in memory (ledger.ts)
// the first time they're asked for after the object wakes, and kept added up as more are written: a
// budget is asked before every call its agents make, and reading it whole each time would cost more
// than the calls.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import { HttpError } from "@githost/lib/http-error";
import { countItems, meterPart } from "@githost/lib/row-meter-part";
import type { RowCeiling } from "@githost/lib/route-table";
import type * as Account from "../account/account.ts";
import migration0003 from "../../migrations/ledger/0003-tables.sql";
import marks0001 from "../../migrations/ledger-marks/0001-marks.sql";
import carry0001 from "../../migrations/ledger-carry/0001-carry.sql";
import asks0001 from "../../migrations/ledger-asks/0001-asks.sql";
import spentOn0001 from "../../migrations/ledger-spent-on/0001-spent-on.sql";
import used0001 from "../../migrations/ledger-used/0001-used.sql";
import gather0001 from "../../migrations/ledger-gather/0001-gather.sql";
import * as Ledger from "./ledger.ts";

/** The ledger aspect's migrations, spread into the Domain's list. Append only. */
const ledgerMigrations: readonly Migration[] = [
  { aspect: "ledger", version: 3, name: "tables", sql: migration0003 },
  // How far each container's reports are counted: a column of SpendTold, an aspect of its own.
  { aspect: "ledger-marks", version: 1, name: "marks", sql: marks0001 },
  // What closed days add up to, so a wake reads only the days since (githost/githost#357).
  { aspect: "ledger-carry", version: 1, name: "carry", sql: carry0001 },
  // Which person a line asks for money (githost#730): a column of SpendTold.
  { aspect: "ledger-asks", version: 1, name: "asks", sql: asks0001 },
  // What it spent since its home was told, by goal (githost#388): a column of SpendTold.
  {
    aspect: "ledger-spent-on",
    version: 1,
    name: "spent-on",
    sql: spentOn0001,
  },
  // When it last used Claude (githost#910): a column of SpendTold.
  { aspect: "ledger-used", version: 1, name: "used", sql: used0001 },
  // Taking back what a whole team hasn't spent (githost#1139): the walk's own tables (gather-sql.ts).
  { aspect: "ledger-gather", version: 1, name: "gather", sql: gather0001 },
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
  /** What of `own` its home hasn't been told, by goal. */
  readonly spentOn: Ledger.SpentOn;
  /** When it last used Claude; null: not known. */
  readonly usedAt: number | null;
}

// Written by `save` alone.
const spentOnOf = (text: string | null | undefined): Ledger.SpentOn =>
  JSON.parse(text ?? "{}") as Ledger.SpentOn;

function selectTold(sql: SqlStorage, accountId: number): SpendTold | undefined {
  const row = sql
    .exec<{
      toldAt: number | null;
      said: string | null;
      dueAt: number | null;
      own: number;
      ownSince: number | null;
      spentOn: string | null;
      usedAt: number | null;
    }>(
      "SELECT toldAt, said, dueAt, own, ownSince, spentOn, usedAt FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { ...row, spentOn: spentOnOf(row.spentOn) };
}

/** What was told, and when: with it, what it was told it spent it on. */
function setTold(
  sql: SqlStorage,
  accountId: number,
  toldAt: number,
  said: string,
): void {
  sql.exec(
    "INSERT INTO SpendTold (accountId, toldAt, said) VALUES (?, ?, ?) ON CONFLICT (accountId) " +
      "DO UPDATE SET toldAt = excluded.toldAt, said = excluded.said, spentOn = NULL",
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

/** A line that asks a person for money for this agent: whose, and what it says. */
interface Ask {
  readonly to: number;
  readonly news: "low" | "exhausted";
}

/** The line that asks a person for money for it now; undefined when none does. */
function selectAsk(sql: SqlStorage, accountId: number): Ask | undefined {
  const asks = sql
    .exec<{ asks: string | null }>(
      "SELECT asks FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0]?.asks;
  // Written by setAsk alone.
  return asks === undefined || asks === null
    ? undefined
    : (JSON.parse(asks) as Ask);
}

function setAsk(
  sql: SqlStorage,
  accountId: number,
  ask: Ask | undefined,
): void {
  sql.exec(
    "INSERT INTO SpendTold (accountId, asks) VALUES (?, ?) ON CONFLICT (accountId) " +
      "DO UPDATE SET asks = excluded.asks",
    accountId,
    ask === undefined ? null : JSON.stringify(ask),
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
  readonly marks: Marks;
  readonly spentOn: Ledger.SpentOn;
}

/** The last report counted of each container's, by its stream: {stream: seq}. */
type Marks = Readonly<Record<string, number>>;

/** What a change to the ledger writes with the sums, on their one row. */
interface Change {
  /** What the agent itself spent more. */
  readonly own?: number | undefined;
  /** All it spent since its home was told, by goal, `own` included. */
  readonly spentOn?: Ledger.SpentOn | undefined;
  /** The newest of those calls to Claude. */
  readonly usedAt?: number | undefined;
  readonly runs?: readonly Ledger.Run[] | undefined;
  readonly counted?: readonly string[] | undefined;
  readonly marks?: Marks | undefined;
}

function selectCounting(sql: SqlStorage, accountId: number): Counting {
  const row = sql
    .exec<{
      runs: string | null;
      counted: string | null;
      marks: string | null;
      spentOn: string | null;
    }>(
      "SELECT runs, counted, marks, spentOn FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return {
    runs: JSON.parse(row?.runs ?? "[]") as readonly Ledger.Run[],
    counted:
      row === undefined || row.counted === null
        ? undefined
        : (JSON.parse(row.counted) as readonly string[]),
    marks: JSON.parse(row?.marks ?? "{}") as Marks,
    spentOn: spentOnOf(row?.spentOn),
  };
}

/** Write the marks alone, for what's counted or let go with no change to the ledger: one row. */
function setMarks(sql: SqlStorage, accountId: number, marks: Marks): void {
  sql.exec(
    "INSERT INTO SpendTold (accountId, marks) VALUES (?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET marks = excluded.marks",
    accountId,
    JSON.stringify(marks),
  );
}

/** Write what stands beside the entries, and `change`: one row. In the caller's transaction. */
function save(
  context: Account.Context,
  books: Ledger.Books,
  { own = 0, spentOn, usedAt, runs, counted, marks }: Change = {},
): void {
  const now = Date.now();
  const { rev } = context.sql
    .exec<{ rev: number }>(
      "INSERT INTO SpendTold (accountId, own, ownSince, spentOn, usedAt, runs, counted, marks, books, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1) " +
        "ON CONFLICT (accountId) DO UPDATE SET own = own + excluded.own, " +
        "ownSince = coalesce(ownSince, excluded.ownSince), spentOn = coalesce(excluded.spentOn, spentOn), " +
        "usedAt = CASE WHEN usedAt > excluded.usedAt THEN usedAt ELSE coalesce(excluded.usedAt, usedAt) END, runs = coalesce(excluded.runs, runs), " +
        "counted = coalesce(excluded.counted, counted), marks = coalesce(excluded.marks, marks), books = excluded.books, rev = rev + 1 RETURNING rev",
      context.entity.accountId,
      own,
      own > 0 ? now : null,
      spentOn === undefined ? null : JSON.stringify(spentOn),
      usedAt ?? null,
      runs === undefined ? null : JSON.stringify(runs),
      counted === undefined ? null : JSON.stringify(counted),
      marks === undefined ? null : JSON.stringify(marks),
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

/** The newest close, or the newest before `before`; null: none. */
function selectClose(
  sql: SqlStorage,
  accountId: number,
  before = Number.MAX_SAFE_INTEGER,
): Ledger.Carry | null {
  const row = sql
    .exec<{ books: string }>(
      "SELECT books FROM LedgerClose WHERE accountId = ? AND until < ? ORDER BY until DESC LIMIT 1",
      accountId,
      before,
    )
    .toArray()[0];
  return row === undefined ? null : (JSON.parse(row.books) as Ledger.Carry);
}

/** The entries from `from` up to `until`, in the order they're added up: through Ledger_order. */
function* entriesBetween(
  sql: SqlStorage,
  accountId: number,
  from: number,
  until = Number.MAX_SAFE_INTEGER,
): Generator<Ledger.Entry> {
  for (const row of sql.exec<EntryRow>(
    "SELECT " +
      COLUMNS +
      " FROM Ledger WHERE accountId = ? AND at >= ? AND at < ? ORDER BY at, id",
    accountId,
    from,
    until,
  ))
    yield fromRow(row);
}

/**
 * What adding the ledger up may read, for each entry since its newest close. Counted as a part of its own,
 * out of what each route and message is held to: which of them finds the object just woken is chance, and
 * how many entries the open days hold follows how many agents, sessions and models spent in them.
 */
const BOOKS_ROWS: RowCeiling = {
  read: 6,
  written: 0,
  each: { read: 1, written: 0, most: 10_000 },
};

/**
 * This account's ledger, added up. A read of one row, or, once the object wakes, of its newest close and
 * the entries since: the days no spend can still come into are closed (closeDay), so that's two or three
 * days of them, however old the ledger is.
 */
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
  const books = meterPart("books", () => addedUp(sql, accountId), BOOKS_ROWS);
  kept.set(storage, { books, rev });
  return books;
}

/** The ledger's newest close and every entry since, added up. */
function addedUp(sql: SqlStorage, accountId: number): Ledger.Books {
  const books = Ledger.newBooks(accountId, selectClose(sql, accountId));
  let entries = 0;
  for (const e of entriesBetween(sql, accountId, books.until)) {
    Ledger.add(books, e);
    entries++;
  }
  countItems(entries);
  const was = sql
    .exec<{ books: string | null }>(
      "SELECT books FROM SpendTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0]?.books;
  // None until its standing is first kept (the other SpendTold writes leave it out): the entries
  // still say it all.
  if (was !== undefined && was !== null)
    Ledger.restand(books, JSON.parse(was) as Ledger.Standing);
  return books;
}

/**
 * The ledger as it was before `before`, for a page of its past: the close before it and the entries since,
 * a day of them at most.
 */
function booksBefore(context: Account.Context, before: number): Ledger.Books {
  const { sql } = context;
  const { accountId } = context.entity;
  const books = Ledger.newBooks(accountId, selectClose(sql, accountId, before));
  for (const e of entriesBetween(sql, accountId, books.until, before))
    Ledger.add(books, e);
  return books;
}

/** What an agent spent from here on the days closed, by what (LedgerCarried). */
type CarriedBy = "day" | "model" | "session" | "goal" | "rule";

/** One carried sum. */
type Carried = {
  readonly key: string;
  readonly model: string;
  readonly microUsd: number;
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
  readonly firstAt: number;
  readonly lastAt: number;
};

const CARRIED =
  "key, model, microUsd, uncached, cached, output, firstAt, lastAt";

/** An agent's carried sums by `by`: those of `key` alone, or every one of them where `key` is undefined. */
function selectCarried(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
  by: CarriedBy,
  key?: string,
): Carried[] {
  return key === undefined
    ? sql
        .exec<Carried>(
          "SELECT " +
            CARRIED +
            " FROM LedgerCarried WHERE accountId = ? AND agentId = ? AND by = ?",
          accountId,
          agentId,
          by,
        )
        .toArray()
    : sql
        .exec<Carried>(
          "SELECT " +
            CARRIED +
            " FROM LedgerCarried WHERE accountId = ? AND agentId = ? AND by = ? AND key = ?",
          accountId,
          agentId,
          by,
          key,
        )
        .toArray();
}

/** An agent's carried sums by `by` for each of `keys` (a page of them, as a question names). */
function selectCarriedKeys(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
  by: CarriedBy,
  keys: readonly string[],
): Carried[] {
  return sql
    .exec<Carried>(
      "SELECT " +
        CARRIED +
        " FROM LedgerCarried WHERE accountId = ? AND agentId = ? AND by = ? AND key IN (SELECT value FROM json_each(?))",
      accountId,
      agentId,
      by,
      JSON.stringify(keys),
    )
    .toArray();
}

/** An agent's carried days from `since` on, newest first: `limit` at most. */
function selectCarriedDays(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
  since: string,
  limit: number,
): Carried[] {
  return sql
    .exec<Carried>(
      "SELECT " +
        CARRIED +
        " FROM LedgerCarried WHERE accountId = ? AND agentId = ? AND by = 'day' AND key >= ? " +
        "ORDER BY key DESC LIMIT ?",
      accountId,
      agentId,
      since,
      limit,
    )
    .toArray();
}

/** The `limit` goals or rules an agent spent most on, as carried: through LedgerCarried_most. */
function selectCarriedMost(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
  by: "goal" | "rule",
  limit: number,
): Carried[] {
  return sql
    .exec<Carried>(
      "SELECT " +
        CARRIED +
        " FROM LedgerCarried WHERE accountId = ? AND agentId = ? AND by = ? ORDER BY microUsd DESC LIMIT ?",
      accountId,
      agentId,
      by,
      limit,
    )
    .toArray();
}

/** The agents with spends carried here past `after`, in id order: a row read for each. */
function selectCarriedAgents(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): number[] {
  const ids: number[] = [];
  let last = after;
  while (ids.length < limit) {
    const next = sql
      .exec<{ agentId: number }>(
        "SELECT agentId FROM LedgerCarried WHERE accountId = ? AND agentId > ? ORDER BY agentId LIMIT 1",
        accountId,
        last,
      )
      .toArray()[0]?.agentId;
    if (next === undefined) break;
    ids.push(next);
    last = next;
  }
  return ids;
}

/**
 * Add the spends `src` names (a CTE of accountId, agentId, at, lastAt, microUsd, session, goal, rule, model,
 * uncached, cached, output) to the carried sums: five statements, a row for each agent's day and model,
 * model, session and model, goal and rule among them.
 */
function carry(sql: SqlStorage, src: string, ...params: unknown[]): void {
  const sums =
    "-sum(microUsd), sum(uncached), sum(cached), sum(output), min(at), max(lastAt) FROM src";
  for (const [by, key, model, where] of [
    ["day", "date(at / 1000, 'unixepoch')", "coalesce(model, '')", ""],
    ["model", "''", "coalesce(model, '')", ""],
    ["session", "session", "coalesce(model, '')", " WHERE session IS NOT NULL"],
    ["goal", "coalesce(goal, '')", "''", ""],
    ["rule", "rule", "''", " WHERE rule IS NOT NULL"],
  ] as const)
    sql
      .exec(
        src +
          " INSERT INTO LedgerCarried (accountId, agentId, by, key, model, microUsd, uncached, cached, output, firstAt, lastAt) " +
          "SELECT accountId, agentId, '" +
          by +
          "', " +
          key +
          ", " +
          model +
          ", " +
          sums +
          where +
          " GROUP BY accountId, agentId, 4, 5 " +
          "ON CONFLICT (accountId, agentId, by, key, model) DO UPDATE SET microUsd = microUsd + excluded.microUsd, " +
          "uncached = uncached + excluded.uncached, cached = cached + excluded.cached, output = output + excluded.output, " +
          "firstAt = min(firstAt, excluded.firstAt), lastAt = max(lastAt, excluded.lastAt) RETURNING agentId",
        ...params,
      )
      .toArray();
}

/**
 * Close the oldest day not closed yet, if it ended before `before`: what it adds up to is kept (LedgerClose,
 * LedgerCarried), and a wake starts from there. Its entries stay, for the ledger page. A day's entries
 * read, and a row written for each agent's day, goal and rule in it. True when there's another to close.
 */
function closeDay(context: Account.Context, before: number): boolean {
  const { sql, storage } = context;
  const { accountId } = context.entity;
  const from = selectClose(sql, accountId)?.until ?? 0;
  const first = sql
    .exec<{ at: number }>(
      "SELECT at FROM Ledger WHERE accountId = ? AND at >= ? ORDER BY at, id LIMIT 1",
      accountId,
      from,
    )
    .toArray()[0]?.at;
  if (first === undefined) return false;
  const until = (Math.floor(first / Ledger.DAY_MS) + 1) * Ledger.DAY_MS;
  if (until > before) return false;
  storage.transactionSync(() => {
    const books = Ledger.newBooks(accountId, selectClose(sql, accountId));
    for (const e of entriesBetween(sql, accountId, from, until))
      Ledger.add(books, e);
    sql.exec(
      "INSERT INTO LedgerClose (accountId, until, books) VALUES (?, ?, ?)",
      accountId,
      until,
      JSON.stringify(Ledger.carryOf(books, until)),
    );
    carry(
      sql,
      "WITH src AS (SELECT accountId, agentId, at, coalesce(lastAt, at) AS lastAt, microUsd, session, goal, rule, model, " +
        "uncached, cached, output FROM Ledger WHERE accountId = ? AND at >= ? AND at < ? AND kind = 'spend')",
      accountId,
      from,
      until,
    );
  });
  kept.delete(storage);
  return (
    sql
      .exec(
        "SELECT 1 FROM Ledger WHERE accountId = ? AND at >= ? AND at < ? LIMIT 1",
        accountId,
        until,
        before,
      )
      .toArray().length > 0
  );
}

/**
 * What `agentId` spent from here on one goal or rule, the days closed and since; undefined: nothing.
 * A row read, and the open days held.
 */
function usedOn(
  context: Account.Context,
  agentId: number,
  by: "goal" | "rule",
  key: string,
): { readonly microUsd: number; readonly lastAt: number } | undefined {
  const books = booksOf(context);
  const all = [
    ...selectCarried(context.sql, books.self, agentId, by, key),
    ...Ledger.usedBy(books, agentId, (u) => u[by] === key),
  ];
  if (all.length === 0) return undefined;
  return {
    microUsd: all.reduce((sum, u) => sum + u.microUsd, 0),
    lastAt: Math.max(...all.map((u) => u.lastAt)),
  };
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
  const [{ at } = { at: since }] = context.sql
    .exec<{ at: number }>(
      "INSERT INTO Ledger (accountId, id, kind, at, lastAt, microUsd, agentId, session, goal, rule, model, uncached, cached, output) " +
        "VALUES (?, ?, 'spend', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, id) DO UPDATE SET " +
        "lastAt = max(coalesce(lastAt, at), excluded.lastAt), microUsd = microUsd + excluded.microUsd, " +
        "uncached = uncached + excluded.uncached, cached = cached + excluded.cached, " +
        "output = output + excluded.output RETURNING at",
      context.entity.accountId,
      id,
      // A total begun on a day closed since starts where the open days do; one there already stays.
      Math.max(since, books.until),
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
  if (at < books.until) carryLate(context, books, at, e);
  Ledger.add(books, at < books.until ? { ...e, at } : e);
}

/**
 * A running total told late, to a day closed already (one row, written then): what it adds goes into the
 * newest close and the carried sums too, since a wake reads those and not the day. The closes before the
 * newest aren't changed: only the ledger page reads them (booksBefore), for a closed day's lines, whose
 * running "after" can then be short by what came late. Nothing that limits or tells spend reads them.
 */
function carryLate(
  context: Account.Context,
  books: Ledger.Books,
  at: number,
  e: Ledger.Entry,
): void {
  const { sql } = context;
  const { accountId } = context.entity;
  sql.exec(
    "UPDATE LedgerClose SET books = json_set(books, '$.spent', json_extract(books, '$.spent') - ?2, " +
      "'$.sum', json_extract(books, '$.sum') + ?2) WHERE accountId = ?1 AND until = ?3",
    accountId,
    e.microUsd,
    books.until,
  );
  if (books.carry !== null)
    books.carry = {
      ...books.carry,
      spent: books.carry.spent - e.microUsd,
      sum: books.carry.sum + e.microUsd,
    };
  books.carried.delete(e.agentId);
  carry(
    sql,
    "WITH src (accountId, agentId, at, lastAt, microUsd, session, goal, rule, model, uncached, cached, output) " +
      "AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?))",
    accountId,
    e.agentId,
    at,
    e.at,
    e.microUsd,
    e.session,
    e.goal,
    e.rule,
    e.model,
    e.uncached,
    e.cached,
    e.output,
  );
}

/** Write an entry; false when it's here already, whatever it says. In the caller's transaction. */
function append(context: Account.Context, given: Ledger.Entry): boolean {
  const books = booksOf(context);
  // Nothing comes into a closed day: what's told after it closed counts as of the days still open.
  const e = given.at < books.until ? { ...given, at: books.until } : given;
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

/** Whose budget this agent spends from; undefined: it isn't set up. */
function selectFrom(sql: SqlStorage, accountId: number): number | undefined {
  return sql
    .exec<{ budgetId: number }>(
      "SELECT budgetId FROM SpendsFrom WHERE accountId = ? ORDER BY since DESC LIMIT 1",
      accountId,
    )
    .toArray()[0]?.budgetId;
}

/** Since when this agent has spent from the budget it spends from now. */
function fromSince(context: Account.Context): number {
  return (
    context.sql
      .exec<{ since: number | null }>(
        "SELECT max(since) AS since FROM SpendsFrom WHERE accountId = ?",
        context.entity.accountId,
      )
      .one().since ?? 0
  );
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
  return (
    sql
      .exec<{ budgetId: number }>(
        "SELECT budgetId FROM SpendsFrom WHERE accountId = ? ORDER BY since DESC",
        accountId,
      )
      .toArray()
      .map((row) => row.budgetId)
      // Each once, where it was newest: read in the key's order, so nothing is sorted.
      .filter((id, i, all) => all.indexOf(id) === i)
  );
}

export type { Ask, Carried, CarriedBy, Change, Marks };
export {
  usedOn,
  booksBefore,
  closeDay,
  selectCarried,
  selectCarriedAgents,
  selectCarriedDays,
  selectCarriedKeys,
  selectCarriedMost,
  merge,
  save,
  selectCounting,
  setMarks,
  forgetTold,
  selectTold,
  setTold,
  setToldDue,
  append,
  booksOf,
  from,
  fromSince,
  isSetUp,
  ledgerMigrations as migrations,
  selectAllFrom,
  selectAsk,
  setAsk,
  selectEntry,
  selectFrom,
  setFrom,
};
