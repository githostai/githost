// The directory aspect's tables: the Tenant's repositories and the accounts it holds. Ingest writes
// them from the Repo and Account streams; nothing else does.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0012 from "../../../migrations/directory/0012-tables.sql";
import migration0013 from "../../../migrations/directory/0013-one-owner.sql";
import migration0014 from "../../../migrations/directory/0014-no-archived-fill.sql";
import migration0015 from "../../../migrations/directory/0015-has-wiki.sql";
import migration0016 from "../../../migrations/directory/0016-has-issues.sql";
import migration0017 from "../../../migrations/directory/0017-is-template.sql";
import migration0018 from "../../../migrations/directory/0018-public-by-pushed.sql";
import migration0019 from "../../../migrations/directory/0019-failing-by-pushed.sql";
import migration0020 from "../../../migrations/directory/0020-retired-by.sql";
import topics0001 from "../../../migrations/directory-topics/0001-topics.sql";
import sinceMigration0001 from "../../../migrations/directory-since/0001-initial.sql";
import * as ChainSince from "@githost/lib/chain-since";
import type { Migration } from "@githost/lib/migrate";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import type * as Directory from "./directory.ts";

const directoryMigrations: readonly Migration[] = [
  { aspect: "directory", version: 12, name: "tables", sql: migration0012 },
  { aspect: "directory", version: 13, name: "one-owner", sql: migration0013 },
  {
    aspect: "directory",
    version: 14,
    name: "no-archived-fill",
    sql: migration0014,
  },
  { aspect: "directory", version: 15, name: "has-wiki", sql: migration0015 },
  {
    aspect: "directory",
    version: 16,
    name: "has-issues",
    sql: migration0016,
  },
  {
    aspect: "directory",
    version: 17,
    name: "is-template",
    sql: migration0017,
  },
  {
    aspect: "directory",
    version: 18,
    name: "public-by-pushed",
    sql: migration0018,
  },
  {
    aspect: "directory",
    version: 19,
    name: "failing-by-pushed",
    sql: migration0019,
  },
  {
    aspect: "directory",
    version: 20,
    name: "retired-by",
    sql: migration0020,
  },
  // Its own aspect, starting at 1, so it waits on no other change to the directory aspect's numbers.
  { aspect: "directory-topics", version: 1, name: "topics", sql: topics0001 },
  {
    aspect: "directory-since",
    version: 1,
    name: "initial",
    sql: sinceMigration0001,
  },
];

/** A repository as stored: the entry without its owner's login, which accounts or the reader resolves. */
type RepoRow = {
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly visibility: Directory.Visibility;
  readonly createdAt: number;
};

/** A repository's facts as repo/facts carries them (pushedAt 0: never pushed). */
type RepoFacts = {
  readonly repoId: number;
  readonly description: string | null;
  /** Its topics as a JSON array; null: unchanged, as archived. */
  readonly topics: string | null;
  readonly defaultBranch: string | null;
  readonly parentId: number | null;
  readonly updatedAt: number;
  readonly pushedAt: number;
  readonly lastPushRef: string | null;
  readonly lastPushId: number | null;
  readonly refs: number;
  readonly openPulls: number;
  /** Whether it's archived; null: unchanged (an event recorded before Repo sent it). */
  readonly archived: boolean | null;
  /** Whether everyone who can read it reads what agents say about it; null: unchanged, as archived. */
  readonly publicStatuses: boolean | null;
  /** Whether its wiki is on; null: unchanged, as archived. */
  readonly hasWiki: boolean | null;
  /** Whether its issues are on; null: unchanged, as archived. */
  readonly hasIssues: boolean | null;
  /** Whether it's a template; null: unchanged, as archived. */
  readonly isTemplate: boolean | null;
};

/** A repository as a list reads it: the row and its facts. */
type RepoFull = RepoRow &
  Omit<
    RepoFacts,
    | "repoId"
    | "topics"
    | "archived"
    | "publicStatuses"
    | "hasWiki"
    | "hasIssues"
    | "isTemplate"
  > & {
    /** A JSON array of names. */
    readonly topics: string;
    readonly archived: number;
    readonly hasWiki: number;
    readonly hasIssues: number;
    readonly isTemplate: number;
  };

type AccountRow = {
  readonly accountId: number;
  readonly login: string;
  readonly kind: Directory.AccountKind;
  readonly name: string;
  readonly ownerId: number | null;
};

