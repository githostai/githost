// The export aspect's tables (migrations/export) and its snapshot.
// One snapshot is open at a time; a new one replaces it.
//
// The moment: in one transaction, each exported table's moment is fixed and triggers are installed,
// so from then on the first change to a row that existed (an update, a delete, or an insert that a
// REPLACE or upsert turns into one) first saves the row as it was into `_x_o_<table>`.
// - A rowid table's moment is its highest rowid. A page is the live rows up to it, each replaced by
//   its saved copy if it has one. Later inserts get higher rowids (SQLite gives max + 1, and
//   AUTOINCREMENT never reuses), so paging up to the moment leaves them out.
// - A table WITHOUT ROWID has no such bound, so its moment is kept by its primary key (githost#662):
//   its saved rows are keyed as it is, and `_x_n_<table>` logs each key that came into it after the
//   moment. For a key, the moment's row is its saved row if it has one; else none, if the key is
//   logged; else the live row. A page is the live rows whose key is neither, with the saved rows,
//   in key order.
// Storage grows only by the rows changed meanwhile. The start reads no table's rows: how many each
// held at the moment, and whom they name, is counted after it a step at a time (prepareStep), over
// the same rows the pages serve.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import {
  hasTable,
  type Migration,
  migrationKeys,
  type MigrationRef,
} from "@githost/lib/migrate";
import migration0001 from "../../migrations/export/0001-exports.sql";
import migration0002 from "../../migrations/export/0002-progress.sql";
import { EMPTIED, EXPORTED, NOT_EXPORTED } from "./export-tables.ts";
import { accountsIn, GHOST_ID, JSON_SHAPES } from "./export-named.ts";
import {
  PAGE_BYTES,
  PAGE_ROWS,
  PEOPLE,
  PEOPLE_PAGE,
  PREPARE_ROWS,
  SEQUENCES,
  UNLISTED_COUNTED,
  type IdKind,
  type Page,
  type Manifest,
  type Table,
} from "./export.ts";

const exportMigrations: readonly Migration[] = [
  { aspect: "export", version: 1, name: "exports", sql: migration0001 },
  { aspect: "export", version: 2, name: "progress", sql: migration0002 },
];

/** A name quoted for SQL. */
const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** Where a table's changed rows are saved as they were at the moment. */
const saved = (t: string): string => `_x_o_${t}`;
/** Where a whole copy is kept: sqlite_sequence's (and a table without rowids', before githost#662). */
const copied = (t: string): string => `_x_c_${t}`;
/** Where a table without rowids logs each key that came into it after the moment. */
const logged = (t: string): string => `_x_n_${t}`;

/** Columns as a row value, `("a", "b")`, each under `alias` if one is given (`NEW`, `OLD`, a table's). */
const tuple = (columns: readonly string[], alias?: string): string =>
  "(" +
  columns
    .map((c) => (alias === undefined ? q(c) : `${alias}.${q(c)}`))
    .join(", ") +
  ")";

interface UserTable {
  readonly name: string;
  readonly withoutRowid: boolean;
  /** A virtual table (a search index), or one of those SQLite keeps it in. */
  readonly virtual: boolean;
}

/** The Domain's own tables: not SQLite's, Cloudflare's, the migrations' or a snapshot's (`_…`). */
function userTables(sql: SqlStorage): UserTable[] {
  const all = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray();
  const indexes = all
    .filter((t) => /^create\s+virtual/i.test(t.sql))
    .map((t) => t.name);
  return all.map((t) => ({
    name: t.name,
    withoutRowid: /without\s+rowid/i.test(t.sql),
    virtual: indexes.some((v) => t.name === v || t.name.startsWith(v + "_")),
  }));
}

/** What a snapshot holds: each exported table's id columns, and why the rest stay. */
interface Classes {
  readonly exported: Readonly<Record<string, Readonly<Record<string, IdKind>>>>;
  readonly notExported: Readonly<Record<string, string>>;
  /** Queries for the account ids its rows hold elsewhere than in an id column (in JSON), one column each. */
  readonly peopleIn: readonly string[];
}

/** The repository's (export-tables.ts). */
const REPOSITORY: Classes = {
  exported: EXPORTED,
  notExported: NOT_EXPORTED,
  // Who deleted it, which its manifest says (export-ops.ts).
  peopleIn: ["SELECT by_id AS id FROM repo_deletion"],
};

/** The tables the Domain has that the classification names neither way (export-tables.ts). */
function unclassified(sql: SqlStorage, classes = REPOSITORY): string[] {
  return userTables(sql)
    .map((t) => t.name)
    .filter((t) => !(t in classes.exported) && !(t in classes.notExported));
}

function columnsOf(sql: SqlStorage, t: string): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t)
    .toArray()
    .map((c) => c.name);
}

