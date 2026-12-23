import type { SqlStorage } from "@cloudflare/workers-types";
// The access set's rows in the repository owner's Tenant (docs/contributing/access.md; migrations/access-set): an agent's
// creator path on its collaborator rows, its "all of <owner>'s repositories" row, and withdrawal
// marks with the cascade's cursor. The rank that reads them is reach-sql.ts's agentRank.
import { parseCause, type Cause as AuditCause } from "@githost/lib/audit";
import { idsOf, RANGE_END, SEGMENT, segment } from "@githost/lib/creator-path";
import type * as Reach from "./reach.ts";

/** An agent's "all of <owner>'s repositories" row. */
type AgentAllRow = {
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly creatorPath: string | null;
  readonly givenAt: number;
  /** As access.giver_root: the first agent of its giver's tree; null for a person. */
  readonly giverRoot: number | null;
};

/** A withdrawal mark, with where its cascade has got to. */
interface WithdrawalRow {
  readonly repoId: number;
  readonly path: string;
  readonly at: number;
  /** Null: withdrawn; else what a row below is lowered to. */
  readonly role: Reach.Role | null;
  readonly cause: AuditCause | null;
  /** The repository is excepted from "all of" rows below too (shut_out), not only collaborator rows. */
  readonly excepts: boolean;
  readonly cursorPath: string | null;
  /** -1: past the collaborator rows, on the "all of" rows. */
  readonly cursorRepo: number | null;
}

/** A row below a mark, as the cascade looks at it. */
type BelowRow = {
  readonly repoId: number;
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly creatorPath: string;
  readonly givenAt: number;
};

const ALL_COLUMNS =
  "account_id AS accountId, role, creator_path AS creatorPath, given_at AS givenAt, giver_root AS giverRoot";

/**
 * The time an act at `now` writes on a row it gives, or on a mark: past every mark's so far, live or
 * finished (mark_clock). A mark takes what was given at its own time or before, and one act can withdraw
 * and then give (a grant replaced), or two fall in one millisecond: so what's given after a mark is
 * always later than it, and a mark after that takes it, since neither `now` nor the clock goes back.
 * One read: the clock's row and the live marks, usually none.
 */
function timeAfterMarks(sql: SqlStorage, now: number): number {
  const { last } = sql
    .exec<{ readonly last: number }>(
      "SELECT MAX((SELECT last FROM mark_clock WHERE id = 0), COALESCE((SELECT MAX(at) FROM withdrawals), 0)) AS last",
    )
    .one();
  return Math.max(now, last + 1);
}

/**
 * Take the clock's next time for something that, like a mark, ends what was given at it or before (an
 * organization's no to writers bringing their own agents): what's given after it is later, whatever the
 * millisecond.
 */
function stampClock(sql: SqlStorage, now: number): number {
  const stamp = timeAfterMarks(sql, now);
  sql.exec("UPDATE mark_clock SET last = ? WHERE id = 0", stamp);
  return stamp;
}

