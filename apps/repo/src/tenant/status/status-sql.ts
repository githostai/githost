// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/status/0001-status.sql";
import migration0002 from "../../../migrations/status/0002-removed.sql";
import migration0003 from "../../../migrations/status/0003-assuming.sql";
import migration0004 from "../../../migrations/status/0004-answered.sql";
import migration0005 from "../../../migrations/status/0005-no-answered.sql";
import migration0006 from "../../../migrations/status/0006-assuming-in-words.sql";
import migration0007 from "../../../migrations/status/0007-user-status.sql";
import copiesMigration0001 from "../../../migrations/status-copies/0001-copies.sql";
import type * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  { aspect: "status", version: 1, name: "status", sql: migration0001 },
  { aspect: "status", version: 2, name: "removed", sql: migration0002 },
  { aspect: "status", version: 3, name: "assuming", sql: migration0003 },
  { aspect: "status", version: 4, name: "answered", sql: migration0004 },
  { aspect: "status", version: 5, name: "no-answered", sql: migration0005 },
  {
    aspect: "status",
    version: 6,
    name: "assuming-in-words",
    sql: migration0006,
  },
  { aspect: "status", version: 7, name: "user-status", sql: migration0007 },
  {
    aspect: "status-copies",
    version: 1,
    name: "copies",
    sql: copiesMigration0001,
  },
];

type StatusRow = {
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  readonly session: string | null;
  readonly text: string;
  readonly issueRepoId: number | null;
  readonly issueRepo: string | null;
  readonly issueNumber: number | null;
  readonly issuePath: string | null;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
  /** JSON of its session's newest moment (SESSION_NOW), or null. */
  readonly sessionNow: string | null;
  /** JSON of the agent's newest moment, any session (AGENT_NOW), or null. */
  readonly agentNow: string | null;
};

/**
 * The status's session's newest moment (the timeline's timeline_session): one seek of its index on
 * (account, session), so every read of a status says whether the session it was said in is live.
 */
const SESSION_NOW =
  "(SELECT json_object('moment', t.moment, 'why', t.why, 'until', t.until, 'detail', t.detail, 'by', t.by_id, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_of WHERE t.account_id = status.agent_id " +
  "AND t.session = status.session ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS sessionNow";

/** The agent's newest session moment, whichever session: one seek of the index on (account, at). */
const AGENT_NOW =
  "(SELECT json_object('session', t.session, 'moment', t.moment, 'why', t.why, 'until', t.until, " +
  "'detail', t.detail, 'by', t.by_id, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_at WHERE t.account_id = status.agent_id " +
  "ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS agentNow";

const COLUMNS =
  "seq AS id, at, agent_id AS agentId, session, text, issue_repo_id AS issueRepoId, issue_repo AS issueRepo, " +
  "issue_number AS issueNumber, issue_path AS issuePath, removed_by AS removedBy, removed_at AS removedAt, " +
  SESSION_NOW +
  ", " +
  AGENT_NOW;

/** What a status has as a GitHub user status, beside COLUMNS. */
type UserRow = {
  readonly emoji: string | null;
  readonly expiresAt: number | null;
  readonly limited: number;
  readonly scope: string | null;
  readonly scopeOrgId: number | null;
};

const USER_COLUMNS =
  "emoji, expires_at AS expiresAt, limited, scope, scope_org_id AS scopeOrgId";

function scopeOf(row: UserRow): Status.Scope | null {
  if (row.scope === "public") return { kind: "public" };
  return row.scope === "org" && row.scopeOrgId !== null
    ? { kind: "org", orgId: row.scopeOrgId }
    : null;
}

const userOf = (row: UserRow): Status.User => ({
  emoji: row.emoji,
  expiresAt: row.expiresAt,
  limited: row.limited === 1,
  scope: scopeOf(row),
});

function issueOf(row: StatusRow): Status.Issue | null {
  if (row.issueRepoId === null || row.issueRepo === null) return null;
  const repository = { repoId: row.issueRepoId, repo: row.issueRepo };
  if (row.issueNumber !== null)
    return { ...repository, number: row.issueNumber };
  return row.issuePath === null ? null : { ...repository, path: row.issuePath };
}

