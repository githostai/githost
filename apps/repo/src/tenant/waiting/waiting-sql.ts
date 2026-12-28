// The waiting aspect's tables: whom an agent mentioned and hasn't heard from (mention_asked), and the keys it asked for
// (key_asked). Only this module writes them. Its other reads are of the review index, through an index this aspect adds to it
// (so its migrations apply after the reviews aspect's), and the timeline.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../../migrations/waiting/0002-tables.sql";
import migration0003 from "../../../migrations/waiting/0003-asks.sql";
import migration0004 from "../../../migrations/waiting/0004-keys.sql";
import migration0005 from "../../../migrations/waiting/0005-keys-kept.sql";
import migration0006 from "../../../migrations/waiting/0006-questions-stand.sql";
import type * as Waiting from "./waiting.ts";

const waitingMigrations: readonly Migration[] = [
  { aspect: "waiting", version: 2, name: "tables", sql: migration0002 },
  { aspect: "waiting", version: 3, name: "asks", sql: migration0003 },
  { aspect: "waiting", version: 4, name: "keys", sql: migration0004 },
  { aspect: "waiting", version: 5, name: "keys-kept", sql: migration0005 },
  {
    aspect: "waiting",
    version: 6,
    name: "questions-stand",
    sql: migration0006,
  },
];

/**
 * An agent mentioned `ids` on an issue or pull request: each again from `at`. With `asks` true, it can't go on
 * without their answer; false, it takes back what it asked them there; undefined, it says neither, and a question
 * it asked them stands, from when it was asked (githost#886).
 */
function ask(
  sql: SqlStorage,
  askerId: number,
  on: { readonly repoId: number; readonly number: number },
  ids: readonly number[],
  at: number,
  asks: boolean | undefined,
): void {
  sql.exec(
    "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) " +
      "SELECT ?, ?, ?, value, ?, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT DO UPDATE SET at = excluded.at, asks = excluded.asks" +
      (asks === undefined ? " WHERE asks = 0" : ""),
    askerId,
    on.repoId,
    on.number,
    at,
    asks === true ? 1 : 0,
    JSON.stringify(ids),
  );
}

/**
 * A person, `accountId`, answers what an agent asked there: the agents it named in the same comment are asked no more
 * (githost#1161). "@helper is right. @person, which day?" asks the person, and the helper has nothing to answer. What it
 * asked another person there stands, and so does what it asked an agent in a comment of its own. Before `answered`,
 * which ends the person's own.
 */
function answeredForAgents(
  sql: SqlStorage,
  repoId: number,
  number: number,
  accountId: number,
): void {
  sql.exec(
    "DELETE FROM mention_asked WHERE (asker_id, repo_id, number, account_id) IN (" +
      "SELECT o.asker_id, o.repo_id, o.number, o.account_id FROM mention_asked p INDEXED BY mention_asked_on " +
      "CROSS JOIN mention_asked o ON o.asker_id = p.asker_id AND o.repo_id = p.repo_id AND o.number = p.number " +
      "WHERE p.repo_id = ? AND p.number = ? AND p.account_id = ? AND p.asks = 1 " +
      "AND o.asks = 1 AND o.at = p.at AND o.account_id >= ?)",
    repoId,
    number,
    accountId,
    AGENT_IDS,
  );
}

