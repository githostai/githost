// The gone aspect's tables (gone_issues, gone_rows): the issues this Inbox was told are deleted, and what
// it held of each, to put back if the issue comes back.
//
// A row is set aside and put back whole, by the columns it has, so an aspect that gains a column needs
// nothing here. That's why this module reads, deletes and inserts rows of the aspects' tables named in
// SOURCES: it knows which rows are an issue's, and nothing of what's in them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/gone/0001-gone.sql";
import { isObject } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const goneMigrations: readonly Migration[] = [
  { aspect: "gone", version: 1, name: "gone", sql: migration0001 },
];

/** An issue, as the Inbox names one. */
interface IssueRef {
  readonly repoId: number;
  readonly number: number;
}

type Value = string | number | null;
/** A row of another aspect's table: its columns by name. */
type Row = Readonly<Record<string, Value>>;

/**
 * The tables that hold rows under a subject's key: that column, and the columns that name one row.
 *
 * A row set aside is a copy no later migration of its table reaches, for as long as its issue can come back
 * and a week more. A new column with a default needs nothing. A migration that rewrites what one of these
 * holds, renames a column, or adds one that must be given a value has to do the same to gone_rows: put
 * back as it was, the row would bring the old meaning with it, or not fit and be lost.
 */
const SOURCES = [
  { table: "threads", key: "key", id: ["key"] },
  { table: "slots", key: "key", id: ["key"] },
  { table: "asks", key: "key", id: ["key"] },
  { table: "session_acks", key: "key", id: ["key"] },
  { table: "put_back", key: "key", id: ["key"] },
  {
    table: "mention_pending",
    key: "slot_key",
    id: ["slot_key", "repo_id", "seq"],
  },
] as const;

type Source = (typeof SOURCES)[number];
/** What a kept row is of: a source's table, the issue's search entry, or a mute's label. */
type KeptOf = Source["table"] | "involved" | "mutes";

interface Mark {
  readonly state: Inbox.Stands;
  readonly at: number;
}

/** What this Inbox was last told of the issue; undefined when nothing. */
function selectMark(sql: SqlStorage, issue: IssueRef): Mark | undefined {
  return sql
    .exec<{ state: Inbox.Stands; at: number }>(
      "SELECT state, at FROM gone_issues WHERE repo_id = ? AND number = ?",
      issue.repoId,
      issue.number,
    )
    .toArray()[0];
}

function writeMark(sql: SqlStorage, issue: IssueRef, mark: Mark): void {
  sql.exec(
    "INSERT INTO gone_issues (repo_id, number, state, at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (repo_id, number) DO UPDATE SET state = excluded.state, at = excluded.at",
    issue.repoId,
    issue.number,
    mark.state,
    mark.at,
  );
}

/**
 * The keys an issue's rows are under: its own, and each watch's answer about it (slots-ops.ts keyOf),
 * found by the start of their keys.
 */
function keysOf(sql: SqlStorage, issue: IssueRef): readonly string[] {
  const own = String(issue.repoId) + "|Issue|";
  const from = own + "answer:";
  const to = own + "answer;";
  const answers = sql
    .exec<{ key: string }>(
      "SELECT key FROM slots WHERE key >= ?1 AND key < ?2 AND json_extract(subject, '$.number') = ?3 " +
        "UNION SELECT key FROM threads WHERE key >= ?1 AND key < ?2 AND json_extract(subject, '$.number') = ?3",
      from,
      to,
      issue.number,
    )
    .toArray();
  return [own + String(issue.number), ...answers.map((r) => r.key)];
}

/** Every row of a source's table under these keys, taken out of it. */
function takeRows(
  sql: SqlStorage,
  source: Source,
  keys: readonly string[],
): readonly Row[] {
  const where =
    " FROM " +
    source.table +
    " WHERE " +
    source.key +
    " IN (SELECT value FROM json_each(?))";
  const list = JSON.stringify(keys);
  const rows = sql
    .exec<Record<string, Value>>("SELECT *" + where, list)
    .toArray();
  if (rows.length > 0) sql.exec("DELETE" + where, list);
  return rows;
}

