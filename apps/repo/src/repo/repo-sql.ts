// The repo aspect's tables: the repository row and the job rows of the delete and transfer sagas.
// Only this module writes them. Every cursor is read (`.one()` / `.toArray()`), so no RETURNING is
// left unread to break the next transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0003 from "../../migrations/repo/0003-tables.sql";
import migration0004 from "../../migrations/repo/0004-deletion-told.sql";
import migration0005 from "../../migrations/repo/0005-epoch-base.sql";
import migration0006 from "../../migrations/repo/0006-archived-at.sql";
import migration0007 from "../../migrations/repo/0007-stored-total.sql";
import migration0008 from "../../migrations/repo/0008-past-owners.sql";
import migration0009 from "../../migrations/repo/0009-made-by.sql";
import migration0010 from "../../migrations/repo/0010-git-bytes.sql";
import topics0001 from "../../migrations/repo-topics/0001-topics.sql";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "./repo.ts";

const repoMigrations: readonly Migration[] = [
  { aspect: "repo", version: 3, name: "tables", sql: migration0003 },
  { aspect: "repo", version: 4, name: "deletion-told", sql: migration0004 },
  { aspect: "repo", version: 5, name: "epoch-base", sql: migration0005 },
  { aspect: "repo", version: 6, name: "archived-at", sql: migration0006 },
  { aspect: "repo", version: 7, name: "stored-total", sql: migration0007 },
  { aspect: "repo", version: 8, name: "past-owners", sql: migration0008 },
  { aspect: "repo", version: 9, name: "made-by", sql: migration0009 },
  { aspect: "repo", version: 10, name: "git-bytes", sql: migration0010 },
  // Its own aspect, starting at 1, so it waits on no other change to the repo aspect's numbers.
  { aspect: "repo-topics", version: 1, name: "topics", sql: topics0001 },
];

/** The row as SQL holds it: settings as JSON, the version as a counter. */
type RepoRow = {
  readonly repoId: number;
  readonly ownerId: number;
  readonly tenantId: number;
  readonly name: string;
  readonly description: string | null;
  readonly homepage: string | null;
  /** A JSON array of names. */
  readonly topics: string;
  readonly visibility: Repo.Visibility;
  readonly defaultBranch: string;
  readonly state: Repo.State;
  readonly generation: number;
  readonly epochBase: number;
  readonly parentId: number | null;
  readonly settings: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
  readonly archivedAt: number | null;
  readonly wikiOf: number | null;
  readonly wikiId: number | null;
  readonly madeBy: number | null;
  readonly gitBytes: number;
};

const COLUMNS =
  "repo_id AS repoId, owner_id AS ownerId, tenant_id AS tenantId, name, description, homepage, topics, " +
  "visibility, default_branch AS defaultBranch, state, generation, epoch_base AS epochBase, parent_id AS parentId, settings, " +
  "version, created_at AS createdAt, updated_at AS updatedAt, pushed_at AS pushedAt, " +
  "archived_at AS archivedAt, wiki_of AS wikiOf, wiki_id AS wikiId, made_by AS madeBy, git_bytes AS gitBytes";

const DEFAULT_SETTINGS: Repo.Settings = {
  hasIssues: true,
  hasProjects: true,
  hasWiki: true,
  archived: false,
  allowMergeCommit: true,
  allowSquashMerge: true,
  allowRebaseMerge: true,
  allowAutoMerge: false,
  deleteBranchOnMerge: false,
  allowUpdateBranch: false,
  publicStatuses: false,
  secretScanningPushProtection: true,
  isTemplate: false,
};

/** The stored topics: an array of names, or none where the column holds anything else. */
function topicsOf(stored: string): readonly string[] {
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((t): t is string => typeof t === "string")
    : [];
}

