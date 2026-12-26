// The environments, deployments and deployment_statuses tables. A deployment's row carries its
// newest status's state and environment_url, written with each status in one transaction, so every
// list reads one row a deployment. Every query here is one index range or one row.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/deployments/0001-deployments.sql";
import migration0002 from "../../migrations/deployments/0002-succeeded.sql";
import migration0003 from "../../migrations/deployments/0003-filters-and-count.sql";
import migration0004 from "../../migrations/deployments/0004-replaced-logs.sql";
import migration0005 from "../../migrations/deployments/0005-rules.sql";
import migration0006 from "../../migrations/deployments/0006-said.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Deployments from "./deployments.ts";

const deploymentsMigrations: readonly Migration[] = [
  {
    aspect: "deployments",
    version: 1,
    name: "deployments",
    sql: migration0001,
  },
  {
    aspect: "deployments",
    version: 2,
    name: "succeeded",
    sql: migration0002,
  },
  {
    aspect: "deployments",
    version: 3,
    name: "filters-and-count",
    sql: migration0003,
  },
  {
    aspect: "deployments",
    version: 4,
    name: "replaced-logs",
    sql: migration0004,
  },
  { aspect: "deployments", version: 5, name: "rules", sql: migration0005 },
  { aspect: "deployments", version: 6, name: "said", sql: migration0006 },
];

