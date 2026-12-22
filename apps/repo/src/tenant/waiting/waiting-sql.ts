// The waiting aspect's tables: whom an agent mentioned and hasn't heard from (mention_asked), and the keys it asked for
// (key_asked). Only this module writes them. Its other reads are of the review index, through an index this aspect adds to it
// (so its migrations apply after the reviews aspect's), and the timeline.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../../migrations/waiting/0002-tables.sql";
import migration0003 from "../../../migrations/waiting/0003-asks.sql";
import migration0004 from "../../../migrations/waiting/0004-keys.sql";
import type * as Waiting from "./waiting.ts";

const waitingMigrations: readonly Migration[] = [
  { aspect: "waiting", version: 2, name: "tables", sql: migration0002 },
  { aspect: "waiting", version: 3, name: "asks", sql: migration0003 },
  { aspect: "waiting", version: 4, name: "keys", sql: migration0004 },
];

/**
 * An agent mentioned `ids` on an issue or pull request: each again from `at`, and whether it said it
 * can't go on without their answer. Its latest word there says which.
 */
function ask(
  sql: SqlStorage,
  askerId: number,
  on: { readonly repoId: number; readonly number: number },
  ids: readonly number[],
  at: number,
  asks: boolean,
): void {
  sql.exec(
    "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) " +
      "SELECT ?, ?, ?, value, ?, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT DO UPDATE SET at = excluded.at, asks = excluded.asks",
    askerId,
    on.repoId,
    on.number,
    at,
    asks ? 1 : 0,
    JSON.stringify(ids),
  );
}

/** `accountId` wrote there: whoever had mentioned it has its answer. */
function answered(
  sql: SqlStorage,
  repoId: number,
  number: number,
  accountId: number,
): void {
  sql.exec(
    "DELETE FROM mention_asked WHERE repo_id = ? AND number = ? AND account_id = ?",
    repoId,
    number,
    accountId,
  );
}

/** Closed, or gone: nobody is waited for there. With no number, the whole repository. */
function drop(sql: SqlStorage, repoId: number, number: number | null): void {
  sql.exec(
    "DELETE FROM mention_asked WHERE repo_id = ?" +
      (number === null ? "" : " AND number = ?"),
    repoId,
    ...(number === null ? [] : [number]),
  );
}

type AskedRow = {
  readonly repoId: number;
  readonly number: number;
  readonly accountId: number;
  readonly at: number;
  /** 1 when the agent said it can't go on without their answer. */
  readonly asks: number;
};

/** Whom the agent mentioned since `since` and who haven't written there: at most `limit` of them. */
function selectAsked(
  sql: SqlStorage,
  askerId: number,
  since: number,
  limit: number,
): AskedRow[] {
  return sql
    .exec<AskedRow>(
      "SELECT repo_id AS repoId, number, account_id AS accountId, at, asks FROM mention_asked WHERE asker_id = ? AND at >= ? LIMIT ?",
      askerId,
      since,
      limit,
    )
    .toArray();
}

/** An agent's ask for a key, open or, with `on` null, over. */
function setKey(sql: SqlStorage, { agentId, ask, on }: Waiting.Key): void {
  if (on === null)
    sql
      .exec(
        "DELETE FROM key_asked WHERE agent_id = ? AND ask = ? RETURNING agent_id",
        agentId,
        ask,
      )
      .toArray();
  else
    sql
      .exec(
        "INSERT INTO key_asked (agent_id, ask, account_id, repo_id, at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT DO UPDATE SET account_id = excluded.account_id, at = excluded.at RETURNING agent_id",
        agentId,
        ask,
        on.account,
        on.repoId,
        on.at,
      )
      .toArray();
}

type KeyRow = {
  readonly ask: string;
  readonly accountId: number | null;
  readonly repoId: number | null;
  readonly at: number;
};

/** The keys the agent asked for since `since`: a few at most, as its asks are (Keys.MAX_ASKS). */
function selectKeys(sql: SqlStorage, agentId: number, since: number): KeyRow[] {
  return sql
    .exec<KeyRow>(
      "SELECT ask, account_id AS accountId, repo_id AS repoId, at FROM key_asked WHERE agent_id = ? AND at >= ? LIMIT 8",
      agentId,
      since,
    )
    .toArray();
}

/** The agent is gone, and asks for nothing. */
function dropKeys(sql: SqlStorage, agentId: number): void {
  sql
    .exec(
      "DELETE FROM key_asked WHERE agent_id = ? RETURNING agent_id",
      agentId,
    )
    .toArray();
}

/** Retention's page: at most `limit` of the keys asked for before `cutoff`. How many went. */
function pruneKeys(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM key_asked WHERE (agent_id, ask) IN " +
        "(SELECT agent_id, ask FROM key_asked WHERE at < ? LIMIT ?) RETURNING agent_id",
      cutoff,
      limit,
    )
    .toArray().length;
}

/** Retention's page: at most `limit` of those asked before `cutoff`. How many went. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM mention_asked WHERE (asker_id, repo_id, number, account_id) IN " +
        "(SELECT asker_id, repo_id, number, account_id FROM mention_asked WHERE at < ? LIMIT ?) " +
        "RETURNING number",
      cutoff,
      limit,
    )
    .toArray().length;
}

type PullRow = {
  readonly repoId: number;
  readonly number: number;
  /** The review index's waitingOn, as JSON. */
  readonly waitingOn: string;
  readonly checks: string | null;
  /** Its merge queue entry's state; null when it isn't queued. */
  readonly queue: string | null;
};

/** The newest `limit` of the author's open pull requests (reviews_author_open). */
function selectOpenPulls(
  sql: SqlStorage,
  authorId: number,
  limit: number,
): PullRow[] {
  return sql
    .exec<PullRow>(
      "SELECT v.repo_id AS repoId, v.number, json_extract(v.pull, '$.waitingOn') AS waitingOn, json_extract(v.pull, '$.checks') AS checks, " +
        "q.state AS queue FROM reviews v INDEXED BY reviews_author_open " +
        "LEFT JOIN review_queue q ON q.repo_id = v.repo_id AND q.number = v.number " +
        "WHERE v.author_id = ? AND v.kind = 'pull' AND v.state = 'open' AND v.pull IS NOT NULL " +
        "ORDER BY v.updated_at DESC LIMIT ?",
      authorId,
      limit,
    )
    .toArray();
}

type SpokeRow = {
  readonly otherId: number;
  readonly at: number;
  readonly direction: "sent" | "received";
  readonly asks: number;
};

/** The agent's newest `limit` messages since `since`, newest first. */
function selectSpoken(
  sql: SqlStorage,
  accountId: number,
  since: number,
  limit: number,
): SpokeRow[] {
  return sql
    .exec<SpokeRow>(
      "SELECT other_id AS otherId, at, direction, asks FROM timeline_message " +
        "WHERE account_id = ? AND at >= ? ORDER BY at DESC, seq DESC LIMIT ?",
      accountId,
      since,
      limit,
    )
    .toArray();
}

export {
  waitingMigrations as migrations,
  answered,
  ask,
  drop,
  dropKeys,
  prune,
  pruneKeys,
  selectAsked,
  selectKeys,
  selectOpenPulls,
  selectSpoken,
  setKey,
};