/**
 * Drop the snapshot, if any: its triggers on the live tables, its saved rows, copies and pins. A
 * pinned pack that's garbage starts its collection grace now, at the unpin, not from when it became
 * garbage: a download of it the client began before its hold ran out has the grace to finish,
 * where a pack garbage for hours would otherwise be deleted mid-stream.
 */
function drop(sql: SqlStorage): void {
  if (hasTable(sql, "pack_garbage"))
    sql.exec(
      "UPDATE pack_garbage SET at = ?1 WHERE at < ?1 AND key IN (SELECT key FROM export_pins)",
      Date.now(),
    );
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
    )
    .toArray())
    sql.exec(`DROP TRIGGER ${q(t.name)}`);
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
    )
    .toArray())
    sql.exec(`DROP TABLE ${q(t.name)}`);
  sql.exec("DELETE FROM exports");
  sql.exec("DELETE FROM export_pins");
  sql.exec("DELETE FROM export_people");
}

/**
 * SQL matching the rows of `t` that a new row (NEW) would collide with on its primary key or a
 * unique index: the rows a REPLACE deletes without firing delete triggers. "0" when none.
 */
function collisions(sql: SqlStorage, t: string): string {
  const keys: (string | null)[][] = [];
  const pk = sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk",
      t,
    )
    .toArray()
    .map((c) => c.name);
  if (pk.length > 0) keys.push(pk);
  for (const ix of sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_index_list(?) WHERE \"unique\" = 1 AND origin != 'pk'",
      t,
    )
    .toArray())
    // An index column's name is null where it indexes an expression: NEW can't be matched on it.
    keys.push(
      sql
        .exec<{ name: string | null }>(
          "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
          ix.name,
        )
        .toArray()
        .map((c) => c.name),
    );
  const usable = keys.filter(
    (k): k is string[] => k.length > 0 && k.every((c) => c !== null),
  );
  return usable.length > 0
    ? usable
        .map(
          (k) =>
            "(" + k.map((c) => `${q(c)} = NEW.${q(c)}`).join(" AND ") + ")",
        )
        .join(" OR ")
    : "0";
}

/**
 * Before any change to a row that existed at the moment (rowid <= top), save it once. "Once" is the
 * save's own WHERE, never OR IGNORE: SQLite lets the outer statement's conflict policy override a
 * trigger's, so under an upsert an OR IGNORE save failed the change on the saved table's unique
 * _rowid_ (main's lesson: a one-row table's every upsert failed while an export was open).
 */