const REPO_COLUMNS =
  "r.repo_id AS repoId, r.name AS name, r.owner_id AS ownerId, r.visibility AS visibility, " +
  "r.created_at AS createdAt, r.description AS description, r.default_branch AS defaultBranch, " +
  "r.parent_id AS parentId, r.updated_at AS updatedAt, r.pushed_at AS pushedAt, " +
  "r.last_push_ref AS lastPushRef, r.last_push_id AS lastPushId, r.refs AS refs, r.open_pulls AS openPulls, r.topics AS topics, " +
  "r.archived AS archived, r.has_wiki AS hasWiki, r.has_issues AS hasIssues, r.is_template AS isTemplate";
/** REPO_COLUMNS and what only the read by name shows. */
const NAMED_COLUMNS = REPO_COLUMNS + ", r.checks AS checks";
/** The same columns, unqualified, for RETURNING. */
const REPO_RETURNING =
  "repo_id AS repoId, name, owner_id AS ownerId, visibility, created_at AS createdAt";
const ACCOUNT_COLUMNS =
  "account_id AS accountId, login, kind, name, owner_id AS ownerId";

function putRepo(sql: SqlStorage, r: RepoRow): RepoRow {
  return sql
    .exec<RepoRow>(
      // A new row is as updated as it is created; a restore's or a transfer's keeps its facts,
      // which repo/facts follows with.
      "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET name = excluded.name, owner_id = excluded.owner_id, " +
        "visibility = excluded.visibility, created_at = excluded.created_at RETURNING " +
        REPO_RETURNING,
      r.repoId,
      r.name,
      r.ownerId,
      r.visibility,
      r.createdAt,
      r.createdAt,
    )
    .one();
}

/** A row's topics: the names its JSON holds. */
function topicsOf(stored: string): readonly string[] {
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((t): t is string => typeof t === "string")
    : [];
}

/** Repo's facts for a repository listed here; undefined when it isn't. */
function setFacts(sql: SqlStorage, f: RepoFacts): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "UPDATE repos SET description = ?, topics = COALESCE(?, topics), default_branch = ?, parent_id = ?, updated_at = ?, " +
        "pushed_at = ?, last_push_ref = ?, last_push_id = ?, refs = ?, open_pulls = ?, archived = COALESCE(?, archived), " +
        "public_statuses = COALESCE(?, public_statuses), has_wiki = COALESCE(?, has_wiki), has_issues = COALESCE(?, has_issues), " +
        "is_template = COALESCE(?, is_template) " +
        "WHERE repo_id = ? RETURNING " +
        REPO_RETURNING,
      f.description,
      f.topics,
      f.defaultBranch,
      f.parentId,
      f.updatedAt,
      f.pushedAt,
      f.lastPushRef,
      f.lastPushId,
      f.refs,
      f.openPulls,
      f.archived === null ? null : f.archived ? 1 : 0,
      f.publicStatuses === null ? null : f.publicStatuses ? 1 : 0,
      f.hasWiki === null ? null : f.hasWiki ? 1 : 0,
      f.hasIssues === null ? null : f.hasIssues ? 1 : 0,
      f.isTemplate === null ? null : f.isTemplate ? 1 : 0,
      f.repoId,
    )
    .toArray()[0];
}

/** The accounts that what's about a repository's failing branch is assigned to: a row, by its key. */
function selectAssigned(sql: SqlStorage, repoId: number): readonly number[] {
  const r = sql
    .exec<{ readonly assigned: string | null }>(
      "SELECT json_extract(checks, '$.on.assigned') AS assigned FROM repos WHERE repo_id = ?",
      repoId,
    )
    .toArray()[0];
  // Written by setChecks alone, from what ingest-ops.ts took in.
  return r?.assigned === undefined || r.assigned === null
    ? []
    : (JSON.parse(r.assigned) as readonly number[]);
}

/** Whether a listed repository's default branch passes, as its Repo sent it. */
function setChecks(
  sql: SqlStorage,
  repoId: number,
  checks: DefaultChecks.Val,
): void {
  sql.exec(
    "UPDATE repos SET checks = ? WHERE repo_id = ?",
    JSON.stringify(checks),
    repoId,
  );
}

/**
 * The repositories whose default branch is failing and that were pushed to after `since`, the latest pushed first:
 * repos_failing_by_pushed, whose condition this repeats, so a row each, at most `limit`.
 */
