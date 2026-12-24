// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0007 from "../../../migrations/status/0007-tables.sql";
import migration0008 from "../../../migrations/status/0008-said-at.sql";
import migration0009 from "../../../migrations/status/0009-shown.sql";
import migration0010 from "../../../migrations/status/0010-no-said-at.sql";
import * as ListingSql from "../listing/listing-sql.ts";
import * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  // status.issue_path is read by nothing: a status names its issue by number. Whoever folds status next
  // drops the column and loosens its CHECK to match, once it reads 0 stored.
  { aspect: "status", version: 7, name: "tables", sql: migration0007 },
  { aspect: "status", version: 8, name: "said-at", sql: migration0008 },
  { aspect: "status", version: 9, name: "shown", sql: migration0009 },
  { aspect: "status", version: 10, name: "no-said-at", sql: migration0010 },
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
  readonly removedBy: number | null;
  readonly removedAt: number | null;
  /** JSON of its session's run as last kept (SESSION_NOW), or null. */
  readonly sessionNow: string | null;
  /** JSON of the agent's run as last kept, any session (AGENT_NOW), or null. */
  readonly agentNow: string | null;
};

/**
 * The status's session's run as last kept (the timeline's timeline_run): one seek of its index on
 * (account, session), so every read of a status says whether the session it was said in is live.
 */
const SESSION_NOW =
  "(SELECT json_object('session', t.session, 'state', t.state, 'cause', t.cause, 'at', t.at) " +
  "FROM timeline_run t INDEXED BY timeline_run_of WHERE t.account_id = status.agent_id " +
  "AND t.session = status.session ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS sessionNow";

/** The agent's run as last kept, whichever session: one seek of the index on (account, at). */
const AGENT_NOW =
  "(SELECT json_object('session', t.session, 'state', t.state, 'cause', t.cause, 'at', t.at) " +
  "FROM timeline_run t INDEXED BY timeline_run_at WHERE t.account_id = status.agent_id " +
  "ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS agentNow";

const COLUMNS =
  "seq AS id, at, agent_id AS agentId, session, text, issue_repo_id AS issueRepoId, issue_repo AS issueRepo, " +
  "issue_number AS issueNumber, removed_by AS removedBy, removed_at AS removedAt, " +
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
  const { issueRepoId: repoId, issueRepo: repo, issueNumber: number } = row;
  return repoId === null || repo === null || number === null
    ? null
    : { repoId, repo, number };
}

/** A run as SESSION_NOW and AGENT_NOW write it, as JSON; null for none, or one that isn't. */
function keptNow(text: string | null): Status.AgentNow | null {
  if (text === null) return null;
  const v: unknown = JSON.parse(text);
  if (typeof v !== "object" || v === null) return null;
  const session: unknown = Reflect.get(v, "session");
  const state: unknown = Reflect.get(v, "state");
  const cause: unknown = Reflect.get(v, "cause");
  const at: unknown = Reflect.get(v, "at");
  return typeof session === "string" &&
    typeof state === "string" &&
    (cause === null || typeof cause === "string") &&
    typeof at === "number"
    ? Status.nowOf({ session, state, cause, at })
    : null;
}

