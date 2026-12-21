import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
/**
 * Schema migrations for Durable Object SQLite (docs/contributing/storage.md).
 *
 * A Durable Object's tables belong to aspects (a Repo DO holds refs, collab, ci, provenance,
 * access, …), and each aspect keeps its own numbered, append-only list of migrations. The object
 * records every (aspect, version) it has applied in `_migrations`; when the list has changed since
 * the object last woke (`Schema`, below), `applyAspectMigrations` runs the entries it hasn't
 * recorded, in the order given, each in its own
 * transaction together with its record: an entry happens whole or not at all, and once per object.
 * Aspects evolve without coordinating version numbers; the composing class's list (the spread of
 * every aspect's entries) gives the order, so an entry that needs another aspect's change comes
 * after it.
 *
 * The rules (docs/contributing/storage.md has them with their reasons):
 * - **Append only.** An entry that has shipped is never edited, renumbered or removed: objects
 *   that applied it never run it again, so an edit reaches only new objects and the two drift
 *   apart. A change is a new entry, with the aspect's next version.
 * - **A name is fixed once it has run anywhere.** An object that recorded an (aspect, version)
 *   under one name and is given another throws rather than skip it (applyAspectMigrations), since
 *   the other is a different migration it never ran. So renaming a shipped file, however tidy,
 *   stops every object of that aspect at its next wake. The one exception is an aspect's first
 *   entry, its `NNNN-tables` file: it folds in every migration before it and takes the last one's
 *   number, so an object that ran those has that number under the last one's name, as it should.
 * - **One release at a time.** A release reads what its own entries made; githost keeps no
 *   compatibility with the release before it, and the way back from an upgrade is a backup taken
 *   before it, not `wrangler rollback`. So a rename or a drop lands with the code that stops
 *   reading the old shape.
 * - **Bounded.** An entry runs in one object's start, so it may only do work bounded by that
 *   object's own rows. Anything reaching other objects, D1 or R2 goes through the alarm or a
 *   queue, in pages.
 *
 * Where an entry lives: each aspect keeps its
 * SQL in `migrations/<aspect>/NNNN-<name>.sql`, one file per entry and numbered as its version,
 * imported as text (the Workers' Text rule for .sql files, config/wrangler-config.ts) and listed in
 * its `<aspect>-sql.ts` as `{ aspect, version, name, sql }`. A file is an entry, so it is never
 * edited once shipped either. A `run` entry is for what SQL can't say, and storage.md's "tables,
 * not rows" holds for it as for SQL: githost runs no data migration.
 */

/** One migration of one aspect: SQL (one or more statements), or a function for what SQL can't say. */
export type Migration = MigrationRef &
  ({ sql: string } | { run: (storage: DurableObjectStorage) => void });

const TABLE =
  "CREATE TABLE IF NOT EXISTS _migrations (aspect TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (aspect, version))";

/** The (aspect, version) pairs this object has applied, as "aspect/version". */
export function appliedMigrations(sql: SqlStorage): Set<string> {
  sql.exec(TABLE);
  return new Set(
    sql
      .exec<{ aspect: string; version: number }>(
        "SELECT aspect, version FROM _migrations",
      )
      .toArray()
      .map((r) => r.aspect + "/" + r.version),
  );
}

/**
 * An object recorded a migration under another name than the code's at the same aspect and version:
 * a different migration it never ran. Nothing a retry or a dropped snapshot changes puts it right;
 * the recorded name is set by a one-time statement, or the file's old name comes back.
 */
export class MigrationNameError extends Error {
  constructor(m: MigrationRef, recorded: string) {
    super(
      `migrations: ${m.aspect} version ${String(m.version)} is recorded here as ${recorded}, and this code has ${m.name}`,
    );
    this.name = "MigrationNameError";
  }
}

/** The name each (aspect, version) this object has applied was recorded under, by "aspect/version". */
function recordedNames(sql: SqlStorage): Map<string, string> {
  sql.exec(TABLE);
  return new Map(
    sql
      .exec<{ aspect: string; version: number; name: string }>(
        "SELECT aspect, version, name FROM _migrations",
      )
      .toArray()
      .map((r) => [r.aspect + "/" + String(r.version), r.name]),
  );
}

/** A migration's identity: what `_migrations` records of it. */
export interface MigrationRef {
  readonly aspect: string;
  readonly version: number;
  readonly name: string;
}

/**
 * A list's entries as "aspect/version", sorted: what an export of an object at that list names. Not
 * what the object recorded, which may hold an entry since removed, that no restore would know.
 */
export const migrationKeys = (list: readonly MigrationRef[]): string[] =>
  list.map((m) => m.aspect + "/" + m.version).sort();

