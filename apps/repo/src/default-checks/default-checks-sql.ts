// The default-checks aspect's tables: one row for the branch, and the issues that name its failure.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/default-checks/0001-default-checks.sql";
import standing0001 from "../../migrations/default-checks-standing/0001-standing.sql";
import { ZERO_OID } from "../refs/refs.ts";
import type * as DefaultChecks from "./default-checks.ts";

const migrations: readonly Migration[] = [
  {
    aspect: "default-checks",
    version: 1,
    name: "default-checks",
    sql: migration0001,
  },
  // An aspect of its own: a release before it never reads the table.
  {
    aspect: "default-checks-standing",
    version: 1,
    name: "standing",
    sql: standing0001,
  },
];

interface Row {
  readonly branch: string;
  /** Newest first. */
  readonly tips: readonly string[];
  readonly decided: string | null;
  readonly newer: "checking" | "unchecked" | null;
  readonly state: DefaultChecks.Val["state"];
  readonly since: number | null;
  readonly commit: string | null;
  readonly check: DefaultChecks.Check | null;
  /** The one that turned it first. */
  readonly failed: readonly string[];
  /** The value the Tenant was last sent, as JSON. */
  readonly sent: string | null;
}

/** A check that failed on the branch, and hasn't had another say on a newer commit. */
interface Standing {
  readonly name: string;
  /** The commit it last failed on, and where that stands among the branch's moves (ref_log). */
  readonly commit: string;
  readonly seq: number;
  /** When it finished there. */
  readonly at: number | null;
  readonly url: string | null;
  readonly run: number | null;
  /** A workflow's job: the workflow, and the job's key in it. */
  readonly workflow: number | null;
  readonly key: string | null;
  /** It's running again, there or on a newer commit. */
  readonly running: boolean;
}

type Stored = {
  readonly branch: string;
  readonly tips: string;
  readonly decided: string | null;
  readonly newer: Row["newer"];
  readonly state: Row["state"];
  readonly since: number | null;
  readonly commitOid: string | null;
  readonly checkName: string | null;
  readonly checkUrl: string | null;
  readonly checkRun: number | null;
  readonly failed: string;
  readonly sent: string | null;
};

/** The most links kept: the newest ones. */
const MAX_LINKS = 50;

/** A JSON column holding a list of strings (written by this module). */
function strings(json: string): string[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function select(sql: SqlStorage): Row | undefined {
  const r = sql
    .exec<Stored>(
      "SELECT branch, tips, decided, newer, state, since, commit_oid AS commitOid, check_name AS checkName, " +
        "check_url AS checkUrl, check_run AS checkRun, failed, sent FROM default_checks WHERE one = 1",
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  return {
    branch: r.branch,
    tips: strings(r.tips),
    decided: r.decided,
    newer: r.newer,
    state: r.state,
    since: r.since,
    commit: r.commitOid,
    check:
      r.checkName === null
        ? null
        : { name: r.checkName, url: r.checkUrl, run: r.checkRun },
    failed: strings(r.failed),
    sent: r.sent,
  };
}

function put(sql: SqlStorage, row: Row): void {
  sql.exec(
    "INSERT OR REPLACE INTO default_checks (one, branch, tips, decided, newer, state, since, commit_oid, " +
      "check_name, check_url, check_run, failed, sent) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.branch,
    JSON.stringify(row.tips),
    row.decided,
    row.newer,
    row.state,
    row.since,
    row.commit,
    row.check?.name ?? null,
    row.check?.url ?? null,
    row.check?.run ?? null,
    JSON.stringify(row.failed),
    row.sent,
  );
}

/** The value the Tenant was last sent, as JSON; null before the first. */
function selectSent(sql: SqlStorage): string | null {
  return (
    sql
      .exec<{
        readonly sent: string | null;
      }>("SELECT sent FROM default_checks WHERE one = 1")
      .toArray()[0]?.sent ?? null
  );
}

// ---- what a commit's checks say ----

/** Whether a check or a status at `code` hasn't finished: a probe of each rank index. */
function running(sql: SqlStorage, code: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_check_latest WHERE head_oid = ?1 AND rank = 1 " +
          "UNION ALL SELECT 1 FROM ci_status_latest WHERE oid = ?1 AND rank = 1 LIMIT 1",
        code,
      )
      .toArray().length > 0
  );
}

/** What the check or status `name` says at a commit, with what a failure needs kept. */
type Said = Omit<Standing, "commit" | "seq" | "running"> & {
  /** 0 failing, 1 not finished, 2 passing, as the ci aspect ranks them. */
  readonly rank: number;
  /** A cancelled check ranks with the failing for the merge gate, and says nothing about the code. */
  readonly conclusion: string | null;
};