function kept(row: StatusRow): Status.Val {
  return {
    id: row.id,
    at: row.at,
    agentId: row.agentId,
    session: row.session,
    text: row.text,
    issue: issueOf(row),
    sessionNow: ((now) =>
      now === null ? null : { state: now.state, cause: now.cause, at: now.at })(
      keptNow(row.sessionNow),
    ),
    agentNow: keptNow(row.agentNow),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

/** A status, saying where its session and its agent's newest one stand: `now` while that one is live, else as last kept. */
function placed(row: StatusRow, now: Status.AgentNow | undefined): Status.Val {
  const status = kept(row);
  if (now === undefined) return status;
  const { session, ...stands } = now;
  return {
    ...status,
    sessionNow: session === row.session ? stands : status.sessionNow,
    agentNow: now,
  };
}

/** `rows` as statuses: a row of the list for each agent among them. */
function fromRows(sql: SqlStorage, rows: readonly StatusRow[]): Status.Val[] {
  const live = ListingSql.selectLive(sql, [
    ...new Set(rows.map((r) => r.agentId)),
  ]);
  return rows.map((row) => placed(row, live.get(row.agentId)));
}

const fromRow = (sql: SqlStorage, row: StatusRow): Status.Val =>
  placed(row, ListingSql.selectLive(sql, [row.agentId]).get(row.agentId));

/** Who speaks, and when: what githost adds to the agent's own words. */
interface StatusSaid extends Status.Def {
  readonly copies: readonly number[];
  /** What it names, where everyone could read it all (status-shown-ops.ts); null for any other. */
  readonly shownRepos: readonly number[] | null;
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
        "issue_number, copies, shown_repos, emoji, expires_at, limited, scope, scope_org_id) " +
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
      issue?.number ?? null,
      JSON.stringify(said.copies),
      said.shownRepos === null ? null : JSON.stringify(said.shownRepos),
      user?.emoji ?? null,
      user?.expiresAt ?? null,
      user?.limited === true ? 1 : 0,
      user?.scope?.kind ?? null,
      user?.scope?.kind === "org" ? user.scope.orgId : null,
    )
    .one();
  return { ...fromRow(sql, row), user: userOf(row) };
}

function selectStatus(sql: SqlStorage, id: number): Status.Val | undefined {
  const row = sql
    .exec<StatusRow>("SELECT " + COLUMNS + " FROM status WHERE seq = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(sql, row);
}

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

/** One that was said where everyone could read all it names, with those repositories. */
interface StatusShownRow {
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  readonly text: string;
  readonly issue: Pick<Status.Issue, "repoId" | "number">;
  readonly repos: readonly number[];
}

/** The newest `looked` of those, newest first, that were said after `since`: one range of status_shown. */
function selectShown(
  sql: SqlStorage,
  since: number,
  looked: number,
): StatusShownRow[] {
  return sql
    .exec<{
      id: number;
      at: number;
      agentId: number;
      text: string;
      repoId: number;
      number: number;
      repos: string;
    }>(
      "SELECT seq AS id, at, agent_id AS agentId, text, issue_repo_id AS repoId, issue_number AS number, " +
        "shown_repos AS repos FROM status INDEXED BY status_shown WHERE shown_repos IS NOT NULL " +
        "ORDER BY seq DESC LIMIT ?",
      looked,
    )
    .toArray()
    .filter((row) => row.at > since)
    .map(({ repoId, number, repos, ...row }) => ({
      ...row,
      issue: { repoId, number },
      // This column's own writer, insertStatus.
      repos: JSON.parse(repos) as readonly number[],
    }));
}

/** Empty one's words, keeping its place; the first removal stands. */
function removeStatus(
  sql: SqlStorage,
  id: number,
  removed: Status.Removed,
): void {
  sql.exec(
    "UPDATE status SET text = '', emoji = NULL, shown_repos = NULL, removed_by = ?, removed_at = ? " +
      "WHERE seq = ? AND removed_at IS NULL",
    removed.by,
    removed.at,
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
  return fromRows(
    sql,
    sql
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
      .toArray(),
  );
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
  return fromRows(
    sql,
    sql
      .exec<StatusRow>(
        "SELECT " +
          COLUMNS +
          " FROM status WHERE agent_id IN (SELECT value FROM json_each(?)) AND (at, seq) < (?, ?) " +
          "ORDER BY at DESC, seq DESC LIMIT ?",
        JSON.stringify(agentIds),
        ...before,
        limit,
      )
      .toArray(),
  );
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
  return new Map(fromRows(sql, rows).map((s) => [s.agentId, s]));
}

/** A status with its user status's parts, by id; undefined for none. */
function selectUser(sql: SqlStorage, id: number): Status.UserVal | undefined {
  const row = sql
    .exec<StatusRow & UserRow>(
      "SELECT " + COLUMNS + ", " + USER_COLUMNS + " FROM status WHERE seq = ?",
      id,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { ...fromRow(sql, row), user: userOf(row) };
}

/** Who the scope of each of `ids` shows it to, by id; one removed, cleared or expired by `now` is left out. A row each. */
function selectScopes(
  sql: SqlStorage,
  ids: readonly number[],
  now: number,
): ReadonlyMap<number, Status.Scope | null> {
  return new Map(
    sql
      .exec<{ id: number } & UserRow>(
        "SELECT seq AS id, " +
          USER_COLUMNS +
          " FROM status WHERE seq IN (SELECT value FROM json_each(?)) AND removed_at IS NULL " +
          "AND cleared_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        JSON.stringify(ids),
        now,
      )
      .toArray()
      .map((row) => [row.id, scopeOf(row)] as const),
  );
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
  return fromRows(
    sql,
    sql
      .exec<StatusRow>(
        "SELECT " +
          COLUMNS +
          " FROM status WHERE seq IN (SELECT MAX(seq) FROM status INDEXED BY status_creator " +
          "WHERE creator_id = ? GROUP BY agent_id) ORDER BY seq DESC LIMIT ?",
        creatorId,
        limit,
      )
      .toArray(),
  ).filter((s) => s.removed === null);
}

export {
  statusMigrations as migrations,
  insertStatus as insert,
  listStatuses as list,
  listStatusesOf as listOf,
  removeStatus as remove,
  selectCopies,
  selectLatest,
  selectMadeNow,
  selectRecent,
  selectShown,
  selectScopes,
  selectNow,
  selectUser,
  clearNow as clear,
  selectStatus as select,
};
