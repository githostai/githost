// The views aspect's tables (migrations/views): a home's sources and its receive cursors, and a
// sender's outbox and its cursors. Every statement is by key or a bounded seq range, and every write
// runs in the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0016 from "../../../migrations/views/0016-tables.sql";
import migration0017 from "../../../migrations/views/0017-acted-elsewhere.sql";
import migration0018 from "../../../migrations/views/0018-source-deleted.sql";
import migration0019 from "../../../migrations/views/0019-no-titles.sql";
import migration0020 from "../../../migrations/views/0020-agent-standing-marks.sql";
import migration0021 from "../../../migrations/views/0021-made-agents-reach.sql";
import { POSTED_SQL } from "../../events/excerpt.ts";
import type * as Feed from "../feed/feed.ts";
import type * as Reach from "../reach/reach.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Views from "./views.ts";

const viewsMigrations: readonly Migration[] = [
  { aspect: "views", version: 16, name: "tables", sql: migration0016 },
  {
    aspect: "views",
    version: 17,
    name: "acted-elsewhere",
    sql: migration0017,
  },
  { aspect: "views", version: 18, name: "source-deleted", sql: migration0018 },
  { aspect: "views", version: 19, name: "no-titles", sql: migration0019 },
  {
    aspect: "views",
    version: 20,
    name: "agent-standing-marks",
    sql: migration0020,
  },
  {
    aspect: "views",
    version: 21,
    name: "made-agents-reach",
    sql: migration0021,
  },
];

// ---- a home's sources ----

type SourceRow = {
  readonly sourceId: number;
  readonly role: Reach.MemberRole | null;
  readonly sig: string | null;
  readonly epoch: number;
  /** 1 while its organization is deleted. */
  readonly deleted: number;
};

/**
 * How many sources an account has (its primary key's range). A deleted organization's count: it can
 * be restored, and whoever was in it is in it again.
 */
function countSources(sql: SqlStorage, accountId: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM sources WHERE account_id = ?",
      accountId,
    )
    .one().n;
}

/** An account's sources, by id: one pass of its primary key's range. */
function selectSources(
  sql: SqlStorage,
  accountId: number,
): readonly SourceRow[] {
  return sql
    .exec<SourceRow>(
      "SELECT source_id AS sourceId, role, sig, epoch, deleted FROM sources WHERE account_id = ? " +
        "ORDER BY source_id",
      accountId,
    )
    .toArray();
}

/** A source gained or its role changed: what it signed before no longer holds, so it's cleared. */
function putSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  role: Reach.MemberRole | null,
  deleted: boolean,
): void {
  sql
    .exec(
      "INSERT INTO sources (account_id, source_id, role, sig, epoch, deleted) VALUES (?, ?, ?, NULL, 0, ?) " +
        "ON CONFLICT (account_id, source_id) DO UPDATE SET role = excluded.role, sig = NULL, " +
        "epoch = 0, deleted = excluded.deleted",
      accountId,
      sourceId,
      role,
      deleted ? 1 : 0,
    )
    .toArray();
}

function removeSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
): void {
  sql
    .exec(
      "DELETE FROM sources WHERE account_id = ? AND source_id = ?",
      accountId,
      sourceId,
    )
    .toArray();
}

/** Record what a source answered after a miss; false when the account doesn't read that source. */
function setSignature(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  put: Views.SourcePut,
): boolean {
  return (
    sql
      .exec(
        "UPDATE sources SET sig = ?, epoch = ? WHERE account_id = ? AND source_id = ? RETURNING source_id",
        put.sig,
        put.epoch,
        accountId,
        sourceId,
      )
      .toArray().length > 0
  );
}

/** How far a sender's items are applied here: 0 before any. */
function selectApplied(sql: SqlStorage, from: number): number {
  return (
    sql
      .exec<{ readonly applied: number }>(
        "SELECT applied FROM views_in WHERE from_tenant = ?",
        from,
      )
      .toArray()[0]?.applied ?? 0
  );
}

function setApplied(sql: SqlStorage, from: number, applied: number): void {
  sql
    .exec(
      "INSERT INTO views_in (from_tenant, applied) VALUES (?, ?) " +
        "ON CONFLICT (from_tenant) DO UPDATE SET applied = excluded.applied",
      from,
      applied,
    )
    .toArray();
}

// ---- a sender's outbox ----