type DeploymentRow = {
  readonly deploymentId: number;
  readonly repoId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: string;
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly transient: number;
  readonly production: number;
  readonly state: Deployments.State | null;
  readonly saidById: number | null;
  readonly saidByOwnerId: number | null;
  readonly saidByJob: number;
  readonly saidStatuses: number;
  readonly environmentUrl: string;
  readonly statusDescription: string;
  readonly logUrl: string;
  readonly statuses: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type StatusRow = {
  readonly statusId: number;
  readonly repoId: number;
  readonly deploymentId: number;
  readonly state: Deployments.State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly createdAt: number;
};

type EnvironmentRow = {
  readonly environmentId: number;
  readonly repoId: number;
  readonly name: string;
  readonly rules: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const DEPLOYMENT_COLUMNS =
  "deployment_id AS deploymentId, repo_id AS repoId, sha, ref, task, payload, environment, " +
  "original_environment AS originalEnvironment, description, creator_id AS creatorId, " +
  "creator_owner_id AS creatorOwnerId, transient, production, state, said_by_id AS saidById, " +
  "said_by_owner_id AS saidByOwnerId, said_by_job AS saidByJob, said_statuses AS saidStatuses, " +
  "environment_url AS environmentUrl, status_description AS statusDescription, log_url AS logUrl, " +
  "statuses, created_at AS createdAt, updated_at AS updatedAt";

const STATUS_COLUMNS =
  "status_id AS statusId, repo_id AS repoId, deployment_id AS deploymentId, state, description, " +
  "environment, target_url AS targetUrl, log_url AS logUrl, environment_url AS environmentUrl, " +
  "creator_id AS creatorId, creator_owner_id AS creatorOwnerId, created_at AS createdAt";

const ENVIRONMENT_COLUMNS =
  "environment_id AS environmentId, repo_id AS repoId, name, rules, created_at AS createdAt, " +
  "updated_at AS updatedAt";

const fromEnvironmentRow = (r: EnvironmentRow): Deployments.EnvironmentVal => ({
  ...r,
  // Written by setRules, or the migration's default.
  rules: JSON.parse(r.rules) as Deployments.EnvironmentRules,
});

/** A stored payload: what was written, JSON; an object or a string. */
function payloadOf(text: string): Deployments.Payload {
  const v: unknown = JSON.parse(text);
  if (typeof v === "string") return v;
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    return v as Readonly<Record<string, unknown>>;
  return {};
}

function fromDeploymentRow(r: DeploymentRow): Deployments.Val {
  return {
    repoId: r.repoId,
    deploymentId: r.deploymentId,
    sha: r.sha,
    ref: r.ref,
    task: r.task,
    payload: payloadOf(r.payload),
    environment: r.environment,
    originalEnvironment: r.originalEnvironment,
    description: r.description,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    transient: r.transient !== 0,
    production: r.production !== 0,
    state: r.state ?? undefined,
    said:
      // Of an older status, where a release from before migration 0006 counted one since.
      r.saidById === null || r.saidStatuses !== r.statuses
        ? undefined
        : r.saidByJob !== 0
          ? "workflow"
          : { accountId: r.saidById, ownerId: r.saidByOwnerId },
    environmentUrl: r.environmentUrl,
    statusDescription: r.statusDescription,
    logUrl: r.logUrl,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function fromStatusRow(r: StatusRow): Deployments.StatusVal {
  return {
    repoId: r.repoId,
    deploymentId: r.deploymentId,
    statusId: r.statusId,
    state: r.state,
    description: r.description,
    environment: r.environment,
    targetUrl: r.targetUrl,
    logUrl: r.logUrl,
    environmentUrl: r.environmentUrl,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    createdAt: r.createdAt,
  };
}

// ---- Environments ----

function selectEnvironment(
  sql: SqlStorage,
  name: string,
): Deployments.EnvironmentVal | undefined {
  return sql
    .exec<EnvironmentRow>(
      "SELECT " + ENVIRONMENT_COLUMNS + " FROM environments WHERE name = ?",
      name,
    )
    .toArray()
    .map(fromEnvironmentRow)[0];
}

/** The environment named `name`, made now when there's none. */
function ensureEnvironment(
  sql: SqlStorage,
  repoId: number,
  name: string,
  now: number,
): Deployments.EnvironmentVal {
  return (
    selectEnvironment(sql, name) ??
    fromEnvironmentRow(
      sql
        .exec<EnvironmentRow>(
          "INSERT INTO environments (repo_id, name, created_at, updated_at) VALUES (?, ?, ?, ?) " +
            "RETURNING " +
            ENVIRONMENT_COLUMNS,
          repoId,
          name,
          now,
          now,
        )
        .one(),
    )
  );
}

/** The rules an environment has from `now`. */
function setRules(
  sql: SqlStorage,
  { environmentId }: Pick<Deployments.EnvironmentVal, "environmentId">,
  rules: Deployments.EnvironmentRules,
  now: number,
): Deployments.EnvironmentVal {
  return fromEnvironmentRow(
    sql
      .exec<EnvironmentRow>(
        "UPDATE environments SET rules = ?, updated_at = ? WHERE environment_id = ? RETURNING " +
          ENVIRONMENT_COLUMNS,
        // Its fields in one order, so the same rules are the same text (the audit's trigger).
        JSON.stringify({
          waitMinutes: rules.waitMinutes,
          preventSelfReview: rules.preventSelfReview,
          reviewers: rules.reviewers.map(({ kind, id }) => ({ kind, id })),
          refs: rules.refs,
        }),
        now,
        environmentId,
      )
      .one(),
  );
}

function deleteEnvironment(
  sql: SqlStorage,
  name: string,
): Deployments.EnvironmentVal | undefined {
  return sql
    .exec<EnvironmentRow>(
      "DELETE FROM environments WHERE name = ? RETURNING " +
        ENVIRONMENT_COLUMNS,
      name,
    )
    .toArray()
    .map(fromEnvironmentRow)[0];
}

/** A page of environments by name, and how many there are. */
function listEnvironments(
  sql: SqlStorage,
  limit: number,
  skip: number,
): Deployments.EnvironmentList {
  const items = sql
    .exec<EnvironmentRow>(
      "SELECT " +
        ENVIRONMENT_COLUMNS +
        " FROM environments ORDER BY name, environment_id LIMIT ? OFFSET ?",
      limit,
      skip,
    )
    .toArray()
    .map(fromEnvironmentRow);
  // Kept as environments are made and deleted (migration 0003): one row, however many there are.
  const { total } = sql
    .exec<{ total: number }>("SELECT n AS total FROM environment_count")
    .one();
  // One index walk an environment, at most a page's; two where the newest didn't succeed.
  const newest = items.map((e) => newestIn(sql, e.name) ?? null);
  const stands = items.map((e, i) => {
    const d = newest[i] ?? null;
    return d === null || d.state === "success"
      ? null
      : (standing(sql, e.name) ?? null);
  });
  return { items, newest, standing: stands, total };
}

// ---- Deployments ----

interface DeploymentInsert {
  readonly repoId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: Deployments.Payload;
  readonly environment: string;
  readonly description: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly transient: boolean;
  readonly production: boolean;
  readonly createdAt: number;
}

function insertDeployment(
  sql: SqlStorage,
  d: DeploymentInsert,
): Deployments.Val {
  return fromDeploymentRow(
    sql
      .exec<DeploymentRow>(
        "INSERT INTO deployments (repo_id, sha, ref, task, payload, environment, " +
          "original_environment, description, creator_id, creator_owner_id, transient, production, " +
          "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          DEPLOYMENT_COLUMNS,
        d.repoId,
        d.sha,
        d.ref,
        d.task,
        JSON.stringify(d.payload),
        d.environment,
        d.environment,
        d.description,
        d.creatorId,
        d.creatorOwnerId,
        d.transient ? 1 : 0,
        d.production ? 1 : 0,
        d.createdAt,
        d.createdAt,
      )
      .one(),
  );
}

function selectDeploymentRow(
  sql: SqlStorage,
  deploymentId: number,
): DeploymentRow | undefined {
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE deployment_id = ?",
      deploymentId,
    )
    .toArray()[0];
}

function selectDeployment(
  sql: SqlStorage,
  deploymentId: number,
): Deployments.Val | undefined {
  const row = selectDeploymentRow(sql, deploymentId);
  return row === undefined ? undefined : fromDeploymentRow(row);
}

/** Whether anything was ever deployed from here. */
function any(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM deployments LIMIT 1").toArray().length > 0;
}

/** How many statuses a deployment has: the row's own count. */
function statusCount(sql: SqlStorage, deploymentId: number): number {
  return selectDeploymentRow(sql, deploymentId)?.statuses ?? 0;
}

interface DeploymentPage {
  readonly sha: string | undefined;
  readonly ref: string | undefined;
  readonly task: string | undefined;
  readonly environment: string | undefined;
  readonly before: number | undefined;
  readonly limit: number;
  readonly skip: number;
}

/**
 * A page of deployments, newest first by id, narrowed by each filter given: one range of the index of
 * the first given of sha, ref, environment and task (each has one, migration 0003), the likeliest to
 * match few first; with none, the table's own order. The other filters given are checked on each row
 * that range walks.
 */
function listDeployments(
  sql: SqlStorage,
  q: DeploymentPage,
): Deployments.Val[] {
  const by =
    q.sha !== undefined
      ? " INDEXED BY deployments_sha WHERE sha = ?2 AND"
      : q.ref !== undefined
        ? " INDEXED BY deployments_ref WHERE ref = ?3 AND"
        : q.environment !== undefined
          ? " INDEXED BY deployments_environment WHERE environment = ?5 AND"
          : q.task !== undefined
            ? " INDEXED BY deployments_task WHERE task = ?4 AND"
            : " WHERE";
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments" +
        by +
        " deployment_id < ?1" +
        " AND (?2 IS NULL OR sha = ?2) AND (?3 IS NULL OR ref = ?3)" +
        " AND (?4 IS NULL OR task = ?4) AND (?5 IS NULL OR environment = ?5)" +
        " ORDER BY deployment_id DESC LIMIT ?6 OFFSET ?7",
      q.before ?? Number.MAX_SAFE_INTEGER,
      q.sha ?? null,
      q.ref ?? null,
      q.task ?? null,
      q.environment ?? null,
      q.limit,
      q.skip,
    )
    .toArray()
    .map(fromDeploymentRow);
}

/** The newest deployment to `environment`, if there's one. */
function newestIn(
  sql: SqlStorage,
  environment: string,
): Deployments.Val | undefined {
  const row = sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE environment = ? ORDER BY deployment_id DESC LIMIT 1",
      environment,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDeploymentRow(row);
}

/** Environments looked through for the one that's production, the first made first. */
const PLACES_ASKED = 50;

/** The environment the newest production deployment went to, among the first PLACES_ASKED made; undefined for none. */
function production(sql: SqlStorage): string | undefined {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM environments ORDER BY environment_id LIMIT ?",
      PLACES_ASKED,
    )
    .toArray()
    .flatMap(({ name }) => newestIn(sql, name) ?? [])
    .filter((d) => d.production)
    .toSorted((a, b) => b.deploymentId - a.deploymentId)[0]?.environment;
}

/** Whether `environment` holds more than one deployment: two rows of its index at most. */
function severalIn(sql: SqlStorage, environment: string): boolean {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM deployments WHERE environment = ? LIMIT 2)",
        environment,
      )
      .one().n > 1
  );
}

