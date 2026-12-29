// Each organization's owners (migrations/directory/, `org_owners`): a copy of its Tenant's member rows, written by the
// Tenant as they change, and what it's for: whether any owner of an organization can still act. An
// owner acts while they're a person whose account is neither revoked nor retired, which the
// directory knows (accounts.revoked, marked before a revoke answers) and a Tenant doesn't.

import {
  primary,
  query,
  write,
  type Query,
  type Reads,
  type Writer,
} from "./d1.ts";
import { MAX_LOOKUP } from "./read.ts";

/** An organization, as these reads name it. */
export interface NamedOrg {
  readonly id: number;
  readonly login: string;
}

/** Some organizations with no owner who can act. */
export interface OrgsWithoutOwner {
  readonly organizations: readonly NamedOrg[];
  /** There are more than these. */
  readonly more: boolean;
  /** False while some organization's owners aren't copied here yet, so one may be missing. */
  readonly complete: boolean;
}

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

/** The account `alias` is a person who can act. */
const acts = (alias: string): string =>
  `${alias}.type = 'User' AND ${alias}.revoked = 0 AND ${alias}.retired_at IS NULL`;

const COMPLETE: Query<{ complete: number }[]> = {
  sql: "SELECT NOT EXISTS (SELECT 1 FROM org_owners_told WHERE at IS NULL) AS complete",
  params: [],
};

/**
 * An organization's owners are these, as of `at` (its Tenant's clock; an older telling that arrives
 * late changes nothing). One subrequest.
 */
export async function setOrgOwners(
  w: Writer,
  orgId: number,
  ownerIds: readonly number[],
  at: number,
): Promise<void> {
  const ids = JSON.stringify(ownerIds);
  const newer =
    "EXISTS (SELECT 1 FROM org_owners_told WHERE org_id = ? AND (at IS NULL OR at < ?))";
  await write(w, [
    {
      sql:
        "DELETE FROM org_owners WHERE org_id = ? " +
        "AND account_id NOT IN (SELECT value FROM json_each(?)) AND " +
        newer,
      params: [orgId, ids, orgId, at],
    },
    {
      sql:
        "INSERT OR IGNORE INTO org_owners (account_id, org_id) " +
        "SELECT value, ? FROM json_each(?) WHERE " +
        newer,
      params: [orgId, ids, orgId, at],
    },
    {
      sql: "UPDATE org_owners_told SET at = ? WHERE org_id = ? AND (at IS NULL OR at < ?)",
      params: [at, orgId, at],
    },
  ]);
}

/**
 * An organization removed for good (githost/githost#862): what's kept here of its owners, of whom it
 * blocked, of its Projects' numbers, and the counts of its Projects and repositories. Its account's row stays (accounts.ts releaseLogin). One subrequest.
 */
export async function releaseOrg(w: Writer, orgId: number): Promise<void> {
  await write(w, [
    { sql: "DELETE FROM org_owners WHERE org_id = ?", params: [orgId] },
    { sql: "DELETE FROM org_owners_told WHERE org_id = ?", params: [orgId] },
    { sql: "DELETE FROM blocks WHERE owner_id = ?", params: [orgId] },
    { sql: "DELETE FROM project_numbers WHERE owner_id = ?", params: [orgId] },
    { sql: "DELETE FROM project_counts WHERE owner_id = ?", params: [orgId] },
    { sql: "DELETE FROM repo_counts WHERE owner_id = ?", params: [orgId] },
  ]);
}

/**
 * Of `ids`, those who can act as an owner, at most MAX_LOOKUP of them: read on the primary, since a
 * change is decided from it. One subrequest, however many ids; none for none.
 */
export async function ownersWhoAct(
  r: Reads,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  if (ids.length === 0) return new Set();
  const [rows] = await primary(r, [
    statement<{ id: number }[]>({
      sql:
        "SELECT a.id FROM accounts a WHERE a.id IN (SELECT value FROM json_each(?)) AND " +
        acts("a") +
        " LIMIT ?",
      params: [JSON.stringify(ids), MAX_LOOKUP],
    }),
  ] as const);
  return new Set(rows.map((x) => x.id));
}

/**
 * An owner's people to tell something of theirs: a person themselves, or an organization's owners who can act, at
 * most MAX_LOOKUP. A copy, so it decides nothing. One subrequest.
 */
export async function peopleOf(
  r: Reads,
  ownerId: number,
): Promise<readonly number[]> {
  const rows = await query(
    r,
    statement<{ id: number }[]>({
      sql:
        "SELECT a.id FROM accounts a WHERE a.id IN (SELECT ? UNION SELECT account_id FROM org_owners WHERE org_id = ?) AND " +
        acts("a") +
        " LIMIT ?",
      params: [ownerId, ownerId, MAX_LOOKUP],
    }),
  );
  return rows.map((x) => x.id);
}

