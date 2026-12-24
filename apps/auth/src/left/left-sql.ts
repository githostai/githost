// The left aspect's SQL, at a retired agent's object: what its machine couldn't save (left.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Inbound from "@githost/lib/inbound";
import initial0001 from "../../migrations/left/0001-initial.sql";
import missing0002 from "../../migrations/left/0002-missing.sql";
import type * as Left from "./left.ts";

const migrations: readonly Migration[] = [
  { aspect: "left", version: 1, name: "initial", sql: initial0001 },
  { aspect: "left", version: 2, name: "missing", sql: missing0002 },
];

type LeftRow = {
  readonly id: number;
  readonly folder: string;
  readonly runner: string;
  readonly repository: string | null;
  readonly why: string;
  readonly name: string | null;
  readonly bytes: number | null;
  readonly files: number | null;
  readonly missing: string | null;
  readonly tries: number;
  readonly openTo: string | null;
  readonly ours: number;
  readonly passedTo: number | null;
  readonly openToLogin: string | null;
  readonly goesAt: number | null;
};

const COLUMNS =
  "id, folder, runner, repository, why, name, bytes, files, missing, tries, openTo, ours, passedTo, openToLogin, goesAt";

function idsOf(text: string): readonly number[] {
  const value: unknown = JSON.parse(text);
  const ids = Array.isArray(value)
    ? value.filter((v): v is number => typeof v === "number")
    : [];
  if (!Array.isArray(value) || ids.length !== value.length)
    throw new Error("left row: malformed openTo");
  return ids;
}

function missingOf(text: string | null): Left.Missing | null {
  if (text === null) return null;
  const missing = Inbound.leftMissingOf(JSON.parse(text));
  if (missing === undefined) throw new Error("left row: malformed missing");
  return missing;
}

function fromRow(row: LeftRow): Left.Val {
  const { name, bytes, files } = row;
  return {
    id: row.id,
    folder: row.folder,
    runner: row.runner,
    repository: row.repository,
    why: row.why,
    download:
      name === null || bytes === null || files === null
        ? null
        : { name, bytes, files, missing: missingOf(row.missing) },
    tries: row.tries,
    openTo: row.openTo === null ? null : idsOf(row.openTo),
    ours: row.ours === 1,
    passedTo: row.passedTo,
    openToLogin: row.openToLogin,
    goesAt: row.goesAt,
  };
}

/** What's left, repositories first: at most 50 rows, what a retire's answer may name (MAX_KEPT, the runner's queue). */
function selectAll(sql: SqlStorage): readonly Left.Val[] {
  return sql
    .exec<LeftRow>(`SELECT ${COLUMNS} FROM LeftWork`)
    .toArray()
    .map(fromRow)
    .sort((a, b) => {
      const none = a.repository === null;
      if (none !== (b.repository === null)) return none ? 1 : -1;
      return a.folder < b.folder ? -1 : 1;
    });
}

function select(sql: SqlStorage, folder: string): Left.Val | undefined {
  const row = sql
    .exec<LeftRow>(`SELECT ${COLUMNS} FROM LeftWork WHERE folder = ?`, folder)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

function selectById(sql: SqlStorage, id: number): Left.Val | undefined {
  const row = sql
    .exec<LeftRow>(`SELECT ${COLUMNS} FROM LeftWork WHERE id = ?`, id)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** One as the machine said it. Said again, who was told and when it goes stay as they were. */
function put(
  sql: SqlStorage,
  left: Pick<
    Left.Val,
    "folder" | "runner" | "repository" | "why" | "download" | "tries"
  >,
): void {
  const { download } = left;
  sql.exec(
    "INSERT INTO LeftWork (folder, runner, repository, why, name, bytes, files, missing, tries) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (folder) DO UPDATE SET runner = excluded.runner, " +
      "repository = excluded.repository, why = excluded.why, name = excluded.name, bytes = excluded.bytes, " +
      "files = excluded.files, missing = excluded.missing, tries = excluded.tries",
    left.folder,
    left.runner,
    left.repository,
    left.why,
    download?.name ?? null,
    download?.bytes ?? null,
    download?.files ?? null,
    download?.missing == null ? null : JSON.stringify(download.missing),
    left.tries,
  );
}

function setTold(
  sql: SqlStorage,
  folder: string,
  told: {
    readonly openTo: readonly number[];
    readonly ours: boolean;
    readonly passedTo: number | null;
    readonly login: string | null;
    readonly goesAt: number | null;
  },
): void {
  sql.exec(
    "UPDATE LeftWork SET openTo = ?, ours = ?, passedTo = ?, openToLogin = ?, goesAt = ? WHERE folder = ?",
    JSON.stringify(told.openTo),
    told.ours ? 1 : 0,
    told.passedTo,
    told.login,
    told.goesAt,
    folder,
  );
}

function remove(sql: SqlStorage, folder: string): void {
  sql.exec("DELETE FROM LeftWork WHERE folder = ?", folder);
}

export { migrations, put, remove, select, selectAll, selectById, setTold };