function fromRepoRow(row: RepoRow): Repo.Val {
  const parsed: unknown = JSON.parse(row.settings);
  const settings: Repo.Settings = {
    ...DEFAULT_SETTINGS,
    ...(typeof parsed === "object" && parsed !== null ? parsed : {}),
  };
  return {
    repoId: row.repoId,
    ownerId: row.ownerId,
    tenantId: row.tenantId,
    name: row.name,
    description: row.description,
    homepage: row.homepage,
    topics: topicsOf(row.topics),
    visibility: row.visibility,
    defaultBranch: row.defaultBranch,
    state: row.state,
    generation: row.generation,
    epoch: row.epochBase + row.generation,
    parentId: row.parentId,
    settings,
    version: String(row.version),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    pushedAt: row.pushedAt,
    archivedAt: row.archivedAt,
    wikiOf: row.wikiOf,
    wikiId: row.wikiId,
    madeBy: row.madeBy,
    gitBytes: row.gitBytes,
  };
}

/** The repository row, whatever its state; undefined before construction. */
function selectRepo(sql: SqlStorage): Repo.Val | undefined {
  const row = sql
    .exec<RepoRow>(`SELECT ${COLUMNS} FROM repo LIMIT 1`)
    .toArray()[0];
  return row === undefined ? undefined : fromRepoRow(row);
}

/** Whether the object still holds a repository: false after construction never ran, or after the wipe. */
function repoExists(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'repo'",
      )
      .one().n > 0 && selectRepo(sql) !== undefined
  );
}

/** What construction takes: the defining fields, and optionally the rest (a fork's parent). */
type RepoInsert = Repo.Def & {
  readonly defaultBranch?: string | undefined;
  readonly description?: string | null | undefined;
  readonly homepage?: string | null | undefined;
  readonly parentId?: number | null | undefined;
  /** The agent that makes it; null or absent for a person. */
  readonly madeBy?: number | null | undefined;
  readonly settings?: Partial<Repo.Settings> | undefined;
  /** A wiki's parent (wiki/wiki.ts): absent for any other repository. */
  readonly wikiOf?: number | null | undefined;
};

function insertRepo(sql: SqlStorage, r: RepoInsert, now: number): Repo.Val {
  sql.exec(
    "INSERT INTO repo (repo_id, owner_id, tenant_id, name, description, homepage, visibility, " +
      "default_branch, state, generation, parent_id, settings, version, created_at, updated_at, wiki_of, made_by) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'live', 0, ?, ?, 1, ?, ?, ?, ?)",
    r.repoId,
    r.ownerId,
    r.tenantId,
    r.name,
    r.description ?? null,
    r.homepage ?? null,
    r.visibility,
    r.defaultBranch ?? "main",
    r.parentId ?? null,
    JSON.stringify({ ...DEFAULT_SETTINGS, ...r.settings }),
    now,
    now,
    r.wikiOf ?? null,
    r.madeBy ?? null,
  );
  const made = selectRepo(sql);
  if (made === undefined) throw new Error("repo row missing after insert");
  return made;
}

/**
 * After a change to the row's name, owner, payer, visibility or state, in its transaction: its wiki,
 * if it has one, is told (wiki/wiki-actor.ts `wiki/sync`), so it reads and writes as this does. Here,
 * where the row is written, so no writer of it can leave its wiki behind.
 */