function selectAgentAll(
  sql: SqlStorage,
  accountId: number,
): AgentAllRow | undefined {
  return sql
    .exec<AgentAllRow>(
      "SELECT " + ALL_COLUMNS + " FROM agent_all WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** Give an agent "all of" this owner's repositories at `role`; the row as it stands. */
function putAgentAll(
  sql: SqlStorage,
  accountId: number,
  role: Reach.Role,
  creatorPath: string,
  now: number,
  giverRoot: number | null,
): AgentAllRow {
  return sql
    .exec<AgentAllRow>(
      "INSERT INTO agent_all (account_id, role, creator_path, given_at, giver_root) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET role = excluded.role, " +
        "creator_path = excluded.creator_path, given_at = excluded.given_at, giver_root = excluded.giver_root RETURNING " +
        ALL_COLUMNS,
      accountId,
      role,
      creatorPath,
      timeAfterMarks(sql, now),
      giverRoot,
    )
    .one();
}

function deleteAgentAll(
  sql: SqlStorage,
  accountId: number,
): AgentAllRow | undefined {
  return sql
    .exec<AgentAllRow>(
      "DELETE FROM agent_all WHERE account_id = ? RETURNING " + ALL_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

/** Delete up to `limit` of an agent's collaborator rows here; how many went. */
function deleteAccessOf(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): number {
  return sql
    .exec(
      "DELETE FROM access WHERE account_id = ?1 AND repo_id IN " +
        "(SELECT repo_id FROM access WHERE account_id = ?1 ORDER BY repo_id LIMIT ?2) RETURNING repo_id",
      accountId,
      limit,
    )
    .toArray().length;
}

/** Lower an "all of" row to `role` (it was higher). */
function lowerAgentAll(
  sql: SqlStorage,
  accountId: number,
  role: Reach.Role,
): void {
  sql.exec(
    "UPDATE agent_all SET role = ? WHERE account_id = ?",
    role,
    accountId,
  );
}

/**
 * An agent's path on its rows here that don't carry one yet (its makers weren't known), from what
 * its request says: a write only the first time. How many rows took it.
 */
function fillPath(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  creatorPath: string,
): number {
  const a = sql.exec(
    "UPDATE access SET creator_path = ? WHERE repo_id = ? AND account_id = ? AND creator_path IS NULL",
    creatorPath,
    repoId,
    accountId,
  ).rowsWritten;
  const b = sql.exec(
    "UPDATE agent_all SET creator_path = ? WHERE account_id = ? AND creator_path IS NULL",
    creatorPath,
    accountId,
  ).rowsWritten;
  return a + b;
}

/** The paths an agent's collaborator row on a repository and its "all of" row here carry (a point read each). */
function heldPaths(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): (string | null)[] {
  return sql
    .exec<{ readonly path: string | null }>(
      "SELECT creator_path AS path FROM access WHERE repo_id = ? AND account_id = ? " +
        "UNION ALL SELECT creator_path FROM agent_all WHERE account_id = ?",
      repoId,
      accountId,
      accountId,
    )
    .toArray()
    .map((r) => r.path);
}

/** A collaborator row's path and when it was given, by its key. */
function selectAccessPath(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
):
  | { readonly creatorPath: string | null; readonly givenAt: number }
  | undefined {
  return sql
    .exec<{ readonly creatorPath: string | null; readonly givenAt: number }>(
      "SELECT creator_path AS creatorPath, given_at AS givenAt FROM access WHERE repo_id = ? AND account_id = ?",
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** Stamp a collaborator row just written with its path and when it was given (timeAfterMarks, for one given now). */
function stampAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  creatorPath: string | null,
  givenAt: number,
): void {
  sql.exec(
    "UPDATE access SET creator_path = ?, given_at = ? WHERE repo_id = ? AND account_id = ?",
    creatorPath,
    givenAt,
    repoId,
    accountId,
  );
}

const RANKED: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const rankOf = (role: Reach.Role | null): number =>
  role === null ? 0 : RANKED.indexOf(role) + 1;

/**
 * Write the mark "`repoId` (0: every one here) withdrawn below `path`, or capped at `role`": one row,
 * its time past every live mark's. One already there stays, and goes on saying what it does of rows given
 * before it: what was given back since is this one's alone.
 */
function insertWithdrawal(
  sql: SqlStorage,
  repoId: number,
  path: string,
  role: Reach.Role | null,
  at: number,
  cause: AuditCause | null,
  excepts = false,
): void {
  const stamp = timeAfterMarks(sql, at);
  sql.exec("UPDATE mark_clock SET last = ? WHERE id = 0", stamp);
  sql.exec(
    "INSERT INTO withdrawals (repo_id, path, at, role, cause, excepts, cursor_path, cursor_repo) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
    repoId,
    path,
    stamp,
    role,
    cause === null ? null : JSON.stringify(cause),
    excepts ? 1 : 0,
  );
}

/** The marks whose cascade hasn't finished, oldest first, at most `limit`. */
function withdrawals(sql: SqlStorage, limit = -1): WithdrawalRow[] {
  return sql
    .exec<
      Omit<WithdrawalRow, "cause" | "excepts"> & {
        readonly cause: string | null;
        readonly excepts: number;
      }
    >(
      "SELECT repo_id AS repoId, path, at, role, cause, excepts, cursor_path AS cursorPath, " +
        "cursor_repo AS cursorRepo FROM withdrawals ORDER BY at LIMIT ?",
      limit,
    )
    .toArray()
    .map((row) => ({
      ...row,
      cause: row.cause === null ? null : parseCause(JSON.parse(row.cause)),
      excepts: row.excepts === 1,
    }));
}

/** The oldest mark whose cascade hasn't finished, if any. */
const oldestWithdrawal = (sql: SqlStorage): WithdrawalRow | undefined =>
  withdrawals(sql, 1)[0];

/** How many marks are live: what the alarm has left to walk. */
function withdrawalsLive(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT COUNT(*) AS n FROM withdrawals")
    .one().n;
}

function setCursor(
  sql: SqlStorage,
  mark: Pick<WithdrawalRow, "repoId" | "path" | "at">,
  cursorPath: string,
  cursorRepo: number,
): void {
  sql.exec(
    "UPDATE withdrawals SET cursor_path = ?, cursor_repo = ? WHERE repo_id = ? AND path = ? AND at = ?",
    cursorPath,
    cursorRepo,
    mark.repoId,
    mark.path,
    mark.at,
  );
}

/**
 * Stand the per-row audit triggers aside for the act in force (access-set 0004), for a page of a cascade
 * that writes its own entry. Undone by auditAloud in the same transaction.
 */
function auditQuiet(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR IGNORE INTO audit_quiet (act) SELECT json_extract(head, '$.act') FROM audit_act WHERE id = 1",
  );
}

/** The per-row audit triggers back, for every act. */
function auditAloud(sql: SqlStorage): void {
  sql.exec("DELETE FROM audit_quiet");
}

function deleteWithdrawal(
  sql: SqlStorage,
  mark: Pick<WithdrawalRow, "repoId" | "path" | "at">,
): void {
  sql.exec(
    "DELETE FROM withdrawals WHERE repo_id = ? AND path = ? AND at = ?",
    mark.repoId,
    mark.path,
    mark.at,
  );
}

/**
 * The next collaborator rows strictly below `path` after the cursor, in path order, at most `limit`:
 * every one in the range, whichever repository, so the cursor moves past each once.
 */
function accessBelow(
  sql: SqlStorage,
  path: string,
  cursorPath: string | null,
  cursorRepo: number | null,
  limit: number,
): BelowRow[] {
  return sql
    .exec<BelowRow>(
      "SELECT repo_id AS repoId, account_id AS accountId, role, creator_path AS creatorPath, " +
        "given_at AS givenAt FROM access WHERE creator_path IS NOT NULL AND creator_path < ? AND " +
        "(creator_path, repo_id) > (?, ?) ORDER BY creator_path, repo_id LIMIT ?",
      path + RANGE_END,
      cursorPath ?? path,
      cursorRepo ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray();
}

/** A person's own collaborator rows here given by `at`, at most `limit`, in repository order. */
function accessOf(
  sql: SqlStorage,
  accountId: number,
  at: number,
  limit: number,
): BelowRow[] {
  return sql
    .exec<BelowRow>(
      "SELECT repo_id AS repoId, account_id AS accountId, role, creator_path AS creatorPath, " +
        "given_at AS givenAt FROM access WHERE account_id = ? AND given_at <= ? ORDER BY repo_id LIMIT ?",
      accountId,
      at,
      limit,
    )
    .toArray();
}

/** The repositories here a person was given by name, by their order, counted to `limit`: the count, and the first names. */
function givenTo(
  sql: SqlStorage,
  accountId: number,
  limit: number,
  named: number,
): { readonly n: number; readonly names: readonly string[] } {
  const rows = sql
    .exec<{ readonly name: string }>(
      "SELECT r.name FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = ? " +
        "ORDER BY a.repo_id LIMIT ?",
      accountId,
      limit,
    )
    .toArray();
  return { n: rows.length, names: rows.slice(0, named).map((r) => r.name) };
}

/** Whether a mark of `accountId`'s leaving takes what they were given here by `at` (reach-sql.ts stands). */
function leftSince(sql: SqlStorage, accountId: number, at: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM withdrawals WHERE repo_id = 0 AND path = ? AND excepts = 1 AND at >= ? LIMIT 1",
        segment(accountId),
        at,
      )
      .toArray().length > 0
  );
}

/**
 * How many agents reach a repository by their "all of" row, counted to `most`: not one with a row of its own there,
 * which decides alone, nor one kept out of it.
 */
function countReaching(sql: SqlStorage, repoId: number, most: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM agent_all al " +
        "WHERE NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = ?1 AND a.account_id = al.account_id) " +
        "AND NOT EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = ?1 AND s.account_id = al.account_id) LIMIT ?2)",
      repoId,
      most,
    )
    .one().n;
}

/** The person a path names alone, or null for an agent's. */
const personAt = (path: string): number | null =>
  path.length === SEGMENT ? (idsOf(path)[0] ?? null) : null;

/** The next "all of" rows strictly below `path` after `cursorPath`, in path order, at most `limit`. */
function allBelow(
  sql: SqlStorage,
  path: string,
  cursorPath: string | null,
  limit: number,
): AgentAllRow[] {
  return sql
    .exec<AgentAllRow>(
      "SELECT " +
        ALL_COLUMNS +
        " FROM agent_all WHERE creator_path IS NOT NULL AND creator_path > ? AND creator_path < ? " +
        "ORDER BY creator_path LIMIT ?",
      cursorPath ?? path,
      path + RANGE_END,
      limit,
    )
    .toArray();
}

/** Lower a collaborator row to `role` (it was higher). */
function lowerAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  role: Reach.Role,
): void {
  sql.exec(
    "UPDATE access SET role = ? WHERE repo_id = ? AND account_id = ?",
    role,
    repoId,
    accountId,
  );
}

/** A collaborator row's role changed and given anew at `givenAt`; its limits and giver stay. */
function setAccessRole(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  role: Reach.Role,
  givenAt: number,
): void {
  sql.exec(
    "UPDATE access SET role = ?, given_at = ? WHERE repo_id = ? AND account_id = ?",
    role,
    givenAt,
    repoId,
    accountId,
  );
}

/** A collaborator row's limits, and the role it keeps under them; when it was given stays. */
function limitAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  role: Reach.Role,
  limits: Pick<Reach.GrantPut, "refs" | "paths">,
): void {
  sql.exec(
    "UPDATE access SET role = ?, refs = ?, paths = ? WHERE repo_id = ? AND account_id = ?",
    role,
    limits.refs === null ? null : JSON.stringify(limits.refs),
    limits.paths === null ? null : JSON.stringify(limits.paths),
    repoId,
    accountId,
  );
}

