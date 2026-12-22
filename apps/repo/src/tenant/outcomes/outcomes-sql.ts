// The Tenant's outcomes aspect's table (migrations/outcomes): each issue a merge closed, kept 9 days.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/outcomes/0001-tables.sql";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import type * as ReachSql from "../reach/reach-sql.ts";
import type { Outcome } from "./outcomes.ts";

const outcomesMigrations: readonly Migration[] = [
  { aspect: "outcomes", version: 1, name: "tables", sql: migration0001 },
];

/** An issue a merge closed; the same (repository, issue, pull request) again changes nothing. */
function insert(sql: SqlStorage, o: Outcome): void {
  sql
    .exec(
      "INSERT INTO outcomes (repo_id, issue, pull, title, closed_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, issue, pull) DO NOTHING RETURNING repo_id",
      o.repoId,
      o.issue,
      o.pull,
      o.title,
      o.closedAt,
    )
    .toArray();
}

/** An issue opened again: nothing it was closed by counts as done any more. */
function reopened(sql: SqlStorage, repoId: number, issue: number): void {
  sql
    .exec(
      "DELETE FROM outcomes WHERE repo_id = ? AND issue = ? RETURNING repo_id",
      repoId,
      issue,
    )
    .toArray();
}

/** An outcome as SQL answers it: a row type, as exec wants one. */
type OutcomeRow = {
  readonly repoId: number;
  readonly issue: number;
  readonly pull: number;
  readonly title: string;
  readonly closedAt: number;
};

/**
 * The newest `scan` closed after `since`, by the index on when each closed, and of those, the ones the
 * reader ranks at least `least` on (`rank`, over the `repos` row `r`) and, where `granted` isn't null,
 * in one of its repositories. Their order is the caller's to set: at most `scan` rows.
 */
function newest(
  sql: SqlStorage,
  q: {
    readonly since: number;
    readonly scan: number;
    readonly rank: ReachSql.RankSql;
    readonly least: number;
    readonly granted: readonly number[] | null;
  },
): { readonly rows: Outcome[]; readonly scanned: number } {
  const window = sql
    .exec<OutcomeRow>(
      "SELECT repo_id AS repoId, issue, pull, title, closed_at AS closedAt " +
        "FROM outcomes INDEXED BY outcomes_closed WHERE closed_at > ? ORDER BY closed_at DESC LIMIT ?",
      q.since,
      q.scan,
    )
    .toArray();
  if (window.length === 0) return { rows: [], scanned: 0 };
  const repoIds = [...new Set(window.map((o) => o.repoId))].filter(
    (id) => q.granted === null || q.granted.includes(id),
  );
  if (repoIds.length === 0) return { rows: [], scanned: window.length };
  // Placeholders, not json_each: at most `scan` of them, and each json_each value is a row read.
  const readable = new Set(
    sql
      .exec<{ readonly repoId: number }>(
        "SELECT r.repo_id AS repoId FROM repos AS r WHERE r.repo_id IN (" +
          repoIds.map(() => "?").join(", ") +
          ") AND " +
          q.rank.sql +
          " >= ?",
        ...repoIds,
        ...q.rank.args,
        q.least,
      )
      .toArray()
      .map((r) => r.repoId),
  );
  return {
    // Not those deleted since: they come back with their issue (deleted-issues).
    rows: window.filter(
      (o) =>
        readable.has(o.repoId) &&
        DeletedIssuesSql.select(sql, o.repoId, o.issue) === undefined,
    ),
    scanned: window.length,
  };
}

/** A page of those closed before `cutoff`, oldest first: how many went. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM outcomes WHERE rowid IN (SELECT rowid FROM outcomes INDEXED BY outcomes_closed " +
        "WHERE closed_at < ? ORDER BY closed_at LIMIT ?) RETURNING 1",
      cutoff,
      limit,
    )
    .toArray().length;
}

function any(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM outcomes LIMIT 1").toArray().length > 0;
}

export {
  any,
  insert,
  newest,
  outcomesMigrations as migrations,
  prune,
  reopened,
};
