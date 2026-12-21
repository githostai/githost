// Accounts' tables in the directory: accounts, owner_redirects,
// tenants, account_tenants and id_blocks. auth is their one writer, and this its one module. Each
// write is one `write()` batch (one subrequest, one transaction), so a claim, its tenant and the
// redirect it ends land together or not at all. `login_lc UNIQUE` decides a login: a create that
// loses a race gets a Conflict on accounts.login_lc and writes nothing.

import { write, type Query, type Writer } from "./d1.ts";
import {
  AGENT_IDS,
  BLOCK_SIZE,
  blockOf,
  MAX_ID_BLOCKS,
  MAX_LOOKUP,
  TooMany,
  type AccountType,
} from "./read.ts";

/** A new top-level account. */
export interface AccountDef {
  readonly login: string;
  readonly type: AccountType;
  /** Who made it (a display copy); none for a first account or the instance's own. */
  readonly creatorId?: number | undefined;
  /** A sign-in join's key for a person's claim. */
  readonly joinKey?: string | undefined;
  /**
   * At most this many live accounts of this type by `creatorId`, this one included: the claim
   * counts and inserts in one statement, so creates at once can't pass it together.
   */
  readonly maxByCreator?: number | undefined;
  /**
   * Its ids on the instances it was restored from, oldest first (migrations/directory/0022): an
   * instance restore's alone. A commit's noreply address may name it by one of them.
   */
  readonly formerIds?: readonly number[] | undefined;
}

/** A capped claim found its creator at the cap (AccountDef.maxByCreator): nothing was written. */
export class TooManyMade extends Error {
  override name = "TooManyMade";
  readonly max: number;
  constructor(max: number) {
    super("already at " + String(max));
    this.max = max;
  }
}

/** The claim's condition: no cap, or the creator under it. */
function underCap(a: AccountDef): { sql: string; params: unknown[] } {
  if (a.maxByCreator === undefined || a.creatorId === undefined)
    return { sql: "1", params: [] };
  return {
    sql: "(SELECT count(*) FROM accounts WHERE creator_id = ? AND type = ? AND retired_at IS NULL) < ?",
    params: [a.creatorId, a.type, a.maxByCreator],
  };
}

// The accounts export is a read, so it lives with the reads; named here too for the writers'.
export { EXPORT_PAGE, exportAccounts } from "./read.ts";

const lc = (s: string): string => s.toLowerCase();

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

// ---- queries ----

/** Former ids as the column keeps them: a JSON array, or null for none. */
const formerIdsText = (ids: readonly number[] | undefined): string | null =>
  ids === undefined || ids.length === 0 ? null : JSON.stringify(ids);

/** A create or rename at a login that an old one redirects from takes the login: the redirect ends. */
function endRedirectQuery(
  loginLc: string,
  cap: { sql: string; params: unknown[] } = { sql: "1", params: [] },
): Query<{ account_id: number }[]> {
  return {
    sql:
      "DELETE FROM owner_redirects WHERE login_lc = ? AND " +
      cap.sql +
      " RETURNING account_id",
    params: [loginLc, ...cap.params],
  };
}

function insertAccountQuery(
  a: AccountDef,
  at: number,
): Query<{ id: number }[]> {
  const cap = underCap(a);
  return {
    sql:
      "INSERT INTO accounts (login, login_lc, type, created_at, creator_id, join_key, former_ids) " +
      "SELECT ?, ?, ?, ?, ?, ?, ? WHERE " +
      cap.sql +
      " RETURNING id",
    params: [
      a.login,
      lc(a.login),
      a.type,
      at,
      a.creatorId ?? null,
      a.joinKey ?? null,
      formerIdsText(a.formerIds),
      ...cap.params,
    ],
  };
}

/** A person or an organization is its own tenant; found by login, so no id crosses statements. */
function insertAccountTenantQuery(
  loginLc: string,
): Query<{ id: number; tenant: number }[]> {
  return {
    sql:
      "INSERT INTO account_tenants (id, tenant) " +
      "SELECT id, id FROM accounts WHERE login_lc = ? RETURNING id, tenant",
    params: [loginLc],
  };
}

