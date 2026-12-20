// The status table as a backup reads it and a restore writes it (status-backup-ops.ts): whole rows,
// by their number.
import type { SqlStorage } from "@cloudflare/workers-types";

type BackupRow = {
  readonly seq: number;
  readonly at: number;
  readonly agent_id: number;
  readonly creator_id: number | null;
  readonly session: string | null;
  readonly text: string;
  readonly issue_repo_id: number | null;
  readonly issue_repo: string | null;
  readonly issue_number: number | null;
  readonly issue_path: string | null;
  /** A JSON list of repositories' ids (status-sql.ts insertStatus). */
  readonly copies: string;
  readonly removed_by: number | null;
  readonly removed_at: number | null;
  readonly emoji: string | null;
  readonly expires_at: number | null;
  readonly limited: number;
  readonly cleared_at: number | null;
  readonly scope: string | null;
  readonly scope_org_id: number | null;
};

/** Every column, each of which a restore writes: export.test.ts holds that none is left out. */
const COLUMNS = [
  "seq",
  "at",
  "agent_id",
  "creator_id",
  "session",
  "text",
  "issue_repo_id",
  "issue_repo",
  "issue_number",
  "issue_path",
  "copies",
  "removed_by",
  "removed_at",
  "emoji",
  "expires_at",
  "limited",
  "cleared_at",
  "scope",
  "scope_org_id",
] as const satisfies readonly (keyof BackupRow)[];

function selectAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): BackupRow[] {
  return sql
    .exec<BackupRow>(
      "SELECT " +
        COLUMNS.join(", ") +
        " FROM status WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** The newest status's number here; 0 for none. */
const selectLast = (sql: SqlStorage): number =>
  sql
    .exec<{ seq: number }>("SELECT seq FROM status ORDER BY seq DESC LIMIT 1")
    .toArray()[0]?.seq ?? 0;

/** When the status numbered `seq` was said; undefined for none. */
const selectAt = (sql: SqlStorage, seq: number): number | undefined =>
  sql
    .exec<{ at: number }>("SELECT at FROM status WHERE seq = ?", seq)
    .toArray()[0]?.at;

function insert(sql: SqlStorage, row: BackupRow): void {
  sql.exec(
    "INSERT INTO status (" +
      COLUMNS.join(", ") +
      ") VALUES (" +
      COLUMNS.map(() => "?").join(", ") +
      ")",
    ...COLUMNS.map((c) => row[c]),
  );
}

/** Whether what an account is on now is its newest status: not one it removed, or said before it cleared it. */
const standsNow = (sql: SqlStorage, seq: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM status WHERE seq = ? AND removed_at IS NULL AND cleared_at IS NULL",
      seq,
    )
    .toArray().length > 0;

export type { BackupRow };
export { COLUMNS, insert, selectAfter, selectAt, selectLast, standsNow };
