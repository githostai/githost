// The directory's reads: every name and id the fronts and the
// Domains resolve, each one D1 query (or one batch when composed). No function here writes:
// the writes are accounts-d1 (auth) and repos-d1 (repo), and a test keeps the fronts to this
// module. Lookups are case-insensitive by login and name; ids are permanent.

import { batch, found, primary, query, type Query, type Reads } from "./d1.ts";
import { projectTitlesQuery } from "./project-reads.ts";

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

// What a front needs to call the reads, so it imports this module only (d1 is the writers').
export {
  FOUND_RETRIES,
  REQUEST_RETRIES,
  batch,
  found,
  primary,
  primaryReads,
  reads,
  requestReads,
  type D1Like,
  type Query,
  type Reads,
} from "./d1.ts";

/** The most ids or names one lookup takes (a list larger than this is refused, never cut). */
export const MAX_LOOKUP = 100;

/**
 * First id of owned agents' blocks: ids at or above it name an agent through its owner's DO. People,
 * organizations and agents all stay under 2^31, because GitHub's GraphQL `databaseId` is an `Int`
 * (32-bit signed), and `gh` asks it of every assignee, author and reviewer: an agent's id past it
 * fails the whole query.
 */
export const AGENT_IDS = 2 ** 30;
/** Ids in one block. */
export const BLOCK_SIZE = 1024;
/** The largest agent id given out: GraphQL's largest `Int`. */
export const MAX_AGENT_ID = 2 ** 31 - 1;
/**
 * Where blocks started before agents' ids were kept under 2^31. Agents made then keep their ids, and
 * their blocks (block numbers are never reused) still map back to their owners from here.
 */
export const LEGACY_AGENT_IDS = 2 ** 40;
/** Block numbers there is room for under MAX_AGENT_ID. */
export const MAX_ID_BLOCKS = (MAX_AGENT_ID + 1 - AGENT_IDS) / BLOCK_SIZE;

export type AccountType = "User" | "Organization";

/** A person or an organization, as the directory names it. */
export interface DirectoryAccount {
  readonly id: number;
  readonly login: string;
  readonly type: AccountType;
  readonly createdAt: number;
  readonly creatorId: number | undefined;
  readonly revoked: boolean;
  readonly retiredAt: number | undefined;
  /** Bumped by each rename. */
  readonly loginV: number;
  /** When an owner deleted this organization and until when it can be restored; undefined while it stands. */
  readonly deletion:
    | { readonly at: number; readonly restorableUntil: number }
    | undefined;
}

interface AccountRow {
  id: number;
  login: string;
  type: AccountType;
  created_at: number;
  creator_id: number | null;
  revoked: number;
  retired_at: number | null;
  login_v: number;
  deleted_at: number | null;
  restorable_until: number | null;
}

const ACCOUNT_COLUMNS =
  "a.id, a.login, a.type, a.created_at, a.creator_id, a.revoked, a.retired_at, a.login_v, a.deleted_at, a.restorable_until";

const account = (r: AccountRow): DirectoryAccount => ({
  id: r.id,
  login: r.login,
  type: r.type,
  createdAt: r.created_at,
  creatorId: r.creator_id ?? undefined,
  revoked: r.revoked === 1,
  retiredAt: r.retired_at ?? undefined,
  loginV: r.login_v,
  deletion:
    r.deleted_at === null || r.restorable_until === null
      ? undefined
      : { at: r.deleted_at, restorableUntil: r.restorable_until },
});

/** A lookup asked for more than MAX_LOOKUP at once. */
export class TooMany extends Error {
  override name = "TooMany";
  readonly asked: number;
  constructor(asked: number) {
    super(
      "at most " +
        String(MAX_LOOKUP) +
        " at once (asked " +
        String(asked) +
        ")",
    );
    this.asked = asked;
  }
}

function capped<T>(xs: readonly T[]): readonly T[] {
  if (xs.length > MAX_LOOKUP) throw new TooMany(xs.length);
  return xs;
}

/** Accounts by id: one query. Ids not found (or owned agents') are left out. */
export function accountsByIdsQuery(
  ids: readonly number[],
): Query<AccountRow[]> {
  return accountsIn(capped(ids));
}

/** accountsByIdsQuery for a list its caller bounds (namedByIds: MAX_NAMED). */
function accountsIn(ids: readonly number[]): Query<AccountRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      " FROM accounts a WHERE a.id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(ids)],
  };
}

export async function accountsByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryAccount>> {
  if (ids.length === 0) return new Map();
  const asked = [...new Set(ids)];
  // Owned agents' ids are never accounts: only a person's or an organization's missing is a miss.
  const people = asked.filter((id) => !isAgentId(id)).length;
  const [rows] = await found(
    r,
    [accountsByIdsQuery(asked)],
    ([got]) => got.length < people,
  );
  return new Map(rows.map((x) => [x.id, account(x)]));
}

/**
 * Accounts by login, any case: one query. An old login that redirects resolves to the account
 * that now goes by another, so a lookup never fails over a rename. A deleted organization's login
 * resolves to nothing (deletedOrgByLogin finds it, for its owners); by id it still names it.
 */
export function accountsByLoginsQuery(
  logins: readonly string[],
): Query<(AccountRow & { asked: string })[]> {
  return {
    sql:
      "WITH asked (lc) AS (SELECT DISTINCT lower(value) FROM json_each(?)) " +
      "SELECT asked.lc AS asked, " +
      ACCOUNT_COLUMNS +
      " FROM asked JOIN accounts a ON a.login_lc = asked.lc WHERE a.deleted_at IS NULL " +
      "UNION ALL SELECT asked.lc AS asked, " +
      ACCOUNT_COLUMNS +
      " FROM asked JOIN owner_redirects o ON o.login_lc = asked.lc " +
      "JOIN accounts a ON a.id = o.account_id " +
      "WHERE a.deleted_at IS NULL " +
      "AND NOT EXISTS (SELECT 1 FROM accounts x WHERE x.login_lc = asked.lc)",
    params: [JSON.stringify(capped(logins))],
  };
}

/** By lower-cased login asked; a renamed account's entry names it by its current login. */
export async function accountsByLogins(
  r: Reads,
  logins: readonly string[],
): Promise<Map<string, DirectoryAccount>> {
  if (logins.length === 0) return new Map();
  const asked = new Set(logins.map((l) => l.toLowerCase()));
  const [rows] = await found(
    r,
    [accountsByLoginsQuery(logins)],
    ([got]) => got.length < asked.size,
  );
  return new Map(rows.map((x) => [x.asked, account(x)]));
}

export async function accountByLogin(
  r: Reads,
  login: string,
): Promise<DirectoryAccount | undefined> {
  return (await accountsByLogins(r, [login])).get(login.toLowerCase());
}

/**
 * accountByLogin read on the primary, for a decision taken on the account as it stands (whether it
 * may make an agent): a replica may not have its retirement or revocation yet. One subrequest.
 */
export async function accountByLoginNow(
  r: Reads,
  login: string,
): Promise<DirectoryAccount | undefined> {
  const [[row]] = await primary(r, [accountsByLoginsQuery([login])]);
  return row === undefined ? undefined : account(row);
}

/** An organization an owner deleted, still restorable (migrations/directory/0024). */
export interface DeletedOrg {
  readonly id: number;
  readonly login: string;
  readonly deletedAt: number;
  /** The owner who deleted it. */
  readonly deletedBy: number;
  readonly restorableUntil: number;
}

/** Who made an organization, and how many of theirs exist now. */
export interface OrgMaker {
  readonly id: number;
  readonly login: string;
  /** Those they made that are neither deleted nor gone. */
  readonly made: number;
}

/**
 * Who made organization `id`, with how many organizations of theirs exist, for a restore to ask
 * whether there's room (githost/githost#769). Undefined where nobody made it, or they're gone. The
 * primary, one subrequest.
 */
export async function orgMaker(
  r: Reads,
  id: number,
): Promise<OrgMaker | undefined> {
  const [[row]] = await primary(r, [
    statement<OrgMaker[]>({
      sql:
        "SELECT c.id, c.login, (SELECT count(*) FROM accounts x WHERE x.creator_id = c.id " +
        "AND x.type = 'Organization' AND x.retired_at IS NULL AND x.deleted_at IS NULL) AS made " +
        "FROM accounts a JOIN accounts c ON c.id = a.creator_id " +
        "WHERE a.id = ? AND c.type = 'User' AND c.retired_at IS NULL",
      params: [id],
    }),
  ]);
  return row;
}

/**
 * A deleted organization by its login, any case, read on the primary: what its page shows its owners,
 * and what Restore acts on. Undefined for any other login, a live organization's included. One
 * subrequest.
 */
export async function deletedOrgByLogin(
  r: Reads,
  login: string,
): Promise<DeletedOrg | undefined> {
  const [[row]] = await primary(r, [
    statement<
      {
        id: number;
        login: string;
        deleted_at: number;
        deleted_by: number;
        restorable_until: number;
      }[]
    >({
      sql:
        "SELECT id, login, deleted_at, deleted_by, restorable_until FROM accounts " +
        "WHERE login_lc = ? AND type = 'Organization' AND deleted_at IS NOT NULL",
      params: [login.toLowerCase()],
    }),
  ]);
  return row === undefined
    ? undefined
    : {
        id: row.id,
        login: row.login,
        deletedAt: row.deleted_at,
        deletedBy: row.deleted_by,
        restorableUntil: row.restorable_until,
      };
}

/** A live repository as the directory names it. */
export interface DirectoryRepo {
  readonly id: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly ownerType: AccountType;
  readonly name: string;
  readonly createdAt: number;
  /** The owner's login generation, for caches keyed by name. */
  readonly ownerLoginV: number;
  /** True when the name asked for is an old one that redirects here. */
  readonly redirected: boolean;
}

interface RepoRow {
  id: number;
  owner_id: number;
  owner: string;
  owner_type: AccountType;
  name: string;
  created_at: number;
  login_v: number;
  redirected: number;
}

const repo = (x: RepoRow): DirectoryRepo => ({
  id: x.id,
  ownerId: x.owner_id,
  owner: x.owner,
  ownerType: x.owner_type,
  name: x.name,
  createdAt: x.created_at,
  ownerLoginV: x.login_v,
  redirected: x.redirected === 1,
});

const REPO_COLUMNS =
  "r.id, r.owner_id, a.login AS owner, a.type AS owner_type, r.name, r.created_at, a.login_v";

/**
 * `owner/name`, any case, to a ready repository: the owner by login or an old login, then the
 * name or an old name. One statement, every step indexed. Pending and deleting rows aren't found, nor
 * a deleted one, which is hidden from everyone but its owner, nor any of a deleted organization's:
 * only what a site administrator reads asks for those too (`deleted`).
 */
