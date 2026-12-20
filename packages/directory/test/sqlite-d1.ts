// A D1 for tests: node:sqlite behind the part of D1's binding the directory uses (D1Like), with
// D1's batch semantics (one transaction: a failing statement rolls the batch back) and its
// migration table, so the directory's queries run as they would on D1.
//
// `new SqliteD1({ behind: true })` is one with a read replica that lags: a session any replica may
// answer (`first-unconstrained`, or a bookmark older than the replica) reads a copy of the database
// as it stood at the last `catchUp()`, and says a replica answered (`served_by_primary: false`), as
// D1 does with read replication on. A session from `first-primary`, or from a bookmark the replica
// hasn't reached, reads the database itself. So a read that must see what another request just did,
// and doesn't ask for it, finds the old state here, as it would on githost.ai. The copy takes no writes.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  D1Like,
  D1Meta,
  D1ResultLike,
  D1SessionLike,
  D1StatementLike,
} from "../src/d1.ts";

const sqlValue = (v: unknown): SQLInputValue => {
  if (
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint"
  )
    return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new Error("unsupported parameter: " + typeof v);
};

class Statement implements D1StatementLike {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly values: readonly unknown[];
  /** What a run alone says of who answered, and what it tells its database it made a call. */
  readonly source: Source;
  readonly called: () => void;
  constructor(
    source: Source,
    called: () => void,
    sql: string,
    values: readonly unknown[] = [],
  ) {
    this.db = source.db;
    this.source = source;
    this.called = called;
    this.sql = sql;
    this.values = values;
  }
  bind(...values: unknown[]): D1StatementLike {
    return new Statement(this.source, this.called, this.sql, values);
  }
  run(): unknown[] {
    return this.db.prepare(this.sql).all(...this.values.map(sqlValue));
  }
  all<T>(): Promise<{ results: T[]; meta: D1Meta }> {
    this.called();
    return Promise.resolve({
      results: this.run() as T[],
      meta: this.source.meta,
    });
  }
}

/** What a session reads, and what it says of who answered (nothing, for a D1 with no replica). */
interface Source {
  readonly db: DatabaseSync;
  readonly meta: D1Meta;
}

/** A D1 on SQLite. `bookmarks` counts batches, so sessions see their writes. */
export class SqliteD1 implements D1Like {
  readonly db = new DatabaseSync(":memory:");
  private seq = 0;
  /** The calls its sessions have made: each batch, and each statement run alone. */
  calls = 0;
  /** The lagging replica, when there is one: a copy as of bookmark `at`. */
  private replica: { db: DatabaseSync; at: number; dir: string } | undefined;
  private readonly behind: boolean;
  constructor(options: { readonly behind?: boolean | undefined } = {}) {
    this.db.exec("PRAGMA foreign_keys = on");
    this.behind = options.behind === true;
  }
  withSession(constraintOrBookmark?: string): D1SessionLike {
    const source = this.sourceFor(constraintOrBookmark);
    return {
      prepare: (sql: string) => new Statement(source, () => this.calls++, sql),
      batch: (statements: D1StatementLike[]) => this.batch(source, statements),
      getBookmark: () => String(this.seq).padStart(8, "0"),
    };
  }
  /** Where a session reads: the database itself, or the replica when one may answer and is behind. */
  private sourceFor(constraint: string | undefined): Source {
    if (!this.behind) return { db: this.db, meta: {} };
    const primary = { db: this.db, meta: { served_by_primary: true } };
    const replica = this.replica;
    if (replica === undefined || constraint === "first-primary") return primary;
    if (
      constraint !== undefined &&
      constraint !== "first-unconstrained" &&
      Number(constraint) > replica.at
    )
      return primary;
    return { db: replica.db, meta: { served_by_primary: false } };
  }
  /** The replica comes up to date: reads any replica may answer see everything written so far. */
  catchUp(): void {
    if (!this.behind) return;
    this.dropReplica();
    const dir = mkdtempSync(join(tmpdir(), "d1-replica-"));
    const file = join(dir, "replica.sqlite");
    this.db.exec(`VACUUM INTO '${file}'`);
    this.replica = {
      db: new DatabaseSync(file, { readOnly: true }),
      at: this.seq,
      dir,
    };
  }
  private dropReplica(): void {
    if (this.replica === undefined) return;
    this.replica.db.close();
    rmSync(this.replica.dir, { recursive: true, force: true });
    this.replica = undefined;
  }
  private batch(
    source: Source,
    statements: D1StatementLike[],
  ): Promise<D1ResultLike[]> {
    this.calls++;
    const db = source.db;
    db.exec("SAVEPOINT batch");
    try {
      const out = statements.map((s) => {
        if (!(s instanceof Statement)) throw new Error("not a test statement");
        return { results: s.run(), meta: source.meta };
      });
      db.exec("RELEASE batch");
      if (db === this.db) this.seq++;
      return Promise.resolve(out);
    } catch (e) {
      db.exec("ROLLBACK TO batch");
      db.exec("RELEASE batch");
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  /** Apply a migrations folder as wrangler does, recording each file in d1_migrations. */
  migrate(dir: string): number {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    );
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const f of files) {
      this.db.exec(readFileSync(join(dir, f), "utf8"));
      this.db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
    }
    this.catchUp();
    return files.length;
  }
}