function tellWiki(sql: SqlStorage, row: Repo.Val, now: number): void {
  if (row.wikiId === null) return;
  // Coalesced: while one waits, another change writes nothing; it tells the row as it is when it runs.
  QueueSql.ensure(
    sql,
    { type: "wiki/sync" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** Apply an edit to the row and bump its version. The caller has validated it. */
function updateRepo(
  sql: SqlStorage,
  current: Repo.Val,
  edit: Repo.Edit,
  now: number,
): Repo.Val {
  const moved =
    edit.visibility !== undefined && edit.visibility !== current.visibility;
  const settings: Repo.Settings = {
    ...current.settings,
    // Whoever may read it changed: its agents' statuses are theirs only if this edit says so.
    ...(moved ? { publicStatuses: false } : {}),
    ...edit.settings,
  };
  // When it was archived: kept by an edit that leaves it archived, gone once it's unarchived.
  const archivedAt = !settings.archived
    ? null
    : current.settings.archived
      ? current.archivedAt
      : now;
  sql.exec(
    "UPDATE repo SET name = ?, description = ?, homepage = ?, topics = ?, visibility = ?, default_branch = ?, " +
      "settings = ?, archived_at = ?, version = version + 1, updated_at = ?",
    edit.name ?? current.name,
    edit.description !== undefined ? edit.description : current.description,
    edit.homepage !== undefined ? edit.homepage : current.homepage,
    JSON.stringify(edit.topics ?? current.topics),
    edit.visibility ?? current.visibility,
    edit.defaultBranch ?? current.defaultBranch,
    JSON.stringify(settings),
    archivedAt,
    now,
  );
  const after = selectRepo(sql);
  if (after === undefined) throw new Error("repo row missing after update");
  tellWiki(sql, after, now);
  return after;
}

/**
 * A push moved a ref: pushed_at, which GitHub's `pushed` order reads. Not the version: a push isn't
 * an edit, and mustn't fail an edit's If-Match.
 */
function setPushedAt(sql: SqlStorage, now: number): void {
  sql.exec("UPDATE repo SET pushed_at = ? RETURNING pushed_at", now).toArray();
}

const ADD_STORED =
  "UPDATE repo SET stored_bytes = stored_bytes + ?1, stored_at = MAX(stored_at + 1, ?2)";

/**
 * Add `delta` bytes (negative: freed) to what the repository stores that its payer pays for, in the
 * transaction that stored or freed them. The payer is told by whoever calls (stored/stored-sql.ts).
 */
function addStored(sql: SqlStorage, delta: number): void {
  if (!Number.isSafeInteger(delta))
    throw new Error("stored bytes must change by an integer");
  if (delta !== 0) sql.exec(ADD_STORED, delta, Date.now());
}

/**
 * Packs listed (`sign` 1) or dropped (-1): each counts in the size of the repository's git data, and its own in what
 * its payer pays for too. A pack a fork borrows is under another repository's prefix (git-fetch.ts storageKey), and
 * that one's payer pays for it. A hidden pack isn't in the size, which any reader sees: it holds what git tells them
 * nothing of. One write a prefix, so a fork's page of its parent's packs is one.
 */
function addStoredPacks(
  sql: SqlStorage,
  packs: readonly {
    readonly key: string;
    readonly bytes: number;
    readonly hidden?: boolean | undefined;
  }[],
  sign: 1 | -1,
): void {
  const by = new Map<string, { all: number; shown: number }>();
  for (const { key, bytes, hidden } of packs) {
    const prefix = key.slice(0, key.indexOf("/"));
    const sum = by.get(prefix) ?? { all: 0, shown: 0 };
    sum.all += sign * bytes;
    if (hidden !== true) sum.shown += sign * bytes;
    by.set(prefix, sum);
  }
  for (const [prefix, { all, shown }] of by) {
    if (!Number.isSafeInteger(all))
      throw new Error("a pack's bytes must be an integer");
    if (all !== 0)
      sql.exec(
        "UPDATE repo SET git_bytes = git_bytes + ?4, " +
          "stored_bytes = stored_bytes + IIF(?3 = 'r' || repo_id, ?1, 0), " +
          "stored_at = IIF(?3 = 'r' || repo_id, MAX(stored_at + 1, ?2), stored_at)",
        all,
        Date.now(),
        prefix,
        shown,
      );
  }
}

/** The size of the repository's git data, as a recount found it (stored/stored-sql.ts). */
function setGitBytes(sql: SqlStorage, bytes: number): void {
  sql.exec("UPDATE repo SET git_bytes = ?1 WHERE git_bytes != ?1", bytes);
}

/** What the repository stores that its payer pays for, and when that last changed. */
function selectStored(sql: SqlStorage): {
  readonly bytes: number;
  readonly at: number;
} {
  return sql
    .exec<{ bytes: number; at: number }>(
      "SELECT stored_bytes AS bytes, stored_at AS at FROM repo LIMIT 1",
    )
    .one();
}

/** Change the owner and payer, bumping the generation to the transfer's. */
function updateRepoOwner(
  sql: SqlStorage,
  t: Repo.Transfer,
  generation: number,
  now: number,
): Repo.Val {
  sql.exec(
    "INSERT INTO repo_past_owners (owner_id) SELECT owner_id FROM repo WHERE owner_id != ? " +
      "ON CONFLICT DO NOTHING",
    t.to,
  );
  sql.exec(
    "UPDATE repo SET owner_id = ?, tenant_id = ?, generation = ?, version = version + 1, updated_at = ?",
    t.to,
    t.toTenant,
    generation,
    now,
  );
  const after = selectRepo(sql);
  if (after === undefined) throw new Error("repo row missing after transfer");
  tellWiki(sql, after, now);
  return after;
}

/** The accounts it has moved from, at most `limit`. */
function selectPastOwners(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ ownerId: number }>(
      "SELECT owner_id AS ownerId FROM repo_past_owners LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.ownerId);
}

/**
 * After a point-in-time recovery (pitr-ops.ts): the name the directory holds, the epoch its streams
 * go on under, a version past every one it had, which its wiki and whoever kept an answer go by, and its stored
 * total as of now, so its payer takes it over what it was told since.
 */
function recoverRepo(
  sql: SqlStorage,
  to: {
    readonly name: string;
    readonly epoch: number;
    readonly version: number;
  },
  now: number,
): Repo.Val {
  sql.exec(
    "UPDATE repo SET name = ?, epoch_base = ? - generation, version = ?, stored_at = MAX(stored_at + 1, ?)",
    to.name,
    to.epoch,
    to.version,
    now,
  );
  const after = selectRepo(sql);
  if (after === undefined) throw new Error("repo row missing after recovery");
  tellWiki(sql, after, now);
  return after;
}

/** A parent's wiki is made (wiki/wiki-ops.ts): its id, which its changes are told to. */
function setRepoWikiId(sql: SqlStorage, wikiId: number): void {
  sql.exec("UPDATE repo SET wiki_id = ? RETURNING repo_id", wikiId).toArray();
}

/** In a wiki, the version of its parent's row it last applied; null before the first. */
function selectRepoWikiSynced(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ synced: number | null }>("SELECT wiki_synced AS synced FROM repo")
      .toArray()[0]?.synced ?? null
  );
}

/**
 * In a wiki, what it follows of its parent's row (wiki/wiki-ops.ts sync), when `sync.version` is
 * newer than the last it applied; or, when the wiki `asked`, also when that's still the one it had
 * applied as it asked, whatever the version. Two asks can be out at once, so the older answer landing
 * first doesn't keep out the newer. Its last change is its parent's (`sync.updatedAt`), or its own if
 * later. Whether it changed.
 */
function syncRepoWiki(
  sql: SqlStorage,
  sync: {
    readonly version: number;
    readonly name: string;
    readonly ownerId: number;
    readonly tenantId: number;
    readonly visibility: Repo.Visibility;
    readonly state: Repo.State;
    readonly archived: boolean;
    readonly hasWiki: boolean;
    readonly updatedAt: number;
  },
  asked?: { readonly since: number | null },
): boolean {
  return (
    sql
      .exec(
        "UPDATE repo SET name = ?, owner_id = ?, tenant_id = ?, visibility = ?, state = ?, " +
          "settings = json_set(settings, '$.archived', json(?), '$.hasWiki', json(?)), wiki_synced = ?, version = version + 1, updated_at = MAX(updated_at, ?) " +
          "WHERE wiki_of IS NOT NULL AND " +
          (asked === undefined
            ? "(wiki_synced IS NULL OR wiki_synced < ?)"
            : "(wiki_synced IS ? OR wiki_synced < ?)") +
          " RETURNING repo_id",
        sync.name,
        sync.ownerId,
        sync.tenantId,
        sync.visibility,
        sync.state,
        sync.archived ? "true" : "false",
        sync.hasWiki ? "true" : "false",
        sync.version,
        sync.updatedAt,
        ...(asked === undefined ? [] : [asked.since]),
        sync.version,
      )
      .toArray().length > 0
  );
}

/**
 * In a wiki, that its row already says what its parent's did at `version`, asked for when `since` was
 * the last applied: noted as syncRepoWiki would, so an older answer still on its way isn't applied over it.
 */
function noteRepoWikiSynced(
  sql: SqlStorage,
  version: number,
  since: number | null,
): void {
  sql.exec(
    "UPDATE repo SET wiki_synced = ? WHERE wiki_of IS NOT NULL AND (wiki_synced IS ? OR wiki_synced < ?)",
    version,
    since,
    version,
  );
}

/** The tombstone: every route's gate reads `state` and answers not-found from here on, but restore's and purge's. */
function setRepoState(sql: SqlStorage, state: Repo.State, now: number): void {
  sql.exec(
    "UPDATE repo SET state = ?, version = version + 1, updated_at = ?",
    state,
    now,
  );
  const after = selectRepo(sql);
  if (after !== undefined) tellWiki(sql, after, now);
}

/** The delete saga's job row. */
interface RepoDeletion {
  readonly repoId: number;
  readonly startedAt: number;
  /** The window's end: the purge runs then, unless an admin's runs first or a restore ends it. */
  readonly restorableUntil: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: boolean;
  readonly drained: boolean;
  readonly uncounted: boolean;
  /** Set when the purge began: the parts after it run only then. */
  readonly purgedAt: number | null;
  readonly purgedBy: number | null;
  readonly purgeDrained: boolean;
  readonly unlisted: boolean;
  readonly released: boolean;
  readonly failures: number;
  readonly lastError: string | null;
  /** When site administrators last heard that the purge is waiting. */
  readonly toldAt: number | null;
  /** The act that deleted it, then the one that began its purge. */
  readonly cause: Audit.Cause | null;
}

/** The parts of the delete saga, in order: each a flag on the job row. The window's three, then the purge's. */
type RepoDeletionPart =
  | "marked"
  | "drained"
  | "uncounted"
  | "purge_drained"
  | "unlisted"
  | "released";

type RepoDeletionRow = {
  readonly repoId: number;
  readonly startedAt: number;
  readonly restorableUntil: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: number;
  readonly drained: number;
  readonly uncounted: number;
  readonly purgedAt: number | null;
  readonly purgedBy: number | null;
  readonly purgeDrained: number;
  readonly unlisted: number;
  readonly released: number;
  readonly failures: number;
  readonly lastError: string | null;
  readonly toldAt: number | null;
  readonly cause: string | null;
};

/** The act in force as a saga's row keeps it, for what the saga does elsewhere. */
const causeNow = (sql: SqlStorage): string | null => {
  const cause = AuditSql.currentCause(sql);
  return cause === null ? null : JSON.stringify(cause);
};

const causeOf = (stored: string | null): Audit.Cause | null =>
  stored === null ? null : Audit.parseCause(JSON.parse(stored));

/** What starts a deletion: who asked, the seq of its `deleted` event, and when its window ends. */
interface RepoDeletionDef {
  readonly repoId: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly restorableUntil: number;
}

function insertRepoDeletion(
  sql: SqlStorage,
  d: RepoDeletionDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_deletion (repo_id, started_at, restorable_until, by_id, last_seq, cause) VALUES (?, ?, ?, ?, ?, ?)",
    d.repoId,
    now,
    d.restorableUntil,
    d.byId,
    d.lastSeq,
    causeNow(sql),
  );
}