export { limitAccess, setAccessRole };
export type { AgentAllRow, BelowRow, WithdrawalRow };
export {
  accessBelow,
  allBelow,
  auditAloud,
  auditQuiet,
  deleteAccessOf,
  deleteAgentAll,
  deleteWithdrawal,
  fillPath,
  insertWithdrawal,
  heldPaths,
  lowerAccess,
  lowerAgentAll,
  oldestWithdrawal,
  putAgentAll,
  rankOf,
  selectAccessPath,
  selectAgentAll,
  setCursor,
  stampAccess,
  stampClock,
  timeAfterMarks,
  withdrawalsLive,
};

/** An agent's owner and chain (creator first) as this Tenant's copy of auth's tree has it, if it does. */
function selectLineage(
  sql: SqlStorage,
  accountId: number,
): { readonly ownerId: number; readonly chain: number[] } | undefined {
  const row = sql
    .exec<{ readonly ownerId: number | null; readonly chain: string | null }>(
      "SELECT owner_id AS ownerId, chain FROM accounts WHERE account_id = ? AND kind = 'Bot' " +
        "AND json_valid(chain) AND json_type(chain) = 'array'",
      accountId,
    )
    .toArray()[0];
  if (row === undefined || row.ownerId === null || row.chain === null)
    return undefined;
  const chain: unknown = JSON.parse(row.chain);
  if (!Array.isArray(chain) || !chain.every((x) => Number.isSafeInteger(x)))
    return undefined;
  return { ownerId: row.ownerId, chain: chain as number[] };
}

