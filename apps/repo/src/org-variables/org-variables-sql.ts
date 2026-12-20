// The org-variables aspect's DO SQL (migrations/org-variables). Only org-variables-ops writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/org-variables/0001-variables.sql";
import type * as OrgVariables from "./org-variables.ts";

/** Append only. */
const migrations: readonly Migration[] = [
  {
    aspect: "org-variables",
    version: 1,
    name: "variables",
    sql: migration0001,
  },
];

type Row = {
  readonly name: string;
  readonly value: string;
  readonly visibility: OrgVariables.Val["visibility"];
  readonly createdAt: number;
  readonly updatedAt: number;
};

const COLUMNS =
  "name, value, visibility, created_at AS createdAt, updated_at AS updatedAt";

const selectVariable = (
  sql: SqlStorage,
  name: string,
): OrgVariables.Val | undefined =>
  sql
    .exec<Row>("SELECT " + COLUMNS + " FROM org_variables WHERE name = ?", name)
    .toArray()[0];

const selectVariables = (
  sql: SqlStorage,
  limit: number,
  offset: number,
): OrgVariables.Val[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM org_variables ORDER BY name LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    .toArray();

const countVariables = (sql: SqlStorage): number =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM org_variables").one().n;

function insertVariable(sql: SqlStorage, v: OrgVariables.Val): void {
  sql.exec(
    "INSERT INTO org_variables (name, value, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    v.name,
    v.value,
    v.visibility,
    v.createdAt,
    v.updatedAt,
  );
}

/** Variable `name` as `v` has it, its name included: its selection follows a rename. */
function updateVariable(
  sql: SqlStorage,
  name: string,
  v: OrgVariables.Val,
): void {
  sql.exec(
    "UPDATE org_variables SET name = ?, value = ?, visibility = ?, updated_at = ? WHERE name = ?",
    v.name,
    v.value,
    v.visibility,
    v.updatedAt,
    name,
  );
  if (v.name !== name)
    sql.exec(
      "UPDATE org_variables_selected SET name = ? WHERE name = ?",
      v.name,
      name,
    );
}

/** Whether there was one; its selection goes with it. */
function deleteVariable(sql: SqlStorage, name: string): boolean {
  setSelected(sql, name, []);
  return (
    sql.exec("DELETE FROM org_variables WHERE name = ?", name).rowsWritten > 0
  );
}

const selectSelected = (
  sql: SqlStorage,
  name: string,
  limit: number,
  offset: number,
): number[] =>
  sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM org_variables_selected WHERE name = ? ORDER BY repo_id LIMIT ? OFFSET ?",
      name,
      limit,
      offset,
    )
    .toArray()
    .map((r) => r.repoId);

const countSelected = (sql: SqlStorage, name: string): number =>
  sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM org_variables_selected WHERE name = ?",
      name,
    )
    .one().n;

function setSelected(
  sql: SqlStorage,
  name: string,
  repoIds: readonly number[],
): void {
  sql.exec("DELETE FROM org_variables_selected WHERE name = ?", name);
  for (const id of new Set(repoIds)) addSelected(sql, name, id);
}

function addSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "INSERT INTO org_variables_selected (name, repo_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
    name,
    repoId,
  );
}

function removeSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "DELETE FROM org_variables_selected WHERE name = ? AND repo_id = ?",
    name,
    repoId,
  );
}

/** Those a run in `repoId` reads, by name, read one at a time: the caller stops when it has enough. */
const selectForRun = (
  sql: SqlStorage,
  repoId: number,
  isPrivate: boolean,
): Iterable<{ readonly name: string; readonly value: string }> =>
  sql.exec<{ name: string; value: string }>(
    "SELECT v.name, v.value FROM org_variables v WHERE v.visibility = 'all' " +
      "OR (v.visibility = 'private' AND ?) " +
      "OR (v.visibility = 'selected' AND EXISTS (SELECT 1 FROM org_variables_selected s " +
      "WHERE s.name = v.name AND s.repo_id = ?)) ORDER BY v.name",
    isPrivate ? 1 : 0,
    repoId,
  );

export {
  addSelected,
  countSelected,
  countVariables,
  deleteVariable,
  insertVariable,
  migrations,
  removeSelected,
  selectForRun,
  selectSelected,
  selectVariable,
  selectVariables,
  setSelected,
  updateVariable,
};
