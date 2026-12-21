// A restore's staging and commit. Staging lives in `_r_*` tables made at the start, so no migration
// names them, and none of it is the repository's until the commit.
//
// An export restores on the githost version that wrote it or any later one: the way back from an
// upgrade is a backup taken before it, restored with the code that runs now. Each aspect it restores
// is built at the export's own migrations, takes the rows, and is then brought up to this githost's
// as any object is on its next start (migrations are schema, not data, and run over a populated
// object: docs/contributing/storage.md). An export naming a migration this githost doesn't know comes
// from a newer one, or from before the migrations it names were replaced by one, and is refused.
// The commit goes in bounded steps (restore-ops.ts commit), since a whole repository's rows in one
// request outgrow what a Durable Object writes at once (githost/githost's 187,000 rows hit its storage
// timeout on proof.githost.ai, Dec 19). First each aspect that owns an exported table is rebuilt (its
// tables dropped, its migrations applied); then the staged rows go in by column name, a step at a
// time, each table after the ones it references; then the rebuilt aspects come up to this githost's.
// The aspects that own no exported table (the actor queue, replication's outbox, stored, the export's
// own) aren't touched: they hold this repository's work in flight. The repository's row keeps this
// repository's identity and takes the export's settings. Until the commit is done the repository is
// the restore's (`committing`): RepoDomain answers nothing else and holds its queue. A commit that
// ends unfinished is undone, a step at a time too.
import * as EventsSql from "../events/events-sql.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { SLOTS } from "../replication/replication-ops.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import { applyAspectMigrations, appliedMigrations } from "@githost/lib/migrate";
import { PEOPLE, SEQUENCES, type IdKind } from "./export.ts";
import { GHOST_ID } from "./restore-remap.ts";

/** What a restore keeps of the manifest the client sent: what it checks and what it moves. */
interface RestoreManifest {
  readonly format: number;
  readonly repo: {
    readonly id: number;
    readonly full_name: string;
    readonly visibility: string | null;
  };
  readonly migrations: readonly string[];
  readonly tables: readonly {
    readonly name: string;
    readonly ids: Readonly<Record<string, IdKind>>;
  }[];
  readonly packs: readonly { readonly key: string; readonly bytes: number }[];
  readonly prefixes: readonly string[];
  /**
   * It was deleted and could still be undeleted: by whom, by the source's id (null for nobody), and
   * for how long yet.
   */
  readonly deleted: {
    readonly by_id: number | null;
    readonly left_ms: number;
  } | null;
}

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The commit's state, beside each column `_r_state` began with: what a step reads and moves on. */
const STATE_COLUMNS: readonly (readonly [string, string])[] = [
  ["phase", "TEXT NOT NULL DEFAULT 'staged'"],
  ["rows", "INTEGER NOT NULL DEFAULT 0"],
  ["step", "INTEGER NOT NULL DEFAULT 0"],
  ["after", "TEXT"],
  ["kept", "TEXT"],
  ["reservation", "TEXT"],
  ["bytes", "INTEGER NOT NULL DEFAULT 0"],
];

const TABLES = [
  "CREATE TABLE IF NOT EXISTS _r_state (restore_id TEXT PRIMARY KEY, manifest TEXT NOT NULL, until INTEGER NOT NULL, " +
    STATE_COLUMNS.map(([c, d]) => `${c} ${d}`).join(", ") +
    ")",
  "CREATE TABLE IF NOT EXISTS _r_people (source INTEGER PRIMARY KEY, target INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_rows (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)",
  // The commit takes a table's rows at a time, in its own order (insertOrder).
  "CREATE INDEX IF NOT EXISTS _r_rows_tbl ON _r_rows (tbl, seq)",
  "CREATE TABLE IF NOT EXISTS _r_uploads (upload_id TEXT PRIMARY KEY, r2_upload TEXT NOT NULL, key TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_objects (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL)",
];

/** Drop any restore's staging. */
function drop(sql: SqlStorage): void {
  forgetHeld(sql);
  for (const t of [
    "_r_state",
    "_r_people",
    "_r_rows",
    "_r_uploads",
    "_r_objects",
  ])
    sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
}

