// The ci aspect's concurrency places (migrations/ci 0014). Only ci-concurrency-ops.ts writes them,
// inside its callers' transactions.
import type { SqlStorage } from "@cloudflare/workers-types";

/** A run's place or a job's. */
type ConcurrencyKind = "run" | "job";

/** Where a place stands: holding its group, or waiting for it. */
type ConcurrencyState = "running" | "pending";

interface ConcurrencyRef {
  readonly kind: ConcurrencyKind;
  readonly id: number;
}

interface ConcurrencyDef extends ConcurrencyRef {
  readonly runId: number;
  /** The group, folded to lower case: what places compare by. */
  readonly grp: string;
  /** The group as the workflow wrote it, trimmed. */
  readonly label: string;
  readonly state: ConcurrencyState;
  /** It asked for `queue: max`: a newer one waits behind it, and doesn't replace it. */
  readonly stays: boolean;
}

/** A row as SQL reads it (a type, so it meets SqlStorage's record constraint). */
type ConcurrencyRow = {
  readonly kind: ConcurrencyKind;
  readonly id: number;
  readonly runId: number;
  readonly grp: string;
  readonly label: string;
  readonly state: ConcurrencyState;
  readonly stays: number;
};

const valOf = (r: ConcurrencyRow): ConcurrencyDef => ({
  ...r,
  stays: r.stays !== 0,
});

const COLUMNS = "kind, id, run_id AS runId, grp, label, state, stays";

function selectPlace(
  sql: SqlStorage,
  ref: ConcurrencyRef,
): ConcurrencyDef | undefined {
  const row = sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE kind = ? AND id = ?",
      ref.kind,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : valOf(row);
}

/** Who holds a group. */
function selectHolder(
  sql: SqlStorage,
  grp: string,
): ConcurrencyDef | undefined {
  const row = sql
    .exec<ConcurrencyRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_concurrency WHERE grp = ? AND state = 'running' LIMIT 1",
      grp,
    )
    .toArray()[0];
  return row === undefined ? undefined : valOf(row);
}

/** Who waits for a group, the one that started waiting first at the front: a place is a new row each time it's taken. */
function selectLine(sql: SqlStorage, grp: string): ConcurrencyDef[] {
  return sql
    .exec<ConcurrencyRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_concurrency WHERE grp = ? AND state = 'pending' ORDER BY rowid",
      grp,
    )
    .toArray()
    .map(valOf);
}

/** How many wait for a group, by its index alone. */
function countLine(sql: SqlStorage, grp: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ci_concurrency WHERE grp = ? AND state = 'pending'",
      grp,
    )
    .one().n;
}

function insertPlace(
  sql: SqlStorage,
  place: ConcurrencyDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_concurrency (kind, id, run_id, grp, label, state, stays, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    place.kind,
    place.id,
    place.runId,
    place.grp,
    place.label,
    place.state,
    place.stays ? 1 : 0,
    now,
  );
}

function deletePlace(sql: SqlStorage, ref: ConcurrencyRef): void {
  sql.exec(
    "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
    ref.kind,
    ref.id,
  );
}

function markRunning(sql: SqlStorage, ref: ConcurrencyRef, now: number): void {
  sql.exec(
    "UPDATE ci_concurrency SET state = 'running', at = ? WHERE kind = ? AND id = ?",
    now,
    ref.kind,
    ref.id,
  );
}

/** Run `runId`'s place and its jobs', by the run's own index. */
function selectPlacesOf(sql: SqlStorage, runId: number): ConcurrencyDef[] {
  return sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE run_id = ?",
      runId,
    )
    .toArray()
    .map(valOf);
}

export type {
  ConcurrencyKind as Kind,
  ConcurrencyState as State,
  ConcurrencyRef as Ref,
  ConcurrencyDef as Def,
  ConcurrencyDef as Val,
};
export {
  selectPlace as select,
  selectHolder,
  selectLine,
  countLine,
  insertPlace as insert,
  deletePlace as delete,
  markRunning,
  selectPlacesOf,
};
