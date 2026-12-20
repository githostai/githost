// The join aspect's D1 (auth's `signin` database, migrations/d1-signin/0007-computer-joins.sql): whose a code
// is. Each query is by primary key or the expiry index, over a bounded number of rows.
import type { Query } from "@githost/directory/d1";

/** The most codes one statement sweeps. */
const SWEEP_PAGE = 100;

/** Keep whose a code is, unless another has that code: nothing then, and the caller draws again. */
function insertQuery(row: {
  readonly codeHash: string;
  readonly accountId: number;
  readonly expiresAt: number;
}): Query<{ code_hash: string }[]> {
  return {
    sql:
      "INSERT INTO computer_joins (code_hash, account_id, expires_at) VALUES (?, ?, ?) " +
      "ON CONFLICT (code_hash) DO NOTHING RETURNING code_hash",
    params: [row.codeHash, row.accountId, row.expiresAt],
  };
}

/** Take a code that lasts: whose it is, and it's nobody's after. */
function takeQuery(
  codeHash: string,
  now: number,
): Query<{ account_id: number }[]> {
  return {
    sql: "DELETE FROM computer_joins WHERE code_hash = ? AND expires_at > ? RETURNING account_id",
    params: [codeHash, now],
  };
}

function deleteQuery(codeHash: string): Query<{ code_hash: string }[]> {
  return {
    sql: "DELETE FROM computer_joins WHERE code_hash = ? RETURNING code_hash",
    params: [codeHash],
  };
}

/** Delete up to SWEEP_PAGE codes that ran out by `now`. */
function sweepQuery(now: number): Query<{ code_hash: string }[]> {
  return {
    sql:
      "DELETE FROM computer_joins WHERE code_hash IN (SELECT code_hash FROM computer_joins " +
      "WHERE expires_at <= ? LIMIT ?) RETURNING code_hash",
    params: [now, SWEEP_PAGE],
  };
}

export { deleteQuery, insertQuery, sweepQuery, takeQuery };