function selectRepoDeletion(sql: SqlStorage): RepoDeletion | undefined {
  const row = sql
    .exec<RepoDeletionRow>(
      "SELECT repo_id AS repoId, started_at AS startedAt, restorable_until AS restorableUntil, by_id AS byId, " +
        "last_seq AS lastSeq, marked, drained, uncounted, purged_at AS purgedAt, purged_by AS purgedBy, " +
        "purge_drained AS purgeDrained, unlisted, released, failures, last_error AS lastError, told_at AS toldAt, cause " +
        "FROM repo_deletion LIMIT 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        marked: row.marked !== 0,
        drained: row.drained !== 0,
        uncounted: row.uncounted !== 0,
        purgeDrained: row.purgeDrained !== 0,
        unlisted: row.unlisted !== 0,
        released: row.released !== 0,
        cause: causeOf(row.cause),
      };
}

/** A part done: its flag set, in the transaction after its call answered. */
function markRepoDeletionPart(sql: SqlStorage, part: RepoDeletionPart): void {
  // The column name comes from the closed union above, never from input.
  sql.exec("UPDATE repo_deletion SET " + part + " = 1, last_error = NULL");
}

/** The purge begins (an admin's, or the window's end): its parts may run from here. */
function startRepoPurge(
  sql: SqlStorage,
  byId: number | null,
  now: number,
): void {
  sql.exec(
    "UPDATE repo_deletion SET purged_at = ?, purged_by = ?, cause = ?, failures = 0, last_error = NULL WHERE purged_at IS NULL",
    now,
    byId,
    causeNow(sql),
  );
}