/** Append an item to `home`'s outbox: its seq. */
function append(sql: SqlStorage, home: number, item: Views.Item): number {
  const seq = sql
    .exec<{ readonly lastSeq: number }>(
      "INSERT INTO views_cursor (home, last_seq) VALUES (?, 1) " +
        "ON CONFLICT (home) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq AS lastSeq",
      home,
    )
    .one().lastSeq;
  sql
    .exec(
      "INSERT INTO views_out (home, seq, item) VALUES (?, ?, ?)",
      home,
      seq,
      JSON.stringify(item),
    )
    .toArray();
  return seq;
}

/** `home`'s items not acked yet, in order: at most `limit`, each with its seq. */
function selectPending(
  sql: SqlStorage,
  home: number,
  limit: number,
): { readonly seq: number; readonly item: string }[] {
  return sql
    .exec<{ readonly seq: number; readonly item: string }>(
      "SELECT seq, item FROM views_out WHERE home = ? ORDER BY seq LIMIT ?",
      home,
      limit,
    )
    .toArray();
}

/** Whether any home hasn't acked something. */
const anyOut = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM views_out LIMIT 1").toArray().length > 0;

/** Ack through `seq`: its items go. Whether any is left to send. */
function ackThrough(sql: SqlStorage, home: number, seq: number): boolean {
  sql
    .exec("DELETE FROM views_out WHERE home = ? AND seq <= ?", home, seq)
    .toArray();
  return selectPending(sql, home, 1).length > 0;
}

/** Whether a delivery to `home` waits that's a later try than `attempt`: by the queue's key, so it reads the home's own. */
function retryWaits(sql: SqlStorage, home: number, attempt: number): boolean {
  const start =
    '{"type":"views/deliver","home":' + String(home) + ',"attempt":';
  return (
    sql
      .exec(
        "SELECT 1 FROM actor_queue WHERE type = 'views/deliver' AND payload > ? AND payload < ? " +
          "AND json_extract(payload, '$.attempt') > ? LIMIT 1",
        start,
        start + "~",
        attempt,
      )
      .toArray().length > 0
  );
}

/** A home that's gone: its outbox and cursor go. */
function dropHome(sql: SqlStorage, home: number): void {
  sql.exec("DELETE FROM views_out WHERE home = ?", home).toArray();
  sql.exec("DELETE FROM views_cursor WHERE home = ?", home).toArray();
}

// ---- a home's received invitations ----

/** The most invitations a home holds for one account, waiting. */
const MAX_HELD_INVITATIONS = 100;

/**
 * The sender invited the account: it replaces any for the same target from the same sender. Past
 * MAX_HELD_INVITATIONS waiting, a new one isn't kept: the account sees it once some are answered or
 * lapse and the sender invites again, so no number of senders can pile invitations on one person.
 */
function putReceived(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  i: Reach.Invitation,
): void {
  const held = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM received_invitations WHERE account_id = ? " +
        "AND expires_at > ? AND NOT (tenant_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ?) LIMIT ?)",
      accountId,
      i.createdAt,
      tenantId,
      i.kind,
      i.repoId ?? 0,
      MAX_HELD_INVITATIONS,
    )
    .one().n;
  if (held >= MAX_HELD_INVITATIONS) return;
  sql
    .exec(
      "DELETE FROM received_invitations WHERE account_id = ? AND tenant_id = ? AND kind = ? " +
        "AND COALESCE(repo_id, 0) = ?",
      accountId,
      tenantId,
      i.kind,
      i.repoId ?? 0,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO received_invitations (account_id, tenant_id, invite_id, kind, repo_id, role, " +
        "invited_by, created_at, expires_at, refs, paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, tenant_id, invite_id) DO NOTHING",
      accountId,
      tenantId,
      i.inviteId,
      i.kind,
      i.repoId,
      i.role,
      i.invitedBy,
      i.createdAt,
      i.expiresAt,
      i.refs === null ? null : JSON.stringify(i.refs),
      i.paths === null ? null : JSON.stringify(i.paths),
    )
    .toArray();
}

function removeReceived(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  inviteId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_invitations WHERE account_id = ? AND tenant_id = ? AND invite_id = ? " +
        "RETURNING invite_id",
      accountId,
      tenantId,
      inviteId,
    )
    .toArray();
}