/** Begin restore `id` of `m`, replacing any staging: the caller's transaction. */
function insert(
  sql: SqlStorage,
  id: string,
  m: RestoreManifest,
  until: number,
): void {
  drop(sql);
  for (const t of TABLES) sql.exec(t);
  sql.exec(
    "INSERT INTO _r_state (restore_id, manifest, until) VALUES (?, ?, ?)",
    id,
    JSON.stringify(m),
    until,
  );
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isValues = (v: unknown): v is readonly unknown[] => Array.isArray(v);

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const ID_KINDS = new Set(["account", "repo", "network"]);

function isIds(v: unknown): v is Record<string, IdKind> {
  return (
    isObject(v) &&
    Object.values(v).every((k) => typeof k === "string" && ID_KINDS.has(k))
  );
}

/** A manifest's `deleted`: null in one of a repository that was there; undefined when it's malformed. */
function deletionOf(v: unknown): RestoreManifest["deleted"] | undefined {
  // Absent from a backup made before it held deleted ones.
  if (v === null || v === undefined) return null;
  if (!isObject(v)) return undefined;
  const { by_id, left_ms } = v;
  // Absent: nobody, as a backup made before it was kept has it.
  const by = by_id === undefined ? null : by_id;
  if (by !== null && !(typeof by === "number" && Number.isSafeInteger(by)))
    return undefined;
  return typeof left_ms === "number" && left_ms >= 0
    ? { by_id: by, left_ms }
    : undefined;
}

/**
 * `v` as a manifest a restore reads, or a reason it isn't one: the format first, then the shape.
 * Only what a restore reads is kept.
 */
function restorable(v: unknown, format: number): RestoreManifest | string {
  if (!isObject(v)) return "the manifest isn't an export's";
  if (v.format !== format)
    return `the export's format is ${typeof v.format === "number" ? String(v.format) : "unknown"}; this githost restores format ${String(format)}`;
  const repo = v.repo;
  const tables = v.tables;
  const packs = v.packs;
  if (
    !isObject(repo) ||
    typeof repo.id !== "number" ||
    typeof repo.full_name !== "string" ||
    !isStrings(v.migrations) ||
    !isStrings(v.prefixes) ||
    !Array.isArray(tables) ||
    !Array.isArray(packs)
  )
    return "the manifest isn't an export's: repo, migrations, tables, packs and prefixes are as an export writes them";
  const kept: RestoreManifest["tables"][number][] = [];
  for (const t of tables) {
    if (!isObject(t) || typeof t.name !== "string" || !isIds(t.ids))
      return "the manifest's tables are each {name, columns, rows, ids}";
    // Rows its own githost had no name for: there's no table here to put them in, so they stay in the copy.
    if (t.unknown === true) continue;
    kept.push({ name: t.name, ids: t.ids });
  }
  const keptPacks: RestoreManifest["packs"][number][] = [];
  for (const p of packs) {
    if (
      !isObject(p) ||
      typeof p.key !== "string" ||
      typeof p.bytes !== "number"
    )
      return "the manifest's packs are each {key, r2, bytes, objects}";
    keptPacks.push({ key: p.key, bytes: p.bytes });
  }
  const deleted = deletionOf(v.deleted);
  if (deleted === undefined)
    return "the manifest's deleted is {at, by, by_id, left_ms}, or null";
  return {
    format,
    deleted,
    repo: {
      id: repo.id,
      full_name: repo.full_name,
      visibility: typeof repo.visibility === "string" ? repo.visibility : null,
    },
    migrations: v.migrations,
    tables: kept,
    packs: keptPacks,
    prefixes: v.prefixes,
  };
}

const keyOf = (x: Migration): string => x.aspect + "/" + String(x.version);

/** The exported tables a restore puts rows in: all but the export's own. */
const restoredTables = (m: Pick<RestoreManifest, "tables">): string[] =>
  m.tables.map((t) => t.name).filter((t) => t !== PEOPLE && t !== SEQUENCES);

/**
 * Why this repository can't take `m`, or undefined. The export is from this githost or an older
 * one: every migration it names is this githost's (one that isn't is newer). Each aspect it restores is at a run of its first migrations, as an object of an older
 * githost would be, so it can be built there and brought forward. And the repository is empty.
 */
function refusal(
  sql: SqlStorage,
  m: RestoreManifest,
  list: readonly Migration[],
): string | undefined {
  const version = versionRefusal(m, list);
  if (version !== undefined) return version;
  for (const t of ["refs", "packs", "issues", "releases"])
    if (sql.exec(`SELECT 1 FROM ${q(t)} LIMIT 1`).toArray().length > 0)
      return "a restore needs an empty repository; this one has " + t;
  return undefined;
}

/** Why no object of this githost's migrations can take an export of `m`'s, or undefined. */
function versionRefusal(
  m: Pick<RestoreManifest, "migrations" | "tables">,
  list: readonly Migration[],
): string | undefined {
  const known = new Set(list.map(keyOf));
  const unknown = m.migrations.filter((k) => !known.has(k));
  if (unknown.length > 0)
    return (
      "this githost doesn't have the migrations the export was made with (" +
      unknown.slice(0, 5).join(", ") +
      "): it comes from a newer version, or from one before v0.11.0. Restore it with the version that made it"
    );
  const owner = owners(list);
  const had = new Set(m.migrations);
  for (const a of new Set(restoredTables(m).map((t) => owner.get(t)))) {
    if (a === undefined) continue; // commit's refusal: no migration makes the table
    const mine = list.filter((x) => x.aspect === a).map(keyOf);
    const at = mine.findIndex((k) => !had.has(k));
    const skipped =
      at === -1 ? [] : mine.slice(at + 1).filter((k) => had.has(k));
    if (at === 0 || skipped.length > 0)
      return (
        "the export's migrations of " +
        a +
        (at === 0
          ? " are missing, though it has the aspect's tables"
          : " skip " + (mine[at] ?? "") + " yet name " + skipped.join(", ")) +
        ": no githost wrote it"
      );
  }
  return undefined;
}

/**
 * Whether a restore is staged here. PRAGMA table_info reads the parsed schema, a row per column and
 * none without the table: sqlite_master has no index, so asking it by name reads every table, index
 * and trigger the repository has (hundreds of rows, on the first request of each wake).
 */
function stateHere(sql: SqlStorage): boolean {
  return sql.exec("PRAGMA table_info(_r_state)").toArray().length > 0;
}

/** Restore `id`'s manifest and where its commit stands, if `id` names the one staged. */
function select(
  sql: SqlStorage,
  id: string,
): { manifest: RestoreManifest; until: number; phase: Phase } | undefined {
  if (!stateHere(sql)) return undefined;
  const [row] = sql
    .exec<{ manifest: string; until: number; phase: string }>(
      "SELECT manifest, until, phase FROM _r_state WHERE restore_id = ?",
      id,
    )
    .toArray();
  if (row === undefined) return undefined;
  const parsed: unknown = JSON.parse(row.manifest);
  const m = restorable(
    parsed,
    isObject(parsed) && typeof parsed.format === "number" ? parsed.format : -1,
  );
  return typeof m === "string"
    ? undefined
    : { manifest: m, until: row.until, phase: phaseOf(row.phase) };
}

/** Where a restore's commit stands (restore-ops.ts commit), each phase a run of bounded steps. */
type Phase =
  /** Rows and objects still coming: nothing is the repository's yet. */
  | "staged"
  /** The rebuilt aspects made at the export's migrations; staged rows going in, a step at a time. */
  | "rows"
  /** Every row in: the rebuilt aspects brought up to this githost's, and the identity put back. */
  | "forward"
  /** What an export leaves out as derived, built again from the rows a page at a time (`step`, `after`). */
  | "derive"
  /**
   * Whole, of one the backup has as deleted: it waits for what's put back around it, and answers
   * nobody meanwhile, until it's marked deleted (restore-ops.ts markDeleted) or undone.
   */
  | "held"
  /** Ended unfinished (dropped, or its time up): the rows it moved taken out a step at a time. */
  | "undo"
  /** Committed: what's left is only this, so the commit asked again answers as it did. */
  | "done";

const PHASES: readonly Phase[] = [
  "staged",
  "rows",
  "forward",
  "derive",
  "held",
  "undo",
  "done",
];
const phaseOf = (v: string): Phase =>
  PHASES.find((p) => p === v) ??
  ((): never => {
    throw new Error(`restore: no such phase ${v}`);
  })();

/** What the commit keeps from before it of the repository: to put back, or to climb past. */
interface Kept {
  /** The repository's own row as it was: its identity, which the export's never replaces. */
  readonly identity: Readonly<Record<string, unknown>> | null;
  /** The export's repository row, whose REPO_SETTINGS the repository takes (forward). */
  readonly settings: Readonly<Record<string, unknown>> | null;
  /** The last event and hook run this repository numbered: the restored ones climb past them. */
  readonly lastEvent: number;
  readonly lastRun: number;
  /** Whether a restore made this repository (madeByRestore), read before its log is replaced. */
  readonly made: boolean;
  /** The aspects rebuilt: their tables are the restore's until it's done, or undone. */
  readonly rebuilt: readonly string[];
}

/** Where restore `id`'s commit stands: its phase, its cursor, and what it keeps. */
interface Progress {
  readonly phase: Phase;
  /** Rows moved so far. */
  readonly rows: number;
  readonly until: number;
  /** In `derive`, the derivation it's at (restore-ops.ts DERIVED), and the last key it took. */
  readonly step: number;
  readonly after: string | null;
  readonly kept: Kept | null;
  /** The bytes reserved at the payer when it began, and the reservation's id, to settle or release. */
  readonly reservation: string | null;
  readonly bytes: number;
}

function progress(sql: SqlStorage, id: string): Progress | undefined {
  if (!stateHere(sql)) return undefined;
  const [r] = sql
    .exec<{
      phase: string;
      rows: number;
      until: number;
      step: number;
      after: string | null;
      kept: string | null;
      reservation: string | null;
      bytes: number;
    }>(
      "SELECT phase, rows, until, step, after, kept, reservation, bytes FROM _r_state WHERE restore_id = ?",
      id,
    )
    .toArray();
  return r === undefined
    ? undefined
    : {
        phase: phaseOf(r.phase),
        rows: r.rows,
        until: r.until,
        step: r.step,
        after: r.after,
        kept: r.kept === null ? null : (JSON.parse(r.kept) as Kept),
        reservation: r.reservation,
        bytes: r.bytes,
      };
}

/** A commit that has the repository: its restore, its phase, and when one left unfinished is undone. */
interface Held {
  readonly id: string;
  readonly phase: Phase;
  readonly until: number;
}

/**
 * What committing() last read, by object, held while it's awake: null when no commit has it. Every
 * change to a restore's state forgets it (forgetHeld), so a transaction rolled back costs only a read.
 */
let held = new WeakMap<SqlStorage, Held | null>();

const forgetHeld = (sql: SqlStorage): void => {
  held.delete(sql);
};

/** Forget what every object held (a test that changes `_r_state` itself). */
function forgetAllHeld(): void {
  held = new WeakMap();
}

/**
 * The restore whose commit has the repository now, begun and not done or undone: then it answers
 * nothing else and its queue waits (RepoDomain). Asked on every request, so held in memory: read
 * once a wake, and again only after the restore's state changes.
 */
function committing(sql: SqlStorage): Held | undefined {
  const known = held.get(sql);
  if (known !== undefined) return known ?? undefined;
  const now = readHeld(sql);
  held.set(sql, now ?? null);
  return now;
}

function readHeld(sql: SqlStorage): Held | undefined {
  if (!stateHere(sql)) return undefined;
  const [r] = sql
    .exec<{ id: string; phase: string; until: number }>(
      "SELECT restore_id AS id, phase, until FROM _r_state WHERE phase IN ('rows', 'forward', 'derive', 'held', 'undo')",
    )
    .toArray();
  return r === undefined
    ? undefined
    : { id: r.id, phase: phaseOf(r.phase), until: r.until };
}

/** Move restore `id`'s commit on: its phase, and for `derive`, its cursor. */
function setPhase(
  sql: SqlStorage,
  id: string,
  phase: Phase,
  step = 0,
  after: string | null = null,
): void {
  forgetHeld(sql);
  sql.exec(
    "UPDATE _r_state SET phase = ?, step = ?, after = ? WHERE restore_id = ?",
    phase,
    step,
    after,
    id,
  );
}

/** Restore `id` is whole and held, until `until` at the latest. */
function hold(sql: SqlStorage, id: string, until: number): void {
  setPhase(sql, id, "held");
  sql.exec("UPDATE _r_state SET until = ? WHERE restore_id = ?", until, id);
}

/** The people map: source ids to this instance's. */
function insertPeople(
  sql: SqlStorage,
  pairs: readonly (readonly [number, number])[],
): void {
  for (const [source, target] of pairs)
    sql.exec(
      "INSERT OR REPLACE INTO _r_people (source, target) VALUES (?, ?)",
      source,
      target,
    );
}

/** The people map as staged so far: source ids to this instance's. */
function selectPeople(sql: SqlStorage): Map<number, number> {
  return new Map(
    sql
      .exec<{ source: number; target: number }>(
        "SELECT source, target FROM _r_people",
      )
      .toArray()
      .map((r) => [r.source, r.target]),
  );
}

function insertRows(
  sql: SqlStorage,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): void {
  const cols = JSON.stringify(columns);
  for (const r of rows)
    sql.exec(
      "INSERT INTO _r_rows (tbl, cols, row) VALUES (?, ?, ?)",
      table,
      cols,
      JSON.stringify(r),
    );
}

/** A multipart upload this restore started: its handle, R2's id for it, and its key. */
function insertUpload(
  sql: SqlStorage,
  uploadId: string,
  r2Upload: string,
  key: string,
): void {
  sql.exec(
    "INSERT INTO _r_uploads (upload_id, r2_upload, key) VALUES (?, ?, ?)",
    uploadId,
    r2Upload,
    key,
  );
}

/** The upload by its handle, if this restore started it and it isn't complete. */
function selectUpload(
  sql: SqlStorage,
  uploadId: string,
): { r2Upload: string; key: string } | undefined {
  const [row] = sql
    .exec<{ r2_upload: string; key: string }>(
      "SELECT r2_upload, key FROM _r_uploads WHERE upload_id = ?",
      uploadId,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { r2Upload: row.r2_upload, key: row.key };
}

/** An object stored for the restore, whole or completed: its bytes count toward the reservation. */
function insertObject(
  sql: SqlStorage,
  key: string,
  bytes: number,
  uploadId?: string,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO _r_objects (key, bytes) VALUES (?, ?)",
    key,
    bytes,
  );
  if (uploadId !== undefined)
    sql.exec("DELETE FROM _r_uploads WHERE upload_id = ?", uploadId);
}

/** The staging's multipart uploads still open, at most `limit`; none when nothing is staged. */
function selectOpenUploads(
  sql: SqlStorage,
  limit: number,
): { r2Upload: string; key: string }[] {
  const staged =
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_r_uploads'",
      )
      .one().n > 0;
  if (!staged) return [];
  return sql
    .exec<{ r2_upload: string; key: string }>(
      "SELECT r2_upload, key FROM _r_uploads ORDER BY upload_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ r2Upload: r.r2_upload, key: r.key }));
}

/** The bytes the restore stored in R2: what its commit reserves at the payer. */
function selectBytes(sql: SqlStorage): number {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT COALESCE(SUM(bytes), 0) AS n FROM _r_objects",
      )
      .toArray()[0]?.n ?? 0
  );
}