function insertTenantQuery(loginLc: string): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO tenants (id, kind) " +
      "SELECT id, CASE type WHEN 'Organization' THEN 'org' ELSE 'person' END " +
      "FROM accounts WHERE login_lc = ? RETURNING id",
    params: [loginLc],
  };
}

// ---- operations ----

/**
 * Claim a login (any case) for a new person or organization, with its tenant (its own id), and end
 * any redirect from that login. One subrequest. Throws Conflict (on accounts.login_lc) when the
 * login is taken, with nothing written.
 */
export async function createAccount(
  w: Writer,
  a: AccountDef,
  at = Date.now(),
): Promise<{ id: number; tenant: number }> {
  const l = lc(a.login);
  const [, [made], [t]] = await write(w, [
    endRedirectQuery(l, underCap(a)),
    insertAccountQuery(a, at),
    insertAccountTenantQuery(l),
    insertTenantQuery(l),
  ] as const);
  if (made === undefined && a.maxByCreator !== undefined)
    throw new TooManyMade(a.maxByCreator);
  if (made === undefined || t === undefined)
    throw new Error("account insert returned no row");
  return { id: made.id, tenant: t.tenant };
}

/**
 * Rename an account: its login, login_lc and login_v + 1, a redirect from the old login, and the
 * end of any redirect at the new one. One subrequest. The new login_v, or undefined when there's
 * no such live account or it already goes by `login` (so a repeated call changes nothing). Throws
 * Conflict (on accounts.login_lc) when another account has the login.
 */
export async function renameAccount(
  w: Writer,
  id: number,
  login: string,
  at = Date.now(),
): Promise<number | undefined> {
  const l = lc(login);
  // Each statement holds only while the rename is still to do, so a repeated call writes nothing.
  const toDo = "id = ? AND retired_at IS NULL AND login != ?";
  const [, , [renamed]] = await write(w, [
    statement<{ account_id: number }[]>({
      sql:
        "DELETE FROM owner_redirects WHERE login_lc = ? " +
        "AND EXISTS (SELECT 1 FROM accounts WHERE " +
        toDo +
        ") RETURNING account_id",
      params: [l, id, login],
    }),
    // Before the update, while the row still has the old login; a change of case needs none.
    statement<{ account_id: number }[]>({
      sql:
        "INSERT INTO owner_redirects (login_lc, account_id, at) " +
        "SELECT login_lc, id, ? FROM accounts WHERE " +
        toDo +
        " AND login_lc != ? RETURNING account_id",
      params: [at, id, login, l],
    }),
    statement<{ login_v: number }[]>({
      sql:
        "UPDATE accounts SET login = ?, login_lc = ?, login_v = login_v + 1 WHERE " +
        toDo +
        " RETURNING login_v",
      params: [login, l, id, login],
    }),
  ] as const);
  return renamed?.login_v;
}

/** Mark an account's credentials revoked (or live again), a listing copy. One subrequest. Whether it changed. */
export async function setRevoked(
  w: Writer,
  id: number,
  revoked: boolean,
): Promise<boolean> {
  const v = revoked ? 1 : 0;
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE accounts SET revoked = ? WHERE id = ? AND revoked != ? RETURNING id",
      params: [v, id, v],
    }),
  ]);
  return rows.length > 0;
}

/**
 * Mark a person a site administrator (or not), a display copy of auth's Account row. One
 * subrequest. Whether it changed.
 */
export async function setSiteAdmin(
  w: Writer,
  id: number,
  siteAdmin: boolean,
): Promise<boolean> {
  const v = siteAdmin ? 1 : 0;
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE accounts SET site_admin = ? WHERE id = ? AND site_admin != ? RETURNING id",
      params: [v, id, v],
    }),
  ]);
  return rows.length > 0;
}

/**
 * Accounts that move up to a new creator (theirs retired), a display copy; at most MAX_LOOKUP
 * (TooMany above it). One subrequest, none for an empty list. How many changed.
 */