function selectFailing(
  sql: SqlStorage,
  since: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT repo_id AS id FROM repos " +
        "WHERE archived = 0 AND CASE WHEN json_valid(checks) THEN json_extract(checks, '$.state') END = 'failing' " +
        "AND pushed_at > ? " +
        "ORDER BY pushed_at DESC, repo_id DESC LIMIT ?",
      since,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

function renameRepo(
  sql: SqlStorage,
  repoId: number,
  name: string,
): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "UPDATE repos SET name = ? WHERE repo_id = ? RETURNING " + REPO_RETURNING,
      name,
      repoId,
    )
    .toArray()[0];
}

/** Those of `ids` that are public, and whether each shows everyone its statuses: one seek by id for each. */
function selectShown(
  sql: SqlStorage,
  ids: readonly number[],
): readonly {
  readonly id: number;
  readonly name: string;
  readonly shown: boolean;
}[] {
  return sql
    .exec<{ id: number; name: string; shown: number }>(
      "SELECT repo_id AS id, name, public_statuses AS shown FROM repos " +
        "WHERE repo_id IN (SELECT value FROM json_each(?)) AND visibility = 'public'",
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => ({ id: r.id, name: r.name, shown: r.shown === 1 }));
}

function setVisibility(
  sql: SqlStorage,
  repoId: number,
  visibility: Directory.Visibility,
): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "UPDATE repos SET visibility = ? WHERE repo_id = ? RETURNING " +
        REPO_RETURNING,
      visibility,
      repoId,
    )
    .toArray()[0];
}

/**
 * A deleted repository leaves the listing (its restore window): only the repos row, so the lists and
 * counts stop showing it, while its access, team grants and invitations wait for a restore.
 */
function unlistRepo(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM repos WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
}

/**
 * Remove a repository and every fact about it the rule reads, in the caller's transaction. The rows about access are
 * reach's, and go here so that no caller can remove a repository and leave somebody's access to
 * its number standing.
 */
function removeRepo(sql: SqlStorage, repoId: number): RepoRow | undefined {
  sql
    .exec("DELETE FROM team_grants WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec("DELETE FROM access WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec("DELETE FROM shut_out WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec(
      "DELETE FROM invitations INDEXED BY invitations_repo WHERE repo_id = ? RETURNING invite_id",
      repoId,
    )
    .toArray();
  return sql
    .exec<RepoRow>(
      "DELETE FROM repos WHERE repo_id = ? RETURNING " + REPO_RETURNING,
      repoId,
    )
    .toArray()[0];
}

function selectRepo(sql: SqlStorage, repoId: number): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "SELECT " + REPO_COLUMNS + " FROM repos AS r WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
}