/** `accountId` wrote there: whoever had mentioned it has its answer. Those that had asked it something, by id. */
function answered(
  sql: SqlStorage,
  repoId: number,
  number: number,
  accountId: number,
): readonly number[] {
  return sql
    .exec<{ askerId: number; asks: number }>(
      "DELETE FROM mention_asked WHERE repo_id = ? AND number = ? AND account_id = ? RETURNING asker_id AS askerId, asks",
      repoId,
      number,
      accountId,
    )
    .toArray()
    .flatMap((r) => (r.asks === 1 ? [r.askerId] : []));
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

/**
 * Whom the agent asked and who haven't written there, however long ago (mention_asked_open), the newest first; then whom it
 * mentioned since `since` without asking: at most `limit` of each.
 */
function selectAsked(
  sql: SqlStorage,
  askerId: number,
  since: number,
  limit: number,
): AskedRow[] {
  const columns =
    "SELECT repo_id AS repoId, number, account_id AS accountId, at, asks FROM mention_asked ";
  return [
    ...sql.exec<AskedRow>(
      columns +
        "INDEXED BY mention_asked_open WHERE asker_id = ? AND asks = 1 ORDER BY at DESC LIMIT ?",
      askerId,
      limit,
    ),
    ...sql.exec<AskedRow>(
      columns +
        "INDEXED BY mention_asked_said WHERE asker_id = ? AND at >= ? AND asks = 0 LIMIT ?",
      askerId,
      since,
      limit,
    ),
  ];
}

/** An agent's open questions here, the newest first: at most `limit`. */
function selectQuestionsOf(
  sql: SqlStorage,
  askerId: number,
  limit: number,
): Pick<AskedRow, "repoId" | "number" | "accountId">[] {
  return sql
    .exec<Pick<AskedRow, "repoId" | "number" | "accountId">>(
      "SELECT repo_id AS repoId, number, account_id AS accountId " +
        "FROM mention_asked INDEXED BY mention_asked_open WHERE asker_id = ? AND asks = 1 ORDER BY at DESC LIMIT ?",
      askerId,
      limit,
    )
    .toArray();
}

type OpenRow = {
  readonly askerId: number;
  /** When it asked. */
  readonly at: number;
};

/** At most `limit` of the agents that wait on `accountId`'s answer there, asked by `until`; `askerId`: that one alone. */
function selectAskers(
  sql: SqlStorage,
  on: Pick<AskedRow, "repoId" | "number" | "accountId">,
  askerId: number | null,
  until: number,
  limit: number,
): OpenRow[] {
  return sql
    .exec<OpenRow>(
      "SELECT asker_id AS askerId, at FROM mention_asked INDEXED BY mention_asked_on " +
        "WHERE repo_id = ? AND number = ? AND account_id = ? AND asks = 1 AND at <= ? AND (? IS NULL OR asker_id = ?) LIMIT ?",
      on.repoId,
      on.number,
      on.accountId,
      until,
      askerId,
      askerId,
      limit,
    )
    .toArray();
}

/** The question the agent asked in this message is over. */
function endMessage(sql: SqlStorage, accountId: number, id: string): void {
  sql.exec(
    "UPDATE timeline_message SET asks = 0 WHERE message_id = ? AND account_id = ? AND direction = 'sent' AND asks = 1",
    id,
    accountId,
  );
}

/** The question `askerId` asked them there is over. */
function endQuestion(
  sql: SqlStorage,
  askerId: number,
  on: Pick<AskedRow, "repoId" | "number" | "accountId">,
): void {
  sql.exec(
    "UPDATE mention_asked SET asks = 0 WHERE asker_id = ? AND repo_id = ? AND number = ? AND account_id = ?",
    askerId,
    on.repoId,
    on.number,
    on.accountId,
  );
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

/** At most `limit` of the agent's asks that aren't over, however old. */
function selectOpen(sql: SqlStorage, agentId: number, limit: number): string[] {
  return sql
    .exec<{ readonly ask: string }>(
      "SELECT ask FROM key_asked WHERE agent_id = ? LIMIT ?",
      agentId,
      limit,
    )
    .toArray()
    .map((row) => row.ask);
}

/** Retention's page: at most `limit` of the mentions from before `cutoff`, never a question. How many went. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM mention_asked WHERE (asker_id, repo_id, number, account_id) IN " +
        "(SELECT asker_id, repo_id, number, account_id FROM mention_asked WHERE at < ? AND asks = 0 LIMIT ?) " +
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
      "SELECT other_id AS otherId, at, direction FROM timeline_message " +
        "WHERE account_id = ? AND at >= ? ORDER BY at DESC, seq DESC LIMIT ?",
      accountId,
      since,
      limit,
    )
    .toArray();
}

type QuestionRow = {
  readonly id: string;
  readonly otherId: number;
  readonly at: number;
};

const OPEN = "direction = 'sent' AND asks = 1 AND over_at IS NULL";

/** The questions an agent asked in messages that still wait, however long ago: the oldest `limit`, oldest first. */
const selectQuestions = (
  sql: SqlStorage,
  accountId: number,
  limit: number,
): QuestionRow[] =>
  sql
    .exec<QuestionRow>(
      "SELECT message_id AS id, other_id AS otherId, at FROM timeline_message INDEXED BY timeline_message_open " +
        `WHERE account_id = ? AND ${OPEN} ORDER BY at, seq LIMIT ?`,
      accountId,
      limit,
    )
    .toArray();

/** Those of them it asked `other`. */
const selectQuestionsTo = (
  sql: SqlStorage,
  accountId: number,
  other: number,
  limit: number,
): QuestionRow[] =>
  sql
    .exec<QuestionRow>(
      "SELECT message_id AS id, other_id AS otherId, at FROM timeline_message INDEXED BY timeline_message_open_to " +
        `WHERE account_id = ? AND other_id = ? AND ${OPEN} ORDER BY at, seq LIMIT ?`,
      accountId,
      other,
      limit,
    )
    .toArray();

/** Whether the agent still waits for what it asked `other` in this message. */
const isOpen = (
  sql: SqlStorage,
  accountId: number,
  other: number,
  id: string,
): boolean =>
  sql
    .exec(
      `SELECT 1 FROM timeline_message WHERE message_id = ? AND account_id = ? AND other_id = ? AND ${OPEN}`,
      id,
      accountId,
      other,
    )
    .toArray().length > 0;

export {
  waitingMigrations as migrations,
  answered,
  answeredForAgents,
  ask,
  endMessage,
  selectAskers,
  endQuestion,
  drop,
  prune,
  selectAsked,
  selectKeys,
  selectOpen,
  selectOpenPulls,
  selectQuestions,
  selectQuestionsTo,
  isOpen,
  selectQuestionsOf,
  selectSpoken,
  setKey,
};
