// The templates aspect's table: template_start, one row while a repository's files are on their way.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/templates/0001-templates.sql";
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Templates from "./templates.ts";

const migrations: readonly Migration[] = [
  { aspect: "templates", version: 1, name: "templates", sql: migration0001 },
];

interface Row {
  readonly source: number;
  readonly sourceName: string;
  readonly everyBranch: boolean;
  readonly heads: readonly Templates.Head[];
  readonly reader: Acts.Id;
  readonly maker: Acts.Id;
  /** Null once it has failed. */
  readonly due: Repo.Millis | null;
  readonly why: string | null;
}

type Stored = {
  readonly source: number;
  readonly sourceName: string;
  readonly everyBranch: number;
  readonly heads: string;
  readonly reader: number;
  readonly maker: number;
  readonly due: number | null;
  readonly why: string | null;
};

function select(sql: SqlStorage): Row | undefined {
  const row = sql
    .exec<Stored>(
      "SELECT source, source_name AS sourceName, every_branch AS everyBranch, heads, reader, maker, due, why " +
        "FROM template_start",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        everyBranch: row.everyBranch === 1,
        // Written by `put` alone.
        heads: JSON.parse(row.heads) as readonly Templates.Head[],
      };
}

/** The row whole: a start, or another try of one. */
function put(sql: SqlStorage, row: Row): void {
  sql.exec(
    "INSERT OR REPLACE INTO template_start (one, source, source_name, every_branch, heads, reader, maker, due, why) " +
      "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.source,
    row.sourceName,
    row.everyBranch ? 1 : 0,
    JSON.stringify(row.heads),
    row.reader,
    row.maker,
    row.due,
    row.why,
  );
}

function setDue(sql: SqlStorage, due: Repo.Millis): void {
  sql.exec("UPDATE template_start SET due = ?, why = NULL", due);
}

function setFailed(sql: SqlStorage, why: string): void {
  sql.exec("UPDATE template_start SET due = NULL, why = ?", why);
}

function remove(sql: SqlStorage): void {
  sql.exec("DELETE FROM template_start");
}

export type { Row };
export { migrations, put, remove, select, setDue, setFailed };