export function repoByNameQuery(
  owner: string,
  name: string,
  deleted = false,
): Query<RepoRow[]> {
  const there = deleted
    ? "IN ('ready', 'deleted')"
    : "= 'ready' AND a.deleted_at IS NULL";
  const o = owner.toLowerCase();
  const n = name.toLowerCase();
  return {
    sql:
      "WITH own (id) AS (SELECT id FROM accounts WHERE login_lc = ? " +
      "UNION ALL SELECT account_id FROM owner_redirects WHERE login_lc = ? " +
      "AND NOT EXISTS (SELECT 1 FROM accounts WHERE login_lc = ?) LIMIT 1) " +
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM own JOIN repos r ON r.owner_id = own.id AND r.name_lc = ? " +
      "JOIN accounts a ON a.id = r.owner_id WHERE r.state " +
      there +
      " UNION ALL SELECT " +
      REPO_COLUMNS +
      ", 1 AS redirected FROM own JOIN repo_redirects d ON d.owner_id = own.id AND d.name_lc = ? " +
      "JOIN repos r ON r.id = d.repo_id JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.state " +
      there +
      " AND NOT EXISTS (SELECT 1 FROM repos x WHERE x.owner_id = own.id " +
      "AND x.name_lc = ? AND x.state " +
      (deleted ? there : "= 'ready'") +
      ") LIMIT 1",
    params: [o, o, o, n, n, n],
  };
}

/**
 * Whether `owner/name` (as repoByName finds it) is a repository's wiki, which GitHub's REST doesn't
 * answer as a repository. Asked only for a name ending `.wiki`: an ordinary repository may still have
 * one it took before wikis. One subrequest.
 */
export async function isWikiNamed(
  r: Reads,
  owner: string,
  name: string,
): Promise<boolean> {
  const named = repoByNameQuery(owner, name);
  const [rows] = await found(
    r,
    [
      statement<{ wiki_of: number | null }[]>({
        sql: `SELECT w.wiki_of FROM repos w WHERE w.id = (SELECT id FROM (${named.sql}))`,
        params: named.params,
      }),
    ],
    ([got]) => got.length === 0,
  );
  return (rows[0]?.wiki_of ?? null) !== null;
}

export async function repoByName(
  r: Reads,
  owner: string,
  name: string,
): Promise<DirectoryRepo | undefined> {
  const [[row]] = await found(
    r,
    [repoByNameQuery(owner, name)],
    ([got]) => got.length === 0,
  );
  return row === undefined ? undefined : repo(row);
}

/**
 * `owner/name` for a site administrator alone, to export it, check it or read what it stores: a ready repository, or
 * one deleted and still restorable, by itself or with its organization, and which. One batch, one subrequest.
 */
export async function restorableRepoByName(
  r: Reads,
  owner: string,
  name: string,
): Promise<
  { readonly repo: DirectoryRepo; readonly deleted: boolean } | undefined
> {
  const [[either], [ready]] = await batch(r, [
    repoByNameQuery(owner, name, true),
    repoByNameQuery(owner, name),
  ] as const);
  return either === undefined
    ? undefined
    : { repo: repo(either), deleted: ready?.id !== either.id };
}

/**
 * Up to MAX_LOOKUP `owner/name`s, each as repoByName finds it (an old name too), in order: one
 * batch, one subrequest. Undefined where none is found.
 */
export async function reposByNames(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
): Promise<(DirectoryRepo | undefined)[]> {
  if (names.length > MAX_LOOKUP) throw new TooMany(names.length);
  const rows = await found(
    r,
    names.map((n) => repoByNameQuery(n.owner, n.name)),
    (got) => got.some((x) => x.length === 0),
  );
  return rows.map((got) => {
    const [row] = got;
    return row === undefined ? undefined : repo(row);
  });
}

/**
 * reposByNames and reposByIds together, in one batch (one subrequest): ≤ MAX_LOOKUP names and ids
 * in all. A name undefined where none is found; an id absent where none is ready.
 */
export async function reposByNamesAndIds(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  ids: readonly number[],
): Promise<{
  byName: (DirectoryRepo | undefined)[];
  byId: Map<number, DirectoryRepo>;
}> {
  if (names.length + ids.length > MAX_LOOKUP)
    throw new TooMany(names.length + ids.length);
  const unique = [...new Set(ids)];
  const rows = await found(
    r,
    [
      ...names.map((n) => repoByNameQuery(n.owner, n.name)),
      ...(unique.length === 0 ? [] : [reposByIdsQuery(unique)]),
    ],
    (got) =>
      got.slice(0, names.length).some((x) => x.length === 0) ||
      (got[names.length]?.length ?? 0) < unique.length,
  );
  return {
    byName: rows.slice(0, names.length).map((got) => {
      const [row] = got;
      return row === undefined ? undefined : repo(row);
    }),
    byId: new Map((rows[names.length] ?? []).map((x) => [x.id, repo(x)])),
  };
}

/**
 * reposByNamesAndIds, with the accounts and owned agents `logins` name (their ids, by lower-cased
 * login; retired agents too when asked): still one batch, so a GraphQL request's searches cost nothing
 * more to open.
 */
export async function reposNamesIdsAndLogins(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  ids: readonly number[],
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Promise<{
  byName: (DirectoryRepo | undefined)[];
  byId: Map<number, DirectoryRepo>;
  logins: Map<string, number>;
}> {
  if (logins.length === 0)
    return { ...(await reposByNamesAndIds(r, names, ids)), logins: new Map() };
  if (names.length + ids.length > MAX_LOOKUP)
    throw new TooMany(names.length + ids.length);
  const unique = [...new Set(ids)];
  const asked = new Set(logins.map((l) => l.toLowerCase()));
  // A login is a person's, an organization's or an agent's: missing is when neither list has it.
  const [people, agents, byIds, ...byNames] = await found(
    r,
    [
      accountsByLoginsQuery(logins),
      agentsByLoginsQuery(logins, which),
      reposByIdsQuery(unique),
      ...names.map((n) => repoByNameQuery(n.owner, n.name)),
    ] as const,
    ([p, a, i, ...n]) =>
      p.length + a.length < asked.size ||
      i.length < unique.length ||
      n.some((x) => x.length === 0),
  );
  return {
    byName: byNames.map(([row]) => (row === undefined ? undefined : repo(row))),
    byId: new Map(byIds.map((x) => [x.id, repo(x)])),
    logins: new Map([
      ...agents.map((x): [string, number] => [x.asked, x.id]),
      ...people.map((x): [string, number] => [x.asked, x.id]),
    ]),
  };
}

/**
 * Which of `names` a repository of `ownerId` holds, lowercased, whatever its state: a deleted one holds its name too. Read
 * on the primary, as a claim would find them. One subrequest.
 */
export async function heldNames(
  r: Reads,
  ownerId: number,
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  const [rows] = await primary(r, [
    statement<{ name_lc: string }[]>({
      sql: "SELECT name_lc FROM repos WHERE owner_id = ? AND name_lc IN (SELECT value FROM json_each(?))",
      params: [ownerId, JSON.stringify(names.map((n) => n.toLowerCase()))],
    }),
  ] as const);
  return new Set(rows.map((x) => x.name_lc));
}

/** Ready repositories by id, with their owners' names, none of a deleted organization's: one query. */
export function reposByIdsQuery(ids: readonly number[]): Query<RepoRow[]> {
  return reposByIdsIn(ids, "= 'ready' AND a.deleted_at IS NULL");
}

/**
 * reposByIdsQuery, and those deleted and still restorable: for a site administrator's export, and for whoever may restore the repository they go with. A function of its own, so no ordinary list asks for them by a slip.
 */
export function restorableReposByIdsQuery(
  ids: readonly number[],
): Query<RepoRow[]> {
  return reposByIdsIn(ids, "IN ('ready', 'deleted')");
}

function reposByIdsIn(ids: readonly number[], state: string): Query<RepoRow[]> {
  return {
    sql:
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.id IN (SELECT value FROM json_each(?)) AND r.state " +
      state,
    params: [JSON.stringify(capped(ids))],
  };
}

export async function reposByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryRepo>> {
  if (ids.length === 0) return new Map();
  const asked = [...new Set(ids)];
  const [rows] = await found(
    r,
    [reposByIdsQuery(asked)],
    ([got]) => got.length < asked.length,
  );
  return new Map(rows.map((x) => [x.id, repo(x)]));
}

/** reposByIds, and those deleted and still restorable, in one query: for whoever may restore what they go with. */
export async function restorableReposByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryRepo>> {
  if (ids.length === 0) return new Map();
  const [rows] = await batch(r, [restorableReposByIdsQuery(ids)]);
  return new Map(rows.map((x) => [x.id, repo(x)]));
}

/** The owners whose old names for each of `repoIds` still redirect to it: one query, by its index. */
export function movedFromQuery(
  repoIds: readonly number[],
): Query<{ repoId: number; ownerId: number }[]> {
  return {
    sql:
      "SELECT DISTINCT repo_id AS repoId, owner_id AS ownerId FROM repo_redirects " +
      "WHERE repo_id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(repoIds))],
  };
}

/** One page of an owner's ready repositories by name, after `after` (exclusive); one more than `limit` says there's a next. */
export function ownerReposQuery(
  ownerId: number,
  after: string,
  limit: number,
): Query<RepoRow[]> {
  return {
    sql:
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.owner_id = ? AND r.state = 'ready' AND a.deleted_at IS NULL AND r.name_lc > ? " +
      "ORDER BY r.name_lc LIMIT ?",
    params: [ownerId, after.toLowerCase(), Math.min(limit, MAX_LOOKUP) + 1],
  };
}

/** A page of items and the key the next page starts after, if there is one. */
export interface KeyedPage<T> {
  readonly items: readonly T[];
  readonly next: string | undefined;
}

export async function ownerRepos(
  r: Reads,
  ownerId: number,
  after: string,
  limit: number,
): Promise<KeyedPage<DirectoryRepo>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, ownerReposQuery(ownerId, after, n));
  const items = rows.slice(0, n).map(repo);
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.name.toLowerCase()
        : undefined,
  };
}

/** A repository in its restore window, for its owner's deleted list. */
export interface DeletedRepo {
  readonly id: number;
  readonly ownerId: number;
  readonly name: string;
  readonly createdAt: number;
  /** When it was deleted: restorable until this plus the window (RESTORE_WINDOW_MS). */
  readonly deletedAt: number;
  /** Who deleted it: an account id, or null (no one, as a retirement, or before this was kept). */
  readonly deletedBy: number | null;
  /** That account's login, joined in the same query; null with no deleter. */
  readonly deletedByLogin: string | null;
}