export { countReaching, selectLineage };

/**
 * The Tenants an account has a place at, as its home's sources has them: a member's, a collaborator's,
 * or "all of" a Tenant's repositories.
 */
function tenantsOf(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly tenantId: number }>(
      "SELECT source_id AS tenantId FROM sources WHERE account_id = ?",
      accountId,
    )
    .toArray()
    .map((r) => r.tenantId);
}

/** Where an agent's own tree gives it its role (access.giver_root): the tree's first agent; null when it's that agent. */
function treeRoot(path: string): number | null {
  const [, root, next] = idsOf(path);
  return root === undefined || next === undefined ? null : root;
}

/** A path's account ids, owner first. */
const pathIds = (path: string): number[] => idsOf(path);

/** Agents holding rows here whose path isn't known, after `after` by id, at most `limit`. */
function pathless(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT id FROM (SELECT account_id AS id FROM access WHERE account_id > ?1 AND creator_path IS NULL " +
        "UNION SELECT account_id FROM agent_all WHERE account_id > ?1 AND creator_path IS NULL) " +
        "ORDER BY id LIMIT ?2",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Put an agent's path on every row of its here that lacks one. */
function fillPaths(
  sql: SqlStorage,
  accountId: number,
  creatorPath: string,
): void {
  for (const table of ["access", "agent_all"])
    sql.exec(
      "UPDATE " +
        table +
        " SET creator_path = ? WHERE account_id = ? AND creator_path IS NULL",
      creatorPath,
      accountId,
    );
}

/** A path's range: what's below the agent or person it names. */
const BELOW = "creator_path > ? AND creator_path < ?";

/** An agent's own collaborator rows here that are below `path`, or at it too (`own`), in repository order. */
function accessUnder(
  sql: SqlStorage,
  accountId: number,
  path: string,
  own: boolean,
): BelowRow[] {
  return sql
    .exec<BelowRow>(
      "SELECT repo_id AS repoId, account_id AS accountId, role, creator_path AS creatorPath, " +
        "given_at AS givenAt FROM access WHERE account_id = ? AND (" +
        BELOW +
        " OR (? = 1 AND creator_path = ?)) ORDER BY repo_id",
      accountId,
      path,
      path + RANGE_END,
      own ? 1 : 0,
      path,
    )
    .toArray();
}

/** An agent's own "all of" row here, where it's below `path`. */
function allUnder(
  sql: SqlStorage,
  accountId: number,
  path: string,
): AgentAllRow | undefined {
  return sql
    .exec<AgentAllRow>(
      "SELECT " +
        ALL_COLUMNS +
        " FROM agent_all WHERE account_id = ? AND " +
        BELOW,
      accountId,
      path,
      path + RANGE_END,
    )
    .toArray()[0];
}

/** The path of `above`, as a row of `accountId`'s here names it above that one; null where none does. */
function pathTo(
  sql: SqlStorage,
  accountId: number,
  above: number,
): string | null {
  const paths = sql
    .exec<{ readonly path: string }>(
      "SELECT creator_path AS path FROM access WHERE account_id = ? AND creator_path IS NOT NULL " +
        "UNION SELECT creator_path FROM agent_all WHERE account_id = ? AND creator_path IS NOT NULL",
      accountId,
      accountId,
    )
    .toArray();
  for (const { path } of paths) {
    const at = idsOf(path).indexOf(above);
    if (at >= 0) return path.slice(0, (at + 1) * SEGMENT);
  }
  return null;
}

/** Whether any of an agent's rows here carries another path than `path`, or none. */
function hasOtherPath(
  sql: SqlStorage,
  accountId: number,
  path: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM access WHERE account_id = ?1 AND creator_path IS NOT ?2 " +
          "UNION ALL SELECT 1 FROM agent_all WHERE account_id = ?1 AND creator_path IS NOT ?2 LIMIT 1",
        accountId,
        path,
      )
      .toArray().length > 0
  );
}