/**
 * auto_inactive's: the earlier non-transient deployments in `environment` before `deploymentId`
 * whose state is success. GitHub's docs also leave out production ones, but GitHub marks an earlier
 * production deployment inactive when a newer one succeeds, and what deploys to production relies on
 * it, so we do as GitHub does. Each success marks the ones before it, so at most a few stand at once,
 * and the partial index holds only those: what it reads doesn't grow with the environment's history.
 */
function activeBefore(
  sql: SqlStorage,
  environment: string,
  deploymentId: number,
): Deployments.Val[] {
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments INDEXED BY deployments_succeeded WHERE environment = ? AND deployment_id < ?" +
        " AND state = 'success' AND transient = 0 ORDER BY deployment_id DESC",
      environment,
      deploymentId,
    )
    .toArray()
    .map(fromDeploymentRow);
}

/** What stands at `environment` now: its newest deployment that succeeded and nothing has replaced. */
const standing = (
  sql: SqlStorage,
  environment: string,
): Deployments.Val | undefined =>
  activeBefore(sql, environment, Number.MAX_SAFE_INTEGER)[0];

/** A deployment and its statuses removed. */
function deleteDeployment(sql: SqlStorage, deploymentId: number): void {
  sql.exec(
    "DELETE FROM deployment_statuses WHERE deployment_id = ?",
    deploymentId,
  );
  sql.exec("DELETE FROM deployments WHERE deployment_id = ?", deploymentId);
}

