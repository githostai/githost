// The names each repository here has told of its keys and secrets (migrations/names-kept).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { Kind, Told } from "../../saved-names/saved-names.ts";
import migration0001 from "../../../migrations/names-kept/0001-tables.sql";
import migration0002 from "../../../migrations/names-kept/0002-changes.sql";
import type { Key, Repository } from "./names-kept.ts";

const migrations: readonly Migration[] = [
  { aspect: "names-kept", version: 1, name: "tables", sql: migration0001 },
  { aspect: "names-kept", version: 2, name: "changes", sql: migration0002 },
];

type Row = {
  readonly kind: Kind;
  readonly place: string;
  readonly name: string;
};

const idOf = ({ kind, place, name }: Row): string =>
  JSON.stringify([kind, place, name]);

/**
 * What a repository told, in place of what it told before: only what differs is written. Of a kind it couldn't read,
 * the names it had stand.
 */
function put(sql: SqlStorage, repoId: number, { names, missing }: Told): void {
  const now = new Set(names.map(idOf));
  const were = sql
    .exec<Row & { at: number | null; byId: number | null }>(
      "SELECT kind, place, name, at, by_id AS byId FROM names_kept WHERE repo_id = ?",
      repoId,
    )
    .toArray();
  const had = new Map(were.map((row) => [idOf(row), row]));
  const unread = missing.filter((kind) => !names.some((n) => n.kind === kind));
  for (const row of were)
    if (!now.has(idOf(row)) && !unread.includes(row.kind))
      sql
        .exec(
          "DELETE FROM names_kept WHERE repo_id = ? AND kind = ? AND place = ? AND name = ? RETURNING repo_id",
          repoId,
          row.kind,
          row.place,
          row.name,
        )
        .toArray();
  for (const row of names) {
    const was = had.get(idOf(row));
    if (was === undefined || was.at !== row.at || was.byId !== row.byId)
      sql
        .exec(
          "INSERT INTO names_kept (repo_id, kind, place, name, at, by_id) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT DO UPDATE SET at = excluded.at, by_id = excluded.by_id RETURNING repo_id",
          repoId,
          row.kind,
          row.place,
          row.name,
          row.at,
          row.byId,
        )
        .toArray();
  }
  sql
    .exec(
      "INSERT INTO names_told (repo_id, whole) VALUES (?, ?) ON CONFLICT (repo_id) DO UPDATE SET whole = excluded.whole " +
        "WHERE whole <> excluded.whole RETURNING repo_id",
      repoId,
      missing.length === 0 ? 1 : 0,
    )
    .toArray();
}

/** What it told last couldn't be taken, so what's here may be old: it hasn't told, until it tells again. */
function untold(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM names_told WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
}

/** It left this home (purged, or moved away), and its names with it. */
function forget(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM names_kept WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  untold(sql, repoId);
}

type PlaceRow = {
  readonly at: number | null;
  readonly byId: number | null;
  readonly kind: Kind;
  readonly place: string;
  readonly repoId: number;
  readonly repoName: string;
};

/** Where the repositories listed here save `name`, by repository: of `limit` of them, should there be more. */
function selectPlaces(
  sql: SqlStorage,
  name: string,
  limit: number,
): readonly PlaceRow[] {
  return sql
    .exec<PlaceRow>(
      "SELECT kind, place, at, byId, repoId, repoName FROM (SELECT k.kind, k.place, k.at, k.by_id AS byId, r.repo_id AS repoId, r.name AS repoName, " +
        "r.name_lc AS lc FROM names_kept k CROSS JOIN repos r ON r.repo_id = k.repo_id WHERE k.name = ? LIMIT ?) " +
        "ORDER BY lc, repoId, kind, place",
      name,
      limit,
    )
    .toArray();
}

/**
 * What the repositories here save after `after`, in the index's own order, `limit` at most. One no longer listed (deleted,
 * and kept to be restored) has no repoName, and is read all the same, so that a page goes on from where it stopped.
 */
function selectNames(
  sql: SqlStorage,
  after: Key | null,
  limit: number,
): readonly (Omit<PlaceRow, "repoName"> & {
  readonly name: string;
  readonly repoName: string | null;
})[] {
  return sql
    .exec<
      Omit<PlaceRow, "repoName"> & {
        readonly name: string;
        readonly repoName: string | null;
      }
    >(
      "SELECT k.name, k.kind, k.place, k.at, k.by_id AS byId, k.repo_id AS repoId, r.name AS repoName FROM (SELECT name, repo_id, kind, place, at, by_id " +
        "FROM names_kept " +
        (after === null
          ? ""
          : "WHERE (name, repo_id, kind, place) > (?, ?, ?, ?) ") +
        "ORDER BY name, repo_id, kind, place LIMIT ?) k LEFT JOIN repos r ON r.repo_id = k.repo_id " +
        "ORDER BY k.name, k.repo_id, k.kind, k.place",
      ...(after ?? []),
      limit,
    )
    .toArray();
}

/**
 * The repositories listed here that haven't told, or couldn't tell all, by name: the first `shown`, and how many of the
 * first `limit` there are; null where there are more than that to look at.
 */
function selectUntold(
  sql: SqlStorage,
  shown: number,
  limit: number,
): {
  readonly repositories: readonly Repository[];
  readonly total: number | null;
} {
  // By the index of names alone, until it's known which to name.
  const looked = sql
    .exec<{ repoId: number; told: number }>(
      "SELECT r.repo_id AS repoId, COALESCE(t.whole, 0) AS told FROM " +
        "(SELECT repo_id, name_lc FROM repos ORDER BY name_lc, repo_id LIMIT ?) r " +
        "LEFT JOIN names_told t ON t.repo_id = r.repo_id",
      limit + 1,
    )
    .toArray();
  const untoldIds = looked.filter((r) => r.told === 0).map((r) => r.repoId);
  return {
    repositories: sql
      .exec<{ repoId: number; name: string }>(
        "SELECT r.repo_id AS repoId, r.name FROM json_each(?) j CROSS JOIN repos r ON r.repo_id = j.value " +
          "ORDER BY r.name_lc, r.repo_id",
        JSON.stringify(untoldIds.slice(0, shown)),
      )
      .toArray(),
    total: looked.length > limit ? null : untoldIds.length,
  };
}

export {
  forget,
  migrations,
  put,
  selectNames,
  selectPlaces,
  selectUntold,
  untold,
};