interface DeletedRepoRow {
  id: number;
  owner_id: number;
  name: string;
  created_at: number;
  at: number;
  deleted_by: number | null;
  deleted_by_login: string | null;
}

/** Where a deleted list's page starts: before this deletion (its time, then its id). */
export interface DeletedCursor {
  readonly at: number;
  readonly id: number;
}

/**
 * One page of an owner's deleted repositories, newest deletion first, before `before` (a keyset on
 * repos_deleted); one more than `limit` says there's a next. A wiki isn't listed: it's deleted and
 * brought back with its repository. These are names hidden everywhere
 * else: the front that calls it shows them only to the owner or an organization's admin.
 */
export function deletedReposQuery(
  ownerId: number,
  before: DeletedCursor | undefined,
  limit: number,
  skip = 0,
): Query<DeletedRepoRow[]> {
  const at = before?.at ?? Number.MAX_SAFE_INTEGER;
  const id = before?.id ?? Number.MAX_SAFE_INTEGER;
  return {
    sql:
      // Whoever deleted it may be an agent, which accounts never holds: its login is its owner's and its name.
      "SELECT r.id, r.owner_id, r.name, r.created_at, r.at, r.deleted_by, " +
      "coalesce(a.login, go.login || '/' || g.name) AS deleted_by_login " +
      "FROM repos r LEFT JOIN accounts a ON a.id = r.deleted_by " +
      "LEFT JOIN agents g ON g.id = r.deleted_by LEFT JOIN accounts go ON go.id = g.owner_id " +
      "WHERE r.owner_id = ? AND r.state = 'deleted' AND r.wiki_of IS NULL AND (r.at < ? OR (r.at = ? AND r.id < ?)) " +
      "ORDER BY r.at DESC, r.id DESC LIMIT ? OFFSET ?",
    params: [ownerId, at, at, id, Math.min(limit, MAX_LOOKUP) + 1, skip],
  };
}

/** A page of deleted repositories, and where the next starts (none when done). */
export interface DeletedPage {
  readonly items: readonly DeletedRepo[];
  readonly next: DeletedCursor | undefined;
}

/** An owner's deleted repositories, newest first: one page, and where the next starts. */
export async function deletedRepos(
  r: Reads,
  ownerId: number,
  before: DeletedCursor | undefined,
  limit: number,
  skip = 0,
): Promise<DeletedPage> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, deletedReposQuery(ownerId, before, n, skip));
  const items = rows.slice(0, n).map((x) => ({
    id: x.id,
    ownerId: x.owner_id,
    name: x.name,
    createdAt: x.created_at,
    deletedAt: x.at,
    deletedBy: x.deleted_by,
    deletedByLogin: x.deleted_by_login,
  }));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? { at: last.deletedAt, id: last.id }
        : undefined,
  };
}

/**
 * The site administrators whose login is after `after` (exclusive; "" from the start) and at most
 * `through` (inclusive; null: to the end), by login, at most `limit` (≤ MAX_LOOKUP): what a Users
 * page adds within the range of logins its Tenant answered, in the same batch as its names.
 */
export function siteAdminsBetweenQuery(
  after: string,
  through: string | null,
  limit: number,
): Query<AccountRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      " FROM accounts a WHERE a.site_admin = 1 AND a.login_lc > ?" +
      (through === null ? "" : " AND a.login_lc <= ?") +
      " ORDER BY a.login_lc LIMIT ?",
    params:
      through === null
        ? [after.toLowerCase(), Math.min(limit, MAX_LOOKUP)]
        : [
            after.toLowerCase(),
            through.toLowerCase(),
            Math.min(limit, MAX_LOOKUP),
          ],
  };
}

export async function siteAdminsBetween(
  r: Reads,
  after: string,
  through: string | null,
  limit: number,
): Promise<readonly DirectoryAccount[]> {
  return (await query(r, siteAdminsBetweenQuery(after, through, limit))).map(
    account,
  );
}

/** An account on the administrators' list: with how many ready repositories it owns. */
export interface CountedAccount extends DirectoryAccount {
  readonly reposCount: number;
}

type CountedRow = AccountRow & { repos_count: number };

/**
 * Top-level accounts by login, after `after` (exclusive), optionally one type: the administrators'
 * list, each with its repository count (repo_counts, kept by triggers: one indexed row each).
 */
export function accountsPageQuery(
  after: string,
  limit: number,
  type?: AccountType,
): Query<CountedRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      ", COALESCE(c.n, 0) AS repos_count FROM accounts a LEFT JOIN repo_counts c ON c.owner_id = a.id " +
      "WHERE a.login_lc > ?" +
      (type === undefined ? "" : " AND a.type = ?") +
      " ORDER BY a.login_lc LIMIT ?",
    params:
      type === undefined
        ? [after.toLowerCase(), Math.min(limit, MAX_LOOKUP) + 1]
        : [after.toLowerCase(), type, Math.min(limit, MAX_LOOKUP) + 1],
  };
}

export async function accountsPage(
  r: Reads,
  after: string,
  limit: number,
  type?: AccountType,
): Promise<KeyedPage<CountedAccount>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, accountsPageQuery(after, n, type));
  const items = rows
    .slice(0, n)
    .map((row) => ({ ...account(row), reposCount: row.repos_count }));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.login.toLowerCase()
        : undefined,
  };
}

/**
 * Every owned agent by `owner/name` (its owner's login, then its name, in any case), after `after`
 * (exclusive: a key `next` gave, `<owner login lowered>/<name lowered>`, or "" for the first): the
 * administrators' list of agents. One query: the owners in login order, each one's agents by its
 * (owner_id, name_lc) index. Retired agents are left out, as Settings › Agents leaves them: their
 * rows stay only so history still names them.
 */
export function agentsPageQuery(
  after: string,
  limit: number,
): Query<AgentRow[]> {
  const key = after.toLowerCase();
  const slash = key.indexOf("/");
  const owner = slash === -1 ? key : key.slice(0, slash);
  const name = slash === -1 ? "" : key.slice(slash + 1);
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.stopped, g.created_at, g.placeholder, r.repos " +
      "FROM accounts a JOIN agents g ON g.owner_id = a.id LEFT JOIN agent_reach r ON r.id = g.id AND r.owner_id = g.owner_id " +
      // A range on login_lc (its index walks the owners in order), then past the key's name.
      "WHERE a.login_lc >= ? AND (a.login_lc > ? OR g.name_lc > ?) AND g.retired_at IS NULL " +
      "ORDER BY a.login_lc, g.name_lc LIMIT ?",
    params: [owner, owner, name, Math.min(limit, MAX_LOOKUP) + 1],
  };
}

export async function agentsPage(
  r: Reads,
  after: string,
  limit: number,
): Promise<KeyedPage<DirectoryAgent>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, agentsPageQuery(after, n));
  const items = rows.slice(0, n).map(agent);
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.login.toLowerCase()
        : undefined,
  };
}

/** The most logins one suggestion read answers. */
export const MAX_SUGGESTED = 10;
/** The rows a suggestion read looks at, whoever they are: organizations and retired agents are passed over. */
const SUGGEST_WINDOW = 100;

/** Someone a login box suggests. */
export interface Suggested {
  readonly id: number;
  /** A person's login, or an agent's `owner/name`. */
  readonly login: string;
  readonly type: "User" | "Bot";
  /** An agent's owner, where it was found among one owner's: whose list says who may be told of it. */
  readonly ownerId?: number | undefined;
}

/** Past every login or name that starts with `prefix`: "~" sorts after every character one may hold. */
const pastPrefix = (prefix: string): string => prefix + "~";

/** People whose login starts with `prefix`, in any case, by login: a range on login_lc's index. */
export function peopleStartingQuery(prefix: string): Query<Suggested[]> {
  const from = prefix.toLowerCase();
  return {
    sql:
      "SELECT id, login, type FROM (" +
      "SELECT id, login, login_lc, type, retired_at, revoked, deleted_at FROM accounts " +
      "WHERE login_lc >= ? AND login_lc < ? ORDER BY login_lc LIMIT ?) " +
      "WHERE type = 'User' AND retired_at IS NULL AND revoked = 0 AND deleted_at IS NULL " +
      "ORDER BY login_lc LIMIT ?",
    params: [from, pastPrefix(from), SUGGEST_WINDOW, MAX_SUGGESTED],
  };
}

/**
 * `owner`'s agents whose name starts with `prefix`, by name: a range on (owner_id, name_lc)'s index. Part of a name is
 * answered only to whoever may read the owner's list, which the caller asks (apps/web/src/lib/people-box/suggest-people.ts).
 */
export function agentsStartingQuery(
  owner: string,
  prefix: string,
): Query<Suggested[]> {
  const from = prefix.toLowerCase();
  return {
    sql:
      "SELECT id, owner || '/' || name AS login, 'Bot' AS type, ownerId FROM (" +
      "SELECT g.id, a.id AS ownerId, a.login AS owner, g.name, g.name_lc, g.retired_at, g.revoked, g.placeholder " +
      "FROM accounts a JOIN agents g ON g.owner_id = a.id " +
      "WHERE a.login_lc = ? AND a.deleted_at IS NULL AND g.name_lc >= ? AND g.name_lc < ? " +
      "ORDER BY g.name_lc LIMIT ?) " +
      "WHERE retired_at IS NULL AND revoked = 0 AND placeholder = 0 ORDER BY name_lc LIMIT ?",
    params: [
      owner.toLowerCase(),
      from,
      pastPrefix(from),
      SUGGEST_WINDOW,
      MAX_SUGGESTED,
    ],
  };
}

/**
 * An owner's live agents with `part` anywhere in their name, those that start so first: at most MAX_SUGGESTED. One query.
 * Who may be told of them is the caller's to ask, as for agentsStartingQuery.
 */
export async function agentsWithin(
  r: Reads,
  owner: string,
  part: string,
): Promise<Suggested[]> {
  return query<Suggested>(r, {
    sql:
      "SELECT g.id, a.login || '/' || g.name AS login, 'Bot' AS type, a.id AS ownerId " +
      "FROM accounts a JOIN agents g ON g.owner_id = a.id " +
      "WHERE a.login_lc = ?1 AND a.deleted_at IS NULL AND g.retired_at IS NULL AND g.revoked = 0 " +
      "AND g.placeholder = 0 AND instr(g.name_lc, ?2) > 0 " +
      "ORDER BY substr(g.name_lc, 1, length(?2)) <> ?2, g.name_lc LIMIT ?3",
    params: [owner.toLowerCase(), part.toLowerCase(), MAX_SUGGESTED],
  });
}

