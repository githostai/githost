// The agents this Tenant knows another agent made (reach 0013): each one's chain, for the reads
// that have no request of its own to take it from. reach-sql.ts owns the migrations.
import type { SqlStorage } from "@cloudflare/workers-types";

type MadeRow = {
  readonly accountId: number;
  readonly anchorId: number;
  /** A JSON list of ids: its maker first, up to its person. */
  readonly chain: string;
  /** When its request last said so; null at its home. */
  readonly seenAt: number | null;
};

const MADE_COLUMNS =
  "account_id AS accountId, anchor_id AS anchorId, chain, seen_at AS seenAt";

function select(sql: SqlStorage, accountId: number): MadeRow | undefined {
  return sql
    .exec<MadeRow>(
      "SELECT " + MADE_COLUMNS + " FROM made_agents WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

function put(sql: SqlStorage, row: MadeRow): void {
  sql
    .exec(
      "INSERT INTO made_agents (account_id, anchor_id, chain, seen_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET anchor_id = excluded.anchor_id, chain = excluded.chain, " +
        "seen_at = excluded.seen_at RETURNING account_id",
      row.accountId,
      row.anchorId,
      row.chain,
      row.seenAt,
    )
    .toArray();
}

function remove(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM made_agents WHERE account_id = ? RETURNING account_id",
      accountId,
    )
    .toArray();
}

/** Forget up to `limit` agents of other homes last seen before `cutoff`, longest ago first. */
function prune(sql: SqlStorage, cutoff: number, limit: number): void {
  sql
    .exec(
      "DELETE FROM made_agents WHERE account_id IN (SELECT account_id FROM made_agents " +
        "WHERE seen_at IS NOT NULL AND seen_at < ? ORDER BY seen_at LIMIT ?) RETURNING account_id",
      cutoff,
      limit,
    )
    .toArray();
}

/**
 * Where `left` was shut out, `accountId`, which it made or which was made below it, is too: by an administrator, if
 * any it takes this from was.
 */
function keepShutOut(sql: SqlStorage, left: number, accountId: number): void {
  sql.exec(
    "INSERT INTO shut_out (repo_id, account_id, by_own) SELECT repo_id, ?, by_own FROM shut_out WHERE account_id = ? " +
      "ON CONFLICT DO UPDATE SET by_own = 0 WHERE by_own = 1 AND excluded.by_own = 0",
    accountId,
    left,
  );
}

export type { MadeRow };
export { keepShutOut, prune, put, remove, select };