export async function setCreator(
  w: Writer,
  ids: readonly number[],
  creatorId: number,
): Promise<number> {
  if (ids.length === 0) return 0;
  if (ids.length > MAX_LOOKUP) throw new TooMany(ids.length);
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "UPDATE accounts SET creator_id = ? " +
        "WHERE id IN (SELECT value FROM json_each(?)) AND creator_id IS NOT ? RETURNING id",
      params: [creatorId, JSON.stringify(ids), creatorId],
    }),
  ]);
  return rows.length;
}

/**
 * Retire an account: revoked, retired_at, and its login freed (login_lc becomes `<login>#<id>`, which
 * no login can be), so the name can be claimed again. Never undone. One subrequest. Whether it
 * changed (false when already retired or absent).
 */
export async function setRetired(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "UPDATE accounts SET revoked = 1, retired_at = ?, login_lc = login_lc || '#' || id " +
        "WHERE id = ? AND retired_at IS NULL RETURNING id",
      params: [at, id],
    }),
  ]);
  return rows.length > 0;
}

/**
 * Mark an organization deleted, restorable until `until` (githost/githost#362), a copy of its auth
 * Account's mark: from now its login resolves to nothing and none of its repositories is found
 * (read.ts). The row stays, holding its login. The same mark again changes nothing; a later
 * deletion's replaces one whose clearing was lost. One subrequest.
 * Whether it changed.
 */
export async function markOrgDeleted(
  w: Writer,
  id: number,
  mark: { readonly at: number; readonly by: number; readonly until: number },
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "UPDATE accounts SET deleted_at = ?, deleted_by = ?, restorable_until = ? " +
        "WHERE id = ? AND type = 'Organization' AND deleted_at IS NOT ? RETURNING id",
      params: [mark.at, mark.by, mark.until, id, mark.at],
    }),
  ]);
  return rows.length > 0;
}

/** A restored organization: its login and repositories are found again. One subrequest. Whether it changed. */
export async function clearOrgDeleted(w: Writer, id: number): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "UPDATE accounts SET deleted_at = NULL, deleted_by = NULL, restorable_until = NULL " +
        "WHERE id = ? AND deleted_at IS NOT NULL RETURNING id",
      params: [id],
    }),
  ]);
  return rows.length > 0;
}

/** An owned agents' id block: ids first..last, all the owner's. */
export interface IdBlock {
  readonly block: number;
  readonly first: number;
  readonly last: number;
}

/**
 * Take a new block of BLOCK_SIZE owned agents' ids for `ownerId`, recorded before any id from it is
 * handed out, so a lost answer wastes a block and never reuses one (a retry takes another). One
 * subrequest. Undefined when the owner isn't a live account.
 */
export async function takeIdBlock(
  w: Writer,
  ownerId: number,
): Promise<IdBlock | undefined> {
  const [[row]] = await write(w, [
    statement<{ b: number }[]>({
      sql:
        "INSERT INTO id_blocks (owner_id) " +
        "SELECT id FROM accounts WHERE id = ? AND retired_at IS NULL RETURNING b",
      params: [ownerId],
    }),
  ]);
  if (row === undefined) return undefined;
  // Past the last block an id would outgrow GraphQL's Int (read.ts, AGENT_IDS): refused, never wrapped.
  if (row.b >= MAX_ID_BLOCKS)
    throw new Error(
      `every agent id is given out: ${String(MAX_ID_BLOCKS)} blocks of ${String(BLOCK_SIZE)}`,
    );
  const first = AGENT_IDS + row.b * BLOCK_SIZE;
  return { block: row.b, first, last: first + BLOCK_SIZE - 1 };
}

/** The highest ids a backup holds, a person's or an organization's and an owned agent's: 0 for none. */
export interface IdsAbove {
  readonly account: number;
  readonly agent: number;
}

/** A login no account can have (a space), for the row that raises the next id and is gone with it. */
const MARK_LOGIN = " ids above";

