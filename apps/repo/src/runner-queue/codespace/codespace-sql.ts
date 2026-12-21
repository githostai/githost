// The codespace aspect's one row: what a person's own codespace has beside its runner row. Only this
// module writes it, and only for a runner of kind `codespace`.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/runner-queue/codespace/0001-tables.sql";

const codespaceMigrations: readonly Migration[] = [
  { aspect: "codespace", version: 1, name: "tables", sql: migration0001 },
];

interface CodespaceVal {
  readonly idleMinutes: number;
  /** Since when its person wants it up though no job waits, ms; null: they don't. */
  readonly wantedAt: number | null;
  /** Whether Claude Code is signed in there; null: githostd hasn't said. */
  readonly signedIn: boolean | null;
}

function selectCodespace(sql: SqlStorage): CodespaceVal | undefined {
  const row = sql
    .exec<{
      readonly idleMinutes: number;
      readonly wantedAt: number | null;
      readonly signedIn: number | null;
    }>(
      "SELECT idle_minutes AS idleMinutes, wanted_at AS wantedAt, signed_in AS signedIn FROM codespace WHERE k = 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { ...row, signedIn: row.signedIn === null ? null : row.signedIn === 1 };
}

/** Its setting, as its person has it now. */
function putSettings(sql: SqlStorage, idleMinutes: number): void {
  sql.exec(
    "INSERT INTO codespace (k, idle_minutes) VALUES (1, ?) " +
      "ON CONFLICT (k) DO UPDATE SET idle_minutes = excluded.idle_minutes",
    idleMinutes,
  );
}

/** Its person wants it up, from `now` unless they already did; null: nobody waits for it any more. */
function setWanted(sql: SqlStorage, now: number | null): void {
  if (now === null)
    sql.exec(
      "UPDATE codespace SET wanted_at = NULL WHERE k = 1 AND wanted_at IS NOT NULL",
    );
  else
    sql.exec(
      "UPDATE codespace SET wanted_at = ? WHERE k = 1 AND wanted_at IS NULL",
      now,
    );
}

function setSignedIn(sql: SqlStorage, signedIn: boolean): void {
  sql.exec("UPDATE codespace SET signed_in = ? WHERE k = 1", signedIn ? 1 : 0);
}

export type { CodespaceVal as Val };
export {
  codespaceMigrations as migrations,
  putSettings,
  selectCodespace as select,
  setSignedIn,
  setWanted,
};