/** A repository with its facts (search's writer reads them); undefined when it isn't listed here. */
function selectRepoFull(sql: SqlStorage, repoId: number): RepoFull | undefined {
  return sql
    .exec<RepoFull>(
      "SELECT " + REPO_COLUMNS + " FROM repos AS r WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
}

/** Where a page of a repository list starts: after this row's key and id, in the list's order. */
interface RepoKeyset {
  /** The sort's key: the lowercased name, or a time column. */
  readonly key: string | number;
  readonly repoId: number;
}

/** One page of a repository list, before the reader's reach filters it. */
interface RepoPageQuery {
  readonly sort: Directory.RepoSort;
  readonly direction: Directory.Direction;
  readonly after: RepoKeyset | null;
  /** Only these (a token naming its repositories, ≤ MAX_GRANT_REPOS); null: any. */
  readonly repoIds: readonly number[] | null;
  /** With `repoIds`: the public ones too. */
  readonly orPublic: boolean;
  /** Templates alone, down their own index (repos_templates). */
  readonly templates: boolean;
  readonly rank: ReachSql.RankSql;
  readonly limit: number;
}

/** A row of a list: the repository, its owner's login, its sort key, and the reader's rank. */
type ListedRow = RepoFull & {
  readonly ownerLogin: string;
  readonly nameLc: string;
  readonly rank: number;
};

/** A row of the read by name: whether its default branch passes besides, as JSON (null: not known yet). */
type NamedRow = ListedRow & {
  readonly checks: string | null;
};

const SORT_COLUMNS: Readonly<Record<Directory.RepoSort, string>> = {
  name: "r.name_lc",
  created: "r.created_at",
  updated: "r.updated_at",
  pushed: "r.pushed_at",
};

/**
 * The next `limit` repositories in the list's order, after `after`: a keyset over (key, repo_id),
 * read through repos_by_name, _created, _updated or _pushed, so a page costs its
 * rows at any size. The rank is computed per row and filtered by the caller, which bounds its scan.
 */
function repoPage(sql: SqlStorage, q: RepoPageQuery): ListedRow[] {
  const key = SORT_COLUMNS[q.sort];
  const desc = q.direction === "desc";
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.after !== null) {
    where.push("(" + key + ", r.repo_id) " + (desc ? "<" : ">") + " (?, ?)");
    args.push(q.after.key, q.after.repoId);
  }
  if (q.templates) where.push("r.is_template = 1");
  if (q.repoIds !== null) {
    if (q.repoIds.length === 0 && !q.orPublic) return [];
    const among = "r.repo_id IN (SELECT value FROM json_each(?))";
    where.push(
      q.orPublic ? "(r.visibility = 'public' OR " + among + ")" : among,
    );
    args.push(JSON.stringify(q.repoIds));
  }
  const order = desc ? " DESC" : "";
  return sql
    .exec<ListedRow>(
      "SELECT " +
        REPO_COLUMNS +
        ", COALESCE(o.login, '') AS ownerLogin, r.name_lc AS nameLc, " +
        q.rank.sql +
        " AS rank FROM repos AS r LEFT JOIN accounts AS o ON o.account_id = r.owner_id" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY " +
        key +
        order +
        ", r.repo_id" +
        order +
        " LIMIT ?",
      ...q.rank.args,
      ...args,
      q.limit,
    )
    .toArray();
}

function putAccount(sql: SqlStorage, a: AccountRow): AccountRow {
  return sql
    .exec<AccountRow>(
      "INSERT INTO accounts (account_id, login, kind, name, owner_id) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, kind = excluded.kind, " +
        "name = excluded.name, owner_id = excluded.owner_id RETURNING " +
        ACCOUNT_COLUMNS,
      a.accountId,
      a.login,
      a.kind,
      a.name,
      a.ownerId,
    )
    .one();
}

function renameAccount(
  sql: SqlStorage,
  accountId: number,
  login: string,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "UPDATE accounts SET login = ? WHERE account_id = ? RETURNING " +
        ACCOUNT_COLUMNS,
      login,
      accountId,
    )
    .toArray()[0];
}

/** The agent retired at `at`, by whom `by` names, for good: the first time stands. */
function retireAccount(
  sql: SqlStorage,
  accountId: number,
  at: number,
  by: number | null,
): void {
  sql.exec(
    "UPDATE accounts SET retired_at = ?, retired_by = ? WHERE account_id = ? AND retired_at IS NULL",
    at,
    by,
    accountId,
  );
}

/** The agent isn't retired after all: its account went back to before it was. */
function unretireAccount(sql: SqlStorage, accountId: number): void {
  sql.exec(
    "UPDATE accounts SET retired_at = NULL, retired_by = NULL WHERE account_id = ? AND retired_at IS NOT NULL",
    accountId,
  );
}

/** The agent was revoked at `at` (the first time stands), or, with null, works again. */
function setRevoked(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  sql.exec(
    "UPDATE accounts SET revoked_at = ? WHERE account_id = ? AND (revoked_at IS NULL) = ?",
    at,
    accountId,
    at === null ? 0 : 1,
  );
}

