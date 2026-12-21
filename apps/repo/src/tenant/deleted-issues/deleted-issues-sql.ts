// The deleted-issues aspect's table (migrations/deleted-issues), and what goes from the rows about an
// issue deleted for good: the feed's, its agents' activity's and what merges closed.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/deleted-issues/0001-tables.sql";
import * as DeletedIssues from "./deleted-issues.ts";

const deletedIssuesMigrations: readonly Migration[] = [
  {
    aspect: "deleted-issues",
    version: 1,
    name: "tables",
    sql: migration0001,
  },
];

/** How the issue stands here: undefined unless it's deleted. */
function select(
  sql: SqlStorage,
  repoId: number,
  number: number,
): "deleted" | "purged" | undefined {
  const [row] = sql
    .exec<{ purged: number }>(
      "SELECT purged FROM deleted_issues WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray();
  if (row === undefined) return undefined;
  return row.purged === 0 ? "deleted" : "purged";
}

/** The issue is deleted. Once for good, it stays so. */
function put(
  sql: SqlStorage,
  repoId: number,
  number: number,
  purged: boolean,
): void {
  sql.exec(
    "INSERT INTO deleted_issues (repo_id, number, purged) VALUES (?, ?, ?) " +
      "ON CONFLICT DO UPDATE SET purged = MAX(purged, excluded.purged)",
    repoId,
    number,
    purged ? 1 : 0,
  );
}

function remove(sql: SqlStorage, repoId: number, number: number): void {
  sql.exec(
    "DELETE FROM deleted_issues WHERE repo_id = ? AND number = ?",
    repoId,
    number,
  );
}

/** Every mark of a repository gone for good: its rows went with it. */
function removeRepo(sql: SqlStorage, repoId: number): void {
  sql.exec("DELETE FROM deleted_issues WHERE repo_id = ?", repoId);
}

/**
 * Which of `refs` are deleted, by key (DeletedIssues.keyOf). One row read where no issue is deleted, as
 * nearly always; then one a ref. The caller bounds them: a page's rows.
 */
function among(
  sql: SqlStorage,
  refs: readonly DeletedIssues.Ref[],
): ReadonlySet<string> {
  if (
    refs.length === 0 ||
    sql.exec("SELECT 1 FROM deleted_issues LIMIT 1").toArray().length === 0
  )
    return new Set();
  const asked = new Map(refs.map((r) => [DeletedIssues.keyOf(r), r]));
  return new Set(
    [...asked]
      .filter(([, r]) => select(sql, r.repoId, r.number) !== undefined)
      .map(([key]) => key),
  );
}

/** `rows` less those about a deleted issue. The caller bounds them: a page's. */
function without<
  R extends {
    readonly repoId: number;
    readonly payload: string;
    readonly subjectKind: string | null;
    readonly subjectId: string | null;
  },
>(sql: SqlStorage, rows: readonly R[]): R[] {
  const about = rows.map((r) => {
    const number = DeletedIssues.aboutOf(r);
    return number === undefined ? undefined : { repoId: r.repoId, number };
  });
  const gone = among(
    sql,
    about.filter((a) => a !== undefined),
  );
  if (gone.size === 0) return [...rows];
  return rows.filter((_, i) => {
    const a = about[i];
    return a === undefined || !gone.has(DeletedIssues.keyOf(a));
  });
}

/** The homes this Tenant has ever sent an agent's activity or access to, past `after`. */
function homesAfter(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ home: number }>(
      "SELECT home FROM views_cursor WHERE home > ? ORDER BY home LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.home);
}

/** A stored row that may be about the issue. */
type StoredRow = {
  readonly repoId: number;
  readonly payload: string;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
};

const isAbout = (r: StoredRow, ref: DeletedIssues.Ref): boolean =>
  DeletedIssues.aboutOf(r) === ref.number;

/** What's left of a row about an issue deleted for good: which issue, so reads still leave it out. */
const leftOf = (ref: DeletedIssues.Ref): string =>
  JSON.stringify({ issue: ref.number });

/**
 * A page of the repository's feed past seq `after`: the rows about the issue lose their title and
 * payload. The seq it ends at, or undefined at the feed's end.
 */
function clearFeed(
  sql: SqlStorage,
  ref: DeletedIssues.Ref,
  after: number,
  limit: number,
): number | undefined {
  const rows = sql
    .exec<StoredRow & { seq: number }>(
      "SELECT seq, repo_id AS repoId, payload, subject_kind AS subjectKind, subject_id AS subjectId " +
        "FROM feed_events WHERE repo_id = ? AND seq > ? ORDER BY seq LIMIT ?",
      ref.repoId,
      after,
      limit,
    )
    .toArray();
  for (const r of rows)
    if (isAbout(r, ref))
      sql.exec(
        "UPDATE feed_events SET title = NULL, payload = ? WHERE seq = ?",
        leftOf(ref),
        r.seq,
      );
  return rows.length < limit ? undefined : rows.at(-1)?.seq;
}

/** Where a page of agents' activity ended: the last row's key. */
type ActedAt = readonly [number, number, number, number];

/** As clearFeed, a page of every agent's activity kept here, in its table's order. */
function clearActed(
  sql: SqlStorage,
  ref: DeletedIssues.Ref,
  after: ActedAt,
  limit: number,
): ActedAt | undefined {
  const rows = sql
    .exec<
      StoredRow & {
        accountId: number;
        at: number;
        tenantId: number;
        seq: number;
      }
    >(
      "SELECT account_id AS accountId, at, tenant_id AS tenantId, seq, repo_id AS repoId, payload, " +
        "subject_kind AS subjectKind, subject_id AS subjectId FROM actor_feed " +
        "WHERE (account_id, at, tenant_id, seq) > (?, ?, ?, ?) ORDER BY account_id, at, tenant_id, seq LIMIT ?",
      ...after,
      limit,
    )
    .toArray();
  for (const r of rows)
    if (r.repoId === ref.repoId && isAbout(r, ref))
      sql.exec(
        "UPDATE actor_feed SET title = NULL, payload = ? WHERE account_id = ? AND at = ? AND tenant_id = ? AND seq = ?",
        leftOf(ref),
        r.accountId,
        r.at,
        r.tenantId,
        r.seq,
      );
  const last = rows.at(-1);
  return rows.length < limit || last === undefined
    ? undefined
    : [last.accountId, last.at, last.tenantId, last.seq];
}

export type { ActedAt };
export {
  clearActed,
  clearFeed,
  homesAfter,
  put,
  remove,
  removeRepo,
  select,
  deletedIssuesMigrations as migrations,
  without,
};