/** Site administrators heard at `at` that the purge is waiting; null once they hear it's done. */
function setRepoDeletionTold(sql: SqlStorage, at: number | null): void {
  sql.exec("UPDATE repo_deletion SET told_at = ?", at);
}

/** The deletion counts as made at `startedAt`, so its window ends at `until`: the directory is told again. */
function moveRepoDeletion(
  sql: SqlStorage,
  startedAt: number,
  until: number,
): void {
  sql.exec(
    "UPDATE repo_deletion SET started_at = ?, restorable_until = ?, marked = 0",
    startedAt,
    until,
  );
}

/** A restore ends the deletion: the job row goes, and the scheduled purge finds nothing. */
function deleteRepoDeletion(sql: SqlStorage): void {
  sql.exec("DELETE FROM repo_deletion");
}

function failRepoDeletion(sql: SqlStorage, error: string): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_deletion SET failures = failures + 1, last_error = ? RETURNING failures",
      error,
    )
    .one().failures;
}

/** The restore saga's job row. */
interface RepoRestore {
  readonly reservationId: string;
  readonly relisted: boolean;
  readonly settled: boolean;
  readonly failures: number;
}

type RepoRestoreRow = {
  readonly reservationId: string;
  readonly relisted: number;
  readonly settled: number;
  readonly failures: number;
};