/** A staged value back as SQL takes it: a blob from its {"$base64"}. */
function decode(v: unknown): SqlStorageValue {
  if (isObject(v) && typeof v.$base64 === "string")
    return Uint8Array.from(atob(v.$base64), (c) => c.charCodeAt(0)).buffer;
  if (v === null || typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return JSON.stringify(v);
}

function columnsOf(sql: SqlStorage, t: string): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t)
    .toArray()
    .map((c) => c.name);
}

/** The repository's row takes these of the export's; its identity and visibility stay this one's. */
const REPO_SETTINGS = [
  "description",
  "homepage",
  "default_branch",
  "settings",
  "archived_at",
  "created_at",
  "updated_at",
  "pushed_at",
];

const CREATES =
  /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|\bRENAME\s+TO\s+["`]?(\w+)/gi;

/**
 * Each table's aspect, by the migrations that make it (a CREATE TABLE or a RENAME TO), in the
 * order they first appear. Comments are stripped first, so a table a comment names isn't claimed.
 */
function owners(list: readonly Migration[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of list) {
    if (!("sql" in x)) continue;
    const text = x.sql.replace(/--[^\n]*/g, "");
    for (const match of text.matchAll(CREATES)) {
      const t = match[1] ?? match[2];
      if (t !== undefined && !out.has(t)) out.set(t, x.aspect);
    }
  }
  return out;
}

const CHANGES =
  /\b(?:(?:ALTER|DROP)\s+TABLE\s+(?:IF\s+EXISTS\s+)?|CREATE\s+(?:UNIQUE\s+)?INDEX\s+[^;]*?\bON\s+|CREATE\s+TRIGGER\s+[^;]*?\bON\s+|UPDATE\s+(?:OR\s+\w+\s+)?(?=\S+\s+SET\b)|DELETE\s+FROM\s+|(?:INSERT|REPLACE)\s+(?:OR\s+\w+\s+)?INTO\s+)["`]?(\w+)/gi;
/** What a trigger writes, it writes as rows change: its aspect doesn't change those tables itself. */
const TRIGGER_BODY = /\bBEGIN\b[\s\S]*?;\s*END\s*;/gi;
const RENAMED =
  /\bALTER\s+TABLE\s+["`]?(\w+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)/gi;

/**
 * The aspects that only change tables of `rebuilt`'s, or their rows, making none that lasts
 * (cancel-why's columns of ci_runs): what they did goes when the table is dropped, so they're rebuilt
 * with it. Such an aspect changes the tables of one other aspect only, since rebuilding it applies
 * all of it again.
 */
function changers(
  list: readonly Migration[],
  owner: ReadonlyMap<string, string>,
  rebuilt: ReadonlySet<string>,
): Set<string> {
  const texts = list.flatMap((x) =>
    "sql" in x
      ? [
          [
            x.aspect,
            x.sql.replace(/--[^\n]*/g, "").replace(TRIGGER_BODY, ""),
          ] as const,
        ]
      : [],
  );
  // A copy made to take a table's place isn't a table of its own.
  const copies = new Set(
    texts.flatMap(([, text]) =>
      [...text.matchAll(RENAMED)].map(([, from = ""]) => from),
    ),
  );
  const makers = new Set(
    [...owner].filter(([t]) => !copies.has(t)).map(([, a]) => a),
  );
  const out = new Set<string>();
  for (const [aspect, text] of texts) {
    if (makers.has(aspect)) continue;
    for (const match of text.matchAll(CHANGES)) {
      const a = owner.get(match[1] ?? "");
      if (a !== undefined && rebuilt.has(a)) out.add(aspect);
    }
  }
  return out;
}

/** The ids AUTOINCREMENT gives in `table` climb past `seq`, and never back. */
function climbPast(sql: SqlStorage, table: string, seq: number): void {
  sql.exec(
    "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?",
    seq,
    table,
  );
  sql.exec(
    "INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
    table,
    seq,
    table,
  );
}

/** The last id AUTOINCREMENT gave in `table`; 0: none yet. */
function lastId(sql: SqlStorage, table: string): number {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = ?",
        table,
      )
      .toArray()[0]?.seq ?? 0
  );
}

/**
 * The aspects a restore of `m` rebuilds: each that owns an exported table, and each that only changes
 * theirs. Throws on an exported table no migration makes: a bug, and restoring the rest quietly would
 * be worse.
 */
function rebuiltOf(
  m: Pick<RestoreManifest, "tables">,
  list: readonly Migration[],
): Set<string> {
  const owner = owners(list);
  const rebuilt = new Set<string>();
  for (const t of restoredTables(m)) {
    const a = owner.get(t);
    if (a === undefined)
      throw new Error(`restore: no migration makes table ${t}`);
    rebuilt.add(a);
  }
  for (const a of changers(list, owner, rebuilt)) rebuilt.add(a);
  return rebuilt;
}

/** Drop `rebuilt`'s aspects' tables, newest first (a table made later may name an earlier one), and forget their migrations. */
function dropAspects(
  sql: SqlStorage,
  list: readonly Migration[],
  rebuilt: ReadonlySet<string>,
): void {
  const owner = owners(list);
  for (const t of [...owner.keys()].reverse())
    if (rebuilt.has(owner.get(t) ?? "")) {
      writing(sql, t);
      sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
    }
  sql.exec(
    "DELETE FROM _migrations WHERE aspect IN (SELECT value FROM json_each(?))",
    JSON.stringify([...rebuilt]),
  );
}

/** A row as JSON keeps it: a blob as {"$base64"}, as a staged row has it (decode). */
function encodeRow(
  row: Readonly<Record<string, SqlStorageValue>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(row)) {
    if (!(v instanceof ArrayBuffer)) {
      out[c] = v;
      continue;
    }
    let text = "";
    for (const b of new Uint8Array(v)) text += String.fromCharCode(b);
    out[c] = { $base64: btoa(text) };
  }
  return out;
}