/** Since when each account above an agent has been; undefined for one whose chain never changed. */
function selectSince(
  sql: SqlStorage,
  accountId: number,
): ChainSince.Since | undefined {
  const row = sql
    .exec<{ readonly since: string }>(
      "SELECT since FROM account_chain_since WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : ChainSince.decode(row.since);
}

/**
 * An agent's chain from auth's tree (null: unreadable) as it stands from `at`, as account/chain carries
 * it. Whoever is new above it reads its messages from `at`. `fresh`: nothing was said to it before
 * `at`, so with no chain kept yet this one is who it was made under. Otherwise, with nothing to go by,
 * whoever it names reads from `at`. An unreadable one leaves who was above it, and since when, as they
 * were, for the next to go by (someone who left and came back meanwhile keeps their time here; auth,
 * whose record is whole, judges transcripts).
 */
function setChain(
  sql: SqlStorage,
  accountId: number,
  chain: readonly number[] | null,
  at: number,
  fresh: boolean,
): void {
  const was = selectChain(sql, accountId);
  const since = selectSince(sql, accountId);
  const first = fresh && was === null && since === undefined && chain !== null;
  const same = was !== null && JSON.stringify(was) === JSON.stringify(chain);
  if (!first && !same)
    sql.exec(
      "INSERT INTO account_chain_since (account_id, since) VALUES (?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET since = excluded.since",
      accountId,
      ChainSince.encode(
        ChainSince.movedTo(
          since,
          was ?? [],
          chain ?? (since === undefined ? (was ?? []) : [...since.keys()]),
          at,
        ),
      ),
    );
  sql
    .exec(
      "UPDATE accounts SET chain = ? WHERE account_id = ? RETURNING account_id",
      chain === null ? null : JSON.stringify(chain),
      accountId,
    )
    .toArray();
}

/** Those among `ids` (≤ 100; the caller bounds them) this Tenant heard retired. */
function selectRetired(sql: SqlStorage, ids: readonly number[]): Set<number> {
  if (ids.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ readonly accountId: number }>(
        "SELECT account_id AS accountId FROM accounts WHERE retired_at IS NOT NULL AND account_id IN (" +
          ids.map(() => "?").join(", ") +
          ")",
        ...ids,
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** When the account retired, as heard here; null while it hasn't, or for an account not held here. */
function selectRetiredAt(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ readonly at: number | null }>(
        "SELECT retired_at AS at FROM accounts WHERE account_id = ?",
        accountId,
      )
      .toArray()[0]?.at ?? null
  );
}

/** Whether the account is revoked, as heard here. */
const isRevoked = (sql: SqlStorage, accountId: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM accounts WHERE account_id = ? AND revoked_at IS NOT NULL",
      accountId,
    )
    .toArray().length > 0;

/** Who retired the account; null where nobody did, or that isn't known here. */
function selectRetiredBy(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ readonly by: number | null }>(
        'SELECT retired_by AS "by" FROM accounts WHERE account_id = ?',
        accountId,
      )
      .toArray()[0]?.by ?? null
  );
}