function fromRow(row: StatusRow): Status.Val {
  return {
    id: row.id,
    at: row.at,
    agentId: row.agentId,
    session: row.session,
    text: row.text,
    issue: issueOf(row),
    // Written by SESSION_NOW from timeline_session's checked columns.
    sessionNow:
      row.sessionNow === null
        ? null
        : (JSON.parse(row.sessionNow) as Status.SessionNow),
    agentNow:
      row.agentNow === null
        ? null
        : (JSON.parse(row.agentNow) as Status.AgentNow),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

/** Who speaks, and when: what githost adds to the agent's own words. */
interface StatusSaid extends Status.Def {
  readonly copies: readonly number[];
  /** What changeUserStatus gave it beside its words; absent for the `status` tool's. */
  readonly user?: Status.User;
  readonly at: number;
  readonly agentId: number;
  readonly creatorId: number | null;
  readonly session: string | null;
}

/** Keep what an account said. */
function insertStatus(sql: SqlStorage, said: StatusSaid): Status.UserVal {
  const { issue, user } = said;
  const row = sql
    .exec<StatusRow & UserRow>(
      "INSERT INTO status (at, agent_id, creator_id, session, text, issue_repo_id, issue_repo, " +
        "issue_number, issue_path, copies, emoji, expires_at, limited, scope, scope_org_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        COLUMNS +
        ", " +
        USER_COLUMNS,
      said.at,
      said.agentId,
      said.creatorId,
      said.session,
      said.text,
      issue?.repoId ?? null,
      issue?.repo ?? null,
      issue !== null && "number" in issue ? issue.number : null,
      issue !== null && "path" in issue ? issue.path : null,
      JSON.stringify(said.copies),
      user?.emoji ?? null,
      user?.expiresAt ?? null,
      user?.limited === true ? 1 : 0,
      user?.scope?.kind ?? null,
      user?.scope?.kind === "org" ? user.scope.orgId : null,
    )
    .one();
  return { ...fromRow(row), user: userOf(row) };
}

function selectStatus(sql: SqlStorage, id: number): Status.Val | undefined {
  const row = sql
    .exec<StatusRow>("SELECT " + COLUMNS + " FROM status WHERE seq = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** The number of what an agent said at one moment; undefined for nothing. One range of status_agent. */
const selectSaidAt = (
  sql: SqlStorage,
  said: { readonly agentId: number; readonly at: number },
): number | undefined =>
  sql
    .exec<{ seq: number }>(
      "SELECT seq FROM status WHERE agent_id = ? AND at = ? ORDER BY seq DESC LIMIT 1",
      said.agentId,
      said.at,
    )
    .toArray()[0]?.seq;

/** Every repository given a copy of one, by id: its issue's first. None where it has a scope. */
function selectCopies(sql: SqlStorage, id: number): readonly number[] {
  const row = sql
    .exec<{ issue: number | null; copies: string }>(
      "SELECT issue_repo_id AS issue, copies FROM status WHERE seq = ? AND scope IS NULL",
      id,
    )
    .toArray()[0];
  if (row === undefined) return [];
  // This column's own writer, insertStatus.
  const others = JSON.parse(row.copies) as readonly number[];
  return row.issue === null ? others : [row.issue, ...others];
}

/** What one of an account's newest statuses named, and who its scope shows it to. */
interface StatusRecent {
  readonly id: number;
  /** Those given a copy: its issue's, then the others its words name. None where it has a scope. */
  readonly repos: readonly number[];
  readonly user: Status.User;
}

/**
 * An account's newest `looked` statuses since it last cleared its own, newest first, those expired by
 * `now` left out. One range of status_agent, `looked` rows.
 */
function selectRecent(
  sql: SqlStorage,
  accountId: number,
  looked: number,
  now: number,
): StatusRecent[] {
  const rows = sql
    .exec<
      {
        seq: number;
        issue: number | null;
        copies: string;
        clearedAt: number | null;
      } & UserRow
    >(
      "SELECT seq, issue_repo_id AS issue, copies, cleared_at AS clearedAt, " +
        USER_COLUMNS +
        " FROM status INDEXED BY status_agent WHERE agent_id = ? ORDER BY seq DESC LIMIT ?",
      accountId,
      looked,
    )
    .toArray();
  const cleared = rows.findIndex((row) => row.clearedAt !== null);
  return rows
    .slice(0, cleared === -1 ? undefined : cleared)
    .filter((row) => row.expiresAt === null || row.expiresAt > now)
    .map((row) => {
      // This column's own writer, insertStatus.
      const others = JSON.parse(row.copies) as readonly number[];
      const user = userOf(row);
      return {
        id: row.seq,
        repos:
          user.scope !== null
            ? []
            : row.issue === null
              ? others
              : [row.issue, ...others],
        user,
      };
    });
}

/** Empty one's words, keeping its place; the first removal stands. */
function removeStatus(
  sql: SqlStorage,
  id: number,
  removed: Status.Removed,
): void {
  sql.exec(
    "UPDATE status SET text = '', emoji = NULL, removed_by = ?, removed_at = ? " +
      "WHERE seq = ? AND removed_at IS NULL",
    removed.by,
    removed.at,
    id,
  );
}

/** One's words and the issue they name first, as links in them now read; a removed one's stay empty. */
function linkStatus(sql: SqlStorage, id: number, def: Status.Def): void {
  const { text, issue } = def;
  sql.exec(
    "UPDATE status SET text = CASE WHEN removed_at IS NULL THEN ? ELSE text END, " +
      "issue_number = ?, issue_path = ? WHERE seq = ?",
    text,
    issue !== null && "number" in issue ? issue.number : null,
    issue !== null && "path" in issue ? issue.path : null,
    id,
  );
}

/** Statuses newest first, older than `before`: each `of` reads one index range. */
function listStatuses(
  sql: SqlStorage,
  of: Status.Of,
  before: number | null,
  limit: number,
): Status.Val[] {
  const whose =
    of.kind === "agent"
      ? "agent_id = ? AND "
      : of.kind === "creator"
        ? "creator_id = ? AND "
        : "";
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE " +
        whose +
        "seq < ? ORDER BY seq DESC LIMIT ?",
      ...(of.kind === "all" ? [] : [of.accountId]),
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/**
 * The statuses of `agentIds` (the caller bounds them) older than `before` by (at, seq), newest first:
 * the timeline's (timeline-ops.ts). An agent's statuses are few, so its index range is read from the
 * newest down.
 */
function listStatusesOf(
  sql: SqlStorage,
  agentIds: readonly number[],
  before: readonly [number, number],
  limit: number,
): Status.Val[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE agent_id IN (SELECT value FROM json_each(?)) AND (at, seq) < (?, ?) " +
        "ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(agentIds),
      ...before,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The newest status of each of `agentIds` that has one: one index seek each (the caller bounds them). */
function selectLatest(
  sql: SqlStorage,
  agentIds: readonly number[],
): Map<number, Status.Val> {
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT (SELECT MAX(s.seq) FROM status s WHERE s.agent_id = a.value) " +
        "FROM json_each(?) a)",
      JSON.stringify(agentIds),
    )
    .toArray();
  return new Map(rows.map((row) => [row.agentId, fromRow(row)]));
}

/** A status with its user status's parts, by id; undefined for none. */
function selectUser(sql: SqlStorage, id: number): Status.UserVal | undefined {
  const row = sql
    .exec<StatusRow & UserRow>(
      "SELECT " + COLUMNS + ", " + USER_COLUMNS + " FROM status WHERE seq = ?",
      id,
    )
    .toArray()[0];
  return row === undefined ? undefined : { ...fromRow(row), user: userOf(row) };
}

/**
 * An account's newest status, unless it was removed, cleared, or has expired: where it stands now, and
 * its GitHub user status. One index seek.
 */
function selectNow(
  sql: SqlStorage,
  accountId: number,
  now: number,
): Status.UserVal | null {
  const newest = sql
    .exec<{ id: number | null }>(
      "SELECT MAX(seq) AS id FROM status WHERE agent_id = ? AND (SELECT s.removed_at IS NULL " +
        "AND s.cleared_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?) " +
        "FROM status s WHERE s.agent_id = ? ORDER BY s.seq DESC LIMIT 1)",
      accountId,
      now,
      accountId,
    )
    .one().id;
  return newest === null ? null : (selectUser(sql, newest) ?? null);
}

/** What an account said so far is no longer what it's on: the mark is on its newest. */
function clearNow(sql: SqlStorage, accountId: number, at: number): void {
  sql.exec(
    "UPDATE status SET cleared_at = ? " +
      "WHERE seq = (SELECT MAX(seq) FROM status WHERE agent_id = ?) AND cleared_at IS NULL",
    at,
    accountId,
  );
}

/**
 * The newest status of each agent `creatorId` made, newest first, at most `limit` of them; one
 * that removed its newest says nothing. One range of status_creator.
 */
function selectMadeNow(
  sql: SqlStorage,
  creatorId: number,
  limit: number,
): Status.Val[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT MAX(seq) FROM status INDEXED BY status_creator " +
        "WHERE creator_id = ? GROUP BY agent_id) ORDER BY seq DESC LIMIT ?",
      creatorId,
      limit,
    )
    .toArray()
    .map(fromRow)
    .filter((s) => s.removed === null);
}

export {
  statusMigrations as migrations,
  insertStatus as insert,
  listStatuses as list,
  listStatusesOf as listOf,
  linkStatus as link,
  removeStatus as remove,
  selectCopies,
  selectLatest,
  selectMadeNow,
  selectRecent,
  selectSaidAt,
  selectNow,
  selectUser,
  clearNow as clear,
  selectStatus as select,
};