function insertRepoRestore(
  sql: SqlStorage,
  reservationId: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_restore (id, reservation_id, started_at) VALUES (1, ?, ?)",
    reservationId,
    now,
  );
}

function selectRepoRestore(sql: SqlStorage): RepoRestore | undefined {
  const row = sql
    .exec<RepoRestoreRow>(
      "SELECT reservation_id AS reservationId, relisted, settled, failures FROM repo_restore WHERE id = 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { ...row, relisted: row.relisted !== 0, settled: row.settled !== 0 };
}

/** The restore saga's parts, in order. */
type RepoRestorePart = "relisted" | "settled";

function markRepoRestorePart(sql: SqlStorage, part: RepoRestorePart): void {
  // The column name comes from the closed union above, never from input.
  sql.exec(
    "UPDATE repo_restore SET " + part + " = 1, last_error = NULL WHERE id = 1",
  );
}

function failRepoRestore(sql: SqlStorage, error: string): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_restore SET failures = failures + 1, last_error = ? WHERE id = 1 RETURNING failures",
      error,
    )
    .one().failures;
}

function deleteRepoRestore(sql: SqlStorage): void {
  sql.exec("DELETE FROM repo_restore WHERE id = 1");
}

/** What starts a transfer: what it settles (only when the payer changed) and the relist. */
interface RepoTransferDef {
  readonly generation: number;
  readonly fromId: number;
  readonly fromTenant: number;
  readonly toId: number;
  readonly toTenant: number;
  /** The new payer's reservation, or null within one payer: nothing to settle. */
  readonly reservationId: string | null;
}

/** The transfer saga's job row, as its receiver reads it. */
interface RepoTransfer {
  readonly fromTenant: number;
  readonly toTenant: number;
  /** Empty within one payer, whose settling is marked done from the start. */
  readonly reservationId: string;
  readonly uncounted: boolean;
  readonly relisted: boolean;
  readonly settled: boolean;
  readonly cause: Audit.Cause | null;
}

type RepoTransferRow = {
  readonly fromTenant: number;
  readonly toTenant: number;
  readonly reservationId: string;
  readonly uncounted: number;
  readonly relisted: number;
  readonly settled: number;
  readonly cause: string | null;
};