/** Record an applied migration (for runners of their own, such as a DO's D1 migrations). */
export function recordMigration(sql: SqlStorage, m: MigrationRef): void {
  sql.exec(TABLE);
  sql.exec(
    "INSERT OR IGNORE INTO _migrations (aspect, version, name, at) VALUES (?, ?, ?, ?)",
    m.aspect,
    m.version,
    m.name,
    Date.now(),
  );
}

/**
 * Check a class's list: versions of each aspect climb by 1, in order, from wherever its first file
 * stands (one that makes the tables an earlier run of files left keeps the last of their numbers).
 * A mistake here (a duplicate, a gap) would silently skip or repeat a migration, so it throws.
 */
export function checkMigrations(list: readonly Migration[]): void {
  const next = new Map<string, number>();
  for (const m of list) {
    const want = next.get(m.aspect) ?? m.version;
    if (m.version !== want)
      throw new Error(
        `migrations: ${m.aspect} version ${m.version} where ${want} was due (${m.name})`,
      );
    next.set(m.aspect, want + 1);
  }
}

const checked = new WeakSet<readonly Migration[]>();

/**
 * Bring this object's storage up to `list`: apply each entry not yet recorded, in order, each in
 * one transaction with its record. Idempotent and cheap when there is nothing new (one SELECT).
 * Recorded entries this code doesn't know (state from a newer githost) are left alone: nothing
 * promises this code can serve that state, and refusing to start wouldn't make it so. An entry
 * recorded under another name throws: see "A name is fixed", above. Returns the entries applied.
 */
export function applyAspectMigrations(
  storage: DurableObjectStorage,
  list: readonly Migration[],
): Migration[] {
  if (!checked.has(list)) {
    checkMigrations(list);
    checked.add(list);
  }
  const sql = storage.sql;
  const done = recordedNames(sql);
  const applied: Migration[] = [];
  const begun = new Set<string>();
  for (const m of list) {
    const recorded = done.get(m.aspect + "/" + m.version);
    // An aspect's first entry folds in the migrations before it, under the last one's number, so
    // an object that ran them recorded that number under another name: it already has the tables.
    const folds = !begun.has(m.aspect);
    begun.add(m.aspect);
    // Recorded under another name past that, it's a different migration this object never ran:
    // skipping it would leave its tables missing with nothing to say so, as two branches' same
    // number would.
    if (recorded !== undefined && recorded !== m.name && !folds)
      throw new MigrationNameError(m, recorded);
    if (recorded !== undefined) continue;
    storage.transactionSync(() => {
      if ("sql" in m) sql.exec(m.sql);
      else m.run(storage);
      recordMigration(sql, m);
    });
    applied.push(m);
  }
  return applied;
}

/**
 * Whether this object's storage has table `name`: a read of the schema, which writes nothing. A
 * Domain asks before migrating, so a request that reaches an object nobody constructed (an id
 * that names nothing) leaves no storage behind (backend-domain: construction is explicit). By the
 * table's first column, one row or none: `sqlite_master` has no index to find a name by, so asking
 * it reads every table, index and trigger the object has.
 */
export function hasTable(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("SELECT 1 FROM pragma_table_info(?) LIMIT 1", name).toArray()
      .length > 0
  );
}

/**
 * The schema version of a class's list: a hash of every entry's identity, in order. Any change to
 * the list (an entry added, or under githost's no-compatibility rule, one edited or removed) moves
 * it, which is all the wake check needs to know. 32-bit FNV-1a, never 0.
 */