/**
 * After an instance restore, every new id is above the backup's (githost#197): a person's or an
 * organization's past `above.account`, an owned agent's in a block past `above.agent`'s. A commit's
 * noreply address names its author by id, and an account restored keeps its old ids as former ones,
 * so none of those may ever be someone new's own. AUTOINCREMENT never gives an id at or below the
 * highest it has seen, so a row put at that id and taken out again in the same batch raises it: an id
 * already given stays as it is (a real row's ignores the insert, and the delete finds only the mark),
 * and one below the highest leaves it there. Asked again, or for less, it changes nothing. One
 * subrequest.
 */
export async function raiseIds(w: Writer, above: IdsAbove): Promise<void> {
  const block = above.agent >= AGENT_IDS ? blockOf(above.agent) : 0;
  await write(w, [
    statement({
      sql:
        "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) " +
        "VALUES (?1, ?2, ?2, 'User', 0)",
      params: [above.account, MARK_LOGIN],
    }),
    statement({
      sql: "DELETE FROM accounts WHERE login_lc = ?",
      params: [MARK_LOGIN],
    }),
    statement({
      sql: "INSERT OR IGNORE INTO id_blocks (b, owner_id) VALUES (?, 0)",
      params: [block],
    }),
    statement({
      sql: "DELETE FROM id_blocks WHERE b = ? AND owner_id = 0",
      params: [block],
    }),
  ]);
}

/** An owned agent's name, as its owner's object holds it. */
export interface AgentName {
  readonly id: number;
  readonly ownerId: number;
  readonly name: string;
  /** Who made it: an agent, or the person its chain starts from (a display copy, for standIns). */
  readonly makerId?: number | undefined;
  /** A placeholder for an identity from before githost (auth's POST /agents/placeholders): for good. */
  readonly placeholder?: boolean | undefined;
  /** Its ids on the instances it was restored from, oldest first: an instance restore's (githost#197). */
  readonly formerIds?: readonly number[] | undefined;
}

/**
 * Copy an owned agent's name into the display index: an
 * upsert, so a retried create, or a rename, writes it again. Its retirement, its mark and when it
 * was first copied (`at`, its creation) are left as they are. One subrequest. The row as written.
 */
export async function putAgent(
  w: Writer,
  a: AgentName,
  at = Date.now(),
): Promise<AgentName> {
  if (a.id < AGENT_IDS)
    throw new RangeError("not an owned agent's id: " + String(a.id));
  const [[row]] = await write(w, [
    statement<{ id: number; owner_id: number; name: string }[]>({
      sql:
        "INSERT INTO agents (id, owner_id, name, name_lc, created_at, maker_id, placeholder, former_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET owner_id = excluded.owner_id, name = excluded.name, " +
        "name_lc = excluded.name_lc, maker_id = COALESCE(excluded.maker_id, maker_id), " +
        "placeholder = MAX(placeholder, excluded.placeholder), " +
        "former_ids = COALESCE(excluded.former_ids, former_ids) " +
        "RETURNING id, owner_id, name",
      params: [
        a.id,
        a.ownerId,
        a.name,
        lc(a.name),
        at,
        a.makerId ?? null,
        a.placeholder === true ? 1 : 0,
        formerIdsText(a.formerIds),
      ],
    }),
  ]);
  if (row === undefined)
    throw new Error("putAgent: the upsert returned no row");
  return { id: row.id, ownerId: row.owner_id, name: row.name };
}

/**
 * Mark an owned agent retired in the display index; its row stays, so history still names it.
 * Never undone. One subrequest. Whether it changed (false when already retired or absent).
 */
export async function retireAgent(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE agents SET retired_at = ? WHERE id = ? AND retired_at IS NULL RETURNING id",
      params: [at, id],
    }),
  ]);
  return rows.length > 0;
}

/** An owned agent's mark, as its owner's list holds it: revoked or not, retired or not, as of `at`. */
export interface AgentMark {
  readonly revoked: boolean;
  readonly retired: boolean;
  /** Who made it, as it stands then: an adoption or its maker's retirement changes it. */
  readonly makerId?: number | undefined;
  /** The agent's clock at the mark: an older mark than the row's changes nothing. */
  readonly at: number;
}

