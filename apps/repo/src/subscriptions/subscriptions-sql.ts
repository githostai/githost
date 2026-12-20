// The subscriptions aspect's table (migrations/repo-subscriptions).
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/repo-subscriptions/0001-repo-subscriptions.sql";
import migration0002 from "../../migrations/repo-subscriptions/0002-ended.sql";
import migration0003 from "../../migrations/repo-subscriptions/0003-count.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Subscriptions from "./subscriptions.ts";

const subscriptionsMigrations: readonly Migration[] = [
  {
    aspect: "repo-subscriptions",
    version: 1,
    name: "repo-subscriptions",
    sql: migration0001,
  },
  {
    aspect: "repo-subscriptions",
    version: 2,
    name: "ended",
    sql: migration0002,
  },
  {
    aspect: "repo-subscriptions",
    version: 3,
    name: "count",
    sql: migration0003,
  },
];

/** Since when the account watches; undefined: it doesn't. */
function selectSubscribedAt(
  sql: SqlStorage,
  accountId: number,
): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM repo_subscriptions WHERE account_id = ? AND ended IS NULL",
      accountId,
    )
    .toArray()[0]?.at;
}

/** Watch; one already watching keeps when it began. */
function insertSubscriber(
  sql: SqlStorage,
  accountId: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_subscriptions (account_id, at) VALUES (?, ?) " +
      "ON CONFLICT (account_id) DO UPDATE SET at = excluded.at, ended = NULL WHERE ended IS NOT NULL",
    accountId,
    now,
  );
}

/**
 * Stop watching, unless the watch began after `at` (a late delete leaves one begun since): whether
 * it stopped. Safe to repeat. The row stays, ended: what they were told may quote words changed later.
 */
function endSubscriber(
  sql: SqlStorage,
  accountId: number,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE repo_subscriptions SET ended = ? WHERE account_id = ? AND at <= ? AND ended IS NULL RETURNING account_id",
        at,
        accountId,
        at,
      )
      .toArray().length > 0
  );
}

/** Watchers by account after `after`, at most `limit`. */
function selectSubscribers(
  sql: SqlStorage,
  after: number,
  limit: number,
  skip = 0,
): Subscriptions.Subscriber[] {
  return sql
    .exec<{ accountId: number; at: number }>(
      "SELECT account_id AS accountId, at FROM repo_subscriptions INDEXED BY repo_subscriptions_watching " +
        "WHERE ended IS NULL AND account_id > ? " +
        "ORDER BY account_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

/** GitHub's subscribers_count: how many watch. One row. */
function selectSubscriberCount(sql: SqlStorage): number {
  return (
    sql
      .exec<{ watching: number }>(
        "SELECT watching FROM repo_subscription_count WHERE one = 1",
      )
      .toArray()[0]?.watching ?? 0
  );
}

/** Whether anyone watches; `ever`: or did. */
function anyoneWatching(sql: SqlStorage, ever: boolean): boolean {
  return (
    sql
      .exec(
        ever
          ? "SELECT 1 FROM repo_subscriptions LIMIT 1"
          : "SELECT 1 FROM repo_subscriptions INDEXED BY repo_subscriptions_watching WHERE ended IS NULL LIMIT 1",
      )
      .toArray().length > 0
  );
}

/** Everyone who watches or ever did, by account after `after`, at most `limit`. */
function selectEverWatching(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM repo_subscriptions WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

export {
  anyoneWatching as any,
  endSubscriber as end,
  insertSubscriber as insert,
  selectEverWatching as everPage,
  selectSubscribedAt as selectAt,
  selectSubscriberCount as count,
  selectSubscribers as page,
  subscriptionsMigrations as migrations,
};