function installTriggers(
  sql: SqlStorage,
  t: string,
  top: number,
  columns: readonly string[],
): void {
  // Its columns by name, never `*`: a migration that adds a column leaves the trigger, and the
  // snapshot, working (a `*` copy would be a column short and fail every UPDATE).
  const cols = columns.map(q).join(", ");
  const save = (where: string): string =>
    `INSERT INTO ${q(saved(t))} (_rowid_, ${cols}) SELECT rowid, ${cols} FROM ${q(t)} WHERE rowid <= ${String(top)} AND (${where}) AND rowid NOT IN (SELECT _rowid_ FROM ${q(saved(t))});`;
  const hit = collisions(sql, t);
  sql.exec(
    `CREATE TRIGGER ${q(`_x_u_${t}`)} BEFORE UPDATE ON ${q(t)} BEGIN ${save(`rowid = OLD.rowid OR ${hit}`)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_d_${t}`)} BEFORE DELETE ON ${q(t)} WHEN OLD.rowid <= ${String(top)} BEGIN ${save("rowid = OLD.rowid")} END`,
  );
  if (hit !== "0")
    sql.exec(
      `CREATE TRIGGER ${q(`_x_i_${t}`)} BEFORE INSERT ON ${q(t)} BEGIN ${save(hit)} END`,
    );
}

/** A table's primary key, its columns in the key's order. */
function primaryKey(sql: SqlStorage, t: string): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk",
      t,
    )
    .toArray()
    .map((c) => c.name);
}

/**
 * The saved rows and the key log of a table without rowids, keyed as it is: each column with its
 * declared type, so it compares as the live one does, and each key column with its collation, so a
 * key is the same key in all three.
 */
function createKeyed(
  sql: SqlStorage,
  t: string,
  key: readonly string[],
  columns: readonly string[],
): void {
  const types = new Map(
    sql
      .exec<{ name: string; type: string }>(
        "SELECT name, type FROM pragma_table_info(?)",
        t,
      )
      .toArray()
      .map((c) => [c.name, c.type]),
  );
  const [index] = sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_index_list(?) WHERE origin = 'pk'",
      t,
    )
    .toArray();
  const collations = new Map(
    index === undefined
      ? []
      : sql
          .exec<{ name: string; coll: string }>(
            "SELECT name, coll FROM pragma_index_xinfo(?) WHERE key = 1 AND name IS NOT NULL",
            index.name,
          )
          .toArray()
          .map((c) => [c.name, c.coll]),
  );
  // A key column's collation on the column too, not only in the key: a comparison takes its left
  // side's (`_o.c = _l.c` in the triggers and pages), so a NOCASE key compared BINARY would miss a
  // saved row whose key only changed case, and its second save would collide and fail the write.
  const collate = (c: string): string => {
    const coll = collations.get(c) ?? "BINARY";
    return coll === "BINARY" ? "" : ` COLLATE ${q(coll)}`;
  };
  const declared = (c: string): string =>
    `${q(c)} ${types.get(c) ?? ""}${collate(c)}`;
  const pk =
    "PRIMARY KEY (" + key.map((c) => q(c) + collate(c)).join(", ") + ")";
  sql.exec(
    `CREATE TABLE ${q(saved(t))} (${columns.map(declared).join(", ")}, ${pk}) WITHOUT ROWID`,
  );
  sql.exec(
    `CREATE TABLE ${q(logged(t))} (${key.map(declared).join(", ")}, ${pk}) WITHOUT ROWID`,
  );
}

/**
 * A table without rowids' triggers: the moment kept by key. Before any change to a row whose key
 * neither came after the moment (logged) nor was saved already, save it once: an update's old row and
 * any a REPLACE would delete (collisions), a delete's row, and before an insert, the rows a REPLACE
 * or an upsert would take its key or a unique index's from. After an insert, or an update that moves
 * a row to a new key, log the new key unless it's saved: a key deleted and put back keeps its saved
 * row as the moment's. As the rowid table's: the columns by name, and "once" by the save's own WHERE,
 * never OR IGNORE (installTriggers).
 */
function installKeyedTriggers(
  sql: SqlStorage,
  t: string,
  key: readonly string[],
  columns: readonly string[],
): void {
  const cols = columns.map(q).join(", ");
  const unseen = (alias: string): string =>
    `NOT EXISTS (SELECT 1 FROM ${q(saved(t))} AS _o WHERE ${tuple(key, "_o")} = ${tuple(key, alias)}) AND NOT EXISTS (SELECT 1 FROM ${q(logged(t))} AS _n WHERE ${tuple(key, "_n")} = ${tuple(key, alias)})`;
  const save = (where: string): string =>
    `INSERT INTO ${q(saved(t))} (${cols}) SELECT ${cols} FROM ${q(t)} AS _l WHERE (${where}) AND ${unseen("_l")};`;
  const log = `INSERT INTO ${q(logged(t))} (${key.map(q).join(", ")}) SELECT ${key.map((c) => `NEW.${q(c)}`).join(", ")} WHERE ${unseen("NEW")};`;
  const mine = `${tuple(key)} = ${tuple(key, "OLD")}`;
  const hit = collisions(sql, t);
  sql.exec(
    `CREATE TRIGGER ${q(`_x_u_${t}`)} BEFORE UPDATE ON ${q(t)} BEGIN ${save(`${mine} OR ${hit}`)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_d_${t}`)} BEFORE DELETE ON ${q(t)} BEGIN ${save(mine)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_i_${t}`)} BEFORE INSERT ON ${q(t)} BEGIN ${save(hit)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_a_${t}`)} AFTER INSERT ON ${q(t)} BEGIN ${log} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_k_${t}`)} AFTER UPDATE ON ${q(t)} WHEN ${tuple(key, "NEW")} <> ${tuple(key, "OLD")} BEGIN ${log} END`,
  );
}

/** The triggers a table without rowids holds while its snapshot is open (installKeyedTriggers). */
const KEYED_TRIGGERS = ["u", "d", "i", "a", "k"] as const;

/**
 * Where a snapshot's table stands: its moment's highest rowid; "copied", for a whole copy
 * (sqlite_sequence's); or, for a table without rowids, its primary key, by which its moment is kept.
 */
type Top = number | "copied" | { readonly key: readonly string[] };

/**
 * Fix the moment of every exported table and manifest it, each table's `rows` 0 until prepareStep
 * has counted them. The caller's transaction; replaces any snapshot open. It reads the schema, one
 * row of each rowid table (its highest rowid), and sqlite_sequence, never a table's rows, so it costs
 * the same whatever the repository holds (githost#662). One table the classification doesn't name
 * mustn't cost the repository its whole export, so it's said and the rest go on. `carry`, for a site
 * administrator's copy: its rows go along, marked `unknown`. Without it, for a repository's admin,
 * it's left out: nobody has judged whether its rows may be handed out, and its rows are counted only
 * up to UNLISTED_COUNTED. A virtual one is always left out: it takes no triggers. export.test.ts holds
 * that no migration makes a table the classification doesn't name. `people`: how many accounts
 * `peopleIn` named, the start of `people`.
 */
function snapshot(
  sql: SqlStorage,
  carry: boolean,
  classes = REPOSITORY,
): {
  tables: Table[];
  tops: Record<string, Top>;
  unlisted: Record<string, number>;
  people: number;
} {
  drop(sql);
  const unnamed = new Set(unclassified(sql, classes));
  const unlisted: Record<string, number> = {};
  const tables: Table[] = [];
  const tops: Record<string, Top> = {};
  for (const t of userTables(sql)) {
    const unknown = unnamed.has(t.name);
    if (unknown && (!carry || t.virtual)) {
      unlisted[t.name] = sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${q(t.name)} LIMIT ${String(UNLISTED_COUNTED + 1)})`,
        )
        .one().n;
      continue;
    }
    const named = unknown ? {} : classes.exported[t.name];
    if (named === undefined) continue;
    const columns = columnsOf(sql, t.name);
    // Only the id columns the table has: reading one it lacks fails the export. Those are said.
    const missing = Object.keys(named).filter((c) => !columns.includes(c));
    if (missing.length > 0)
      console.warn(
        `export: ${t.name} lacks id columns export-tables.ts names: ${missing.join(", ")}`,
      );
    const ids = Object.fromEntries(
      Object.entries(named).filter(([c]) => columns.includes(c)),
    );
    if (t.withoutRowid) {
      // SQLite requires a table without rowids to have a primary key.
      const key = primaryKey(sql, t.name);
      createKeyed(sql, t.name, key, columns);
      installKeyedTriggers(sql, t.name, key, columns);
      tops[t.name] = { key };
    } else {
      // Read from the end of its b-tree: one row, whatever the table holds.
      const top =
        sql
          .exec<{
            top: number | null;
          }>(`SELECT max(rowid) AS top FROM ${q(t.name)}`)
          .one().top ?? 0;
      tops[t.name] = top;
      sql.exec(
        `CREATE TABLE ${q(saved(t.name))} AS SELECT rowid AS _rowid_, * FROM ${q(t.name)} WHERE 0`,
      );
      sql.exec(
        `CREATE UNIQUE INDEX ${q(`_x_ix_${t.name}`)} ON ${q(saved(t.name))} (_rowid_)`,
      );
      installTriggers(sql, t.name, top, columns);
    }
    tables.push({
      name: t.name,
      columns,
      rows: 0,
      ids,
      ...(unknown ? { unknown } : {}),
      ...(missing.length > 0 ? { missing_ids: missing } : {}),
    });
  }
  // Single rows (who deleted it): read now, the rest of `people` as the rows are counted.
  let people = 0;
  for (const ids of classes.peopleIn)
    people += sql
      .exec(
        `INSERT OR IGNORE INTO export_people (account_id) SELECT id FROM (SELECT id FROM (${ids})) WHERE id > ? RETURNING account_id`,
        GHOST_ID,
      )
      .toArray().length;
  // AUTOINCREMENT counters, a row for each table that has them: whoever loads the rows mustn't reuse
  // an id the export had used.
  sql.exec(
    `CREATE TABLE ${q(copied(SEQUENCES))} AS SELECT name, seq FROM sqlite_sequence`,
  );
  tops[SEQUENCES] = "copied";
  tables.push({ name: SEQUENCES, columns: ["name", "seq"], rows: 0, ids: {} });
  // Who the rows name, first: whoever loads the rows resolves them before anything else.
  tables.unshift({
    name: PEOPLE,
    columns: ["id", "login"],
    rows: 0,
    ids: { id: "account" },
  });
  if (unnamed.size > 0)
    console.warn(
      "export: tables export-tables.ts doesn't name: " +
        JSON.stringify({
          carried: tables.filter((t) => t.unknown).map((t) => t.name),
          leftOut: unlisted,
        }),
    );
  return { tables, tops, unlisted, people };
}