/**
 * Copy an owned agent's mark into the display index: whether it's revoked (or live again) and,
 * once, when it retired. Ordered by the mark's time, so a late older mark never undoes a newer one,
 * and idempotent, so a retried saga step writes the same. Retirement is never undone. One
 * subrequest. Whether the row took the mark (false when the row is absent or holds a newer one).
 */
export async function markAgent(
  w: Writer,
  id: number,
  mark: AgentMark,
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "UPDATE agents SET revoked = ?, mark_at = ?, maker_id = COALESCE(?, maker_id), " +
        "retired_at = CASE WHEN ? = 1 THEN COALESCE(retired_at, ?) ELSE retired_at END " +
        "WHERE id = ? AND mark_at <= ? RETURNING id",
      params: [
        mark.revoked ? 1 : 0,
        mark.at,
        mark.makerId ?? null,
        mark.retired ? 1 : 0,
        mark.at,
        id,
        mark.at,
      ],
    }),
  ]);
  return rows.length > 0;
}

// ---- join keys ----

/** A live account's id, type and join key (null once taken over, or never set), by login. */
export interface JoinKeyRow {
  id: number;
  type: AccountType;
  join_key: string | null;
}

/**
 * The live account at `login` (any case) with its join key, for a join that met Conflict on its
 * own claim. Run it on the primary (`primary`), since the claim may have just been made. Kept off
 * DirectoryAccount: no front reads it.
 */
export function joinKeyByLoginQuery(login: string): Query<JoinKeyRow[]> {
  return {
    sql: "SELECT id, type, join_key FROM accounts WHERE login_lc = ? AND retired_at IS NULL",
    params: [lc(login)],
  };
}

/**
 * Take over the claim at `login` that `key` made: clears its key, so a sweep can no longer free it,
 * and only if the key still matches, so a sweep that freed it first leaves nothing to take (the
 * join claims the login afresh). One subrequest. The account, or undefined when there is no such
 * claim.
 */
export async function takeJoinClaim(
  w: Writer,
  login: string,
  key: string,
): Promise<{ id: number; type: AccountType } | undefined> {
  const [[row]] = await write(w, [
    statement<{ id: number; type: AccountType }[]>({
      sql:
        "UPDATE accounts SET join_key = NULL " +
        "WHERE login_lc = ? AND join_key = ? AND retired_at IS NULL RETURNING id, type",
      params: [lc(login), key],
    }),
  ]);
  return row === undefined ? undefined : { id: row.id, type: row.type };
}

/** An abandoned claim the sweep may free: still keyed, and nothing hangs from it yet. */
const RELEASABLE =
  "join_key IN (SELECT value FROM json_each(?)) AND retired_at IS NULL " +
  "AND NOT EXISTS (SELECT 1 FROM repos WHERE repos.owner_id = accounts.id) " +
  "AND NOT EXISTS (SELECT 1 FROM id_blocks WHERE id_blocks.owner_id = accounts.id) " +
  "AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.creator_id = accounts.id)";

/**
 * Free the claims that joins never came back for: each account still carrying one of `keys`, with
 * what createAccount made with it (its tenant), so its login can be claimed again. A claim that
 * was taken over (key cleared), or that something already hangs from (a repository, an agent
 * block, an account it made), is left alone. At most MAX_LOOKUP keys (TooMany above it). One
 * subrequest, none for an empty list. The ids freed. A redirect the claim ended stays ended.
 */
export async function releaseJoinClaims(
  w: Writer,
  keys: readonly string[],
): Promise<number[]> {
  if (keys.length === 0) return [];
  if (keys.length > MAX_LOOKUP) throw new TooMany(keys.length);
  const k = JSON.stringify(keys);
  const of = "id IN (SELECT id FROM accounts WHERE " + RELEASABLE + ")";
  const [, , freed] = await write(w, [
    statement<never[]>({ sql: "DELETE FROM tenants WHERE " + of, params: [k] }),
    statement<never[]>({
      sql: "DELETE FROM account_tenants WHERE " + of,
      params: [k],
    }),
    statement<{ id: number }[]>({
      sql: "DELETE FROM accounts WHERE " + RELEASABLE + " RETURNING id",
      params: [k],
    }),
  ] as const);
  return freed.map((r) => r.id);
}