/** An agent found by its name: live, retired or revoked. */
export interface AgentNamed {
  readonly id: number;
  /** `owner/name`. */
  readonly login: string;
  readonly ownerId: number;
  readonly owner: string;
  readonly ownerType: AccountType;
  readonly retired: boolean;
  readonly revoked: boolean;
}

/** One of those that part of a name finds, and how many of its owner's that part finds, itself included. */
export interface AgentWithin extends AgentNamed {
  readonly ofOwner: number;
}

interface NamedRow {
  id: number;
  name: string;
  owner_id: number;
  owner: string;
  owner_type: AccountType;
  retired_at: number | null;
  revoked: number;
}
interface WithinRow extends NamedRow {
  of_owner: number;
}

/** What finds agents by name (`agentsNamed`). */
export interface NameAsked {
  /** Whose agents any part of a name finds, by account id (≤ MAX_LOOKUP). */
  readonly owners: readonly number[];
  readonly part: string;
  /** The whole of a login, `owner/name`, whoever's it is; undefined where none was typed. */
  readonly whole: string | undefined;
  /** At most this many of each owner's. */
  readonly each: number;
}

/**
 * Agents with `part` anywhere in their name, over `owners` together: the name itself first, then those that start so;
 * live before retired; then the shortest, so bench-2 comes before bench-10. Beside them, the one whose whole login was
 * typed. Who may be told of them is the caller's to ask, as for agentsWithin. One batch.
 */
export async function agentsNamed(
  r: Reads,
  { owners, part, whole, each }: NameAsked,
): Promise<{
  readonly within: readonly AgentWithin[];
  readonly exact: AgentNamed | undefined;
}> {
  const rank =
    "(CASE WHEN g.name_lc = ?2 THEN 0 WHEN substr(g.name_lc, 1, length(?2)) = ?2 THEN 1 ELSE 2 END)";
  const within: Query<WithinRow[]> = {
    sql:
      "SELECT id, name, owner_id, owner, owner_type, retired_at, revoked, of_owner FROM (" +
      "SELECT g.id, g.name, g.name_lc, g.owner_id, a.login AS owner, a.type AS owner_type, g.retired_at, g.revoked, " +
      "count(*) OVER (PARTITION BY g.owner_id) AS of_owner, " +
      rank +
      " AS near, row_number() OVER (PARTITION BY g.owner_id ORDER BY " +
      rank +
      ", g.retired_at IS NOT NULL, length(g.name_lc), g.name_lc) AS n " +
      "FROM json_each(?1) o JOIN accounts a ON a.id = o.value JOIN agents g ON g.owner_id = a.id " +
      "WHERE a.deleted_at IS NULL AND g.placeholder = 0 AND instr(g.name_lc, ?2) > 0) " +
      "WHERE n <= ?3 ORDER BY near, retired_at IS NOT NULL, length(name_lc), name_lc, owner",
    params: [JSON.stringify(capped(owners)), part.toLowerCase(), each],
  };
  const [found, exact] = await batch(r, [
    within,
    agentsByLoginsQuery(whole === undefined ? [] : [whole], "retired-too"),
  ]);
  const named = (x: NamedRow): AgentNamed => ({
    id: x.id,
    login: x.owner + "/" + x.name,
    ownerId: x.owner_id,
    owner: x.owner,
    ownerType: x.owner_type,
    retired: x.retired_at !== null,
    revoked: x.revoked !== 0,
  });
  // Of two by one name, the one at work: a retired agent's name can be taken again.
  const one =
    exact.find((x) => x.retired_at === null && x.placeholder === 0) ??
    exact.find((x) => x.placeholder === 0);
  return {
    within: found.map((x) => ({ ...named(x), ofOwner: x.of_owner })),
    exact: one === undefined ? undefined : named(one),
  };
}

/**
 * Whom a login box suggests for what's typed: `owner/` and part of a name asks for that owner's
 * agents, anything else for people. `first` (≤ MAX_LOOKUP ids, whom the caller read as already here)
 * come first, by login, those still live whose login starts so; then everybody else. One batch.
 */
export async function suggested(
  r: Reads,
  typed: string,
  first: readonly number[],
): Promise<{ readonly first: Suggested[]; readonly others: Suggested[] }> {
  const slash = typed.indexOf("/");
  const [here, all] = await batch(r, [
    assignableQuery(capped(first), typed, MAX_SUGGESTED),
    slash === -1
      ? peopleStartingQuery(typed)
      : agentsStartingQuery(typed.slice(0, slash), typed.slice(slash + 1)),
  ]);
  const ahead = here.flatMap((x): Suggested[] =>
    x.type === "Organization"
      ? []
      : [{ id: x.id, login: x.login, type: x.type }],
  );
  const taken = new Set(ahead.map((x) => x.id));
  return {
    first: ahead,
    others: all
      .filter((x) => !taken.has(x.id))
      .slice(0, MAX_SUGGESTED - ahead.length),
  };
}

/** One repository's tenant, by id (none when it has no row): for a front's batch. */
/** Whether `ownerId` has an agent named `name`, retired or not (agents and teams share `@owner/x`). */
export function agentNamedQuery(
  ownerId: number,
  name: string,
): Query<{ id: number }[]> {
  return {
    sql: "SELECT id FROM agents WHERE owner_id = ? AND name_lc = ? LIMIT 1",
    params: [ownerId, name.toLowerCase()],
  };
}

export async function agentNamed(
  r: Reads,
  ownerId: number,
  name: string,
): Promise<boolean> {
  // What a name may be taken for is decided from it: read where every agent just made is.
  const [rows] = await primary(r, [agentNamedQuery(ownerId, name)]);
  return rows.length > 0;
}

/** Where a message's recipient stands in the directory (messageEnds). */
export interface MessageEnds {
  /** The recipient's root: a person's is its own id, an agent's its owner's. */
  readonly root: number;
}

/**
 * Whether a message reaches the account, and its root: anyone may message any person or agent
 * (#105). Undefined for an organization, a revoked agent, or no such account. A retired agent has its
 * root still: its Inbox passes a message on. One query.
 */
export async function messageEnds(
  r: Reads,
  id: number,
): Promise<MessageEnds | undefined> {
  const rows = await query<{ root: number }>(r, {
    sql: isAgentId(id)
      ? "SELECT a.owner_id AS root FROM agents a WHERE a.id = ? AND (a.revoked = 0 OR a.retired_at IS NOT NULL)"
      : "SELECT a.id AS root FROM accounts a WHERE a.id = ? AND a.type = 'User'",
    params: [id],
  });
  const [row] = rows;
  return row === undefined ? undefined : { root: row.root };
}

/** Whether repository `id` is public, of the facts database (`facts`): search's copy, so it can be a little behind. One subrequest. */
export async function publicRepo(facts: Reads, id: number): Promise<boolean> {
  const [row] = await query<{ public: number }>(facts, {
    sql: "SELECT public FROM repo_facts WHERE id = ?",
    params: [id],
  });
  return row?.public === 1;
}

/** A name's repository, as whether a caller may know of it is asked. */
export interface NamedRepo {
  readonly id: number;
  /** Whose standing answers for it: its own id, or for a wiki its repository's, which has the facts and the roles. */
  readonly shownAs: number;
  readonly ownerId: number;
  readonly createdAt: number;
}

/** `owner/name` (as repoByName finds it), with what answers for it. One subrequest. */
export async function namedRepo(
  r: Reads,
  owner: string,
  name: string,
): Promise<NamedRepo | undefined> {
  const named = repoByNameQuery(owner, name);
  const [[row]] = await found(
    r,
    [
      statement<
        { id: number; shown: number; owner: number; created: number }[]
      >({
        sql:
          "SELECT w.id, coalesce(w.wiki_of, w.id) AS shown, w.owner_id AS owner, w.created_at AS created FROM repos w " +
          `WHERE w.id = (SELECT id FROM (${named.sql}))`,
        params: named.params,
      }),
    ],
    ([got]) => got.length === 0,
  );
  return row === undefined
    ? undefined
    : {
        id: row.id,
        shownAs: row.shown,
        ownerId: row.owner,
        createdAt: row.created,
      };
}

/** How long after it's made a repository may be missing from the facts, which are written seconds later. */
const FACTS_BEHIND_MS = 5 * 60_000;

/**
 * Whether somebody signed out may not know of `repo`: the facts don't say it's public (a private one has no
 * row). A name nothing has asks them too, so it takes the same steps. Undefined for one made a moment ago that
 * the facts don't have: it's left to say itself. One subrequest; throws where they don't answer.
 */
export async function hiddenToStrangers(
  facts: Reads,
  repo: NamedRepo | undefined,
): Promise<boolean | undefined> {
  if (await publicRepo(facts, repo?.shownAs ?? 0)) return false;
  return repo === undefined || Date.now() - repo.createdAt > FACTS_BEHIND_MS
    ? true
    : undefined;
}

export function repoTenantQuery(repoId: number): Query<{ tenant: number }[]> {
  return {
    sql: "SELECT tenant FROM repo_tenants WHERE id = ?",
    params: [repoId],
  };
}

/**
 * The repositories `tenant` pays for after `after`, by id, in whatever state: its own and its agents', deleted
 * or never finished. No wiki, which goes with its repository. One subrequest.
 */
export async function reposPaidByAfter(
  r: Reads,
  tenant: number,
  after: number,
  limit: number,
): Promise<readonly number[]> {
  const q: Query<{ id: number }[]> = {
    sql:
      "SELECT t.id FROM repo_tenants t JOIN repos r ON r.id = t.id " +
      "WHERE t.tenant = ? AND t.id > ? AND r.wiki_of IS NULL ORDER BY t.id LIMIT ?",
    params: [tenant, after, Math.min(limit, MAX_LOOKUP)],
  };
  return (await query(r, q)).map((x) => x.id);
}

/** The tenant of each account and repository asked: one batch. */
export async function tenantsOf(
  r: Reads,
  accounts: readonly number[],
  repos: readonly number[],
): Promise<{ accounts: Map<number, number>; repos: Map<number, number> }> {
  const ofAccounts: Query<{ id: number; tenant: number }[]> = {
    sql: "SELECT id, tenant FROM account_tenants WHERE id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(accounts))],
  };
  const ofRepos: Query<{ id: number; tenant: number }[]> = {
    sql: "SELECT id, tenant FROM repo_tenants WHERE id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(repos))],
  };
  const [a, p] = await batch(r, [ofAccounts, ofRepos]);
  return {
    accounts: new Map(a.map((x) => [x.id, x.tenant])),
    repos: new Map(p.map((x) => [x.id, x.tenant])),
  };
}

/** Whether an id names an owned agent (its owner's DO knows it), not a directory account. */
export const isAgentId = (id: number): boolean => id >= AGENT_IDS;