/** The columns that name one row, as gone_rows keys it. */
const idOf = (source: Source, row: Row): string =>
  source.id.map((c) => String(row[c])).join("\t");

/**
 * A row put back in its table, by the columns the table still has. One that's there again, or that no
 * longer fits, is left out.
 */
function putRow(sql: SqlStorage, table: Source["table"], row: Row): void {
  const has = new Set(
    sql.exec("SELECT * FROM " + table + " LIMIT 0").columnNames,
  );
  const columns = Object.keys(row).filter((c) => has.has(c));
  sql.exec(
    "INSERT OR IGNORE INTO " +
      table +
      " (" +
      columns.join(", ") +
      ") VALUES (" +
      columns.map(() => "?").join(", ") +
      ")",
    ...columns.map((c) => row[c] ?? null),
  );
}

/** Of these keys, the ones a line is under now. */
function liveOf(sql: SqlStorage, keys: readonly string[]): ReadonlySet<string> {
  const list = JSON.stringify(keys);
  return new Set(
    sql
      .exec<{ key: string }>(
        "SELECT key FROM slots WHERE key IN (SELECT value FROM json_each(?1)) " +
          "UNION SELECT key FROM threads WHERE key IN (SELECT value FROM json_each(?1))",
        list,
      )
      .toArray()
      .map((r) => r.key),
  );
}

interface KeptRow {
  readonly source: string;
  readonly id: string;
  readonly row: Row;
}

/** A row is kept for its issue: the newest under its id. */
function keep(
  sql: SqlStorage,
  issue: IssueRef,
  source: KeptOf,
  id: string,
  row: Row,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO gone_rows (repo_id, number, source, id, row) VALUES (?, ?, ?, ?, ?)",
    issue.repoId,
    issue.number,
    source,
    id,
    JSON.stringify(row),
  );
}

const isValue = (v: unknown): v is Value =>
  v === null || typeof v === "string" || typeof v === "number";

/** A row's columns as keep wrote them; undefined for text that isn't one. */
function rowOf(text: string): Row | undefined {
  const v = parseText(text);
  if (!isObject(v)) return undefined;
  const out: Record<string, Value> = {};
  for (const [k, x] of Object.entries(v)) if (isValue(x)) out[k] = x;
  return out;
}

/** What's kept of the issue, no longer kept. */
function takeKept(sql: SqlStorage, issue: IssueRef): readonly KeptRow[] {
  const rows = sql
    .exec<{ source: string; id: string; row: string }>(
      "SELECT source, id, row FROM gone_rows WHERE repo_id = ? AND number = ?",
      issue.repoId,
      issue.number,
    )
    .toArray();
  if (rows.length > 0)
    sql.exec(
      "DELETE FROM gone_rows WHERE repo_id = ? AND number = ?",
      issue.repoId,
      issue.number,
    );
  return rows.flatMap((r) => {
    const row = rowOf(r.row);
    return row === undefined ? [] : [{ source: r.source, id: r.id, row }];
  });
}

/** Up to `limit` issues last heard of before `before` go, with anything kept of them. How many went. */
function prune(sql: SqlStorage, before: number, limit: number): number {
  const gone = sql
    .exec<{ repoId: number; number: number }>(
      "SELECT repo_id AS repoId, number FROM gone_issues WHERE at < ? ORDER BY at LIMIT ?",
      before,
      limit,
    )
    .toArray();
  for (const issue of gone) {
    takeKept(sql, issue);
    sql.exec(
      "DELETE FROM gone_issues WHERE repo_id = ? AND number = ?",
      issue.repoId,
      issue.number,
    );
  }
  return gone.length;
}

/** When the oldest was heard of; undefined with none. */
function oldest(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ at: number }>("SELECT at FROM gone_issues ORDER BY at LIMIT 1")
    .toArray()[0]?.at;
}

export type { IssueRef, KeptRow, Mark, Row };
export {
  SOURCES,
  goneMigrations as migrations,
  idOf,
  keep,
  keysOf,
  liveOf,
  oldest,
  prune,
  putRow,
  selectMark,
  takeKept,
  takeRows,
  writeMark,
};
