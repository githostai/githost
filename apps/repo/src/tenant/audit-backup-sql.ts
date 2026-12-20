// The audit log's tables (packages/lib/migrations/audit) as a backup reads them and its restore writes
// them (audit-backup-ops.ts). Rows go into audit_log and audit_names directly, past the views, which
// would stamp the act in force and the time now on what happened before.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import type * as AuditBackup from "./audit-backup.ts";

/** Entries after `after` through `through`, oldest first, at most `limit`: the entry's text as written. */
function selectEntries(
  sql: SqlStorage,
  after: number,
  through: number,
  limit: number,
): { readonly seq: number; readonly entry: string }[] {
  return sql
    .exec<{ seq: number; entry: string }>(
      "SELECT seq, entry FROM audit_log WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
      after,
      through,
      limit,
    )
    .toArray();
}

/** The lowest seq here less one: where a backup's walk starts. 0 for an empty log. */
function selectStart(sql: SqlStorage): number {
  return (
    sql
      .exec<{ low: number | null }>("SELECT MIN(seq) - 1 AS low FROM audit_log")
      .one().low ?? 0
  );
}

/** The highest seq here: where a backup's walk ends, so what's written meanwhile waits for the next. */
function selectTop(sql: SqlStorage): number {
  return (
    sql
      .exec<{ top: number | null }>("SELECT MAX(seq) AS top FROM audit_log")
      .one().top ?? 0
  );
}

type NameRow = {
  readonly rowid: number;
  readonly kind: Audit.Named;
  readonly id: string;
  readonly since: number;
  readonly until: number | null;
  readonly name: string | null;
  readonly gone_at: number | null;
  readonly gone_why: string | null;
};

/** Kept names after rowid `after`, in the order they were kept, at most `limit`. */
function selectNames(sql: SqlStorage, after: number, limit: number): NameRow[] {
  return sql
    .exec<NameRow>(
      "SELECT rowid, kind, id, since, until, name, gone_at, gone_why FROM audit_names " +
        "WHERE rowid > ? ORDER BY rowid LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/**
 * The `top` the restored entries here came with: their highest old seq, less where it went, less one.
 * Undefined while none is here. One row, by the (origin, origin_seq) index.
 */
function selectRestoredTop(
  sql: SqlStorage,
  origin: string,
): number | undefined {
  const row = sql
    .exec<{ seq: number; origin_seq: number }>(
      "SELECT seq, origin_seq FROM audit_log WHERE origin = ? ORDER BY origin_seq DESC LIMIT 1",
      origin,
    )
    .toArray()[0];
  return row === undefined ? undefined : row.origin_seq - row.seq - 1;
}

/** An entry restored: under `seq`, below every entry of this instance's own, once. False: it was here. */
function insertEntry(
  sql: SqlStorage,
  seq: number,
  originSeq: number,
  entry: Audit.Entry,
  origin: string,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO audit_log (seq, origin, origin_seq, entry) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT DO NOTHING RETURNING seq",
        seq,
        origin,
        originSeq,
        JSON.stringify(entry),
      )
      .toArray().length > 0
  );
}

/**
 * A kept name restored, as it was, unless the same one is here: a page sent again changes nothing. A
 * name this instance noted since (a restored account's, as the restore made it) stays beside it, and
 * the newer of the two reads as the name from then on. False: it was here.
 */
function insertName(sql: SqlStorage, n: AuditBackup.SavedName): boolean {
  return (
    sql
      .exec(
        "INSERT INTO audit_names (kind, id, since, until, name, gone_at, gone_why) " +
          "SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM audit_names " +
          "WHERE kind = ? AND id = ? AND since = ? AND name IS ? AND until IS ?) RETURNING rowid",
        n.kind,
        n.id,
        n.since,
        n.until,
        n.name,
        n.goneAt,
        n.goneWhy,
        n.kind,
        n.id,
        n.since,
        n.name,
        n.until,
      )
      .toArray().length > 0
  );
}

export type { NameRow };
export {
  insertEntry,
  insertName,
  selectEntries,
  selectNames,
  selectRestoredTop,
  selectStart,
  selectTop,
};
