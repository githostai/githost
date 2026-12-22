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
  /** The agent's newest session as it was deleted, if it worked there. */
  readonly session: string | null;
  /** That session goes on once it's restored: the deletion ended it, or kept it from going on since. */
  readonly goesOn: boolean;
}

/** Kept past any restore of the deletion it tells of, so a word that comes late still finds it. */
const KEPT_MS = 2 * RESTORE_WINDOW_MS;

/** Old words let go of as a new one comes: more than one, so they never pile up. */
const PRUNED = 2;

function select(sql: SqlStorage, repoId: number): RepoStandsVal | undefined {
  const row = sql
    .exec<{
      at: number;
      deleted: number;
      session: string | null;
      goesOn: number;
    }>(
      "SELECT at, deleted, session, goesOn FROM RepoStands WHERE repoId = ?",
      repoId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        repoId,
        at: row.at,
        deleted: row.deleted === 1,
        session: row.session,
        goesOn: row.goesOn === 1,
      };
}

/** Keep the newest word, and let go of those too old to matter. */
function put(sql: SqlStorage, stands: RepoStandsVal): void {
  sql
    .exec(
      "DELETE FROM RepoStands WHERE repoId IN (SELECT repoId FROM RepoStands WHERE at < ? ORDER BY at LIMIT ?) " +
        "RETURNING repoId",
      stands.at - KEPT_MS,
      PRUNED,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO RepoStands (repoId, at, deleted, session, goesOn) VALUES (?, ?, ?, ?, ?) ON CONFLICT (repoId) DO UPDATE " +
        "SET at = excluded.at, deleted = excluded.deleted, session = excluded.session, goesOn = excluded.goesOn RETURNING repoId",
      stands.repoId,
      stands.at,
      stands.deleted ? 1 : 0,
      stands.session,
      stands.goesOn ? 1 : 0,
    )
    .toArray();
}

/** Whether this session goes on with a repository: its deletion ended it, or is ending it, or kept it from going on. */
function waitsForRepo(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM RepoStands WHERE session = ? AND goesOn = 1 LIMIT 1",
        session,
      )
      .toArray().length > 0
  );
}

/**
 * Something of githost's would have this session go on. Whether the repository it works in is deleted: then it waits,
 * and goes on once that's restored.
 */
function holdsBack(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec(
        "UPDATE RepoStands SET goesOn = 1 WHERE session = ? AND deleted = 1 RETURNING repoId",
        session,
      )
      .toArray().length > 0
  );
}

/** The session doesn't go on with the repository: it has, or someone ended it themselves. */
function letGo(sql: SqlStorage, session: string): void {
  sql
    .exec(
      "UPDATE RepoStands SET goesOn = 0 WHERE session = ? RETURNING repoId",
      session,
    )
    .toArray();
}

export type { RepoStandsVal as Val };
export {
  waitsForRepo,
  holdsBack,
  letGo,
  repoStandsMigrations as migrations,
  put,
  select,
};
