// The asked-for aspect's tables (migrations/asked-for): an entry an agent in FTS5, and which are an issue's title.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/asked-for/0001-tables.sql";
import type * as AskedFor from "./asked-for.ts";

const askedForMigrations: readonly Migration[] = [
  { aspect: "asked-for", version: 1, name: "tables", sql: migration0001 },
];

function selectEntry(
  sql: SqlStorage,
  accountId: number,
): AskedFor.Entry | undefined {
  return sql
    .exec<{ asked: string; chain: string }>(
      "SELECT asked, chain FROM asked_for WHERE rowid = ?",
      accountId,
    )
    .toArray()[0];
}

function selectOnIssue(
  sql: SqlStorage,
  accountId: number,
): AskedFor.OnIssue | undefined {
  return sql
    .exec<{ repoId: number; number: number; title: string; named: string }>(
      "SELECT repo_id AS repoId, number, title, named FROM asked_for_issue WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** The goal it has or last finished, as its listing row says it; undefined with none, or no row. */
function selectGoal(sql: SqlStorage, accountId: number): string | undefined {
  return sql
    .exec<{ goal: string }>(
      "SELECT goal_sentence AS goal FROM agent_listing WHERE account_id = ? AND goal_state <> 'cleared' AND goal_sentence <> ''",
      accountId,
    )
    .toArray()[0]?.goal;
}

/** The issue that `goal` names in one of this owner's repositories, its title '' until it's told; undefined for another owner's. */
function selectNamed(
  sql: SqlStorage,
  ownerId: number,
  goal: string,
  { owner, name, number }: AskedFor.Named,
): AskedFor.OnIssue | undefined {
  return sql
    .exec<{ repoId: number; number: number; title: string; named: string }>(
      "SELECT r.repo_id AS repoId, CAST(?1 AS INTEGER) AS number, COALESCE(v.title, '') AS title, ?2 AS named " +
        "FROM accounts o CROSS JOIN repos r ON r.owner_id = o.account_id AND r.name_lc = lower(?3) " +
        "LEFT JOIN reviews v ON v.repo_id = r.repo_id AND v.number = ?1 " +
        "WHERE o.account_id = ?4 AND lower(o.login) = ?5",
      number,
      goal,
      name,
      ownerId,
      owner,
    )
    .toArray()[0];
}

/** Its entry as it stands now, replacing what it had. */
function put(
  sql: SqlStorage,
  accountId: number,
  entry: AskedFor.Entry,
  on: AskedFor.OnIssue | undefined,
): void {
  remove(sql, accountId);
  sql.exec(
    "INSERT INTO asked_for (rowid, asked, chain) VALUES (?, ?, ?)",
    accountId,
    entry.asked,
    entry.chain,
  );
  if (on !== undefined)
    sql.exec(
      "INSERT INTO asked_for_issue (account_id, repo_id, number, title, named) VALUES (?, ?, ?, ?, ?)",
      accountId,
      on.repoId,
      on.number,
      on.title,
      on.named,
    );
}

function remove(sql: SqlStorage, accountId: number): void {
  sql.exec("DELETE FROM asked_for WHERE rowid = ?", accountId);
  sql.exec("DELETE FROM asked_for_issue WHERE account_id = ?", accountId);
}

/**
 * The issue `number` of `repoId`, or every one of its issues (null), changed, went or came back: the words of each agent
 * whose goal it is are its title as `reviews` holds it now, and none while it's gone. What's held there decides, never
 * the delivery, which may be an older one.
 */
function retitle(sql: SqlStorage, repoId: number, number: number | null): void {
  const stale = sql
    .exec<{ id: number; title: string }>(
      "SELECT i.account_id AS id, COALESCE(v.title, '') AS title FROM asked_for_issue i " +
        "LEFT JOIN reviews v ON v.repo_id = i.repo_id AND v.number = i.number WHERE i.repo_id = ? " +
        (number === null ? "" : "AND i.number = ? ") +
        "AND i.title <> COALESCE(v.title, '')",
      repoId,
      ...(number === null ? [] : [number]),
    )
    .toArray();
  for (const { id, title } of stale) {
    sql.exec(
      "UPDATE asked_for_issue SET title = ? WHERE account_id = ?",
      title,
      id,
    );
    sql.exec("UPDATE asked_for SET asked = ? WHERE rowid = ?", title, id);
  }
}

type Matched = {
  readonly accountId: number;
  /** The repository of the issue whose title matched; null where the goal's own words did. */
  readonly repoId: number | null;
  /** When it was asked. */
  readonly at: number;
};

/** The agents whose entry matches: at most `limit`, the newest made. */
const matching = (
  sql: SqlStorage,
  match: string,
  limit: number,
): readonly Matched[] =>
  sql
    .exec<Matched>(
      "SELECT asked_for.rowid AS accountId, i.repo_id AS repoId, COALESCE(l.goal_set_at, 0) AS at FROM asked_for " +
        "CROSS JOIN agent_listing l ON l.account_id = asked_for.rowid " +
        "LEFT JOIN asked_for_issue i ON i.account_id = asked_for.rowid " +
        "WHERE asked_for MATCH ? ORDER BY asked_for.rowid DESC LIMIT ?",
      match,
      limit,
    )
    .toArray();

/** Those of `ids` whose entry matches. */
const matchingOf = (
  sql: SqlStorage,
  match: string,
  ids: readonly number[],
): readonly number[] =>
  sql
    .exec<{ id: number }>(
      "SELECT rowid AS id FROM asked_for WHERE asked_for MATCH ? AND rowid IN (SELECT value FROM json_each(?))",
      match,
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => r.id);

export {
  askedForMigrations as migrations,
  matching,
  matchingOf,
  put,
  remove,
  retitle,
  selectEntry,
  selectGoal,
  selectNamed,
  selectOnIssue,
};