/** Put an agent's path on every row of its here that carries another, or none. */
function setPaths(sql: SqlStorage, accountId: number, path: string): void {
  for (const table of ["access", "agent_all"])
    sql.exec(
      "UPDATE " +
        table +
        " SET creator_path = ?2 WHERE account_id = ?1 AND creator_path IS NOT ?2",
      accountId,
      path,
    );
}

/** The path everything a person's agents hold is below: the person alone. */
const ownerPath = (personId: number): string => segment(personId);

/**
 * How many agents below `path` hold anything here, a collaborator row or an "all of" row, counting at
 * most `limit`. Each path names one agent, so each step seeks the next path in both indexes: what it
 * reads grows with the agents counted, never with how many repositories each has.
 */
function countHoldersBelow(
  sql: SqlStorage,
  path: string,
  limit: number,
): number {
  const next = (table: string, after: string): string =>
    "SELECT min(creator_path) AS p FROM " +
    table +
    " WHERE creator_path IS NOT NULL AND creator_path > " +
    after +
    " AND creator_path < ?2";
  const step = (after: string): string =>
    "(SELECT min(p) FROM (" +
    next("access", after) +
    " UNION ALL " +
    next("agent_all", after) +
    "))";
  return sql
    .exec<{ readonly n: number }>(
      "WITH RECURSIVE below(p) AS (SELECT " +
        step("?1") +
        " UNION ALL SELECT " +
        step("below.p") +
        " FROM below WHERE below.p IS NOT NULL LIMIT ?3) " +
        "SELECT count(p) AS n FROM below",
      path,
      path + RANGE_END,
      limit,
    )
    .one().n;
}