/**
 * How far an export's preparation has got (prepareStep): the manifest's table it's on, by index,
 * and where in it (a page's `after`), the rows each table held at the moment so far, in the
 * manifest's order, and how many people `people` has.
 */
interface Progress {
  readonly at: number;
  readonly after: string;
  readonly rows: readonly number[];
  readonly people: number;
}

/** Record the snapshot's manifest and moment, and pin its packs (`r2` keys) against collection. */
function insertExport(
  sql: SqlStorage,
  m: Manifest,
  tops: Readonly<Record<string, Top>>,
  until: number,
  progress: Progress,
): void {
  sql.exec(
    "INSERT INTO exports (export_id, manifest, tops, until, progress) VALUES (?, ?, ?, ?, ?)",
    m.id,
    JSON.stringify(m),
    JSON.stringify(tops),
    until,
    JSON.stringify(progress),
  );
  for (const p of m.packs)
    sql.exec("INSERT OR IGNORE INTO export_pins (key) VALUES (?)", p.r2);
}

/** The export `id` prepared this far, or (`progress` undefined) prepared, with `m` its counts. */
function updateExport(
  sql: SqlStorage,
  id: string,
  m: Manifest,
  progress: Progress | undefined,
): void {
  sql.exec(
    "UPDATE exports SET manifest = ?, progress = ? WHERE export_id = ?",
    JSON.stringify(m),
    progress === undefined ? null : JSON.stringify(progress),
    id,
  );
}

