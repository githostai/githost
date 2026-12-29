// The environments' variables (ci_environment_variables, migrations ci 0050 and 0053). Only
// ci-environment-variables-ops.ts writes them, and what deletes an environment or moves the repository.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Deployments from "../deployments/deployments.ts";
import type * as Ci from "./ci.ts";

type Environment = Pick<Deployments.EnvironmentVal, "environmentId" | "name">;

const COLUMNS =
  "name, value, created_at AS createdAt, updated_at AS updatedAt, " +
  "iif(updated_by_at = updated_at, updated_by, NULL) AS updatedBy";

/** When a variable is saved, and by whose account. */
interface Saved {
  readonly now: number;
  readonly by: number | null;
}

type VariableRow = {
  readonly name: string;
  readonly value: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly updatedBy: number | null;
};

const variableOf = (r: VariableRow): Ci.VariableVal => ({
  ...r,
  updatedBy: r.updatedBy ?? undefined,
});

function select(
  sql: SqlStorage,
  environmentId: number,
  name: string,
): Ci.VariableVal | undefined {
  return sql
    .exec<VariableRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_environment_variables WHERE environment_id = ? AND name = ?",
      environmentId,
      name,
    )
    .toArray()
    .map(variableOf)[0];
}

function selectAll(
  sql: SqlStorage,
  environmentId: number,
  limit: number,
  offset: number,
): Ci.VariableVal[] {
  return sql
    .exec<VariableRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_environment_variables WHERE environment_id = ? ORDER BY name LIMIT ? OFFSET ?",
      environmentId,
      limit,
      offset,
    )
    .toArray()
    .map(variableOf);
}

/** The first `limit` names of every environment's variables. */
const selectNames = (
  sql: SqlStorage,
  limit: number,
): { readonly environment: string; readonly name: string }[] =>
  sql
    .exec<{ environment: string; name: string }>(
      "SELECT environment, name FROM ci_environment_variables ORDER BY environment_id, name LIMIT ?",
      limit,
    )
    .toArray();

const count = (sql: SqlStorage, environmentId: number): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ci_environment_variables WHERE environment_id = ?",
      environmentId,
    )
    .one().n;

/** Every environment's together. */
const countAll = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM ci_environment_variables")
    .one().n;

/** The bytes of every one of the environment's values but `name`'s. */
const bytesBesides = (
  sql: SqlStorage,
  environmentId: number,
  name: string,
): number =>
  sql
    .exec<{ n: number | null }>(
      "SELECT SUM(LENGTH(CAST(value AS BLOB))) AS n FROM ci_environment_variables WHERE environment_id = ? AND name != ?",
      environmentId,
      name,
    )
    .one().n ?? 0;

function insert(
  sql: SqlStorage,
  to: Environment,
  name: string,
  value: string,
  { now, by }: Saved,
): void {
  sql.exec(
    "INSERT INTO ci_environment_variables (environment_id, environment, name, value, created_at, updated_at, updated_by, updated_by_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?5)",
    to.environmentId,
    to.name,
    name,
    value,
    now,
    by,
  );
}

/** `name` is `to` now, with `value`. */
function update(
  sql: SqlStorage,
  environmentId: number,
  name: string,
  to: string,
  value: string,
  { now, by }: Saved,
): void {
  sql.exec(
    "UPDATE ci_environment_variables SET name = ?1, value = ?2, updated_at = ?3, updated_by = ?4, updated_by_at = ?3 WHERE environment_id = ?5 AND name = ?6",
    to,
    value,
    now,
    by,
    environmentId,
    name,
  );
}

function remove(sql: SqlStorage, environmentId: number, name: string): boolean {
  return (
    sql
      .exec(
        "DELETE FROM ci_environment_variables WHERE environment_id = ? AND name = ? RETURNING name",
        environmentId,
        name,
      )
      .toArray().length > 0
  );
}

/** One environment's, as it's deleted; every one's (undefined), as the repository changes hands. */
function removeAll(sql: SqlStorage, environmentId: number | undefined): void {
  if (environmentId === undefined)
    sql.exec("DELETE FROM ci_environment_variables");
  else
    sql.exec(
      "DELETE FROM ci_environment_variables WHERE environment_id = ?",
      environmentId,
    );
}

export {
  bytesBesides,
  count,
  countAll,
  insert,
  remove,
  removeAll,
  select,
  selectAll,
  selectNames,
  update,
};