/**
 * A write to `table` by its name, as a restore makes it: the pack list an object keeps in memory
 * (PacksSql.selectPacks) is read again after a write to packs, as after PacksSql's own writes.
 */
function writing(sql: SqlStorage, table: string): void {
  if (table === "packs") PacksSql.forgetPacks(sql);
}

/**
 * `row`, as encodeRow keeps it, put in whole as `table`'s one row, by the columns the table has: never
 * by an update, which the audit log (repo/0002) would record as a change.
 */
function putWhole(
  sql: SqlStorage,
  table: string,
  row: Readonly<Record<string, unknown>>,
): void {
  const cols = new Set(columnsOf(sql, table));
  const use = Object.entries(row).filter(([c]) => cols.has(c));
  writing(sql, table);
  sql.exec(`DELETE FROM ${q(table)}`);
  sql.exec(
    `INSERT INTO ${q(table)} (${use.map(([c]) => q(c)).join(", ")}) VALUES (${use.map(() => "?").join(", ")})`,
    ...use.map(([, v]) => decode(v)),
  );
}

/**
 * The commit's first step, the caller's transaction: the rebuilt aspects' tables dropped and made at
 * the export's migrations (refusal() checked they're a run of each one's first), with the
 * repository's own row back in them at once, since the object is this repository throughout; and
 * what the later steps need, kept. Bounded by the migrations, not the rows: the repository is empty
 * (refusal()).
 */