// ---- Statuses ----

interface StatusInsert {
  readonly repoId: number;
  readonly deploymentId: number;
  readonly state: Deployments.State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  /** Whether a workflow's job sent it, and not somebody through the API. */
  readonly byJob: boolean;
  readonly createdAt: number;
}

/**
 * A status, and its deployment moved to it: its state, environment, environment_url, description, log_url and who
 * sent it. An inactive status that names no log leaves the deployment's as it was: it says another
 * replaced this one, and the log is still where to see what this one did.
 */
function insertStatus(sql: SqlStorage, s: StatusInsert): Deployments.StatusVal {
  const made = fromStatusRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO deployment_statuses (repo_id, deployment_id, state, description, " +
          "environment, target_url, log_url, environment_url, creator_id, creator_owner_id, " +
          "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          STATUS_COLUMNS,
        s.repoId,
        s.deploymentId,
        s.state,
        s.description,
        s.environment,
        s.targetUrl,
        s.logUrl,
        s.environmentUrl,
        s.creatorId,
        s.creatorOwnerId,
        s.createdAt,
      )
      .one(),
  );
  sql.exec(
    "UPDATE deployments SET state = ?, environment = ?, environment_url = ?, " +
      "status_description = ?, said_by_id = ?, said_by_owner_id = ?, said_by_job = ?, said_statuses = statuses + 1, " +
      "log_url = CASE WHEN ? = 'inactive' AND ? = '' THEN log_url ELSE ? END, statuses = statuses + 1, updated_at = ? " +
      "WHERE deployment_id = ?",
    s.state,
    s.environment,
    s.environmentUrl,
    s.description,
    s.creatorId,
    s.creatorOwnerId,
    s.byJob ? 1 : 0,
    s.state,
    s.logUrl,
    s.logUrl,
    s.createdAt,
    s.deploymentId,
  );
  return made;
}

