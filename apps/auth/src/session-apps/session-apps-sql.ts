// The session-apps aspect's SQL, at an agent's object: one row.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/session-apps/0001-initial.sql";

const migrations: readonly Migration[] = [
  { aspect: "session-apps", version: 1, name: "initial", sql: migration0001 },
];

type Row = {
  readonly session: string;
  readonly apps: string;
  readonly at: number;
};

/** Keep what `session` has listening, in place of what was there. The same again writes nothing. */
function put(sql: SqlStorage, accountId: number, row: Row): void {
  sql.exec(
    "INSERT INTO SessionApps (accountId, session, apps, at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET " +
      "session = excluded.session, apps = excluded.apps, at = excluded.at " +
      "WHERE session <> excluded.session OR apps <> excluded.apps",
    accountId,
    row.session,
    row.apps,
    row.at,
  );
}

function select(sql: SqlStorage, accountId: number): Row | undefined {
  return sql
    .exec<Row>(
      "SELECT session, apps, at FROM SessionApps WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

export { migrations, put, select };