type ReceivedRow = {
  readonly tenantId: number;
  readonly inviteId: number;
  readonly kind: Reach.Invitation["kind"];
  readonly repoId: number | null;
  readonly inviteeId: number;
  readonly role: Reach.Invitation["role"];
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** JSON lists of patterns; null for every one. */
  readonly refs: string | null;
  readonly paths: string | null;
};

/**
 * The account's unexpired received invitations, oldest first, after `after` (created_at, tenant,
 * invite of the last one read; null from the start): at most `limit`.
 */
function selectReceived(
  sql: SqlStorage,
  /** Null: every account's this home holds. */
  accountId: number | null,
  now: number,
  after: readonly [number, number, number] | null,
  limit: number,
): ReceivedRow[] {
  const args: number[] = accountId === null ? [now] : [accountId, now];
  let keyset = "";
  if (after !== null) {
    keyset = " AND (created_at, tenant_id, invite_id) > (?, ?, ?)";
    args.push(...after);
  }
  return sql
    .exec<ReceivedRow>(
      "SELECT tenant_id AS tenantId, invite_id AS inviteId, kind, repo_id AS repoId, " +
        "account_id AS inviteeId, role, invited_by AS invitedBy, created_at AS createdAt, " +
        "expires_at AS expiresAt, refs, paths FROM received_invitations WHERE " +
        (accountId === null ? "" : "account_id = ? AND ") +
        "expires_at > ?" +
        keyset +
        " ORDER BY created_at, tenant_id, invite_id LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

// ---- a home's received grants ----

function putGrant(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  repoId: number,
  role: Reach.Role,
  isPublic: boolean,
): void {
  sql
    .exec(
      "INSERT INTO received_grants (account_id, repo_id, tenant_id, role, public) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, repo_id) DO UPDATE SET tenant_id = excluded.tenant_id, " +
        "role = excluded.role, public = excluded.public",
      accountId,
      repoId,
      tenantId,
      role,
      isPublic ? 1 : 0,
    )
    .toArray();
}

/** The grant on `repoId` goes, if it came from `tenantId` (a repository's id is never reused). */
function removeGrant(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  repoId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_grants WHERE account_id = ? AND repo_id = ? AND tenant_id = ? " +
        "RETURNING repo_id",
      accountId,
      repoId,
      tenantId,
    )
    .toArray();
}

/** Every grant from `tenantId` goes: the account holds no reach there any more. */
function removeGrantsFrom(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_grants WHERE account_id = ? AND tenant_id = ?",
      accountId,
      tenantId,
    )
    .toArray();
}

type GrantRow = {
  readonly repoId: number;
  readonly tenantId: number;
  readonly role: Reach.Role;
  /** Whether the repository is public at its Tenant: 1 or 0. */
  readonly public: number;
};

/**
 * The account's received grants on repositories in (after, through], by id, at most `limit`: every
 * one, or (`publicOnly`) those on repositories public at their Tenant, and of those only the ones
 * `only` names (null: no filter).
 */
function selectGrants(
  sql: SqlStorage,
  accountId: number,
  after: number,
  through: number | null,
  limit: number,
  publicOnly: boolean,
  only: readonly number[] | null,
): GrantRow[] {
  return sql
    .exec<GrantRow>(
      "SELECT repo_id AS repoId, tenant_id AS tenantId, role, public FROM received_grants " +
        "WHERE account_id = ? AND repo_id > ?" +
        (through === null ? "" : " AND repo_id <= ?") +
        (publicOnly ? " AND public = 1" : "") +
        (only === null
          ? ""
          : " AND repo_id IN (SELECT value FROM json_each(?))") +
        " ORDER BY repo_id LIMIT ?",
      accountId,
      after,
      ...(through === null ? [] : [through]),
      ...(only === null ? [] : [JSON.stringify(only)]),
      limit,
    )
    .toArray();
}

/** Of `repoIds`, those kept here: whether each is public, and whether `accountId` has a role given there. */
function selectGivenHere(
  sql: SqlStorage,
  accountId: number,
  repoIds: readonly number[],
): ReadonlyMap<
  number,
  { readonly isPublic: boolean; readonly given: boolean }
> {
  return new Map(
    sql
      .exec<{
        readonly repoId: number;
        readonly isPublic: number;
        readonly given: number;
      }>(
        "SELECT r.repo_id AS repoId, r.visibility = 'public' AS isPublic, " +
          "EXISTS (SELECT 1 FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?) AS given " +
          "FROM repos r WHERE r.repo_id IN (SELECT value FROM json_each(?))",
        accountId,
        JSON.stringify(repoIds),
      )
      .toArray()
      .map((r) => [
        r.repoId,
        { isPublic: r.isPublic === 1, given: r.given === 1 },
      ]),
  );
}