/** What keeps an account in the directory, when it's asked to go because nobody ever used it. */
export interface AccountHeld {
  /** Repositories, those deleted and still restorable included. */
  readonly repos: boolean;
  /** Agents, or ids set aside for them. */
  readonly agents: boolean;
  /** Projects, or a number one once had. */
  readonly projects: boolean;
  /** Organizations it made or owns. */
  readonly organizations: boolean;
  /** Ids on the instance it was restored from, which commits may name it by. */
  readonly formerIds: boolean;
  readonly siteAdmin: boolean;
}

/** One condition for each thing an account can hold, on `accounts` as the row in question. */
const HELD: Readonly<Record<keyof AccountHeld, string>> = {
  repos: "EXISTS (SELECT 1 FROM repos WHERE repos.owner_id = accounts.id)",
  agents:
    "(EXISTS (SELECT 1 FROM id_blocks WHERE id_blocks.owner_id = accounts.id) " +
    "OR EXISTS (SELECT 1 FROM agents WHERE agents.owner_id = accounts.id))",
  projects:
    "(EXISTS (SELECT 1 FROM projects WHERE projects.owner_id = accounts.id) " +
    "OR EXISTS (SELECT 1 FROM project_numbers WHERE project_numbers.owner_id = accounts.id))",
  organizations:
    "(EXISTS (SELECT 1 FROM accounts c WHERE c.creator_id = accounts.id) " +
    "OR EXISTS (SELECT 1 FROM org_owners WHERE org_owners.account_id = accounts.id))",
  formerIds: "accounts.former_ids IS NOT NULL",
  siteAdmin: "accounts.site_admin = 1",
};

const HELD_KEYS = Object.keys(HELD) as (keyof AccountHeld)[];

/** A person's row that holds nothing. */
const UNUSED =
  "accounts.id = ? AND accounts.type = 'User' AND NOT (" +
  Object.values(HELD).join(" OR ") +
  ")";

/**
 * Take person `id` out of the directory, with their tenant and the old logins that led to them, so
 * the login can be claimed again: only while they hold nothing (AccountHeld), decided in the
 * statements that delete. Undefined once they're gone, by this call or one before it, so it can be
 * sent again; else what they hold. The id is never given to anyone else. One subrequest.
 */
export async function removeUnusedPerson(
  w: Writer,
  id: number,
): Promise<AccountHeld | undefined> {
  const of = "IN (SELECT id FROM accounts WHERE " + UNUSED + ")";
  const [, , , , [left]] = await write(w, [
    statement<never[]>({
      sql: "DELETE FROM owner_redirects WHERE account_id " + of,
      params: [id],
    }),
    statement<never[]>({
      sql: "DELETE FROM tenants WHERE id " + of,
      params: [id],
    }),
    statement<never[]>({
      sql: "DELETE FROM account_tenants WHERE id " + of,
      params: [id],
    }),
    // Last of the four: the others find the account by it.
    statement<never[]>({
      sql: "DELETE FROM accounts WHERE " + UNUSED,
      params: [id],
    }),
    statement<Record<keyof AccountHeld, number>[]>({
      sql:
        "SELECT " +
        HELD_KEYS.map((key) => HELD[key] + " AS " + key).join(", ") +
        " FROM accounts WHERE id = ?",
      params: [id],
    }),
  ] as const);
  if (left === undefined) return undefined;
  return {
    repos: left.repos === 1,
    agents: left.agents === 1,
    projects: left.projects === 1,
    organizations: left.organizations === 1,
    formerIds: left.formerIds === 1,
    siteAdmin: left.siteAdmin === 1,
  };
}
