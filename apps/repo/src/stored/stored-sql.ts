// The repository's stored total (repo.stored_bytes, written through RepoSql). addStoredBytes runs
// inside the caller's transaction, so a change and its count commit together; it queues one
// stored/settle while none is queued, for an hour on: telling the payer writes more rows here and
// there than the edit that kept a few hundred bytes of an old version, so an hour's edits are told
// together. A large change doesn't wait. A pack's bytes are counted by PacksSql as it's listed.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/stored/0001-stored.sql";
import migration0002 from "../../migrations/stored/0002-total.sql";
import migration0003 from "../../migrations/stored/0003-git-bytes.sql";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Stored from "./stored.ts";

const storedMigrations: readonly Migration[] = [
  { aspect: "stored", version: 1, name: "stored", sql: migration0001 },
  { aspect: "stored", version: 2, name: "total", sql: migration0002 },
  { aspect: "stored", version: 3, name: "git-bytes", sql: migration0003 },
];

/** How long a change waits for others to be told with it. */
const SETTLE_WAIT_MS = 3600_000;
/** A growth of this many bytes is told now. Anything freed is told now too, since whoever freed it is waiting for the room. */
const SETTLE_NOW_BYTES = 1 << 20;

/** Queue the stored/settle that tells the total after a change of `delta`, or bring the one waiting forward. */
function queueSettle(sql: SqlStorage, delta: number): void {
  const now = Date.now();
  QueueSql.ensure(
    sql,
    { type: "stored/settle" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        delta < 0 || delta >= SETTLE_NOW_BYTES ? now : now + SETTLE_WAIT_MS,
    },
  );
}

/**
 * Add `delta` bytes (negative: freed) to the repository's total, inside the caller's transaction, and
 * have its payer told. Where a reservation is settled for them (PacksActor.enqueueSettleOf), that
 * tells the total: count them with RepoSql.addStored alone.
 */
function addStoredBytes(sql: SqlStorage, delta: number): void {
  if (delta === 0) return;
  RepoSql.addStored(sql, delta);
  queueSettle(sql, delta);
}

/**
 * The total summed again from everything it counts, in the caller's transaction: after a restore put
 * the rows in. A test holds the running total to the same sum. The size of its git data is summed again with it.
 */
function recount(sql: SqlStorage): Stored.Val {
  const { bytes } = sql
    .exec<{ bytes: number }>(
      "SELECT COALESCE((SELECT SUM(bytes) FROM packs WHERE key LIKE 'r' || repo.repo_id || '/%'), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM release_assets), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM ci_artifacts WHERE state = 'ready'), 0)" +
        " + COALESCE((SELECT SUM(size) FROM ci_caches WHERE status = 'ready'), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM images WHERE payer_id IS NULL AND gone_at IS NULL), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM lfs_objects WHERE standing = 'own'), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM issues_versions), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM pulls_versions), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM merge_versions), 0)" +
        " + COALESCE((SELECT SUM(bytes) FROM watches_versions), 0)" +
        " AS bytes FROM repo",
    )
    .one();
  RepoSql.addStored(sql, bytes - RepoSql.selectStored(sql).bytes);
  RepoSql.setGitBytes(
    sql,
    sql
      .exec<{ bytes: number }>(
        "SELECT COALESCE(SUM(bytes), 0) AS bytes FROM packs WHERE hidden = 0",
      )
      .one().bytes,
  );
  return RepoSql.selectStored(sql);
}

/**
 * What the payer is told: the total as it is now. Undefined once the repository's purge began, when
 * the payer drops all it counted here: more told after that would stay counted.
 */
function selectTold(sql: SqlStorage): Stored.Val | undefined {
  const deletion = RepoSql.selectDeletion(sql);
  return deletion !== undefined && deletion.purgedAt !== null
    ? undefined
    : RepoSql.selectStored(sql);
}

export {
  SETTLE_NOW_BYTES,
  SETTLE_WAIT_MS,
  storedMigrations as migrations,
  addStoredBytes,
  queueSettle,
  recount,
  selectTold,
};