function selectStatus(
  sql: SqlStorage,
  deploymentId: number,
  statusId: number,
): Deployments.StatusVal | undefined {
  const row = sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? AND status_id = ?",
      deploymentId,
      statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStatusRow(row);
}

/** The newest status of a deployment, if it has one. */
function newestStatus(
  sql: SqlStorage,
  deploymentId: number,
): Deployments.StatusVal | undefined {
  const row = sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? ORDER BY status_id DESC LIMIT 1",
      deploymentId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStatusRow(row);
}

/** A deployment's statuses, newest first by id. */
function listStatuses(
  sql: SqlStorage,
  deploymentId: number,
  before: number | undefined,
  limit: number,
  skip: number,
): Deployments.StatusVal[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? AND status_id < ?" +
        " ORDER BY status_id DESC LIMIT ? OFFSET ?",
      deploymentId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
      skip,
    )
    .toArray()
    .map(fromStatusRow);
}

// ---- What a deploy waits on ----

/**
 * The contexts at `oid` that aren't passing, by name, with their rank (0 failing, 1 pending): its
 * newest commit statuses and check runs (ci's *_latest tables, which a commit holds a bounded number
 * of), at most `limit`. With `only`, just those contexts, and any of them with nothing reported
 * counts as pending.
 */
function unmetContexts(
  sql: SqlStorage,
  oid: string,
  only: readonly string[] | undefined,
  limit: number,
): { readonly context: string; readonly state: "failure" | "pending" }[] {
  const rows = sql
    .exec<{ context: string; rank: number }>(
      "SELECT context, MIN(rank) AS rank FROM (" +
        "SELECT context, rank FROM ci_status_latest WHERE oid = ?1 " +
        "UNION ALL SELECT name AS context, rank FROM ci_check_latest WHERE head_oid = ?1" +
        ") WHERE (?2 IS NULL OR context IN (SELECT value FROM json_each(?2))) " +
        "GROUP BY context ORDER BY context",
      oid,
      only === undefined ? null : JSON.stringify(only),
    )
    .toArray();
  const out: { context: string; state: "failure" | "pending" }[] = rows
    .filter((r) => r.rank < 2)
    .map((r) => ({
      context: r.context,
      state: r.rank === 0 ? "failure" : "pending",
    }));
  if (only !== undefined) {
    const seen = new Set(rows.map((r) => r.context));
    for (const context of only)
      if (!seen.has(context)) out.push({ context, state: "pending" });
  }
  return out.slice(0, limit);
}

export type { DeploymentInsert, StatusInsert, DeploymentPage };
export {
  production,
  deploymentsMigrations as migrations,
  selectEnvironment,
  ensureEnvironment,
  setRules,
  standing,
  deleteEnvironment,
  listEnvironments,
  insertDeployment,
  selectDeployment,
  any,
  statusCount,
  listDeployments,
  newestIn,
  severalIn,
  activeBefore,
  deleteDeployment,
  insertStatus,
  selectStatus,
  newestStatus,
  listStatuses,
  unmetContexts,
};