/**
 * Of the organizations `ids`, those `accountId` owns, for a page that shows an owner more: a copy, so it
 * decides nothing alone. One subrequest, however many ids; none for none.
 */
export async function ownedAmong(
  r: Reads,
  accountId: number,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  if (ids.length === 0) return new Set();
  const rows = await query(
    r,
    statement<{ id: number }[]>({
      sql:
        "SELECT org_id AS id FROM org_owners WHERE account_id = ? " +
        "AND org_id IN (SELECT value FROM json_each(?))",
      params: [accountId, JSON.stringify([...new Set(ids)])],
    }),
  );
  return new Set(rows.map((x) => x.id));
}

/**
 * The organizations `accountId` owns that no other owner can act for: those a revoke of it leaves
 * without one, asked before it or after. A deleted one isn't among them, as nobody can be named an owner of it. Newest first. On the primary, after the revoke's own mark,
 * so of two owners revoked at once at least the later to ask is told. One subrequest.
 */
export async function ownedAlone(
  r: Reads,
  accountId: number,
): Promise<OrgsWithoutOwner> {
  const [rows, [state]] = await primary(r, [
    statement<NamedOrg[]>({
      sql:
        "SELECT g.id, g.login FROM org_owners o JOIN accounts g ON g.id = o.org_id " +
        "WHERE o.account_id = ? AND g.retired_at IS NULL AND g.deleted_at IS NULL AND NOT EXISTS (" +
        "SELECT 1 FROM org_owners x JOIN accounts p ON p.id = x.account_id " +
        "WHERE x.org_id = o.org_id AND x.account_id != o.account_id AND " +
        acts("p") +
        ") ORDER BY g.id DESC LIMIT ?",
      params: [accountId, MAX_LOOKUP + 1],
    }),
    COMPLETE,
  ] as const);
  return {
    organizations: rows.slice(0, MAX_LOOKUP),
    more: rows.length > MAX_LOOKUP,
    complete: state?.complete === 1,
  };
}

/** A page of the organizations someone owns. */
export interface OwnedPage {
  /** Their ids, ascending. */
  readonly ids: readonly number[];
  /** There are more past the last. */
  readonly more: boolean;
}

/**
 * The organizations `accountId` owns, with ids past `after` (0: from the first), ascending, at most
 * `limit` (≤ MAX_LOOKUP): by org_owners' key. On the primary, since a revoke walks it. One subrequest.
 */
export async function ownedOrgs(
  r: Reads,
  accountId: number,
  after: number,
  limit: number,
): Promise<OwnedPage> {
  const n = Math.min(limit, MAX_LOOKUP);
  const [rows] = await primary(r, [
    statement<{ id: number }[]>({
      sql: "SELECT org_id AS id FROM org_owners WHERE account_id = ? AND org_id > ? ORDER BY org_id LIMIT ?",
      params: [accountId, after, n + 1],
    }),
  ] as const);
  return {
    ids: rows.slice(0, n).map((x) => x.id),
    more: rows.length > n,
  };
}

/**
 * The organizations with no owner who can act, newest first, with ids before `before` (null: from
 * the newest), at most `limit` (≤ MAX_LOOKUP). One subrequest.
 */
export async function orgsWithoutOwner(
  r: Reads,
  before: number | null,
  limit: number,
): Promise<OrgsWithoutOwner> {
  const n = Math.min(limit, MAX_LOOKUP);
  const [rows, [state]] = await primary(r, [
    statement<NamedOrg[]>({
      sql:
        "SELECT g.id, g.login FROM org_owners_told t JOIN accounts g ON g.id = t.org_id " +
        "WHERE t.at IS NOT NULL AND g.retired_at IS NULL AND g.deleted_at IS NULL" +
        (before === null ? "" : " AND t.org_id < ?") +
        " AND NOT EXISTS (SELECT 1 FROM org_owners x JOIN accounts p ON p.id = x.account_id " +
        "WHERE x.org_id = t.org_id AND " +
        acts("p") +
        ") ORDER BY t.org_id DESC LIMIT ?",
      params: before === null ? [n + 1] : [before, n + 1],
    }),
    COMPLETE,
  ] as const);
  return {
    organizations: rows.slice(0, n),
    more: rows.length > n,
    complete: state?.complete === 1,
  };
}

/**
 * Some organizations whose owners aren't copied here yet, at most `limit`, for their Tenants to be
 * asked. Picked at random, so one whose Tenant never answers doesn't hold back the rest.
 */
export async function orgsUntold(
  r: Reads,
  limit: number,
): Promise<readonly number[]> {
  const [rows] = await primary(r, [
    statement<{ id: number }[]>({
      sql: "SELECT org_id AS id FROM org_owners_told WHERE at IS NULL ORDER BY random() LIMIT ?",
      params: [limit],
    }),
  ] as const);
  return rows.map((x) => x.id);
}