/** The block an owned agent's id falls in, from either range it was given out in. */
export const blockOf = (id: number): number =>
  Math.floor(
    (id - (id >= LEGACY_AGENT_IDS ? LEGACY_AGENT_IDS : AGENT_IDS)) / BLOCK_SIZE,
  );

/** The owners of owned agents' ids, by id: one query. Ids below AGENT_IDS are left out. */
export async function ownersOfAgents(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, number>> {
  const agents = [...new Set(ids)].filter(isAgentId);
  if (agents.length === 0) return new Map();
  const blocks = [...new Set(agents.map(blockOf))];
  const [rows] = await found(
    r,
    [
      statement<{ b: number; owner_id: number }[]>({
        sql: "SELECT b, owner_id FROM id_blocks WHERE b IN (SELECT value FROM json_each(?))",
        params: [JSON.stringify(capped(blocks))],
      }),
    ],
    ([got]) => got.length < blocks.length,
  );
  const owner = new Map(rows.map((x) => [x.b, x.owner_id]));
  const out = new Map<number, number>();
  for (const id of agents) {
    const o = owner.get(blockOf(id));
    if (o !== undefined) out.set(id, o);
  }
  return out;
}

/**
 * An owned agent, as the display index names it: derived,
 * never authority; the owner's Account object decides. `login` is `owner/name`.
 */
export interface DirectoryAgent {
  readonly id: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly ownerType: AccountType;
  readonly name: string;
  readonly login: string;
  readonly retiredAt: number | undefined;
  /** Its credentials are revoked (a display copy of its owner's list: live again on restore). */
  readonly revoked: boolean;
  /** Someone stopped it (a display copy of its Account's): it reads nothing until it's started again. */
  readonly stopped: boolean;
  /** When it was made; undefined for an agent copied here before the directory kept it. */
  readonly createdAt: number | undefined;
  /**
   * A placeholder for an identity from before githost (an import's author): retired from the start,
   * never an agent that acted here. Bylines read it as "imported".
   */
  readonly placeholder: boolean;
}

interface AgentRow {
  id: number;
  owner_id: number;
  owner: string;
  owner_type: AccountType;
  name: string;
  retired_at: number | null;
  revoked: number;
  stopped: number;
  created_at: number | null;
  placeholder: number;
  /** When its owner, an organization, was deleted; null while it stands (agentsIn alone reads it). */
  owner_deleted_at?: number | null;
  /** How many repositories it reaches, as its home last counted (null until counted). */
  repos?: number | null;
}

const agent = (x: AgentRow): DirectoryAgent => ({
  id: x.id,
  ownerId: x.owner_id,
  owner: x.owner,
  ownerType: x.owner_type,
  name: x.name,
  login: x.owner + "/" + x.name,
  retiredAt: x.retired_at ?? undefined,
  revoked: x.revoked === 1,
  stopped: x.stopped === 1,
  createdAt: x.created_at ?? undefined,
  placeholder: x.placeholder === 1,
});

/**
 * An owner's placeholder agents among `names` (any case; ≤ MAX_LOOKUP): its imported identities, by
 * name lowercased, for an import that credits an old author to its placeholder and never to a real
 * agent of that name. One query.
 */
export function placeholdersByNamesQuery(
  ownerId: number,
  names: readonly string[],
): Query<{ id: number; name_lc: string }[]> {
  return {
    sql:
      "SELECT id, name_lc FROM agents WHERE owner_id = ? AND placeholder = 1 " +
      "AND name_lc IN (SELECT value FROM json_each(?))",
    params: [
      ownerId,
      JSON.stringify(capped(names.map((n) => n.toLowerCase()))),
    ],
  };
}

export async function placeholdersByNames(
  r: Reads,
  ownerId: number,
  names: readonly string[],
): Promise<Map<string, number>> {
  if (names.length === 0) return new Map();
  const rows = await query(r, placeholdersByNamesQuery(ownerId, names));
  return new Map(rows.map((x) => [x.name_lc, x.id]));
}

/** Owned agents by id, with their owners' logins: one query. Ids not indexed are left out. */
export function agentsByIdsQuery(ids: readonly number[]): Query<AgentRow[]> {
  return agentsIn(capped(ids));
}

/**
 * Owned agents by id, read on the primary, for a decision taken on an agent as it stands (who owns
 * it, whether it's retired): a replica may not have a retirement just made. One subrequest.
 */
export async function agentsByIdsNow(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryAgent>> {
  const asked = [...new Set(ids)].filter(isAgentId);
  if (asked.length === 0) return new Map();
  const [rows] = await primary(r, [agentsByIdsQuery(asked)]);
  return new Map(rows.map((x) => [x.id, agent(x)]));
}

/** agentsByIdsQuery for a list its caller bounds (namedByIds: MAX_NAMED). */
function agentsIn(ids: readonly number[]): Query<AgentRow[]> {
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.stopped, g.created_at, g.placeholder, a.deleted_at AS owner_deleted_at " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(ids)],
  };
}

/**
 * Who a CI job's token (its GITHUB_TOKEN) writes as, wherever a row names its author by id. No
 * account has this id, so it holds no role, joins nothing and is told nothing: it's only a name to
 * show. Repo alone writes it, for a caller that is a job (repo's acting.ts).
 */
export const JOB_ID = -1;
/** Its name, as GitHub's: workflows and actions look for it. */
export const JOB_LOGIN = "github-actions[bot]";
/**
 * Who githost's own check runs are by (the `overlaps` check, docs/contributing/pull-requests.md), as an App's are on
 * GitHub. Like JOB_ID it's no account's: it holds no role and is told nothing, and since only its
 * creator may update a check run, no person or agent can rewrite what githost reported.
 */
export const GITHOST_ID = -2;
export const GITHOST_LOGIN = "githost[bot]";
/**
 * Who a repository's mods write as: its own mods bot, which is no account either. The row's
 * repository says which repository's it is.
 */
export const MODS_ID = -3;
/** Its name. auth reserves `githost-mods`, so no account can pass for it. */
export const MODS_LOGIN = "githost-mods[bot]";

/** What an id that isn't an owned agent's names: an account, or a built-in bot (BUILTIN_BOTS). */
export interface NamedAccount extends Omit<DirectoryAccount, "type"> {
  readonly type: AccountType | "Bot";
}

const jobAccount: NamedAccount = {
  id: JOB_ID,
  login: JOB_LOGIN,
  type: "Bot",
  createdAt: 0,
  creatorId: undefined,
  revoked: false,
  retiredAt: undefined,
  loginV: 0,
  deletion: undefined,
};

const githostAccount: NamedAccount = {
  ...jobAccount,
  id: GITHOST_ID,
  login: GITHOST_LOGIN,
};

const modsAccount: NamedAccount = {
  ...jobAccount,
  id: MODS_ID,
  login: MODS_LOGIN,
};

const BUILTIN_BOTS: readonly NamedAccount[] = [
  jobAccount,
  githostAccount,
  modsAccount,
];

/** Whether `id` is one of the built-in bots (JOB_ID, GITHOST_ID, MODS_ID): a name only, with no row. */
export const isBuiltinBot = (id: number): boolean =>
  BUILTIN_BOTS.some((b) => b.id === id);

/** The built-in bot `id` is, or undefined: for a page that names ids itself. */
export const builtinBot = (id: number): NamedAccount | undefined =>
  BUILTIN_BOTS.find((b) => b.id === id);
/** The built-in bot with this login, as an account's is found whatever its case, or undefined. */
export const builtinBotNamed = (login: string): NamedAccount | undefined =>
  BUILTIN_BOTS.find((b) => b.login === login.toLowerCase());
/** Whether `login` is a built-in bot's: it has no page to link to, and is no one's agent. */
export const isBuiltinLogin = (login: string): boolean =>
  BUILTIN_BOTS.some((b) => b.login === login);

/** Who a page's ids name: directory accounts and owned agents. */
export interface Named {
  readonly accounts: Map<number, NamedAccount>;
  readonly agents: Map<number, DirectoryAgent>;
}

/** The most distinct ids namedByIds names in one batch (past it, TooMany: refused, never cut). */
export const MAX_NAMED = 2000;

/**
 * Accounts and owned agents by id, split by isAgentId: one batch (one subrequest; none for none),
 * at most MAX_NAMED ids in all. What a front calls to name the people on a page: a page of 100
 * issues names its authors, assignees and closers, past MAX_LOOKUP.
 */
export async function namedByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Named> {
  const unique = [...new Set(ids)];
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const people = unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id));
  const owned = unique.filter(isAgentId);
  const job = jobIn(unique);
  if (people.length === 0 && owned.length === 0)
    return { accounts: new Map(job), agents: new Map() };
  const [a, g] = await batch(r, [accountsIn(people), agentsIn(owned)] as const);
  return {
    accounts: new Map([
      ...job,
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
  };
}

/** The built-in bots `ids` names (a CI job's token, githost's own checks, a repository's mods): they have no row to read. */
const jobIn = (ids: readonly number[]): [number, NamedAccount][] =>
  BUILTIN_BOTS.filter((b) => ids.includes(b.id)).map((b) => [b.id, b]);

/**
 * namedByIds, and ready repositories by id (at most MAX_LOOKUP) with their owners' names, in the same
 * one batch: what a webhook's body names, a pull request from a fork included.
 */
export async function namedByIdsWithRepos(
  r: Reads,
  ids: readonly number[],
  repoIds: readonly number[],
): Promise<Named & { readonly repos: Map<number, DirectoryRepo> }> {
  const unique = [...new Set(ids)];
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const [a, g, found] = await batch(r, [
    accountsIn(unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id))),
    agentsIn(unique.filter(isAgentId)),
    reposByIdsQuery([...new Set(repoIds)]),
  ] as const);
  return {
    accounts: new Map([
      ...jobIn(unique),
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
    repos: new Map(found.map((x) => [x.id, repo(x)])),
  };
}

/**
 * namedByIds, and the titles of Projects by id (at most MAX_PROJECTS_PAGE), in the same one batch:
 * what an audit log's page names. One subrequest; none for none.
 */
export async function namedByIdsWithProjects(
  r: Reads,
  ids: readonly number[],
  projectIds: readonly number[],
): Promise<Named & { readonly projects: Map<number, string> }> {
  const unique = [...new Set(ids)];
  const projects = [...new Set(projectIds)];
  if (projects.length === 0)
    return { ...(await namedByIds(r, unique)), projects: new Map() };
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const [a, g, p] = await batch(r, [
    accountsIn(unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id))),
    agentsIn(unique.filter(isAgentId)),
    projectTitlesQuery(projects),
  ] as const);
  return {
    accounts: new Map([
      ...jobIn(unique),
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
    projects: new Map(p.map((x) => [x.id, x.title])),
  };
}

/**
 * namedByIds, and which of `logins` (owned agents' `owner/name`, at most MAX_LOOKUP) the directory has,
 * retired ones too, lowercased as asked, in the same one batch: a page that names agents by id and
 * shows words that mention others. None for none.
 */
export async function namedByIdsAndMentions(
  r: Reads,
  ids: readonly number[],
  logins: readonly string[],
): Promise<Named & { readonly mentioned: ReadonlySet<string> }> {
  const unique = [...new Set(ids)];
  if (logins.length === 0)
    return { ...(await namedByIds(r, unique)), mentioned: new Set() };
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const [a, g, found] = await batch(r, [
    accountsIn(unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id))),
    agentsIn(unique.filter(isAgentId)),
    agentsByLoginsQuery([...new Set(logins)], "retired-too"),
  ] as const);
  return {
    accounts: new Map([
      ...jobIn(unique),
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
    mentioned: new Set(found.map((x) => x.asked)),
  };
}

/** What peopleQueries' rows say: whose each id is, and whose each login asked is, lowercased as asked. */
export interface NamedPeople extends Named {
  readonly logins: ReadonlyMap<string, number>;
}

/**
 * namedByIds' queries for `ids` (at most MAX_NAMED), and whose each of `logins` is (at most
 * MAX_LOOKUP: an account's, an old login resolving to the account now, or an owned agent's, retired
 * ones too), for a caller that batches them with its own queries: one subrequest in all. `read` turns
 * their rows, in order, into names.
 */
export function peopleQueries(
  ids: readonly number[],
  logins: readonly string[],
): {
  readonly queries: readonly [
    Query<AccountRow[]>,
    Query<AgentRow[]>,
    Query<(AccountRow & { asked: string })[]>,
    Query<(AgentRow & { asked: string })[]>,
  ];
  readonly read: (
    rows: readonly [
      readonly AccountRow[],
      readonly AgentRow[],
      readonly (AccountRow & { asked: string })[],
      readonly (AgentRow & { asked: string })[],
    ],
  ) => NamedPeople;
} {
  const unique = [...new Set(ids)];
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const asked = [...new Set(logins.map((l) => l.toLowerCase()))];
  return {
    queries: [
      accountsIn(unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id))),
      agentsIn(unique.filter(isAgentId)),
      accountsByLoginsQuery(asked),
      agentsByLoginsQuery(asked, "retired-too"),
    ],
    read: ([a, g, byLogin, agentsByLogin]) => ({
      accounts: new Map([
        ...jobIn(unique),
        ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
      ]),
      agents: new Map(g.map((x) => [x.id, agent(x)])),
      logins: new Map([
        ...agentsByLogin.map((x): [string, number] => [x.asked, x.id]),
        ...byLogin.map((x): [string, number] => [x.asked, x.id]),
      ]),
    }),
  };
}