/** A repeated generation is kept as it was. */
function insertRepoTransfer(
  sql: SqlStorage,
  t: RepoTransferDef,
  now: number,
): void {
  const settles = t.reservationId === null ? 1 : 0;
  sql.exec(
    "INSERT INTO repo_transfer (generation, from_id, from_tenant, to_id, to_tenant, reservation_id, " +
      "uncounted, settled, started_at, cause) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (generation) DO NOTHING",
    t.generation,
    t.fromId,
    t.fromTenant,
    t.toId,
    t.toTenant,
    t.reservationId ?? "",
    settles,
    settles,
    now,
    causeNow(sql),
  );
}

function selectRepoTransfer(
  sql: SqlStorage,
  generation: number,
): RepoTransfer | undefined {
  const row = sql
    .exec<RepoTransferRow>(
      "SELECT from_tenant AS fromTenant, to_tenant AS toTenant, reservation_id AS reservationId, " +
        "uncounted, relisted, settled, cause FROM repo_transfer WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        uncounted: row.uncounted !== 0,
        relisted: row.relisted !== 0,
        settled: row.settled !== 0,
        cause: causeOf(row.cause),
      };
}

/** The transfer saga's parts, in order. */
type RepoTransferPart = "uncounted" | "relisted" | "settled";

function markRepoTransferPart(
  sql: SqlStorage,
  generation: number,
  part: RepoTransferPart,
): void {
  // The column name comes from the closed union above, never from input.
  sql.exec(
    "UPDATE repo_transfer SET " +
      part +
      " = 1, last_error = NULL WHERE generation = ?",
    generation,
  );
}

function failRepoTransfer(
  sql: SqlStorage,
  generation: number,
  error: string,
): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_transfer SET failures = failures + 1, last_error = ? WHERE generation = ? RETURNING failures",
      error,
      generation,
    )
    .one().failures;
}

/** Whether a move is still being finished: a step of its saga is left. */
const isMoving = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM repo_transfer LIMIT 1").toArray().length > 0;

function deleteRepoTransfer(sql: SqlStorage, generation: number): void {
  sql.exec("DELETE FROM repo_transfer WHERE generation = ?", generation);
}

export type {
  RepoRow as Row,
  RepoInsert as Insert,
  RepoDeletion as Deletion,
  RepoDeletionDef as DeletionDef,
  RepoDeletionPart as DeletionPart,
  RepoRestore as Restore,
  RepoRestorePart as RestorePart,
  RepoTransfer as Transfer,
  RepoTransferDef as TransferDef,
  RepoTransferPart as TransferPart,
};
export {
  selectPastOwners,
  recoverRepo as recover,
  repoMigrations as migrations,
  DEFAULT_SETTINGS,
  fromRepoRow as fromRow,
  selectRepo as select,
  repoExists as exists,
  insertRepo as insert,
  updateRepo as update,
  setPushedAt,
  addStored,
  addStoredPacks,
  setGitBytes,
  selectStored,
  updateRepoOwner as updateOwner,
  setRepoState as setState,
  setRepoWikiId as setWikiId,
  noteRepoWikiSynced as noteWikiSynced,
  selectRepoWikiSynced as selectWikiSynced,
  syncRepoWiki as syncWiki,
  insertRepoDeletion as insertDeletion,
  selectRepoDeletion as selectDeletion,
  markRepoDeletionPart as markDeletionPart,
  startRepoPurge as startPurge,
  deleteRepoDeletion as deleteDeletion,
  moveRepoDeletion as moveDeletion,
  failRepoDeletion as failDeletion,
  setRepoDeletionTold as setDeletionTold,
  insertRepoRestore as insertRestore,
  selectRepoRestore as selectRestore,
  markRepoRestorePart as markRestorePart,
  failRepoRestore as failRestore,
  deleteRepoRestore as deleteRestore,
  insertRepoTransfer as insertTransfer,
  selectRepoTransfer as selectTransfer,
  markRepoTransferPart as markTransferPart,
  failRepoTransfer as failTransfer,
  deleteRepoTransfer as deleteTransfer,
  isMoving,
};