function begin(
  storage: DurableObjectStorage,
  id: string,
  m: RestoreManifest,
  list: readonly Migration[],
  at: {
    readonly made: boolean;
    readonly reservation: string | null;
    readonly bytes: number;
    readonly until: number;
  },
): void {
  const sql = storage.sql;
  const rebuilt = rebuiltOf(m, list);
  const [identity] = sql
    .exec<Record<string, SqlStorageValue>>("SELECT * FROM repo")
    .toArray();
  const kept: Kept = {
    identity: identity === undefined ? null : encodeRow(identity),
    settings: null,
    lastEvent: EventsSql.nextSeq(sql) - 1,
    lastRun: lastId(sql, "push_hook_runs"),
    made: at.made,
    rebuilt: [...rebuilt],
  };
  dropAspects(sql, list, rebuilt);
  const had = new Set(m.migrations);
  applyAspectMigrations(
    storage,
    list.filter((x) => rebuilt.has(x.aspect) && had.has(keyOf(x))),
  );
  if (
    kept.identity !== null &&
    sql.exec("SELECT 1 FROM repo LIMIT 1").toArray().length === 0
  )
    putWhole(sql, "repo", kept.identity);
  forgetHeld(sql);
  sql.exec(
    "UPDATE _r_state SET phase = 'rows', kept = ?, reservation = ?, bytes = ?, until = ? WHERE restore_id = ?",
    JSON.stringify(kept),
    at.reservation,
    at.bytes,
    at.until,
    id,
  );
}

