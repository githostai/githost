// Whom each account or organization blocks (migrations/directory/, `blocks`): a copy of its Tenant's list, written by
// the Tenant as it changes (blocks-tell.ts there), for whoever has to know without asking that Tenant.
import {
  primary,
  query,
  write,
  type Query,
  type Reads,
  type Writer,
} from "./d1.ts";
import { isAgentId } from "./read.ts";

/** Some of an owner's blocks, as its Tenant has them now. */
export interface BlocksNow {
  /** Those it blocks. */
  readonly blocked: readonly number[];
  /** Those it doesn't any more. */
  readonly unblocked: readonly number[];
}

/** Make the copy of these of `ownerId`'s blocks as `now` says; the rest stay as they are. Again changes nothing. One subrequest. */
export async function setBlocks(
  w: Writer,
  ownerId: number,
  now: BlocksNow,
): Promise<void> {
  await write(w, [
    {
      sql: "INSERT OR IGNORE INTO blocks (owner_id, blocked_id) SELECT ?, value FROM json_each(?)",
      params: [ownerId, JSON.stringify(now.blocked)],
    },
    {
      sql: "DELETE FROM blocks WHERE owner_id = ? AND blocked_id IN (SELECT value FROM json_each(?))",
      params: [ownerId, JSON.stringify(now.unblocked)],
    },
  ]);
}

/** The furthest blockedAmong goes up from an agent: past the longest chain a seal carries. */
const MAX_UP = 64;

/**
 * blockedAmong's query. Each actor, whoever made it, whoever made those, and the owner of each agent on the way. An
 * account that blocks nobody, as nearly every one, reads one row of blocks and goes no further.
 */
export function blockedAmongQuery(
  accountId: number,
  actors: readonly number[],
): Query<{ actor: number }[]> {
  return {
    sql:
      "WITH RECURSIVE root (id) AS (" +
      (isAgentId(accountId)
        ? "SELECT owner_id FROM agents WHERE id = ?1"
        : "SELECT ?1") +
      "), up (actor, id, depth) AS (" +
      "SELECT value, value, 0 FROM json_each(?2) " +
      "WHERE EXISTS (SELECT 1 FROM blocks WHERE owner_id = (SELECT id FROM root)) " +
      "UNION ALL SELECT up.actor, g.maker_id, up.depth + 1 FROM up JOIN agents g ON g.id = up.id " +
      "WHERE g.maker_id IS NOT NULL AND up.depth < ?3) " +
      "SELECT DISTINCT up.actor FROM up LEFT JOIN agents g ON g.id = up.id " +
      "WHERE EXISTS (SELECT 1 FROM blocks b WHERE b.owner_id = (SELECT id FROM root) " +
      "AND b.blocked_id IN (up.id, g.owner_id))",
    params: [accountId, JSON.stringify([...new Set(actors)]), MAX_UP],
  };
}

/**
 * Of `actors`, those blocked by the person or organization that `accountId` is or, an agent, belongs to: blocked
 * themselves, or an agent made by somebody who is, however far up, or owned by them. One subrequest, however many;
 * none for none.
 */
export async function blockedAmong(
  r: Reads,
  accountId: number,
  actors: readonly number[],
): Promise<ReadonlySet<number>> {
  if (actors.length === 0) return new Set();
  const rows = await query(r, blockedAmongQuery(accountId, actors));
  return new Set(rows.map((x) => x.actor));
}

/**
 * blockedAmong as the primary has it: for what's decided once, just after a block. A replica may not have the block yet,
 * and nothing would ask again. One subrequest; none for none.
 */
export async function blockedAmongLatest(
  r: Reads,
  accountId: number,
  actors: readonly number[],
): Promise<ReadonlySet<number>> {
  if (actors.length === 0) return new Set();
  const [rows] = await primary(r, [blockedAmongQuery(accountId, actors)]);
  return new Set(rows.map((x) => x.actor));
}

/** Where a message's recipient stands in the directory (messageEnds). */
export interface MessageEnds {
  /** The recipient's root: a person's is its own id, an agent's its owner's. */
  readonly root: number;
  /** The recipient's root blocks the sender, as blockedAmong has it. */
  readonly blocked: boolean;
}

/**
 * Whether a message reaches the account, its root, and whether that one blocks `senderId`: anyone may message any person
 * or agent (#105). Undefined for an organization, a revoked agent, or no such account. A retired agent has its
 * root still: its Inbox passes a message on. One query.
 */
export async function messageEnds(
  r: Reads,
  id: number,
  senderId: number,
): Promise<MessageEnds | undefined> {
  const blocked = blockedAmongQuery(id, [senderId]);
  const [row] = await query<{ root: number; blocked: number }>(r, {
    sql:
      "SELECT " +
      (isAgentId(id) ? "a.owner_id" : "a.id") +
      ` AS root, EXISTS (${blocked.sql}) AS blocked FROM ` +
      (isAgentId(id)
        ? "agents a WHERE a.id = ?1 AND (a.revoked = 0 OR a.retired_at IS NOT NULL)"
        : "accounts a WHERE a.id = ?1 AND a.type = 'User'"),
    params: blocked.params,
  });
  return row === undefined
    ? undefined
    : { root: row.root, blocked: row.blocked === 1 };
}