export {
  accessOf,
  accessUnder,
  allUnder,
  countHoldersBelow,
  fillPaths,
  givenTo,
  hasOtherPath,
  leftSince,
  ownerPath,
  pathIds,
  pathTo,
  pathless,
  personAt,
  setPaths,
  tenantsOf,
  treeRoot,
  withdrawals,
};

/**
 * Whether a mark on every repository leaves the rows below it on `repoId`: the agent it names had a row of its own
 * there, which decided alone, so its "all of" gave it nothing there to lose (githost#906). reach-sql.ts's
 * withdrawnCap reads the same while the cascade runs. One look in access_below.
 */
function sparedByOwn(
  sql: SqlStorage,
  mark: Pick<WithdrawalRow, "path" | "at">,
  repoId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM access WHERE creator_path = ? AND repo_id = ? AND given_at <= ?",
        mark.path,
        repoId,
        mark.at,
      )
      .toArray().length > 0
  );
}

/** An agent below one, and what it holds here that goes with that one's "all of". */
type LosingRow = {
  readonly path: string;
  /** Its own role on every repository; null for none. */
  readonly role: Reach.Role | null;
  /** The repositories it has a row of its own on that goes, at most `most`, and none that's deleted: a JSON array of ids. */
  readonly repoIds: string;
};

/**
 * The next agents below `path` that hold anything here, after `after`, in path order, at most `limit`, each with
 * what goes when "all of" is taken from the agent at `path`: nothing, for one with rows only where that agent has
 * its own (sparedByOwn). Each step seeks the next path in both indexes, as countHoldersBelow does.
 */
function losingBelow(
  sql: SqlStorage,
  path: string,
  after: string | null,
  limit: number,
  most: number,
): LosingRow[] {
  const next = (table: string, from: string): string =>
    "SELECT min(creator_path) AS p FROM " +
    table +
    " WHERE creator_path IS NOT NULL AND creator_path > " +
    from +
    " AND creator_path < ?2";
  const step = (from: string): string =>
    "(SELECT min(p) FROM (" +
    next("access", from) +
    " UNION ALL " +
    next("agent_all", from) +
    "))";
  return sql
    .exec<LosingRow>(
      "WITH RECURSIVE below(p) AS (SELECT " +
        step("?1") +
        " UNION ALL SELECT " +
        step("below.p") +
        " FROM below WHERE below.p IS NOT NULL LIMIT ?3) " +
        "SELECT p AS path, (SELECT role FROM agent_all WHERE creator_path = p) AS role, " +
        "(SELECT json_group_array(repo_id) FROM (SELECT x.repo_id FROM access x CROSS JOIN repos r ON r.repo_id = x.repo_id WHERE x.creator_path = p AND NOT EXISTS " +
        "(SELECT 1 FROM access o WHERE o.creator_path = ?4 AND o.repo_id = x.repo_id) LIMIT ?5)) AS repoIds " +
        "FROM below WHERE p IS NOT NULL",
      after ?? path,
      path + RANGE_END,
      limit,
      path,
      most,
    )
    .toArray();
}

/** The repositories an account has a row of its own on here, by name, at most `limit`, in no order. */
function namesOfOwnRows(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT r.name FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = ? LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.name);
}

export { losingBelow, namesOfOwnRows, sparedByOwn };