/** One table's reference to another (PRAGMA foreign_key_list): its column, and the column it names. */
interface Reference {
  readonly table: string;
  readonly from: string;
  readonly parent: string;
  /** The named table's column: its key, where the reference names none. */
  readonly to: string;
}

/** `t`'s references, one column each (a reference of several columns, which no table has, is refused). */
function referencesOf(sql: SqlStorage, t: string): Reference[] {
  const rows = sql
    .exec<{ id: number; table: string; from: string; to: string | null }>(
      'SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?)',
      t,
    )
    .toArray();
  if (new Set(rows.map((r) => r.id)).size !== rows.length)
    throw new Error(`restore: ${t} has a reference of several columns`);
  return rows.map((r) => ({
    table: t,
    from: r.from,
    parent: r.table,
    to:
      r.to ??
      sql
        .exec<{ name: string }>(
          "SELECT name FROM pragma_table_info(?) WHERE pk = 1",
          r.table,
        )
        .toArray()[0]?.name ??
      "rowid",
  }));
}

/**
 * `tables` in the order their rows go in: each after every one of them it references, else as
 * listed. A table that references itself (acts' cause) isn't held up by itself.
 */
function insertOrder(sql: SqlStorage, tables: readonly string[]): string[] {
  const among = new Set(tables);
  const out: string[] = [];
  const placed = new Set<string>();
  const place = (t: string, path: ReadonlySet<string>): void => {
    if (placed.has(t)) return;
    if (path.has(t))
      throw new Error(`restore: ${t}'s references go round in a circle`);
    for (const r of referencesOf(sql, t))
      if (r.parent !== t && among.has(r.parent))
        place(r.parent, new Set([...path, t]));
    placed.add(t);
    out.push(t);
  };
  for (const t of tables) place(t, new Set());
  return out;
}

/**
 * A staged row as this repository takes it, or undefined for one it doesn't. Work the source had in
 * flight doesn't run here: its runs and jobs end cancelled, an upload that never finished goes, and an
 * automatic merge waits for someone here to ask for it again. A pack's keys are this repository's,
 * as its objects were uploaded. By column name, so a column an older export lacks is left alone.
 */
function adjust(
  t: string,
  cols: readonly string[],
  vals: readonly SqlStorageValue[],
  targetKey: string,
): SqlStorageValue[] | undefined {
  const out = [...vals];
  const get = (c: string): SqlStorageValue | undefined => {
    const i = cols.indexOf(c);
    return i === -1 ? undefined : out[i];
  };
  const set = (c: string, v: SqlStorageValue): void => {
    const i = cols.indexOf(c);
    if (i !== -1) out[i] = v;
  };
  const unfinished = (): boolean => {
    const status = get("status");
    return typeof status === "string" && status !== "completed";
  };
  const rekey = (k: string): string => targetKey + k.slice(k.indexOf("/"));
  switch (t) {
    case "auto_merge":
      return undefined;
    case "release_assets":
      return get("state") === "uploading" ? undefined : out;
    case "images":
      // A gone image's bytes were deleted; its row only held a place under the uploader's cap.
      if (get("state") === "uploading" || (get("gone_at") ?? null) !== null)
        return undefined;
      // Counted with the restore's other bytes, for whoever restores: an export that says someone
      // uploaded an image can't charge them for it. `charged` is what an older export has.
      set("payer_id", null);
      set("charged", "owner");
      return out;
    case "ci_checks":
      if (get("kind") === "job" && unfinished()) {
        set("status", "completed");
        set("conclusion", "cancelled");
      }
      return out;
    case "ci_runs":
      if (unfinished()) {
        set("status", "completed");
        set("conclusion", "cancelled");
      }
      return out;
    case "event_segment_people":
      return get("account_id") === GHOST_ID ? undefined : out;
    case "event_segments": {
      // A segment's object went in under this repository's prefix, rewritten; a page of machinery has none ("").
      const key = get("key");
      if (typeof key === "string" && key !== "") set("key", rekey(key));
      return out;
    }
    case "packs": {
      const key = get("key");
      if (typeof key === "string") set("key", rekey(key));
      const merged = get("merged");
      if (typeof merged === "string")
        set("merged", merged.split(",").map(rekey).join(","));
      return out;
    }
    default:
      return out;
  }
}

/** What one call of the commit may write: rows, and their staged JSON's bytes. */
interface Budget {
  readonly rows: number;
  readonly bytes: number;
}

/** What moveSome did: how much, whether rows are left, and a reference the export doesn't have. */
interface Moved {
  readonly moved: number;
  /** The staged JSON's bytes of the rows moved. */
  readonly bytes: number;
  readonly left: boolean;
  /** A table with a row that references one the export doesn't have. */
  readonly dangling: string | undefined;
}

/**
 * Put staged rows in, by column name, and the counters of their ids, the caller's transaction: at
 * most `budget`'s rows and bytes, and at least one. `order` is the tables in the order their rows go
 * in (insertOrder, or the caller's own); within a table, in the order they were staged, the export's,
 * so a row of a table that references itself comes after the one it names. `take` gives each row as
 * this object has it, or undefined for one that doesn't go in as a row. A row moved leaves the
 * staging, so the next step takes the next. Every reference a row put in makes is looked up before the
 * step ends: SQLite would check it only when the request's transaction ends, after the step has
 * answered. Throws for a table that doesn't exist at the export's migrations.
 */