/** Hold the export `id` until `until`, if it's open and held for less. */
function holdExport(sql: SqlStorage, id: string, until: number): void {
  sql.exec(
    "UPDATE exports SET until = ? WHERE export_id = ? AND until < ?",
    until,
    id,
    until,
  );
}

interface OpenExport {
  readonly manifest: Manifest;
  readonly tops: Readonly<Record<string, Top>>;
  readonly until: number;
  /** How far its preparation has got; undefined once it's prepared, its manifest's counts whole. */
  readonly progress: Progress | undefined;
}

/** The open snapshot, if `id` names it. */
function selectExport(sql: SqlStorage, id: string): OpenExport | undefined {
  const [row] = sql
    .exec<{
      manifest: string;
      tops: string;
      until: number;
      progress: string | null;
    }>(
      "SELECT manifest, tops, until, progress FROM exports WHERE export_id = ?",
      id,
    )
    .toArray();
  if (row === undefined) return undefined;
  const manifest: unknown = JSON.parse(row.manifest);
  const tops: unknown = JSON.parse(row.tops);
  const progress: unknown =
    row.progress === null ? undefined : JSON.parse(row.progress);
  // Written by insertExport from these types: anything else is a broken row, and no export.
  if (
    !isSnapshot(manifest) ||
    !isTops(tops) ||
    (progress !== undefined && !isProgress(progress))
  )
    return undefined;
  return { manifest, tops, until: row.until, progress };
}

function isProgress(v: unknown): v is Progress {
  return (
    isObject(v) &&
    typeof v.at === "number" &&
    typeof v.after === "string" &&
    Array.isArray(v.rows) &&
    v.rows.every((n: unknown) => typeof n === "number") &&
    typeof v.people === "number"
  );
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A manifest as insertExport wrote it: its id, format, tables and packs are what's read back. */
function isSnapshot(v: unknown): v is Manifest {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.format === "number" &&
    Array.isArray(v.migrations) &&
    Array.isArray(v.tables) &&
    v.tables.every(
      (t: unknown) =>
        isObject(t) &&
        typeof t.name === "string" &&
        Array.isArray(t.columns) &&
        isObject(t.ids),
    ) &&
    Array.isArray(v.packs) &&
    Array.isArray(v.prefixes)
  );
}

function isTops(v: unknown): v is Record<string, Top> {
  return (
    isObject(v) &&
    Object.values(v).every(
      (t) =>
        typeof t === "number" ||
        t === "copied" ||
        (isObject(t) &&
          Array.isArray(t.key) &&
          t.key.length > 0 &&
          t.key.every((c: unknown) => typeof c === "string")),
    )
  );
}

/** Whether this githost's migrations are still those the snapshot was taken under. */
function sameMigrations(m: Manifest, list: readonly MigrationRef[]): boolean {
  return migrationKeys(list).join() === m.migrations.join();
}

const SNAPSHOT_TRIGGERS =
  "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'";

/** Whether any snapshot trigger is there. */
function hasTriggers(sql: SqlStorage): boolean {
  return sql.exec(SNAPSHOT_TRIGGERS).toArray().length > 0;
}

/** Whether a snapshot is open, or its triggers are left on the live tables. */
function hasSnapshot(sql: SqlStorage): boolean {
  if (!hasTable(sql, "exports")) return false;
  return (
    sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM exports").one().n > 0 ||
    hasTriggers(sql)
  );
}

/**
 * After migrating: keep the open snapshot if the migrations left it whole, else drop it, and say
 * which ("unchanged" when there was nothing to look at). Whole means every table it holds is still
 * there with the columns it was taken with and the triggers it was given, and its saved rows' and
 * copies' tables are too. A column renamed or dropped, or a table rebuilt (which drops its
 * triggers), is not. A kept snapshot's triggers are put back
 * from its manifest, so a unique index a migration added is one a REPLACE's deleted row is saved
 * for, and a trigger a rebuilt table lost comes back only if its table is still whole. Triggers
 * with no export row are a snapshot whose row is gone: dropped too.
 */