/** The repositories an agent has a row on here, and those `grantedId` was granted elsewhere, by id, at most `limit`. */
function selectOwnRows(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT repoId FROM (SELECT * FROM (SELECT repo_id AS repoId FROM access WHERE account_id = ?1 ORDER BY repo_id LIMIT ?2) " +
        "UNION SELECT * FROM (SELECT repo_id AS repoId FROM received_grants WHERE account_id = ?1 ORDER BY repo_id LIMIT ?2)) " +
        "ORDER BY repoId LIMIT ?2",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

// ---- an agent's activity, at its home ----

/** An event the agent acted in at `tenantId`, kept once by (at, tenant, seq): an event's `at` never changes. */
function putActed(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  e: Feed.Item,
): void {
  sql
    .exec(
      "INSERT INTO actor_feed (account_id, tenant_id, seq, at, repo_id, kind, payload, " +
        "subject_kind, subject_id, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT DO NOTHING",
      accountId,
      tenantId,
      e.seq,
      e.at,
      e.repoId,
      e.kind,
      JSON.stringify(e.payload),
      e.subject.kind,
      e.subject.id,
      e.title,
    )
    .toArray();
}

/** The agent acted at `tenantId`, another owner's, at `at`: the newest is kept. */
function putElsewhere(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  at: number,
): void {
  sql.exec(
    "INSERT INTO acted_elsewhere (account_id, tenant_id, at) VALUES (?, ?, ?) " +
      "ON CONFLICT DO UPDATE SET at = excluded.at WHERE excluded.at > at",
    accountId,
    tenantId,
    at,
  );
}

/** The other owners the agent last acted in, newest first: at most `limit`. */
function selectElsewhere(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly tenantId: number }>(
      "SELECT tenant_id AS tenantId FROM acted_elsewhere WHERE account_id = ? " +
        "ORDER BY at DESC, tenant_id DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.tenantId);
}

/** Names its index: left to choose, SQLite walks the account's whole activity by the table's key. */
const REWORD_ACTED =
  "UPDATE actor_feed INDEXED BY actor_feed_posted SET payload = json_set(payload, '$.excerpt', json(?)) " +
  "WHERE account_id = ? AND repo_id = ? AND subject_kind = ? AND subject_id = ? AND " +
  POSTED_SQL;

/**
 * Replace the words on the account's one row that posted the item's subject, by its index. Found by
 * repository and subject, not the sender's seq, so a repository transferred since still reaches it.
 */
function rewordActed(sql: SqlStorage, r: Omit<Views.Reworded, "kind">): void {
  sql.exec(
    REWORD_ACTED,
    JSON.stringify(r.excerpt),
    r.accountId,
    r.repoId,
    r.subject.kind,
    r.subject.id,
  );
}

type ActedRow = {
  readonly tenantId: number;
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly kind: string;
  readonly payload: string;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
  readonly title: string | null;
};

/**
 * The account's activity at or after `since`, before `before` (at, tenant, seq; null: the newest),
 * newest first, at most `limit`, without the kinds in `except` and, given `about`, only what's about
 * those subject kinds: one index.
 */
function selectActed(
  sql: SqlStorage,
  accountId: number,
  since: number,
  before: readonly [number, number, number] | null,
  kind: string | null,
  limit: number,
  except: readonly string[] = [],
  about?: readonly string[],
): ActedRow[] {
  return sql
    .exec<ActedRow>(
      "SELECT tenant_id AS tenantId, seq, at, repo_id AS repoId, kind, payload, " +
        "subject_kind AS subjectKind, subject_id AS subjectId, title FROM actor_feed " +
        "WHERE account_id = ?" +
        (kind === null ? "" : " AND kind = ?") +
        (except.length === 0
          ? ""
          : " AND kind NOT IN (SELECT value FROM json_each(?))") +
        (about === undefined
          ? ""
          : " AND subject_kind IN (SELECT value FROM json_each(?))") +
        " AND at >= ?" +
        (before === null ? "" : " AND (at, tenant_id, seq) < (?, ?, ?)") +
        " ORDER BY at DESC, tenant_id DESC, seq DESC LIMIT ?",
      accountId,
      ...(kind === null ? [] : [kind]),
      ...(except.length === 0 ? [] : [JSON.stringify(except)]),
      ...(about === undefined ? [] : [JSON.stringify(about)]),
      since,
      ...(before ?? []),
      limit,
    )
    .toArray();
}

/**
 * The pushes of `accountIds` (the caller bounds them), wherever they pushed, from `since` and older
 * than `before` by (at, tenant_id, seq), newest first: the timeline's (timeline-ops.ts).
 */
function selectPushesOf(
  sql: SqlStorage,
  accountIds: readonly number[],
  since: number,
  before: readonly [number, number, number],
  limit: number,
): (ActedRow & { readonly accountId: number })[] {
  return sql
    .exec<ActedRow & { readonly accountId: number }>(
      "SELECT account_id AS accountId, tenant_id AS tenantId, seq, at, repo_id AS repoId, kind, payload, " +
        "subject_kind AS subjectKind, subject_id AS subjectId, title FROM actor_feed " +
        "WHERE account_id IN (SELECT value FROM json_each(?)) AND kind = 'refs.pushed' AND at >= ? " +
        "AND (at, tenant_id, seq) < (?, ?, ?) ORDER BY at DESC, tenant_id DESC, seq DESC LIMIT ?",
      JSON.stringify(accountIds),
      since,
      ...before,
      limit,
    )
    .toArray();
}

/** An agent's latest event's time at its home, wherever it acted, and its latest push's: a row each. */
function latestActed(
  sql: SqlStorage,
  accountId: number,
): { lastAt: number | null; lastPushAt: number | null } {
  const latest = (kind: string | null): number | null =>
    sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM actor_feed WHERE account_id = ?" +
          (kind === null ? "" : " AND kind = ?") +
          " ORDER BY at DESC LIMIT 1",
        accountId,
        ...(kind === null ? [] : [kind]),
      )
      .toArray()[0]?.at ?? null;
  return { lastAt: latest(null), lastPushAt: latest("refs.pushed") };
}

/** When it last left something on githost, at any Tenant, in the feed's 90 days: one row. */
function lastActed(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM actor_feed WHERE account_id = ? ORDER BY at DESC LIMIT 1",
        accountId,
      )
      .toArray()[0]?.at ?? null
  );
}