function moveSome(
  sql: SqlStorage,
  order: readonly string[],
  budget: Budget,
  take: (
    t: string,
    cols: readonly string[],
    vals: readonly SqlStorageValue[],
  ) => readonly SqlStorageValue[] | undefined,
): Moved {
  const have = new Map<string, Set<string>>();
  for (const t of order) {
    const cols = columnsOf(sql, t);
    if (cols.length === 0)
      throw new Error(
        `restore: table ${t} doesn't exist at the export's migrations`,
      );
    have.set(t, new Set(cols));
  }
  sql.exec("PRAGMA defer_foreign_keys = ON");
  const refs = new Map<string, Reference[]>();
  const named = new Map<Reference, Set<SqlStorageValue>>();
  const parsed = new Map<string, unknown>();
  let moved = 0;
  let bytes = 0;
  const full = (): boolean =>
    moved >= budget.rows || (moved > 0 && bytes >= budget.bytes);
  for (const t of [...order, SEQUENCES]) {
    while (!full()) {
      const batch = sql
        .exec<{ seq: number; cols: string; row: string }>(
          "SELECT seq, cols, row FROM _r_rows WHERE tbl = ? ORDER BY seq LIMIT ?",
          t,
          Math.min(budget.rows - moved, 500),
        )
        .toArray();
      if (batch.length === 0) break;
      let last = 0;
      for (const r of batch) {
        if (full()) break;
        last = r.seq;
        moved++;
        bytes += r.row.length;
        if (!parsed.has(r.cols)) parsed.set(r.cols, JSON.parse(r.cols));
        const cols = parsed.get(r.cols);
        const vals: unknown = JSON.parse(r.row);
        if (!isStrings(cols) || !isValues(vals)) continue;
        if (t === SEQUENCES) {
          const name = vals[cols.indexOf("name")];
          const seq = vals[cols.indexOf("seq")];
          // A counter only climbs: past the export's ids, and past any this object used already.
          if (typeof name === "string" && typeof seq === "number")
            climbPast(sql, name, seq);
          continue;
        }
        const known = have.get(t);
        if (known === undefined) continue;
        const use = cols
          .map((c, i) => [c, i] as const)
          .filter(([c]) => known.has(c));
        if (use.length === 0) continue;
        const row = take(
          t,
          use.map(([c]) => c),
          use.map(([, i]) => decode(vals[i])),
        );
        if (row === undefined) continue;
        writing(sql, t);
        sql.exec(
          `INSERT OR REPLACE INTO ${q(t)} (${use.map(([c]) => q(c)).join(", ")}) VALUES (${use.map(() => "?").join(", ")})`,
          ...row,
        );
        if (!refs.has(t)) refs.set(t, referencesOf(sql, t));
        for (const ref of refs.get(t) ?? []) {
          const v = row[use.findIndex(([c]) => c === ref.from)];
          if (v === undefined || v === null) continue;
          let values = named.get(ref);
          if (values === undefined) named.set(ref, (values = new Set()));
          values.add(v);
        }
      }
      sql.exec("DELETE FROM _r_rows WHERE tbl = ? AND seq <= ?", t, last);
    }
    if (full()) break;
  }
  let dangling: string | undefined;
  for (const [ref, values] of named) {
    const missing = sql
      .exec(
        `SELECT 1 FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM ${q(ref.parent)} WHERE ${q(ref.to)} = value) LIMIT 1`,
        JSON.stringify([...values]),
      )
      .toArray();
    if (missing.length > 0) {
      dangling = ref.table;
      break;
    }
  }
  return {
    moved,
    bytes,
    left: sql.exec("SELECT 1 FROM _r_rows LIMIT 1").toArray().length > 0,
    dangling,
  };
}

/**
 * A step of a repository's commit (moveSome): its tables after every one they reference, each row as
 * `adjust` has it here. The export's repository row isn't put in: its settings are kept for `forward`.
 */
function moveRows(
  sql: SqlStorage,
  id: string,
  m: RestoreManifest,
  targetKey: string,
  budget: Budget,
): Moved {
  const tables = restoredTables(m);
  const out = moveSome(
    sql,
    insertOrder(sql, tables),
    budget,
    (t, cols, vals) => {
      if (t !== "repo") return adjust(t, cols, vals, targetKey);
      sql.exec(
        "UPDATE _r_state SET kept = json_set(kept, '$.settings', json(?)) WHERE restore_id = ?",
        JSON.stringify(Object.fromEntries(cols.map((c, i) => [c, vals[i]]))),
        id,
      );
      return undefined;
    },
  );
  sql.exec(
    "UPDATE _r_state SET rows = rows + ? WHERE restore_id = ?",
    out.moved,
    id,
  );
  return out;
}

/**
 * Every row in, the caller's transaction: the rebuilt aspects brought up to this githost's, as the
 * object would have come on its next start had it never left (migrations are schema, not a pass over
 * rows: docs/contributing/storage.md); the repository's identity with the export's settings; its
 * counters past what it numbered itself; and its fan-out past the events it brought, which were never
 * its to send.
 */
function forward(
  storage: DurableObjectStorage,
  id: string,
  list: readonly Migration[],
  kept: Kept,
): void {
  const sql = storage.sql;
  const rebuilt = new Set(kept.rebuilt);
  applyAspectMigrations(
    storage,
    list.filter((x) => rebuilt.has(x.aspect)),
  );
  const [now] = sql
    .exec<Record<string, SqlStorageValue>>("SELECT * FROM repo")
    .toArray();
  if (kept.settings !== null && now !== undefined)
    putWhole(sql, "repo", {
      ...encodeRow(now),
      ...Object.fromEntries(
        Object.entries(kept.settings).filter(([c]) =>
          REPO_SETTINGS.includes(c),
        ),
      ),
    });
  climbPast(sql, "repo_events", kept.lastEvent);
  // So do hook runs': auth keeps what a run's start was answered by its id, so one given twice would
  // be taken for the first, and start no one.
  climbPast(sql, "push_hook_runs", kept.lastRun);
  sql.exec(
    "INSERT INTO stream_fanout (id, done) SELECT 1, COALESCE(MAX(seq), 0) * ? + ? - 1 FROM repo_events WHERE true " +
      "ON CONFLICT (id) DO UPDATE SET done = MAX(done, excluded.done)",
    SLOTS,
    SLOTS,
  );
  setPhase(sql, id, "derive");
}

