// The said aspect's table (migrations/said). Every read is one index range, a page at most.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0005 from "../../migrations/said/0005-tables.sql";
import migration0006 from "../../migrations/said/0006-no-path.sql";
import migration0007 from "../../migrations/said/0007-when-said.sql";
import type * as Repo from "../repo/repo.ts";
import type { Issue, Removed } from "../tenant/status/status.ts";
import type { Names } from "./said-names-ops.ts";
import * as Said from "./said.ts";

const migrations: readonly Migration[] = [
  { aspect: "said", version: 5, name: "tables", sql: migration0005 },
  { aspect: "said", version: 6, name: "no-path", sql: migration0006 },
  { aspect: "said", version: 7, name: "when-said", sql: migration0007 },
];

type SaidRow = {
  readonly seq: number;
  readonly homeId: number;
  readonly statusId: number;
  readonly agentId: number;
  readonly at: number;
  readonly text: string;
  readonly number: number | null;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
  readonly names: string | null;
  readonly visibility: string | null;
  readonly first: string | null;
};

/**
 * A copy with what its words name, and who could read all of it when it was said: undefined where that
 * isn't known.
 */
interface Kept {
  readonly seq: number;
  readonly said: Said.Val;
  readonly names: Names | undefined;
  readonly visibility: Repo.Visibility | undefined;
}

const VISIBILITIES: readonly Repo.Visibility[] = [
  "public",
  "internal",
  "private",
];

const COLUMNS =
  "seq, home_id AS homeId, status_id AS statusId, agent_id AS agentId, at, text, " +
  "issue_number AS number, removed_by AS removedBy, removed_at AS removedAt, names, visibility, first";

function fromRow(row: SaidRow): Said.Val {
  return {
    homeId: row.homeId,
    statusId: row.statusId,
    agentId: row.agentId,
    at: row.at,
    text: row.text,
    issue: row.number === null ? null : { number: row.number },
    // This column's own writer, insert() below.
    first: row.first === null ? null : (JSON.parse(row.first) as Issue),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

const keptOf = (row: SaidRow): Kept => ({
  seq: row.seq,
  said: fromRow(row),
  names:
    row.names === null
      ? undefined
      : row.names === ""
        ? "hidden"
        : // This column's own writer, insert() below.
          (JSON.parse(row.names) as number[]),
  visibility: VISIBILITIES.find((v) => v === row.visibility),
});

/** Keep the copy, as the newest its agent said here; nothing where it's here already, or removed. */
function insert(
  sql: SqlStorage,
  agentId: number,
  def: Said.Def,
  {
    names,
    visibility,
  }: { readonly names: Names; readonly visibility: Repo.Visibility | null },
): void {
  if (select(sql, def) !== undefined) return;
  sql.exec(
    "UPDATE said SET newest = 0 WHERE agent_id = ? AND newest = 1",
    agentId,
  );
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, names, visibility, first) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    def.homeId,
    def.statusId,
    agentId,
    def.at,
    def.text,
    def.issue?.number ?? null,
    names === "hidden" ? "" : JSON.stringify(names),
    visibility,
    def.first === null ? null : JSON.stringify(def.first),
  );
}

function select(sql: SqlStorage, ref: Said.Ref): Kept | undefined {
  const row = sql
    .exec<SaidRow>(
      "SELECT " + COLUMNS + " FROM said WHERE home_id = ? AND status_id = ?",
      ref.homeId,
      ref.statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : keptOf(row);
}

/**
 * Empty the words, keeping the place; the first removal stands. One the repository hasn't been given
 * yet is recorded as removed, so a copy still on its way isn't kept when it arrives.
 */
function remove(
  sql: SqlStorage,
  ref: Said.Ref,
  agentId: number,
  removed: Removed,
): void {
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, newest, removed_by, removed_at) " +
      "VALUES (?, ?, ?, ?, '', 0, ?, ?) ON CONFLICT (home_id, status_id) DO UPDATE SET " +
      "text = '', removed_by = excluded.removed_by, removed_at = excluded.removed_at " +
      "WHERE removed_at IS NULL",
    ref.homeId,
    ref.statusId,
    agentId,
    removed.at,
    removed.by,
    removed.at,
  );
}

/**
 * The same of a copy a restore brought back, which has a number of its own (Said.RESTORED): the one
 * its agent said then. One range of said_agent.
 */
function removeRestored(
  sql: SqlStorage,
  said: {
    readonly homeId: number;
    readonly agentId: number;
    readonly at: number;
  },
  removed: Removed,
): void {
  sql.exec(
    "UPDATE said SET text = '', removed_by = ?, removed_at = ? WHERE agent_id = ? AND at = ? " +
      "AND home_id = ? AND status_id >= ? AND removed_at IS NULL",
    removed.by,
    removed.at,
    said.agentId,
    said.at,
    said.homeId,
    Said.RESTORED,
  );
}

/** The repositories a status names, and the issue it names first in another, as a restore changes them. */
interface SaidNaming {
  readonly names: readonly number[];
  readonly first: Issue | null;
}

/** By its row; undefined for one that isn't here, or whose names aren't a list. */
function selectNames(sql: SqlStorage, seq: number): SaidNaming | undefined {
  const row = sql
    .exec<SaidRow>("SELECT " + COLUMNS + " FROM said WHERE seq = ?", seq)
    .toArray()[0];
  if (row === undefined) return undefined;
  const { names, said } = keptOf(row);
  return names === undefined || names === "hidden"
    ? undefined
    : { names, first: said.first };
}

function updateNames(
  sql: SqlStorage,
  seq: number,
  { names, first }: SaidNaming,
): void {
  sql.exec(
    "UPDATE said SET names = ?, first = ? WHERE seq = ?",
    JSON.stringify(names),
    first === null ? null : JSON.stringify(first),
    seq,
  );
}

/** The index range an `of` reads: a condition and what it binds. */
function rangeOf(of: Said.Of): readonly [string, readonly SqlStorageValue[]] {
  switch (of.kind) {
    case "issue":
      return ["issue_number = ?", [of.number]];
    case "agent":
      return ["agent_id = ?", [of.agentId]];
    case "newest":
      return ["newest = 1", []];
    case "all":
      return ["TRUE", []];
  }
}

/** Newest first, at most `limit`, each with its place. */
function list(sql: SqlStorage, q: Said.Query): readonly Kept[] {
  const [where, binds] = rangeOf(q.of);
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said WHERE " +
        where +
        " AND seq < ? ORDER BY seq DESC LIMIT ?",
      ...binds,
      q.before ?? Number.MAX_SAFE_INTEGER,
      q.limit,
    )
    .toArray()
    .map(keptOf);
}

/** Each agent's newest here said after `since`, newest first: one range of said_newest. */
function newestSince(
  sql: SqlStorage,
  since: number,
  limit: number,
): readonly Kept[] {
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_newest WHERE newest = 1 ORDER BY seq DESC LIMIT ?",
      limit,
    )
    .toArray()
    .filter((row) => row.at > since)
    .map(keptOf);
}

/** What one agent said here before `before` and after `since`, newest first: one range of said_agent. */
function beforeOf(
  sql: SqlStorage,
  agentId: number,
  before: number,
  since: number,
  limit: number,
): readonly Kept[] {
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_agent WHERE agent_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
      agentId,
      before,
      limit,
    )
    .toArray()
    .filter((row) => row.at > since)
    .map(keptOf);
}

export type { Kept };
export {
  beforeOf,
  insert,
  list,
  migrations,
  newestSince,
  remove,
  removeRestored,
  select,
  selectNames,
  updateNames,
};