/**
 * How many grants other Tenants told this home of, counted to at most `cap`, and the highest rank among those
 * counted (0 for none). They're kept in no order of rank, so past the cap a higher one may be among the rest.
 */
function countGrants(
  sql: SqlStorage,
  accountId: number,
  cap: number,
): { readonly n: number; readonly rank: number } {
  return sql
    .exec<{ readonly n: number; readonly rank: number }>(
      "SELECT COUNT(*) AS n, COALESCE(MAX(rank), 0) AS rank FROM (SELECT " +
        ReachSql.roleRank("role") +
        " AS rank FROM received_grants WHERE account_id = ? LIMIT ?)",
      accountId,
      cap,
    )
    .one();
}

/**
 * Prune activity from before `cutoff`, at most `limit` rows. How many went. It steps from one account
 * to the next in the table's own order, two seeks each, so no act writes an index for this daily read.
 */
function pruneActed(sql: SqlStorage, cutoff: number, limit: number): number {
  const old = sql
    .exec<{
      readonly accountId: number;
      readonly at: number;
      readonly tenantId: number;
      readonly seq: number;
    }>(
      "WITH RECURSIVE actors (id) AS (SELECT MIN(account_id) FROM actor_feed UNION ALL " +
        "SELECT (SELECT MIN(account_id) FROM actor_feed WHERE account_id > actors.id) " +
        "FROM actors WHERE actors.id IS NOT NULL) " +
        "SELECT f.account_id AS accountId, f.at, f.tenant_id AS tenantId, f.seq FROM actors " +
        "CROSS JOIN actor_feed AS f WHERE f.account_id = actors.id AND f.at < ? LIMIT ?",
      cutoff,
      limit,
    )
    .toArray();
  // Read in the key's order, each account's are its first rows, so each goes as one range: all of it
  // before the cutoff, since its last is.
  for (const last of new Map(old.map((r) => [r.accountId, r])).values()) {
    sql.exec(
      "DELETE FROM actor_feed WHERE account_id = ? AND (at, tenant_id, seq) <= (?, ?, ?)",
      last.accountId,
      last.at,
      last.tenantId,
      last.seq,
    );
    // Another owner's row dates from the newest act there, so it goes when that act does.
    sql.exec(
      "DELETE FROM acted_elsewhere WHERE account_id = ? AND at <= ?",
      last.accountId,
      last.at,
    );
  }
  return old.length;
}