/** An agent's chain as its home keeps it; null when none is kept. */
function selectChain(
  sql: SqlStorage,
  accountId: number,
): readonly number[] | null {
  const stored = sql
    .exec<{ readonly chain: string | null }>(
      "SELECT chain FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray()[0]?.chain;
  if (stored === undefined || stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((id): id is number => typeof id === "number")
    : null;
}

function setAccountName(
  sql: SqlStorage,
  accountId: number,
  name: string,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "UPDATE accounts SET name = ? WHERE account_id = ? RETURNING " +
        ACCOUNT_COLUMNS,
      name,
      accountId,
    )
    .toArray()[0];
}

function removeAccount(
  sql: SqlStorage,
  accountId: number,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "DELETE FROM accounts WHERE account_id = ? RETURNING " + ACCOUNT_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

function selectAccount(
  sql: SqlStorage,
  accountId: number,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "SELECT " + ACCOUNT_COLUMNS + " FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** The accounts among `ids` this Tenant holds (≤ 100 ids; the caller bounds them). */
function selectAccounts(sql: SqlStorage, ids: readonly number[]): AccountRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<AccountRow>(
      "SELECT " +
        ACCOUNT_COLUMNS +
        " FROM accounts WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY account_id",
      ...ids,
    )
    .toArray();
}

/** An owner's repository counts here (triggers keep them); zeros when it has none. */
function selectRepoCounts(
  sql: SqlStorage,
  ownerId: number,
): { readonly total: number; readonly public: number } {
  return (
    sql
      .exec<{ readonly total: number; readonly public: number }>(
        "SELECT total, public FROM repo_counts WHERE owner_id = ?",
        ownerId,
      )
      .toArray()[0] ?? { total: 0, public: 0 }
  );
}

/** The agents `ownerId` owns that this Tenant holds, by id, at most `limit`. */
function selectAgentsOf(
  sql: SqlStorage,
  ownerId: number,
  limit: number,
): AccountRow[] {
  return sql
    .exec<AccountRow>(
      "SELECT " +
        ACCOUNT_COLUMNS +
        " FROM accounts WHERE kind = 'Bot' AND owner_id = ? ORDER BY account_id LIMIT ?",
      ownerId,
      limit,
    )
    .toArray();
}

/**
 * An owner's agents at work (not retired or revoked), whoever spoke last first and then those that haven't, past
 * one: accounts_working's range, read backwards, named because
 * SQLite would take accounts_owner's, which holds the others too.
 */
const AGENTS_OF =
  "SELECT account_id AS id, said_seq AS said FROM accounts INDEXED BY accounts_working " +
  "WHERE kind = 'Bot' AND retired_at IS NULL AND revoked_at IS NULL " +
  "AND owner_id = ? AND (said_seq, account_id) < (?, ?) " +
  "ORDER BY said_seq DESC, account_id DESC LIMIT ?";
/**
 * The agents one account made (the first link of an agent's chain) that are at work, in the same
 * order: accounts_creator's range. `+owner_id` keeps SQLite off the indexes on the owner, whose ranges
 * are every agent the owner has.
 */
const AGENTS_MADE_BY =
  "SELECT account_id AS id, said_seq AS said FROM accounts WHERE chain IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL " +
  "AND json_extract(chain, '$[0]') = ? AND kind = 'Bot' AND +owner_id = ? " +
  "AND (said_seq, account_id) < (?, ?) ORDER BY said_seq DESC, account_id DESC LIMIT ?";

/** How many of those there are, counting at most `limit`: the same range. */
const COUNT_MADE_BY =
  "SELECT COUNT(*) AS n FROM (SELECT 1 FROM accounts WHERE chain IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL " +
  "AND json_extract(chain, '$[0]') = ? AND kind = 'Bot' AND +owner_id = ? LIMIT ?)";

function countAgentsMadeBy(
  sql: SqlStorage,
  ownerId: number,
  creatorId: number,
  limit: number,
): number {
  return sql
    .exec<{ readonly n: number }>(COUNT_MADE_BY, creatorId, ownerId, limit)
    .one().n;
}

/** An agent's place in those lists: the newest thing it said (status.seq, 0 for nothing), and its id. */
type AgentPlace = { readonly said: number; readonly id: number };

/** The agents `ownerId` has here, or those `creatorId` made, past `after`: none retired or revoked. */
function selectAgentIds(
  sql: SqlStorage,
  ownerId: number,
  creatorId: number | null,
  after: AgentPlace | null,
  limit: number,
): AgentPlace[] {
  return sql
    .exec<AgentPlace>(
      creatorId === null ? AGENTS_OF : AGENTS_MADE_BY,
      ...(creatorId === null ? [] : [creatorId]),
      ownerId,
      after?.said ?? Number.MAX_SAFE_INTEGER,
      after?.id ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray();
}

/** An agent said something, its newest: `seq` in status. */
function setSaid(sql: SqlStorage, accountId: number, seq: number): void {
  sql.exec(
    "UPDATE accounts SET said_seq = ? WHERE account_id = ?",
    seq,
    accountId,
  );
}

export type {
  AgentPlace,
  RepoRow,
  RepoFacts,
  RepoFull,
  AccountRow,
  ListedRow,
  NamedRow,
  RepoKeyset,
  ReadableQuery,
  RepoPageQuery,
};
/** Which of a reader's repositories a list takes entries from. */
interface ReadableQuery {
  readonly rank: ReachSql.RankSql;
  /** Where any they read by a role are to be found; null: anywhere. */
  readonly among: ReachSql.Among | null;
  /** Public ones too, which anyone reads. */
  readonly orPublic: boolean;
  /** Of the public ones, these alone, by id. */
  readonly of?: readonly number[] | undefined;
  /** Those alone, or those that aren't; null, both. */
  readonly archived: boolean | null;
  /** Public ones alone, or those that aren't; null, both. */
  readonly isPublic: boolean | null;
  /** Those with a wiki, of this owner (a login, in lower case) when it's named. */
  readonly wikiOf?: { readonly owner: string | undefined } | undefined;
  readonly limit: number;
}

/**
 * The repositories a reader's list may take entries from, the most recently pushed first: at most `limit`.
 * What it reads grows with those the reader is given, never with those the owner has: `among` are looked up
 * by id and ranked from the newest until there are enough, and the public ones, or all of them for a
 * reader given all, are walked from the newest.
 */
function selectReadable(
  sql: SqlStorage,
  q: ReadableQuery,
): { readonly repoId: number; readonly isPublic: boolean }[] {
  type Row = {
    readonly repoId: number;
    readonly isPublic: 0 | 1;
    readonly pushedAt: number;
  };
  const kept: string[] = [];
  const keptArgs: string[] = [];
  if (q.archived !== null)
    kept.push("r.archived = " + (q.archived ? "1" : "0"));
  if (q.isPublic !== null)
    kept.push("r.visibility " + (q.isPublic ? "=" : "<>") + " 'public'");
  if (q.wikiOf !== undefined) {
    kept.push("r.has_wiki = 1");
    if (q.wikiOf.owner !== undefined) {
      kept.push(
        "EXISTS (SELECT 1 FROM accounts o WHERE o.account_id = r.owner_id AND lower(o.login) = ?)",
      );
      keptArgs.push(q.wikiOf.owner);
    }
  }
  const page = (
    from: string,
    where: readonly string[],
    args: readonly (number | string)[],
    limit: number,
  ): Row[] =>
    sql
      .exec<Row>(
        "SELECT r.repo_id AS repoId, r.visibility = 'public' AS isPublic, r.pushed_at AS pushedAt FROM " +
          from +
          " WHERE " +
          [...where, ...kept].join(" AND ") +
          " ORDER BY r.pushed_at DESC, r.repo_id DESC LIMIT ?",
        ...args,
        ...keptArgs,
        limit,
      )
      .toArray();
  const ranked = "(" + q.rank.sql + ") > 0";
  const lookedUp = (among: ReachSql.Among): Row[] => {
    // Finding one costs a few rows and ranking it several times that, so only as many as are wanted are ranked.
    const found = page(
      "repos r",
      ["r.repo_id IN (" + among.sql + ")"],
      among.args,
      -1,
    );
    const given: Row[] = [];
    for (let i = 0; i < found.length && given.length < q.limit; i += q.limit) {
      const some = found.slice(i, i + q.limit);
      const reads = new Set(
        sql
          .exec<{ readonly repoId: number }>(
            "SELECT r.repo_id AS repoId FROM repos r WHERE r.repo_id IN (SELECT value FROM json_each(?)) AND " +
              ranked,
            JSON.stringify(some.map((r) => r.repoId)),
            ...q.rank.args,
          )
          .toArray()
          .map((r) => r.repoId),
      );
      given.push(...some.filter((r) => reads.has(r.repoId)));
    }
    return given;
  };
  const given =
    q.among === null
      ? page("repos r", [ranked], q.rank.args, q.limit)
      : lookedUp(q.among);
  const open =
    q.orPublic && q.isPublic !== false
      ? page(
          q.of === undefined
            ? "repos r INDEXED BY repos_public_by_pushed"
            : "repos r",
          [
            ...(q.of === undefined
              ? []
              : ["r.repo_id IN (SELECT value FROM json_each(?))"]),
            "r.visibility = 'public'",
          ],
          q.of === undefined ? [] : [JSON.stringify(q.of)],
          q.limit,
        )
      : [];
  // Each is the newest of its own, so the newest of both are here.
  const newest = new Map([...given, ...open].map((r) => [r.repoId, r]));
  return [...newest.values()]
    .toSorted((a, b) =>
      a.pushedAt === b.pushedAt ? b.repoId - a.repoId : b.pushedAt - a.pushedAt,
    )
    .slice(0, q.limit)
    .map((r) => ({ repoId: r.repoId, isPublic: r.isPublic === 1 }));
}

export {
  selectReadable,
  AGENTS_MADE_BY,
  AGENTS_OF,
  COUNT_MADE_BY,
  countAgentsMadeBy,
  retireAccount,
  unretireAccount,
  setRevoked,
  selectFailing,
  selectShown,
  selectRepoFull,
  setChain,
  selectChain,
  selectSince,
  selectRetiredAt,
  selectRetiredBy,
  isRevoked,
  selectRetired,
  selectAssigned,
  setChecks,
  setFacts,
  directoryMigrations as migrations,
  NAMED_COLUMNS,
  REPO_COLUMNS,
  putRepo,
  renameRepo,
  setVisibility,
  removeRepo,
  unlistRepo,
  selectRepo,
  repoPage,
  putAccount,
  renameAccount,
  setAccountName,
  removeAccount,
  selectAccount,
  selectAccounts,
  selectAgentIds,
  setSaid,
  selectAgentsOf,
  selectRepoCounts,
  topicsOf,
};