/** The commit done: its staging gone but its state, so the commit asked again answers as it did. */
function finish(sql: SqlStorage, id: string): void {
  for (const t of ["_r_people", "_r_rows", "_r_uploads", "_r_objects"])
    sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
  setPhase(sql, id, "done");
}

/** Take at most `limit` rows out of `t`; how many it took. */
function deleteSome(sql: SqlStorage, t: string, limit: number): number {
  const [def] = sql
    .exec<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      t,
    )
    .toArray();
  if (def === undefined) return 0;
  const rowid = !/\bWITHOUT\s+ROWID\b/i.test(def.sql ?? "");
  const key = rowid
    ? "rowid"
    : `(${sql
        .exec<{ name: string }>(
          "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk",
          t,
        )
        .toArray()
        .map((c) => q(c.name))
        .join(", ")})`;
  writing(sql, t);
  return sql
    .exec(
      `DELETE FROM ${q(t)} WHERE ${key} IN (SELECT ${key.replace(/^\(|\)$/g, "")} FROM ${q(t)} LIMIT ?) RETURNING 1`,
      limit,
    )
    .toArray().length;
}

/**
 * A step of undoing a commit that ended unfinished, the caller's transaction: at most `limit` rows of
 * the rebuilt aspects' tables taken out, each table's before the rows they reference. Once they're
 * empty, the aspects made again at this githost's migrations with the repository's own row, and the
 * staging dropped: the repository is as empty as it was. Whether it's undone. A full-text index isn't
 * emptied itself: the triggers that fill it take its rows out with theirs.
 */
function undoStep(
  storage: DurableObjectStorage,
  list: readonly Migration[],
  kept: Kept,
  limit: number,
): boolean {
  const sql = storage.sql;
  const rebuilt = new Set(kept.rebuilt);
  const tables = [...owners(list)]
    .filter(([t, a]) => {
      if (!rebuilt.has(a)) return false;
      const [def] = sql
        .exec<{ sql: string | null }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
          t,
        )
        .toArray();
      return def !== undefined && !/^CREATE\s+VIRTUAL\b/i.test(def.sql ?? "");
    })
    .map(([t]) => t);
  let left = limit;
  for (const t of insertOrder(sql, tables).reverse()) {
    left -= deleteSome(sql, t, left);
    if (left <= 0) return false;
  }
  dropAspects(sql, list, rebuilt);
  applyAspectMigrations(
    storage,
    list.filter((x) => rebuilt.has(x.aspect)),
  );
  if (kept.identity !== null) putWhole(sql, "repo", kept.identity);
  drop(sql);
  return true;
}

/** How far back publishable looks for the restore: its read stays bounded however long the log is. */
const PUBLISH_WITHIN = 1_000;

/**
 * Whether a restore made this repository, for an administrator, rather than its owner: read before the
 * commit, which puts the export's log in place of its own.
 */
function madeByRestore(sql: SqlStorage): boolean {
  const first = sql
    .exec<{ type: string; restored: number }>(
      "SELECT type, json_extract(payload, '$.restore') IS 1 AS restored FROM repo_events WHERE type != 'stream.put' ORDER BY seq LIMIT 1",
    )
    .toArray()[0];
  return first?.type === "repo.created" && first.restored === 1;
}

/**
 * Whether a restore brought this repository from a backup that had it public, and nobody has acted in
 * it since: what someone adds to a private repository stays private until they say otherwise. A push
 * or a release counts whoever made it, since a caller with no account is recorded as no one. The
 * restore's own later steps (its collaborators, its teams, its wiki) record nothing here. Past
 * PUBLISH_WITHIN events it isn't.
 */
function publishable(sql: SqlStorage): boolean {
  const last = sql
    .exec<{ restored: number; was: string | null }>(
      "SELECT type = 'repo.edited' AND json_extract(payload, '$.restore') IS 1 AS restored, " +
        "json_extract(payload, '$.visibilityWas') AS was FROM repo_events " +
        "WHERE seq > (SELECT MAX(seq) FROM repo_events) - ? AND (actor_id IS NOT NULL OR " +
        "type IN ('repo.transferred', 'refs.pushed') OR type LIKE 'releases.%' OR (type = 'repo.edited' AND " +
        "(json_extract(payload, '$.restore') IS 1 OR " +
        "json_extract(payload, '$.visibilityFrom') IS NOT NULL))) ORDER BY seq DESC LIMIT 1",
      PUBLISH_WITHIN,
    )
    .toArray()[0];
  return last?.restored === 1 && last.was === "public";
}

/** The applied migrations, for a restore's refusal check. */
const applied = (sql: SqlStorage): Set<string> => appliedMigrations(sql);

export type {
  Budget,
  Kept,
  Moved,
  Phase,
  Progress,
  RestoreManifest as Manifest,
};
export {
  applied,
  begin,
  changers,
  committing,
  drop,
  forgetAllHeld,
  insert,
  insertObject,
  insertPeople,
  insertRows,
  insertUpload,
  finish,
  hold,
  forward,
  madeByRestore,
  moveRows,
  moveSome,
  insertOrder,
  owners,
  progress,
  publishable,
  refusal,
  restorable,
  restoredTables,
  versionRefusal,
  select,
  selectBytes,
  selectOpenUploads,
  selectPeople,
  selectUpload,
  setPhase,
  undoStep,
};