/**
 * The furthest standIns climbs: past the longest chain a seal carries, as each step leaves a retired
 * or revoked agent behind.
 */
const MAX_CLIMB = 64;

/**
 * Of `pairs` ([agent, root]), those whose root is the agent itself or an agent above it, by who made
 * each (maker_id), up to MAX_CLIMB: where a role an agent of `root`'s tree gave is its own tree's, so the
 * agent counts as its maker in a required review (access.giver_root). A restored grant's giver is
 * taken only so: any other would make the agent count as someone it isn't. One query.
 */
export function inOwnTreeQuery(
  pairs: readonly (readonly [number, number])[],
): Query<{ agent: number; root: number }[]> {
  return {
    sql:
      "WITH RECURSIVE p (agent, root) AS (SELECT value ->> 0, value ->> 1 FROM json_each(?1)), " +
      "up (agent, root, at, depth) AS (SELECT agent, root, agent, 0 FROM p " +
      "UNION ALL SELECT up.agent, up.root, g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < " +
      String(MAX_CLIMB) +
      ") SELECT DISTINCT agent, root FROM up WHERE at = root",
    params: [JSON.stringify(pairs)],
  };
}

/** Who stands in for a retired agent: an agent (`login` is `owner/name`) or a person. */
export interface StandIn {
  readonly id: number;
  readonly login: string;
}

/**
 * Who stands in for each of `ids` that's a retired agent: its nearest ancestor that's neither
 * retired nor revoked, up through who made it, to the person its chain starts from. A live agent, a
 * person, and an agent no one stands in for are left out. One query, however long the chains. It
 * says who made an agent, so its answer is for the host's own use, or for someone who may see that.
 */