export function schemaVersion(list: readonly Migration[]): number {
  let h = 0x811c9dc5;
  for (const m of list) {
    const id = m.aspect + "/" + String(m.version) + "/" + m.name + "\n";
    for (let i = 0; i < id.length; i++) {
      h ^= id.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h === 0 ? 1 : h;
}

const VERSION_TABLE =
  "CREATE TABLE IF NOT EXISTS _schema (name TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID";

/** `read` where its table exists; `absent` where it doesn't (which reads 0 rows). */
function unlessNoTable<T>(read: () => T, absent: T): T {
  try {
    return read();
  } catch (error) {
    if (String(error).includes("no such table")) return absent;
    throw error;
  }
}

/** Schema `name`'s version row: 1 row read, or 0 where there's none or no `_schema` table. */
function storedVersion(sql: SqlStorage, name: string): number | undefined {
  return unlessNoTable(
    () =>
      sql
        .exec<{ version: number }>(
          "SELECT version FROM _schema WHERE name = ?",
          name,
        )
        .toArray()[0]?.version,
    undefined,
  );
}

/** Whether `_migrations` records any entry of these aspects (a primary-key probe per aspect). */
function recordedAny(sql: SqlStorage, aspects: readonly string[]): boolean {
  return unlessNoTable(
    () =>
      sql
        .exec(
          "SELECT 1 FROM _migrations WHERE aspect IN (SELECT value FROM json_each(?)) LIMIT 1",
          JSON.stringify(aspects),
        )
        .toArray().length > 0,
    false,
  );
}

/** A Schema's name (its version row's key) and what applies its list. */
export interface SchemaOptions {
  readonly name?: string;
  readonly apply?: Apply;
  /**
   * Whether something is building this object a step at a time, at another list than this one (a
   * restore's commit, at its export's migrations). Then it isn't built, and nothing brings it forward
   * until `build()`. Asked only when the version row isn't this build's, so a built object never pays
   * for it.
   */
  readonly held?: () => boolean;
}

/** What brings storage up to a list (applyAspectMigrations, or a Domain's wrapper of it). */
export type Apply = (
  storage: DurableObjectStorage,
  list: readonly Migration[],
) => unknown;

/**
 * A Durable Object's schema, checked once per wake (the wiki's What-githost-may-cost, rule 2, backend-domain's
 * "migrations on every wake"). The first `built()` of a wake reads one row, `_schema`'s version,
 * and compares it with this build's (`schemaVersion` of the list); only when they differ does it
 * read `_migrations` and apply what's new. The answer is held in memory, so every later request
 * of the wake pays nothing for the schema: a deploy restarts every object, so new code always
 * starts with a fresh check.
 *
 * An object nobody constructed has no version row and no `_migrations` of the list's aspects:
 * `built()` says false and writes nothing, so a stray request (an id that names nothing) leaves no
 * storage behind (backend-domain: construction is an explicit POST). Construction calls `build()`.
 * An object with the list's aspects in `_migrations` but no version row (one whose construction
 * failed partway, since each entry is its own transaction, or a test that applied its migrations
 * directly) is built: the entries it lacks apply and the row is written.
 *
 * The row is keyed by `name`, so one object may hold more than one schema (a keys object holds a
 * repository's keys, a level's codespace secrets, or both), each checked and built on its own.
 *
 * Measured in workerd: `PRAGMA user_version` would do it in no rows, but Durable Object SQLite
 * refuses it (SQLITE_AUTH); a `sqlite_master` lookup reads every table and
 * index the object has, about 200 rows on a Repo. One row it is.
 */
export class Schema {
  readonly #storage: DurableObjectStorage;
  readonly #list: readonly Migration[];
  readonly #name: string;
  readonly #apply: Apply;
  /** True once this wake has seen the schema current; never caches false (construction flips it). */
  #current = false;
  readonly #held: (() => boolean) | undefined;

  /**
   * `name` keys the version row (one per schema an object holds; "domain" for a Domain's own).
   * `apply` runs the list when the version moved: `applyAspectMigrations` unless the Domain wraps
   * it (a Repo keeps an export snapshot whole through its migrations, ExportOps.migrate).
   */
  constructor(
    storage: DurableObjectStorage,
    list: readonly Migration[],
    {
      name = "domain",
      apply = applyAspectMigrations,
      held,
    }: SchemaOptions = {},
  ) {
    this.#storage = storage;
    this.#list = list;
    this.#name = name;
    this.#apply = apply;
    this.#held = held;
  }

  /**
   * Whether this object was constructed, its schema brought current if so. One row read on the
   * wake's first call; none after. An unconstructed object reads at most a probe of
   * `_migrations` per aspect on each call, and writes nothing.
   */
  built(): boolean {
    if (this.#current) return true;
    const sql = this.#storage.sql;
    const stored = storedVersion(sql, this.#name);
    if (stored === schemaVersion(this.#list)) {
      this.#current = true;
      return true;
    }
    if (
      stored === undefined &&
      !recordedAny(sql, [...new Set(this.#list.map((m) => m.aspect))])
    )
      return false;
    if (this.#held?.() === true) return false;
    this.build();
    return true;
  }

  /**
   * Construction (or a version that moved): apply every entry not yet recorded and record the
   * version. Idempotent; costs the `_migrations` read only when the version isn't current.
   */
  build(): void {
    if (this.#current) return;
    const sql = this.#storage.sql;
    const want = schemaVersion(this.#list);
    if (storedVersion(sql, this.#name) !== want) {
      this.#apply(this.#storage, this.#list);
      sql.exec(VERSION_TABLE);
      sql.exec(
        "INSERT INTO _schema (name, version) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version",
        this.#name,
        want,
      );
    }
    this.#current = true;
  }

  /** After `storage.deleteAll()` (or a restore that replaced the tables): check again next time. */
  forget(): void {
    this.#current = false;
  }
}