function keepAfterMigrating(
  sql: SqlStorage,
  list: readonly MigrationRef[],
): "unchanged" | "kept" | "dropped" {
  if (!hasTable(sql, "exports")) return "unchanged";
  const rows = sql
    .exec<{ export_id: string }>("SELECT export_id FROM exports")
    .toArray();
  const open =
    rows.length === 1 ? selectExport(sql, rows[0]?.export_id ?? "") : undefined;
  if (open === undefined) {
    if (rows.length === 0 && !hasTriggers(sql)) return "unchanged";
    drop(sql);
    return "dropped";
  }
  if (sameMigrations(open.manifest, list)) return "unchanged";
  // A table rebuilt (SQLite's recipe for what ALTER can't do: copy into a new table, drop, rename)
  // may have renumbered its rowids, so the moment's top and saved rows name other rows.
  // Dropping it took its triggers with it, so a held table without them isn't whole, even one
  // rebuilt with its rowids kept: a lost snapshot, never a wrong one.
  // By the table each is on, not its name alone: a table renamed away keeps its triggers' names,
  // so `t_old` left behind would otherwise pass for `t`.
  const triggers = new Set(
    sql
      .exec<{ name: string; tbl_name: string }>(
        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((t) => t.tbl_name + "\u0000" + t.name),
  );
  const whole = open.manifest.tables.every((t) => {
    const top = open.tops[t.name];
    if (top === undefined) return true; // people: the export's own, not a table's
    if (top === "copied") return hasTable(sql, copied(t.name));
    const live = new Set(columnsOf(sql, t.name));
    const has = (kind: string): boolean =>
      triggers.has(`${t.name}\u0000_x_${kind}_${t.name}`);
    if (typeof top === "number")
      return (
        hasTable(sql, saved(t.name)) &&
        t.columns.every((c) => live.has(c)) &&
        has("u") &&
        has("d")
      );
    // Keyed: a key changed names other rows by it, so the saved rows and the log name others too.
    return (
      hasTable(sql, saved(t.name)) &&
      hasTable(sql, logged(t.name)) &&
      t.columns.every((c) => live.has(c)) &&
      primaryKey(sql, t.name).join("\u0000") === top.key.join("\u0000") &&
      KEYED_TRIGGERS.every(has)
    );
  });
  if (!whole) {
    drop(sql);
    return "dropped";
  }
  for (const t of sql
    .exec<{ name: string; sql: string }>(SNAPSHOT_TRIGGERS)
    .toArray())
    sql.exec(`DROP TRIGGER ${q(t.name)}`);
  for (const t of open.manifest.tables) {
    const top = open.tops[t.name];
    if (typeof top === "number") installTriggers(sql, t.name, top, t.columns);
    else if (typeof top === "object")
      installKeyedTriggers(sql, t.name, top.key, t.columns);
  }
  return "kept";
}

/** A value as JSON: a blob as {"$base64"}. */
function encode(v: SqlStorageValue | undefined): unknown {
  if (v instanceof ArrayBuffer) {
    const b = new Uint8Array(v);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000)
      s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { $base64: btoa(s) };
  }
  return v ?? null;
}

/** A value as JSON's `encode` wrote it, back: {"$base64"} a blob. Undefined for anything else. */
function decode(v: unknown): SqlStorageValue | undefined {
  if (typeof v === "number" || typeof v === "string") return v;
  if (isObject(v) && typeof v.$base64 === "string") {
    const s = atob(v.$base64);
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b.buffer;
  }
  return undefined;
}

/**
 * Where a page starts in a table: after a rowid (0 for the first page), or, in a keyed table, after
 * a key (empty for the first page).
 */
type After = number | readonly SqlStorageValue[];

/**
 * A page's `after` as its table takes it, or undefined when it's no place in it: a whole row number
 * for a rowid table, a copy or `people`; for a table without rowids, its key as a page's `next`
 * wrote it (a JSON array, a value for each key column), or "0" for the first page.
 */
function parseAfter(top: Top | undefined, raw: string): After | undefined {
  if (typeof top !== "object") {
    const n = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (raw === "0") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== top.key.length)
    return undefined;
  const key = parsed.map(decode);
  return key.every((v) => v !== undefined) ? key : undefined;
}

/**
 * The moment's rows of `name` after `after`, at most `limit`, in order, each with the columns
 * `select` names (by name: a column a migration added since isn't the snapshot's) and its place:
 * `_rowid_` for a rowid table or a copy, its key columns for a keyed one.
 * - A rowid table's: the live rows up to the moment that weren't saved, and the saved ones.
 * - A keyed table's: the live rows whose key wasn't saved or logged, and the saved ones.
 * - A copy's: its own.
 * Each side reads at most `limit` rows in its own order, past those skipped as changed: so a page
 * costs about its rows however far into the table it is.
 */