export async function standIns(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, StandIn>> {
  const owned = [...new Set(ids)].filter(isAgentId);
  if (owned.length === 0) return new Map();
  // Who acts for a retired agent is decided from it: on the primary, so a retirement just made is seen.
  const [rows] = await primary(r, [
    statement<{ id: number; heir: number; login: string }[]>({
      sql:
        "WITH RECURSIVE up (id, at, depth) AS (" +
        "SELECT g.id, g.maker_id, 1 FROM agents g WHERE g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NOT NULL " +
        "UNION ALL SELECT up.id, g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at " +
        "WHERE (g.retired_at IS NOT NULL OR g.revoked = 1) AND up.depth < ?2) " +
        "SELECT up.id, up.at AS heir, COALESCE((SELECT a.login FROM accounts a WHERE a.id = up.at), " +
        "(SELECT o.login || '/' || g.name FROM agents g JOIN accounts o ON o.id = g.owner_id WHERE g.id = up.at)) AS login " +
        "FROM up WHERE " +
        "EXISTS (SELECT 1 FROM agents g WHERE g.id = up.at AND g.retired_at IS NULL AND g.revoked = 0) OR " +
        "EXISTS (SELECT 1 FROM accounts a WHERE a.id = up.at AND a.type = 'User' AND a.retired_at IS NULL AND a.revoked = 0)",
      params: [JSON.stringify(capped(owned)), MAX_CLIMB],
    }),
  ]);
  return new Map(rows.map((x) => [x.id, { id: x.heir, login: x.login }]));
}

/** Whom an agent acts for: its owner, and the person its chain starts from, where one does. */
export interface ActsFor {
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  /** Undefined for an organization's own agent that no person started, or whose makers aren't all known. */
  readonly person: number | undefined;
}

/**
 * Whom each of `ids` (agents, at most MAX_LOOKUP) acts for, whoever in between has been retired: a request of its is held to that
 * person's role, so a list of roles that doesn't know its chain asks here. On the primary, as a role is read. One
 * subrequest, however long the chains.
 */
export async function actsFor(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, ActsFor>> {
  const asked = [...new Set(ids)].filter(isAgentId);
  if (asked.length === 0) return new Map();
  const [rows] = await primary(r, [
    statement<
      {
        id: number;
        owner_id: number;
        owner_type: ActsFor["ownerType"];
        person: number | null;
      }[]
    >({
      sql:
        "WITH RECURSIVE asked (id) AS (SELECT value FROM json_each(?1)), " +
        "up (id, at, depth) AS (SELECT g.id, g.maker_id, 1 FROM agents g WHERE g.id IN (SELECT id FROM asked) " +
        "UNION ALL SELECT up.id, g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?2), " +
        "top (id, person) AS MATERIALIZED (SELECT up.id, up.at FROM up JOIN accounts p ON p.id = up.at AND p.type = 'User') " +
        "SELECT g.id, g.owner_id, a.type AS owner_type, top.person FROM agents g " +
        "JOIN accounts a ON a.id = g.owner_id LEFT JOIN top ON top.id = g.id " +
        "WHERE g.id IN (SELECT id FROM asked)",
      params: [JSON.stringify(capped(asked)), MAX_CLIMB],
    }),
  ]);
  return new Map(
    rows.map((x) => [
      x.id,
      {
        ownerId: x.owner_id,
        ownerType: x.owner_type,
        person: x.person ?? undefined,
      },
    ]),
  );
}

/** Who sent a message (messageSender): `chain` is only the person an agent's chain starts from. */
export interface MessageSender {
  readonly kind: "user" | "agent";
  readonly id: number;
  readonly login: string;
  readonly owner: number | null;
  readonly chain: readonly number[];
}

/**
 * Where a message's sender stands now, for asking again whom it may reach: its login, its owner, and
 * the person its chain starts from, whoever in between has been retired or revoked. Null for an
 * organization, or no such account. One query.
 */
export async function messageSender(
  r: Reads,
  id: number,
): Promise<MessageSender | null> {
  // Whom a sender may reach is decided from this: it reads the primary, so a move just made is seen.
  if (!isAgentId(id)) {
    const [[person]] = await primary(r, [
      statement<{ login: string }[]>({
        sql: "SELECT login FROM accounts WHERE id = ? AND type = 'User'",
        params: [id],
      }),
    ]);
    return person === undefined
      ? null
      : { kind: "user", id, login: person.login, owner: null, chain: [] };
  }
  const [[row]] = await primary(r, [
    statement<{ login: string; owner: number; top: number | null }[]>({
      sql:
        "WITH RECURSIVE up (at, depth) AS (SELECT g.maker_id, 1 FROM agents g WHERE g.id = ?1 UNION ALL SELECT g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?2) " +
        "SELECT o.login || '/' || g.name AS login, g.owner_id AS owner, " +
        "(SELECT up.at FROM up JOIN accounts a ON a.id = up.at AND a.type = 'User') AS top " +
        "FROM agents g JOIN accounts o ON o.id = g.owner_id WHERE g.id = ?1",
      params: [id, MAX_CLIMB],
    }),
  ]);
  return row === undefined
    ? null
    : {
        kind: "agent",
        id,
        login: row.login,
        owner: row.owner,
        chain: row.top === null ? [] : [row.top],
      };
}

/**
 * Whether `recipient` answers for the live agent `agent`: its owner, or someone up its chain through
 * who made it (a supervisor, or the person it starts from), as the directory says now. False for a
 * retired or revoked agent, or anyone else. One query, however long the chain. For an agent whose
 * other acts are refused (inbox-held.ts): whom it may still ask to be unstuck.
 */
export async function answersFor(
  r: Reads,
  agent: number,
  recipient: number,
): Promise<boolean> {
  if (!isAgentId(agent)) return false;
  const live = "g.id = ?1 AND g.retired_at IS NULL AND g.revoked = 0";
  // Whether someone answers for an agent is decided from it: on the primary, so a move just made is seen.
  const [[row]] = await primary(r, [
    statement<{ above: number }[]>({
      sql:
        "WITH RECURSIVE up (at, depth) AS (SELECT g.maker_id, 1 FROM agents g WHERE " +
        live +
        " UNION ALL SELECT g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3) " +
        "SELECT (EXISTS (SELECT 1 FROM agents g WHERE " +
        live +
        " AND g.owner_id = ?2) OR EXISTS (SELECT 1 FROM up WHERE up.at = ?2)) AS above",
      params: [agent, recipient, MAX_CLIMB],
    }),
  ]);
  return row !== undefined && row.above !== 0;
}

/** The most senders `answeringToQuery` takes: a delivery's lines, with room. */
export const MAX_ANSWERING = 100;

/**
 * Of the agents `agents`, those that answer to the person `person` now: live, and owned by them or
 * with them up the chain through who made each, as `answersFor` reads one. For a person's own
 * session, where only their agents' words go (githost#287). One query, however many or however
 * long the chains; ids past MAX_ANSWERING, and anything not an agent, are left out. Read on the
 * primary by its caller, so a move just answered is seen.
 */
export function answeringToQuery(
  person: number,
  agents: readonly number[],
): Query<{ id: number }[]> {
  const ids = [...new Set(agents.filter(isAgentId))].slice(0, MAX_ANSWERING);
  const live =
    "g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NULL AND g.revoked = 0";
  return {
    sql:
      "WITH RECURSIVE up (start, at, depth) AS (SELECT g.id, g.maker_id, 1 FROM agents g WHERE " +
      live +
      " UNION ALL SELECT up.start, g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3) " +
      "SELECT g.id FROM agents g WHERE " +
      live +
      " AND g.owner_id = ?2 UNION SELECT up.start AS id FROM up WHERE up.at = ?2",
    params: [JSON.stringify(ids), person, MAX_CLIMB],
  };
}

/** A person who answers for an agent, as `peopleAbove` finds them. */
export interface PersonAbove {
  readonly id: number;
  readonly login: string;
}

/**
 * The people who answer for the live agent `agent`, as the directory says now: those up its chain through who made
 * it, nearest first, then its owner when that's a person; none revoked or retired, at most `max`. Empty for a retired
 * or revoked agent. One query, however long the chain. For an agent's ask that a person must answer (repo's key
 * asks): read here rather than from a seal's chain, which keeps whoever stood there when it was minted.
 */
export function peopleAboveQuery(
  agent: number,
  max: number,
): Query<PersonAbove[]> {
  const live = "g.id = ?1 AND g.retired_at IS NULL AND g.revoked = 0";
  return {
    sql:
      "WITH RECURSIVE up (at, depth) AS (SELECT g.maker_id, 1 FROM agents g WHERE " +
      live +
      " UNION ALL SELECT g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3), " +
      "near (at, depth) AS (SELECT at, depth FROM up UNION ALL " +
      "SELECT g.owner_id, ?3 + 1 FROM agents g WHERE " +
      live +
      ") " +
      "SELECT a.id, a.login FROM near JOIN accounts a ON a.id = near.at " +
      "WHERE a.type = 'User' AND a.revoked = 0 AND a.retired_at IS NULL " +
      "GROUP BY a.id ORDER BY MIN(near.depth) LIMIT ?2",
    params: [isAgentId(agent) ? agent : -1, Math.max(0, max), MAX_CLIMB],
  };
}

/** peopleAboveQuery, read. */
export async function peopleAbove(
  r: Reads,
  agent: number,
  max: number,
): Promise<readonly PersonAbove[]> {
  const rows = await query(r, peopleAboveQuery(agent, max));
  return rows.map((row) => ({ id: row.id, login: row.login }));
}

/**
 * Owned agents by `owner/name` login, any case: one query, for display (a mention's link). The
 * owner goes by its login or an old one; an agent's current name only. Retired agents are left
 * out, and a deleted organization's always are, unless retired ones are asked for too: what's addressed to one goes to who stands in for it, which
 * its Inbox settles. Resolving a name for anything but display goes to the owner's object, which is
 * the authority.
 */
export function agentsByLoginsQuery(
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Query<(AgentRow & { asked: string })[]> {
  const pairs = capped(logins).flatMap((l) => {
    const slash = l.indexOf("/");
    return slash > 0 && slash === l.lastIndexOf("/")
      ? [[l.slice(0, slash).toLowerCase(), l.slice(slash + 1).toLowerCase()]]
      : [];
  });
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.stopped, g.created_at, g.placeholder, " +
      "p.value ->> 0 || '/' || (p.value ->> 1) AS asked " +
      "FROM json_each(?) p " +
      "JOIN accounts a ON a.id = coalesce(" +
      "(SELECT id FROM accounts WHERE login_lc = p.value ->> 0), " +
      "(SELECT account_id FROM owner_redirects WHERE login_lc = p.value ->> 0)) " +
      "JOIN agents g ON g.owner_id = a.id AND a.deleted_at IS NULL AND g.name_lc = p.value ->> 1" +
      (which === "live" ? " AND g.retired_at IS NULL" : ""),
    params: [JSON.stringify(pairs)],
  };
}

/**
 * Owned agents by `owner/name` login, keyed by the login as asked, lowercased: one query. Of two by one name, the one at
 * work: a retired agent's name can be taken again.
 */
export async function agentsByLogins(
  r: Reads,
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Promise<Map<string, DirectoryAgent>> {
  if (logins.length === 0) return new Map();
  const asked = [...new Set(logins)];
  const [rows] = await found(
    r,
    [agentsByLoginsQuery(asked, which)],
    ([got]) => got.length < new Set(asked.map((l) => l.toLowerCase())).size,
  );
  const atWork = rows.filter((x) => x.retired_at === null);
  return new Map([...rows, ...atWork].map((x) => [x.asked, agent(x)]));
}

/**
 * Every agent that has gone by `login`, the one at work first and then the latest retired: a retired agent's name can be
 * taken again, and whoever looks into one of them needs to know of the other. No placeholder: none ever acted here.
 */
export async function agentsNamedEver(
  r: Reads,
  login: string,
): Promise<DirectoryAgent[]> {
  const [rows] = await found(
    r,
    [agentsByLoginsQuery([login], "retired-too")],
    ([got]) => got.length === 0,
  );
  return rows
    .map(agent)
    .filter((a) => !a.placeholder)
    .sort((a, b) => (b.retiredAt ?? Infinity) - (a.retiredAt ?? Infinity));
}

/**
 * The most ids an assignable read filters: a repository's collaborators, as its object lists them. That's 500 who can
 * be assigned and 100 who can only be asked to review (apps/repo's tenant/reach/reach-ops.ts), sent as one list.
 */
export const MAX_ASSIGNABLE_IDS = 600;
/** The most rows one assignable read answers. */
export const MAX_ASSIGNABLE = 100;

/** Someone who can be assigned: a person, an organization or an owned agent (a Bot). */
export interface Assignable {
  readonly id: number;
  /** An account's login, or an owned agent's `owner/name`. */
  readonly login: string;
  readonly type: AccountType | "Bot";
}

interface AssignableRow {
  id: number;
  login: string;
  type: AccountType | "Bot";
}

/**
 * Of `ids` (a repository's collaborators, which its object decides), the live ones whose login
 * starts with `prefix` in any case, ordered by login: one query. An owned agent matches by its
 * owner's login, the whole `owner/name`, or any part of its own name, since a team's agents often start alike;
 * those that start so come first. `first`: ids that come before the rest, in their order. Retired and revoked accounts and retired
 * agents, and revoked ones, are left out: an assignment names someone who can act.
 */
export function assignableQuery(
  ids: readonly number[],
  prefix = "",
  limit = MAX_ASSIGNABLE,
  first: readonly number[] = [],
): Query<AssignableRow[]> {
  if (ids.length > MAX_ASSIGNABLE_IDS)
    throw new RangeError(
      "at most " +
        String(MAX_ASSIGNABLE_IDS) +
        " ids (asked " +
        String(ids.length) +
        ")",
    );
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ASSIGNABLE)
    throw new RangeError("limit is 1 to " + String(MAX_ASSIGNABLE));
  // ?2 is the lower-cased prefix; substr compares it literally (LIKE would read % and _ in it).
  const starts = (col: string): string =>
    "substr(" + col + ", 1, length(?2)) = ?2";
  const some = first.length > 0;
  return {
    sql:
      "SELECT id, login, type FROM (" +
      "SELECT a.id, a.login, a.type, a.login_lc AS k, 0 AS inside FROM accounts a " +
      "WHERE a.id IN (SELECT value FROM json_each(?1)) AND a.retired_at IS NULL AND a.revoked = 0 " +
      "AND " +
      starts("a.login_lc") +
      " UNION ALL " +
      "SELECT g.id, a.login || '/' || g.name, 'Bot', a.login_lc || '/' || g.name_lc, NOT (" +
      starts("a.login_lc || '/' || g.name_lc") +
      " OR " +
      starts("g.name_lc") +
      ") " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NULL AND g.revoked = 0 " +
      "AND (" +
      starts("a.login_lc || '/' || g.name_lc") +
      " OR instr(g.name_lc, ?2) > 0)) x ORDER BY " +
      (some
        ? "(SELECT f.key FROM json_each(?4) f WHERE f.value = x.id) NULLS LAST, "
        : "") +
      "inside, k, id LIMIT ?3",
    params: [
      JSON.stringify([...new Set(ids)]),
      prefix.toLowerCase(),
      limit,
      ...(some ? [JSON.stringify([...new Set(first)])] : []),
    ],
  };
}

export async function assignable(
  r: Reads,
  ids: readonly number[],
  prefix = "",
  limit = MAX_ASSIGNABLE,
): Promise<Assignable[]> {
  const [list = []] = await assignableLists(r, [{ ids, prefix }], limit);
  return list;
}

/** `assignable` for a few lists at once, each with its own prefix: one batch, none when all are empty. */
export async function assignableLists(
  r: Reads,
  lists: readonly {
    readonly ids: readonly number[];
    readonly prefix: string;
    /** Ids that come before the rest, in their order. */
    readonly first?: readonly number[] | undefined;
  }[],
  limit = MAX_ASSIGNABLE,
): Promise<Assignable[][]> {
  if (lists.every((l) => l.ids.length === 0)) return lists.map(() => []);
  const rows = await batch(
    r,
    lists.map((l) => assignableQuery(l.ids, l.prefix, limit, l.first)),
  );
  return rows.map((list) =>
    list.map((x) => ({ id: x.id, login: x.login, type: x.type })),
  );
}

/** A write's names: its repository, and the people and owned agents it names, by login as asked. */
export interface WriteNames {
  readonly repo: DirectoryRepo | undefined;
  /** People and organizations, keyed by the login asked, lowercased. */
  readonly accounts: Map<string, DirectoryAccount>;
  /** Owned agents (`owner/name`), keyed by the login asked, lowercased. */
  readonly agents: Map<string, DirectoryAgent>;
  /** Retired ones, apart: a mention of one reaches who stands in for it; nothing else names one. */
  readonly retired: Map<string, DirectoryAgent>;
}

/**
 * `owner/name` and the logins a write names (assignees, @mentions): one batch, one subrequest,
 * at most MAX_LOOKUP logins (more are refused, as every lookup here). What a front calls before a
 * write to the repository's object, which takes account ids. The object decides who may be named.
 */
export async function repoAndLogins(
  r: Reads,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<WriteNames> {
  const { repos, ...people } = await reposAndLogins(
    r,
    [{ owner, name }],
    logins,
  );
  return { repo: repos[0], ...people };
}

/** repoAndLogins for several repositories (≤ MAX_LOOKUP): each in `names`' order, undefined where none is found. */
export async function reposAndLogins(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  logins: readonly string[],
): Promise<
  Omit<WriteNames, "repo"> & {
    readonly repos: readonly (DirectoryRepo | undefined)[];
  }
> {
  if (names.length > MAX_LOOKUP) throw new TooMany(names.length);
  const unique = [...new Set(logins)];
  const [people, owned, ...found] = await batch(r, [
    accountsByLoginsQuery(unique),
    agentsByLoginsQuery(unique, "retired-too"),
    ...names.map((n) => repoByNameQuery(n.owner, n.name)),
  ] as const);
  const named = (retired: boolean): Map<string, DirectoryAgent> =>
    new Map(
      owned
        .filter((x) => (x.retired_at !== null) === retired)
        .map((x) => [x.asked, agent(x)]),
    );
  return {
    repos: found.map(([row]) => (row === undefined ? undefined : repo(row))),
    accounts: new Map(people.map((x) => [x.asked, account(x)])),
    agents: named(false),
    retired: named(true),
  };
}

/** The most repositories one page of the instance's list holds (an administrator's). */
export const INSTANCE_REPOS_PAGE = 500;

/**
 * A repository in the instance's list: its `owner/name` and id, and when it was deleted if it was and
 * can still be undeleted (null: it's there as ever).
 */
export interface InstanceRepo {
  readonly fullName: string;
  readonly id: number;
  readonly createdAt: number;
  readonly deletedAt: number | null;
}

/**
 * Every repository on the instance, one deleted and still restorable included, whether by itself or with its
 * organization (deletedAt is when), by id after `afterId` (exclusive), at most
 * INSTANCE_REPOS_PAGE: an administrator's list. By id, the primary
 * key, so a page is an index range whatever the instance's size; on the primary, so a list misses
 * nothing just made. One subrequest. `next` is the id the next page starts after, if there is one.
 */
export async function instanceRepos(
  r: Reads,
  afterId: number,
  limit: number,
): Promise<{ items: InstanceRepo[]; next: number | undefined }> {
  const n = Math.max(1, Math.min(limit, INSTANCE_REPOS_PAGE));
  const page_: Query<
    {
      id: number;
      owner: string;
      name: string;
      created_at: number;
      deleted_at: number | null;
    }[]
  > = {
    sql:
      "SELECT r.id AS id, a.login AS owner, r.name AS name, r.created_at AS created_at, " +
      "COALESCE(CASE r.state WHEN 'deleted' THEN r.at END, a.deleted_at) AS deleted_at " +
      "FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.id > ? AND r.state IN ('ready', 'deleted') ORDER BY r.id LIMIT ?",
    params: [afterId, n + 1],
  };
  const [rows] = await primary(r, [page_]);
  const page = rows.slice(0, n);
  return {
    items: page.map((x) => ({
      fullName: x.owner + "/" + x.name,
      id: x.id,
      createdAt: x.created_at,
      deletedAt: x.deleted_at,
    })),
    next: rows.length > n ? page.at(-1)?.id : undefined,
  };
}

/** An agent in the instance's list. */
export interface InstanceAgent {
  readonly id: number;
  readonly login: string;
  readonly retired: boolean;
}

/** The rows one page of instanceAgents reads. */
export const instanceAgentsQuery = (
  afterId: number,
  rows: number,
): Query<
  { id: number; owner: string; name: string; retired_at: number | null }[]
> => ({
  sql:
    "SELECT g.id, a.login AS owner, g.name, g.retired_at FROM agents g JOIN accounts a ON a.id = g.owner_id " +
    "WHERE g.id > ? AND g.placeholder = 0 AND a.deleted_at IS NULL ORDER BY g.id LIMIT ?",
  params: [afterId, rows],
});

/**
 * Every owned agent there ever was, retired ones included, by id after `afterId` (exclusive), at most EXPORT_PAGE. By id,
 * since a retired agent's name can be taken again. On the primary. One subrequest.
 */
export async function instanceAgents(
  r: Reads,
  afterId: number,
  limit: number,
): Promise<{ items: InstanceAgent[]; next: number | undefined }> {
  const n = Math.max(1, Math.min(limit, EXPORT_PAGE));
  const [rows] = await primary(r, [instanceAgentsQuery(afterId, n + 1)]);
  const page = rows.slice(0, n);
  return {
    items: page.map((x) => ({
      id: x.id,
      login: x.owner + "/" + x.name,
      retired: x.retired_at !== null,
    })),
    next: rows.length > n ? page.at(-1)?.id : undefined,
  };
}

/** The most accounts one exportAccounts page holds. */
export const EXPORT_PAGE = 500;

interface ExportRow {
  id: number;
  login: string;
  login_lc: string;
  type: AccountType | "Bot";
  created_at: number;
  creator_id: number | null;
  revoked: number;
  retired_at: number | null;
  login_v: number;
}

/** An account as the accounts export lists it: a person, an organization, or an owned agent. */
export interface ExportedAccount extends Omit<
  DirectoryAccount,
  "type" | "deletion"
> {
  /** "Bot" for an owned agent, whose login is "owner/name". */
  readonly type: AccountType | "Bot";
}

/**
 * Accounts and live owned agents by login_lc after `after` (exclusive), at most `limit`. An agent is
 * "owner/name" from the `agents` table, since `accounts` holds none. A retired agent isn't listed, since
 * GET /api/admin/accounts/:name doesn't serve it. Nor is one whose owner is retired.
 *
 * A deleted organization isn't listed, nor are its agents, here or in instanceRepos and
 * instanceProjects: every read of it by name is a 404 until an owner restores it, so one listed
 * would fail the whole backup.
 *
 * Account 1, the organization `acceptance`, is a row every directory starts with, which keeps its id
 * and its login from anyone else. There's an account behind it only once the acceptance interface
 * makes its first agent, and auth claims `acceptance-agents` in the directory just before that
 * (agents-service.ts). Most instances never serve the interface, so until that login is there the
 * row isn't listed: GET /api/admin/accounts/acceptance is a 404.
 */
function exportQuery(after: string, limit: number): Query<ExportRow[]> {
  return {
    sql:
      "SELECT id, login, login_lc, type, created_at, creator_id, revoked, retired_at, login_v FROM (" +
      "SELECT id, login, login_lc, type, created_at, creator_id, revoked, retired_at, login_v " +
      "FROM accounts WHERE login_lc > ?1 AND deleted_at IS NULL AND (id != 1 OR EXISTS " +
      "(SELECT 1 FROM accounts WHERE login_lc = 'acceptance-agents'))" +
      " UNION ALL " +
      "SELECT g.id, a.login || '/' || g.name, a.login_lc || '/' || g.name_lc, 'Bot', " +
      "COALESCE(g.created_at, 0), g.maker_id, g.revoked, NULL, 0 " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.retired_at IS NULL AND a.retired_at IS NULL AND a.deleted_at IS NULL AND a.login_lc || '/' || g.name_lc > ?1" +
      ") ORDER BY login_lc, id LIMIT ?2",
    params: [after.toLowerCase(), limit],
  };
}

/**
 * Which of `agents` answer to `person` now (answeringToQuery), on the primary, so a move just answered
 * is seen (githost#287).
 */
export async function answeringTo(
  r: Reads,
  person: number,
  agents: readonly number[],
): Promise<Set<number>> {
  if (agents.length === 0) return new Set();
  const [rows] = await primary(r, [answeringToQuery(person, agents)]);
  return new Set(rows.map((x) => x.id));
}

/**
 * Every account, and every live owned agent, by login_lc after `after` (exclusive), at most
 * EXPORT_PAGE, for the accounts export (GET /api/admin/export/accounts): on the primary, so the export
 * misses nothing a write just made. One subrequest. `next` is the key the next page starts after,
 * if there is one.
 */
export async function exportAccounts(
  r: Reads,
  after = "",
  limit = EXPORT_PAGE,
): Promise<{ items: ExportedAccount[]; next: string | undefined }> {
  const n = Math.max(1, Math.min(limit, EXPORT_PAGE));
  const [rows] = await primary(r, [exportQuery(after, n + 1)]);
  const page = rows.slice(0, n);
  return {
    items: page.map((x) => ({
      id: x.id,
      login: x.login,
      type: x.type,
      createdAt: x.created_at,
      creatorId: x.creator_id ?? undefined,
      revoked: x.revoked === 1,
      retiredAt: x.retired_at ?? undefined,
      loginV: x.login_v,
    })),
    next: rows.length > n ? page.at(-1)?.login_lc : undefined,
  };
}

/**
 * An owned agent's owner and makers, creator first (as auth's tree has its chain), from the display
 * index's `maker_id` (derived, never authority): for its creator path where nothing better is to hand
 * (@githost/lib/creator-path). Undefined when the agent isn't here, or when a maker above it isn't
 * here, or is deeper than `depth` agents. One query.
 */
export async function agentLineage(
  r: Reads,
  id: number,
  depth: number,
): Promise<{ readonly ownerId: number; readonly chain: number[] } | undefined> {
  if (!isAgentId(id)) return undefined;
  const rows = await query<{
    id: number;
    owner_id: number;
    maker_id: number | null;
  }>(r, {
    sql:
      "WITH RECURSIVE up(id, owner_id, maker_id, d) AS (" +
      "SELECT id, owner_id, maker_id, 0 FROM agents WHERE id = ? " +
      "UNION ALL SELECT a.id, a.owner_id, a.maker_id, up.d + 1 FROM agents a " +
      "JOIN up ON a.id = up.maker_id WHERE up.d < ?) " +
      "SELECT id, owner_id, maker_id FROM up ORDER BY d",
    params: [id, depth],
  });
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return undefined;
  // Complete only where it ends at a person (or the owner): a null or an agent past the end is a gap.
  if (last.maker_id === null || isAgentId(last.maker_id)) return undefined;
  const chain = rows.map((x) => x.maker_id ?? 0);
  return { ownerId: first.owner_id, chain };
}
