// The repo-stands aspect's DO SQL (migrations/repo-stands), at an agent's own object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import migration0001 from "../../migrations/repo-stands/0001-initial.sql";

/** The repo-stands aspect's migrations, spread into the Domain's list. Append only. */
const repoStandsMigrations: readonly Migration[] = [
  { aspect: "repo-stands", version: 1, name: "initial", sql: migration0001 },
];

/** What the agent was last told of a repository. */
interface RepoStandsVal {
  readonly repoId: number;
  readonly at: number;
  readonly deleted: boolean;
  readonly session: string | null;
}

/** Kept past any restore of the deletion it tells of, so a word that comes late still finds it. */
const KEPT_MS = 2 * RESTORE_WINDOW_MS;

function select(sql: SqlStorage, repoId: number): RepoStandsVal | undefined {
  const row = sql
    .exec<{ at: number; deleted: number; session: string | null }>(
      "SELECT at, deleted, session FROM RepoStands WHERE repoId = ?",
      repoId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { repoId, at: row.at, deleted: row.deleted === 1, session: row.session };
}

/** Keep the newest word, and let go of those too old to matter. */
function put(sql: SqlStorage, stands: RepoStandsVal): void {
  sql
    .exec(
      "DELETE FROM RepoStands WHERE at < ? RETURNING repoId",
      stands.at - KEPT_MS,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO RepoStands (repoId, at, deleted, session) VALUES (?, ?, ?, ?) ON CONFLICT (repoId) DO UPDATE " +
        "SET at = excluded.at, deleted = excluded.deleted, session = excluded.session RETURNING repoId",
      stands.repoId,
      stands.at,
      stands.deleted ? 1 : 0,
      stands.session,
    )
    .toArray();
}

/** Whether a repository's deletion ended this session. */
function endedSession(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec("SELECT 1 FROM RepoStands WHERE session = ? LIMIT 1", session)
      .toArray().length > 0
  );
}

/** The session doesn't go on with the repository: it has, or someone ended it themselves. */
function letGo(sql: SqlStorage, session: string): void {
  sql
    .exec(
      "UPDATE RepoStands SET session = NULL WHERE session = ? RETURNING repoId",
      session,
    )
    .toArray();
}

export type { RepoStandsVal as Val };
export { endedSession, letGo, repoStandsMigrations as migrations, put, select };