function momentRows(
  sql: SqlStorage,
  name: string,
  top: Top,
  after: After,
  limit: number,
  select: readonly string[],
): Record<string, SqlStorageValue>[] {
  const n = String(limit);
  if (typeof top === "object") {
    const key = top.key;
    const cols = [...new Set([...key, ...select])].map(q).join(", ");
    const past =
      typeof after === "number" || after.length === 0
        ? "1"
        : `${tuple(key)} > (${key.map((_, i) => "?" + String(i + 1)).join(", ")})`;
    const order = key.map(q).join(", ");
    return sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT * FROM (SELECT ${cols} FROM ${q(name)} AS _l WHERE ${past} AND NOT EXISTS (SELECT 1 FROM ${q(saved(name))} AS _o WHERE ${tuple(key, "_o")} = ${tuple(key, "_l")}) AND NOT EXISTS (SELECT 1 FROM ${q(logged(name))} AS _n WHERE ${tuple(key, "_n")} = ${tuple(key, "_l")}) ORDER BY ${order} LIMIT ${n})
         UNION ALL SELECT * FROM (SELECT ${cols} FROM ${q(saved(name))} WHERE ${past} ORDER BY ${order} LIMIT ${n})
         ORDER BY ${order} LIMIT ${n}`,
        ...(typeof after === "number" ? [] : after),
      )
      .toArray();
  }
  const from =
    typeof after !== "number" || after === 0 ? Number.MIN_SAFE_INTEGER : after;
  const cols = ["rowid AS _rowid_", ...[...new Set(select)].map(q)].join(", ");
  if (top === "copied")
    return sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT ${cols} FROM ${q(copied(name))} WHERE rowid > ?1 ORDER BY rowid LIMIT ${n}`,
        from,
      )
      .toArray();
  const kept = ["_rowid_", ...[...new Set(select)].map(q)].join(", ");
  return sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT * FROM (SELECT ${cols} FROM ${q(name)} AS _l WHERE rowid > ?1 AND rowid <= ?2 AND NOT EXISTS (SELECT 1 FROM ${q(saved(name))} AS _o WHERE _o._rowid_ = _l.rowid) ORDER BY rowid LIMIT ${n})
       UNION ALL SELECT * FROM (SELECT ${kept} FROM ${q(saved(name))} WHERE _rowid_ > ?1 ORDER BY _rowid_ LIMIT ${n})
       ORDER BY _rowid_ LIMIT ${n}`,
      from,
      top,
    )
    .toArray();
}

/** A row's place, as a page's `next`: its rowid, or its key as a JSON array. */
function placeOf(top: Top, r: Record<string, SqlStorageValue>): string {
  if (typeof top === "object")
    return JSON.stringify(top.key.map((c) => encode(r[c])));
  const at = r._rowid_;
  return typeof at === "number" ? String(at) : "0";
}

/**
 * The moment's rows of `t` after `after` (momentRows). At most PAGE_ROWS rows, PAGE_BYTES of JSON,
 * and PEOPLE_PAGE people its JSON names, so one directory read resolves them.
 * A page ends before the row that would pass either, so nobody is dropped: the next page has them.
 * Its first row is always taken, so a page moves on; one row naming more than the directory reads
 * at once (MAX_NAMED, 2000) fails the read rather than leave anyone out.
 *
 * A rowid table's first page (`after` 0) starts below every rowid: a migration can make a row at 0
 * (acts's "nobody githost can name"), which the manifest counts. Its page never ends at or before 0,
 * which as `after` would mean the first page again.
 */
function selectPage(
  sql: SqlStorage,
  t: Table,
  top: Top,
  after: After,
): TablePage {
  const page = momentRows(sql, t.name, top, after, PAGE_ROWS, t.columns);
  const emptied = EMPTIED[t.name] ?? {};
  const shapes = Object.entries(JSON_SHAPES[t.name] ?? {}).filter(
    ([c]) => t.columns.includes(c) && !(c in emptied),
  );
  const rows: unknown[][] = [];
  const named = new Set<number>();
  let bytes = 0;
  let last: string | undefined;
  // Whether a page may end after its last row: not at or before rowid 0 (above).
  let endable = typeof top === "object";
  let more = false;
  for (const r of page) {
    const row = t.columns.map((c) => (c in emptied ? null : encode(r[c])));
    const n = JSON.stringify(row).length;
    const ids = shapes.flatMap(([c, shape]) => {
      const v = r[c];
      return typeof v === "string"
        ? accountsIn(shape, v).filter((id) => id > GHOST_ID)
        : [];
    });
    const fresh = new Set(ids.filter((id) => !named.has(id))).size;
    if (
      rows.length > 0 &&
      endable &&
      (bytes + n > PAGE_BYTES || named.size + fresh > PEOPLE_PAGE)
    ) {
      more = true;
      break;
    }
    rows.push(row);
    for (const id of ids) named.add(id);
    bytes += n;
    last = placeOf(top, r);
    if (typeof top !== "object") endable = Number(last) > 0;
  }
  // A full batch may have more after it: the next page says.
  if (!more && page.length === PAGE_ROWS) more = true;
  return {
    columns: t.columns,
    rows,
    next: more && last !== undefined ? last : null,
    named: notPeople(sql, [...named]),
  };
}

/**
 * One step of an export's preparation: count the moment's rows of its tables, from where `p` left
 * off, over the same rows the pages serve (momentRows), and add the accounts their id columns name
 * to `people`. Only ids above 0, the ones an account can have: not the ghost (GHOST_ID, 0), nor
 * anything below it. Counted, either was a row the pages, which start after 0, never served:
 * "people: N-1 rows read, the snapshot has N" (githost/plain-actions, 2026-12-17: 2 of 3).
 * A step reads about PREPARE_ROWS of rows and names at most as many people, then stops: the
 * progress to go on from, or once every table is counted, the manifest with its counts.
 */
function prepareStep(
  sql: SqlStorage,
  m: Manifest,
  tops: Readonly<Record<string, Top>>,
  p: Progress,
): { readonly progress: Progress } | { readonly manifest: Manifest } {
  const rows = [...p.rows];
  let { at, after, people } = p;
  let spent = 0;
  while (at < m.tables.length && spent < PREPARE_ROWS) {
    const t = m.tables[at];
    const top = t === undefined ? undefined : tops[t.name];
    const from = parseAfter(top, after);
    // `people` is the export's own, counted as it's filled; a table its manifest names without a
    // moment, or a place in it that isn't one, is a broken row: counted as nothing, never a loop.
    if (t === undefined || top === undefined || from === undefined) {
      at++;
      after = "0";
      continue;
    }
    const accounts = Object.entries(t.ids)
      .filter(([, kind]) => kind === "account")
      .map(([c]) => c);
    const limit = PREPARE_ROWS - spent;
    const got = momentRows(sql, t.name, top, from, limit, accounts);
    spent += got.length + 1;
    rows[at] = (rows[at] ?? 0) + got.length;
    const ids = new Set<number>();
    for (const c of accounts) {
      let odd = 0;
      for (const r of got) {
        const v = r[c];
        if (typeof v === "number" && v > GHOST_ID) ids.add(v);
        else if (v !== null && v !== undefined && v !== GHOST_ID) odd++;
      }
      // Which table writes such an id: nothing should, so say so.
      if (odd > 0)
        console.warn(
          `export: ${t.name}.${c} has ${String(odd)} rows naming no account (an id at or below 0); people leaves them out`,
        );
    }
    if (ids.size > 0) {
      spent += ids.size;
      people += sql
        .exec(
          "INSERT OR IGNORE INTO export_people (account_id) SELECT value FROM json_each(?) RETURNING account_id",
          JSON.stringify([...ids]),
        )
        .toArray().length;
    }
    const last = got.at(-1);
    if (got.length < limit || last === undefined) {
      at++;
      after = "0";
    } else after = placeOf(top, last);
  }
  if (at < m.tables.length) return { progress: { at, after, rows, people } };
  return {
    manifest: {
      ...m,
      tables: m.tables.map((t, i) => ({
        ...t,
        rows: t.name === PEOPLE ? people : (rows[i] ?? 0),
      })),
    },
  };
}

/** A page of a table as SQL has it: `named`, the ids of its `people`, not yet their logins. */
interface TablePage extends Omit<Page, "people"> {
  readonly named: readonly number[];
}

/** Of `ids`, those the snapshot's `people` doesn't already list, in order. */
function notPeople(sql: SqlStorage, ids: readonly number[]): number[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: number }>(
      "SELECT j.value AS id FROM json_each(?) AS j WHERE NOT EXISTS (SELECT 1 FROM export_people p WHERE p.account_id = j.value) ORDER BY j.value",
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => r.id);
}

/** Up to `limit` of the account ids the snapshot's rows name, after `after`, in order. */
function selectPeople(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM export_people WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** The packs the open snapshot pins: collection leaves them be until it ends. */
const PINNED = "NOT EXISTS (SELECT 1 FROM export_pins x WHERE x.key = g.key)";

export type { After, Classes, OpenExport, Progress, Top };
export {
  exportMigrations as migrations,
  PINNED,
  drop,
  hasSnapshot,
  keepAfterMigrating,
  holdExport as hold,
  insertExport as insert,
  updateExport as update,
  selectExport as select,
  parseAfter,
  prepareStep,
  selectPage,
  selectPeople,
  type TablePage,
  snapshot,
  copied,
  unclassified,
  userTables,
};