const CHECK_SAID =
  "SELECT l.name AS name, l.rank AS rank, COALESCE(c.conclusion, '') AS conclusion, c.details_url AS url, c.run_id AS run, " +
  "c.completed_at AS at, r.workflow_id AS workflow, c.job_key AS key FROM ci_check_latest l ";
const CHECK_JOINS =
  "CROSS JOIN ci_checks c ON c.check_id = l.check_id LEFT JOIN ci_runs r ON r.run_id = c.run_id ";
const STATUS_SAID =
  "SELECT l.context AS name, l.rank AS rank, s.state AS conclusion, s.target_url AS url, NULL AS run, " +
  "s.created_at AS at, NULL AS workflow, NULL AS key FROM ci_status_latest l ";
const STATUS_JOINS = "CROSS JOIN ci_statuses s ON s.status_id = l.status_id ";

/** What `name` says at `code`: a check run's, a status's, or both. A seek of each one's key. */
function saidBy(sql: SqlStorage, code: string, name: string): Said[] {
  return sql
    .exec<Said>(
      CHECK_SAID +
        CHECK_JOINS +
        "WHERE l.head_oid = ?1 AND l.name = ?2 UNION ALL " +
        STATUS_SAID +
        STATUS_JOINS +
        "WHERE l.oid = ?1 AND l.context = ?2",
      code,
      name,
    )
    .toArray();
}

/**
 * What failed at `code`, by name, at most `limit`: seeks of the rank indexes, so a commit's many checks that
 * passed cost nothing (named, because SQLite would otherwise walk the primary key past every one of them).
 */
function failing(sql: SqlStorage, code: string, limit: number): Said[] {
  return sql
    .exec<Said>(
      "SELECT * FROM (SELECT * FROM (" +
        CHECK_SAID +
        "INDEXED BY ci_check_latest_rank " +
        CHECK_JOINS +
        "WHERE l.head_oid = ?1 AND l.rank = 0 AND COALESCE(c.conclusion, '') <> 'cancelled' ORDER BY l.name LIMIT ?2) " +
        "UNION ALL SELECT * FROM (" +
        STATUS_SAID +
        "INDEXED BY ci_status_latest_rank " +
        STATUS_JOINS +
        "WHERE l.oid = ?1 AND l.rank = 0 ORDER BY l.context LIMIT ?2)) ORDER BY name LIMIT ?2",
      code,
      limit,
    )
    .toArray();
}

/** Where `code` stands among the moves of `ref`, its last one there; undefined when it never pointed at it. A seek of ref_log_new. */
function movedTo(
  sql: SqlStorage,
  ref: string,
  code: string,
): number | undefined {
  return sql
    .exec<{ readonly seq: number }>(
      "SELECT seq FROM ref_log INDEXED BY ref_log_new WHERE new = ? AND ref = ? ORDER BY seq DESC LIMIT 1",
      code,
      ref,
    )
    .toArray()[0]?.seq;
}

/** Whether `name` passed or failed on any of the newest `limit` commits `ref` pointed at after `seq`: a few seeks each. */
function saidSince(
  sql: SqlStorage,
  ref: string,
  seq: number,
  name: string,
  limit: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM (SELECT new AS oid FROM ref_log WHERE ref = ?1 AND seq > ?2 ORDER BY seq DESC LIMIT ?4) t " +
          "WHERE EXISTS (SELECT 1 FROM ci_check_latest l CROSS JOIN ci_checks c ON c.check_id = l.check_id " +
          "WHERE l.head_oid = t.oid AND l.name = ?3 AND (c.conclusion = 'success' OR (l.rank = 0 AND c.conclusion <> 'cancelled'))) " +
          "OR EXISTS (SELECT 1 FROM ci_status_latest WHERE oid = t.oid AND context = ?3 AND rank <> 1) LIMIT 1",
        ref,
        seq,
        name,
        limit,
      )
      .toArray().length > 0
  );
}

/** Whether a job of the attempt was skipped that `key` may be made from: a matrix or a call that's one job until it goes. */
function skippedFor(
  sql: SqlStorage,
  runId: number,
  attempt: number,
  key: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_checks WHERE run_id = ?1 AND attempt = ?2 AND kind = 'job' AND conclusion = 'skipped' " +
          "AND job_key IS NOT NULL AND (job_key = ?3 OR substr(?3, 1, length(job_key) + 1) = job_key || ' ') LIMIT 1",
        runId,
        attempt,
        key,
      )
      .toArray().length > 0
  );
}

/** The path of a workflow's file. */
function workflowPath(sql: SqlStorage, workflowId: number): string | undefined {
  return sql
    .exec<{ readonly path: string }>(
      "SELECT path FROM ci_workflows WHERE workflow_id = ?",
      workflowId,
    )
    .toArray()[0]?.path;
}