/** Agents of one owner, counted: the person's own, or an organization's. */
export interface AgentsOf {
  readonly owner: string;
  readonly type: "User" | "Organization";
  readonly n: number;
}

/** The furthest agentsBelow and madeBelow go down: past the longest chain a seal carries. */
const MAX_DOWN = 64;

/**
 * The agents a revoke of the person `personId` stops: every working one they made, and those those
 * made, whoever owns them, counted by owner, the person's own first and then the most. Those
 * already revoked or retired aren't counted, and what they made is. CROSS JOIN keeps SQLite from
 * starting at the accounts, which would read every one.
 */
export function agentsBelowQuery(personId: number): Query<AgentsOf[]> {
  return {
    sql:
      "WITH RECURSIVE down (id, depth) AS (" +
      "SELECT id, 1 FROM agents WHERE maker_id = ?1 " +
      "UNION ALL SELECT g.id, down.depth + 1 FROM down JOIN agents g ON g.maker_id = down.id " +
      "WHERE down.depth < ?2) " +
      "SELECT o.login AS owner, o.type, count(*) AS n FROM down CROSS JOIN agents g ON g.id = down.id " +
      "CROSS JOIN accounts o ON o.id = g.owner_id " +
      "WHERE g.retired_at IS NULL AND g.revoked = 0 AND g.placeholder = 0 " +
      "GROUP BY o.id ORDER BY (o.id = ?1) DESC, n DESC, o.login_lc",
    params: [personId, MAX_DOWN],
  };
}

/** agentsBelowQuery's answer. One subrequest, on the primary: a revoke is decided on it. */
export async function agentsBelow(
  r: Reads,
  personId: number,
): Promise<readonly AgentsOf[]> {
  const [rows] = await primary(r, [agentsBelowQuery(personId)] as const);
  return rows.map(({ owner, type, n }) => ({ owner, type, n }));
}

/** Where a page of madeBelow ended: its last agent's time (0 where none is kept) and id. */
export interface MadeAt {
  readonly at: number;
  readonly id: number;
}

/** An agent below a person, as the administrators' list of those names it. */
export interface MadeBelow {
  readonly id: number;
  /** `owner/name`. */
  readonly login: string;
  /** Null for one from before the directory kept it. */
  readonly createdAt: number | null;
  readonly revoked: boolean;
}

/**
 * A page of the agents agentsBelow counts, and those already revoked, newest first, past `before`
 * (null: from the newest). By when each was made, then by id, since ids go out in blocks by owner
 * and don't follow time; one whose time isn't kept comes last. One more than `limit`, to say whether
 * there's another.
 */
export function madeBelowQuery(
  personId: number,
  before: MadeAt | null,
  limit: number,
): Query<
  {
    id: number;
    owner: string;
    name: string;
    created_at: number | null;
    revoked: number;
  }[]
> {
  return {
    sql:
      "WITH RECURSIVE down (id, depth) AS (" +
      "SELECT id, 1 FROM agents WHERE maker_id = ?1 " +
      "UNION ALL SELECT id, 1 FROM agents WHERE owner_id = ?1 AND maker_id IS NULL " +
      "UNION ALL SELECT g.id, down.depth + 1 FROM down JOIN agents g ON g.maker_id = down.id " +
      "WHERE down.depth < ?2) " +
      "SELECT g.id, o.login AS owner, g.name, g.created_at, g.revoked FROM down CROSS JOIN agents g ON g.id = down.id " +
      "CROSS JOIN accounts o ON o.id = g.owner_id " +
      "WHERE g.retired_at IS NULL AND g.placeholder = 0 AND (?3 IS NULL OR (coalesce(g.created_at, 0), g.id) < (?3, ?4)) " +
      "ORDER BY coalesce(g.created_at, 0) DESC, g.id DESC LIMIT ?5",
    params: [
      personId,
      MAX_DOWN,
      before?.at ?? null,
      before?.id ?? null,
      Math.min(limit, MAX_LOOKUP) + 1,
    ],
  };
}

/** madeBelowQuery's page. One subrequest, on the primary: an agent made a moment ago is on it. */
export async function madeBelow(
  r: Reads,
  personId: number,
  before: MadeAt | null,
  limit: number,
): Promise<{
  readonly agents: readonly MadeBelow[];
  readonly next: MadeAt | null;
}> {
  const n = Math.min(limit, MAX_LOOKUP);
  const [rows] = await primary(r, [
    madeBelowQuery(personId, before, n),
  ] as const);
  const agents = rows.slice(0, n).map((a) => ({
    id: a.id,
    login: `${a.owner}/${a.name}`,
    createdAt: a.created_at,
    revoked: a.revoked === 1,
  }));
  const last = agents.at(-1);
  return {
    agents,
    next:
      rows.length > n && last !== undefined
        ? { at: last.createdAt ?? 0, id: last.id }
        : null,
  };
}