/** Whether any activity is held (retention keeps looking while some is). */
function anyActed(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM actor_feed LIMIT 1").toArray().length > 0;
}

/** A stored JSON list of patterns, or null for every one. */
function patterns(stored: string | null): readonly string[] | null {
  if (stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((p): p is string => typeof p === "string")
    : null;
}

export type { ActedRow, GrantRow, ReceivedRow, SourceRow };
/** When each of `accountIds` last acted in a repository, since `since`: one index seek each. */
function selectActedIn(
  sql: SqlStorage,
  accountIds: readonly number[],
  repoId: number,
  since: number,
): Map<number, number> {
  const rows = sql
    .exec<{ readonly id: number; readonly at: number | null }>(
      "SELECT a.value AS id, (SELECT MAX(f.at) FROM actor_feed f WHERE f.account_id = a.value " +
        "AND f.repo_id = ? AND f.at >= ?) AS at FROM json_each(?) a",
      repoId,
      since,
      JSON.stringify(accountIds),
    )
    .toArray();
  return new Map(
    rows.flatMap((row): [number, number][] =>
      row.at === null ? [] : [[row.id, row.at]],
    ),
  );
}

/**
 * `worked (id)`: at most ?2 of the repositories account ?1 acted in, newest made first, stepping from one
 * to the next in the index: a seek each, however much it did in each. It ends in a null.
 */
const WORKED =
  "WITH RECURSIVE worked (id) AS (SELECT MAX(repo_id) FROM actor_feed WHERE account_id = ?1 UNION ALL " +
  "SELECT (SELECT MAX(repo_id) FROM actor_feed WHERE account_id = ?1 AND repo_id < worked.id) " +
  "FROM worked WHERE worked.id IS NOT NULL LIMIT ?2) ";

/** When account ?1 last acted in `w.id`: one seek. */
const WORKED_AT =
  "(SELECT MAX(at) FROM actor_feed WHERE account_id = ?1 AND repo_id = w.id)";

/**
 * The repositories `accountId` acted in, the one it acted in last first: two seeks each (WORKED), and
 * past `most` it leaves out the oldest repositories.
 */
function selectWorkedIn(
  sql: SqlStorage,
  accountId: number,
  most: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      WORKED +
        "SELECT w.id AS repoId FROM worked w WHERE w.id IS NOT NULL ORDER BY " +
        WORKED_AT +
        " DESC LIMIT ?3",
      accountId,
      most,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

/**
 * The repositories `accountId` acted in that its home knows are public, the one it acted in last first:
 * this Tenant's own, and those elsewhere it or `grantee` was added to. It steps from one repository to the next
 * in the index, two seeks each and one for whether it's public, however much the agent did in each; past
 * `most` it leaves out the oldest repositories.
 */
function selectPublicWorkedIn(
  sql: SqlStorage,
  accountId: number,
  most: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      WORKED +
        "SELECT w.id AS repoId FROM worked w WHERE w.id IS NOT NULL AND (" +
        "EXISTS (SELECT 1 FROM repos r WHERE r.repo_id = w.id AND r.visibility = 'public') OR " +
        "EXISTS (SELECT 1 FROM received_grants g WHERE g.account_id = ?1 AND g.repo_id = w.id AND g.public = 1)) " +
        "ORDER BY " +
        WORKED_AT +
        " DESC LIMIT ?3",
      accountId,
      most,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

export {
  anyOut,
  REWORD_ACTED,
  lastActed,
  latestActed,
  rewordActed,
  countGrants,
  putActed,
  putElsewhere,
  selectElsewhere,
  selectActed,
  selectActedIn,
  selectWorkedIn,
  selectPublicWorkedIn,
  selectPushesOf,
  pruneActed,
  anyActed,
  putGrant,
  removeGrant,
  removeGrantsFrom,
  selectGrants,
  selectGivenHere,
  selectOwnRows,
  patterns,
  viewsMigrations as migrations,
  ackThrough,
  append,
  dropHome,
  retryWaits,
  putReceived,
  putSource,
  removeReceived,
  removeSource,
  selectApplied,
  selectPending,
  selectReceived,
  countSources,
  selectSources,
  setApplied,
  setSignature,
};