/** The checks that stand failed; undefined where that isn't known as of `sent`, what the Tenant has. */
function selectStanding(
  sql: SqlStorage,
  sent: string | null,
): readonly Standing[] | undefined {
  const r = sql
    .exec<{ readonly standing: string; readonly sent: string | null }>(
      "SELECT standing, sent FROM default_checks_standing WHERE one = 1",
    )
    .toArray()[0];
  // Written by putStanding alone.
  return r === undefined || r.sent !== sent
    ? undefined
    : (JSON.parse(r.standing) as readonly Standing[]);
}

function putStanding(
  sql: SqlStorage,
  standing: readonly Standing[],
  sent: string | null,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO default_checks_standing (one, standing, sent) VALUES (1, ?, ?)",
    JSON.stringify(standing),
    sent,
  );
}

/** Whether anything passed at `code`, and whether a check there was cancelled. */
function finished(
  sql: SqlStorage,
  code: string,
): { readonly passed: boolean; readonly cancelled: boolean } {
  const r = sql
    .exec<{ readonly passed: number; readonly cancelled: number }>(
      "SELECT EXISTS (SELECT 1 FROM ci_check_latest l INDEXED BY ci_check_latest_rank " +
        "CROSS JOIN ci_checks c ON c.check_id = l.check_id " +
        "WHERE l.head_oid = ?1 AND l.rank = 2 AND c.conclusion = 'success') " +
        "OR EXISTS (SELECT 1 FROM ci_status_latest WHERE oid = ?1 AND rank = 2) AS passed, " +
        "EXISTS (SELECT 1 FROM ci_check_latest WHERE head_oid = ?1 AND rank = 0) AS cancelled",
      code,
    )
    .one();
  return { passed: r.passed !== 0, cancelled: r.cancelled !== 0 };
}

/** When the last of the checks and statuses at `code` finished: all of them, for a branch's first answer only. */
function passedAt(sql: SqlStorage, code: string): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT MAX(at) AS at FROM (" +
        "SELECT c.completed_at AS at FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id WHERE l.head_oid = ?1 " +
        "UNION ALL SELECT s.created_at AS at FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id WHERE l.oid = ?1)",
      code,
    )
    .one().at;
}

/** The commits `ref` last pointed at, newest first, each with its move: a seek of ref_log_ref. */
function selectTips(
  sql: SqlStorage,
  ref: string,
  limit: number,
): { readonly oid: string; readonly seq: number }[] {
  return sql
    .exec<{ readonly oid: string; readonly seq: number }>(
      "SELECT new AS oid, seq FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?",
      ref,
      limit,
    )
    .toArray()
    .filter(({ oid }) => oid !== ZERO_OID);
}

// ---- who's on it ----

/** Issue or pull request `number` named the failure at `at`; the oldest past MAX_LINKS go. */
function putLink(sql: SqlStorage, number: number, at: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO default_checks_links (number, at) VALUES (?, ?)",
    number,
    at,
  );
  sql.exec(
    "DELETE FROM default_checks_links WHERE number IN " +
      "(SELECT number FROM default_checks_links ORDER BY at DESC, number DESC LIMIT -1 OFFSET ?)",
    MAX_LINKS,
  );
}

function hasLink(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM default_checks_links WHERE number = ?", number)
      .toArray().length > 0
  );
}

function clearLinks(sql: SqlStorage): void {
  sql.exec("DELETE FROM default_checks_links");
}

/**
 * The newest link still open, of those since the branch turned (`since`; older ones are another
 * failing stretch's): default_checks_links_at from its newest end, up to the first that is.
 */
function selectOn(sql: SqlStorage, since: number): DefaultChecks.On | null {
  const r = sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly isPull: number;
    }>(
      "SELECT i.number AS number, i.title AS title, i.is_pull AS isPull FROM default_checks_links l " +
        "CROSS JOIN issues i ON i.number = l.number WHERE l.at >= ? AND i.state = 'open' ORDER BY l.at DESC, l.number DESC LIMIT 1",
      since,
    )
    .toArray()[0];
  return r === undefined
    ? null
    : { number: r.number, title: r.title, isPull: r.isPull !== 0 };
}

/** The commit workflow run `runId` ran on. */
function selectRunHead(sql: SqlStorage, runId: number): string | undefined {
  return sql
    .exec<{
      readonly oid: string;
    }>("SELECT head_oid AS oid FROM ci_runs WHERE run_id = ?", runId)
    .toArray()[0]?.oid;
}

export {
  clearLinks,
  failing,
  finished,
  hasLink,
  migrations,
  movedTo,
  passedAt,
  put,
  putLink,
  putStanding,
  running,
  saidBy,
  saidSince,
  select,
  selectOn,
  selectRunHead,
  selectSent,
  selectStanding,
  selectTips,
  skippedFor,
  workflowPath,
};
export type { Row, Said, Standing };
