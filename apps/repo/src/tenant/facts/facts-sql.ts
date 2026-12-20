// The facts aspect's DO SQL: facts_out (what changed since it was written) and facts_state (the
// recorded store and the backfill's cursor), one row made by the migration.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0003 from "../../../migrations/tenant-facts/0003-tables.sql";
import migration0004 from "../../../migrations/tenant-facts/0004-sent.sql";

/** The facts aspect's migrations, spread into the Domain's list. Append only. */
const factsMigrations: readonly Migration[] = [
  { aspect: "tenant-facts", version: 3, name: "tables", sql: migration0003 },
  { aspect: "tenant-facts", version: 4, name: "sent", sql: migration0004 },
];

/** A repository whose facts changed, at its version (facts-ops.ts stampOf); rewrite 1 when its row is to be written afresh. */
type FactsChange = {
  readonly repoId: number;
  readonly version: number;
  readonly rewrite: number;
};

/** Where the writer stands. */
type FactsState = {
  readonly store: number | null;
  readonly backfillAfter: number | null;
  /** The newest version a write has sent; 0 before the first. */
  readonly sent: number;
};

/** The repository changed at `version`: kept at the newest. */
function markChanged(sql: SqlStorage, repoId: number, version: number): void {
  sql
    .exec(
      "INSERT INTO facts_out (repo_id, version) VALUES (?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version) RETURNING repo_id",
      repoId,
      version,
    )
    .toArray();
}

/**
 * Every repository `ownerId` owns here, to be written afresh at `version`: its owner's login changed,
 * or the owner arrived after it. One statement over the Tenant's own rows. How many.
 */
function markOwned(sql: SqlStorage, ownerId: number, version: number): number {
  return sql
    .exec(
      "INSERT INTO facts_out (repo_id, version, rewrite) " +
        "SELECT repo_id, ?, 1 FROM repos WHERE owner_id = ? " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version), rewrite = 1 " +
        "RETURNING repo_id",
      version,
      ownerId,
    )
    .toArray().length;
}

/** The repository to be written afresh at `version` (the backfill: what a store holds may be older). */
function markRewrite(sql: SqlStorage, repoId: number, version: number): void {
  sql
    .exec(
      "INSERT INTO facts_out (repo_id, version, rewrite) VALUES (?, ?, 1) " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version), rewrite = 1 " +
        "RETURNING repo_id",
      repoId,
      version,
    )
    .toArray();
}

/** The first `limit` changes, by repository. */
function pageChanged(sql: SqlStorage, limit: number): FactsChange[] {
  return sql
    .exec<FactsChange>(
      "SELECT repo_id AS repoId, version, rewrite FROM facts_out ORDER BY repo_id LIMIT ?",
      limit,
    )
    .toArray();
}

/**
 * Written: each change goes unless a newer one, or a rewrite, came meanwhile. A statement each, by key:
 * a row read for each one gone, where one statement over the list reads several.
 */
function clearChanged(sql: SqlStorage, written: readonly FactsChange[]): void {
  for (const { repoId, version, rewrite } of written)
    sql
      .exec(
        "DELETE FROM facts_out WHERE repo_id = ? AND version <= ? AND rewrite <= ? RETURNING repo_id",
        repoId,
        version,
        rewrite,
      )
      .toArray();
}

function selectState(sql: SqlStorage): FactsState {
  const row = sql
    .exec<{
      store: number | null;
      backfillAfter: number | null;
      sent: number;
    }>(
      "SELECT store, backfill_after AS backfillAfter, sent FROM facts_state WHERE id = 1",
    )
    .one();
  return {
    store: row.store,
    backfillAfter: row.backfillAfter,
    sent: row.sent,
  };
}

/** The store this Tenant writes from now on, with the backfill started from the first repository. */
function recordStore(sql: SqlStorage, store: number): void {
  sql
    .exec(
      "UPDATE facts_state SET store = ?, backfill_after = 0 WHERE id = 1 AND store IS NULL RETURNING id",
      store,
    )
    .toArray();
}

/** A write is about to send `version`: what changes from now on is marked past it. */
function setSent(sql: SqlStorage, version: number): void {
  sql
    .exec(
      "UPDATE facts_state SET sent = ?1 WHERE id = 1 AND sent < ?1 RETURNING id",
      version,
    )
    .toArray();
}

/** The backfill's cursor: past `after`, or done (null). */
function setBackfill(sql: SqlStorage, after: number | null): void {
  sql
    .exec(
      "UPDATE facts_state SET backfill_after = ? WHERE id = 1 RETURNING id",
      after,
    )
    .toArray();
}

/** The Tenant's repositories after `after`, by id: the backfill's page. */
function repoIdsAfter(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

export type { FactsChange as Change, FactsState as State };
export {
  factsMigrations as migrations,
  clearChanged,
  markChanged,
  markOwned,
  markRewrite,
  pageChanged,
  recordStore,
  repoIdsAfter,
  selectState,
  setBackfill,
  setSent,
};
