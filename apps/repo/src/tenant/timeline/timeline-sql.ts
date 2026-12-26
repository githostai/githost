// The timeline aspect's table (migrations/timeline): the messages its agents sent and received. A
// row is added once (by message, agent and direction); only when the agent heard one it received is
// set after: the first time once, and the last time it was given again.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0005 from "../../../migrations/timeline/0005-tables.sql";
import migration0006 from "../../../migrations/timeline/0006-way.sql";
import migration0007 from "../../../migrations/timeline/0007-asks.sql";
import migration0008 from "../../../migrations/timeline/0008-runs.sql";
import migration0009 from "../../../migrations/timeline/0009-no-moments.sql";
import migration0010 from "../../../migrations/timeline/0010-heard-again.sql";
import migration0011 from "../../../migrations/timeline/0011-heard-as.sql";
import migration0012 from "../../../migrations/timeline/0012-questions.sql";
import migration0013 from "../../../migrations/timeline/0013-covers.sql";
import type * as Listing from "../listing/listing.ts";
import * as Status from "../status/status.ts";
import type * as Timeline from "./timeline.ts";

const timelineMigrations: readonly Migration[] = [
  { aspect: "timeline", version: 5, name: "tables", sql: migration0005 },
  { aspect: "timeline", version: 6, name: "way", sql: migration0006 },
  { aspect: "timeline", version: 7, name: "asks", sql: migration0007 },
  { aspect: "timeline", version: 8, name: "runs", sql: migration0008 },
];

/** Its entries that come after the listing's, which read what these drop. Append only. */
const timelineMigrationsAfterListing: readonly Migration[] = [
  { aspect: "timeline", version: 9, name: "no-moments", sql: migration0009 },
  { aspect: "timeline", version: 10, name: "heard-again", sql: migration0010 },
  { aspect: "timeline", version: 11, name: "heard-as", sql: migration0011 },
  { aspect: "timeline", version: 12, name: "questions", sql: migration0012 },
  { aspect: "timeline", version: 13, name: "covers", sql: migration0013 },
];

type MessageRow = {
  readonly seq: number;
  readonly at: number;
  readonly accountId: number;
  readonly direction: "sent" | "received";
  readonly fromId: number;
  readonly fromKind: Timeline.AccountKind;
  readonly toId: number;
  readonly toKind: Timeline.AccountKind;
  readonly text: string;
  readonly session: string | null;
  readonly via: string | null;
  readonly steering: number;
  readonly question: string | null;
  readonly heardAt: number | null;
  readonly heardIn: string | null;
  readonly heardAs: string | null;
  readonly heardAgainAt: number | null;
};

const COLUMNS =
  "seq, at, account_id AS accountId, direction, from_id AS fromId, from_kind AS fromKind, " +
  "to_id AS toId, to_kind AS toKind, text, session, via, steering, " +
  "CASE WHEN direction = 'sent' AND asks = 1 THEN message_id END AS question, heard_at AS heardAt, " +
  "heard_in AS heardIn, heard_as AS heardAs, heard_again_at AS heardAgainAt";

/** One message for one agent; nothing when it's already there. True when it was new. */
function insertMessage(sql: SqlStorage, m: Timeline.Recorded): boolean {
  return (
    sql
      .exec(
        "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, " +
          "from_kind, to_id, to_kind, text, session, via, steering, asks, answers, covers) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (message_id, account_id, direction) DO NOTHING RETURNING seq",
        m.id,
        m.accountId,
        m.direction,
        m.direction === "sent" ? m.toId : m.fromId,
        m.at,
        m.fromId,
        m.fromKind,
        m.toId,
        m.toKind,
        m.text,
        m.session,
        m.via,
        m.direction === "received" && m.steering ? 1 : 0,
        m.direction === "received" || m.asks === undefined ? 0 : m.asks ? 1 : 2,
        m.direction === "received" ? (m.answers ?? null) : null,
        m.direction === "received" ? (m.covers ?? null) : null,
      )
      .toArray().length > 0
  );
}

/** Questions one message ends at most: the oldest, so the next message ends any that are left. */
const MAX_ENDED = 50;

/**
 * What a message just kept ends (githost#955). One the agent received ends the question it was written under, or those
 * asked by the time it covers; one that takes back ends all the agent had asked them; and a question whose answer came
 * first is over as it's kept. `+q.at`: a plain column's affinity would keep the comparison from the index, whose last
 * column is an expression, and it would read all they ever wrote to the agent.
 */
function endQuestions(sql: SqlStorage, m: Timeline.Recorded): void {
  if (m.direction === "sent" && m.asks === true) {
    sql.exec(
      "UPDATE timeline_message AS q SET over_at = ? WHERE message_id = ? AND account_id = ? AND direction = 'sent' AND (" +
        "EXISTS (SELECT 1 FROM timeline_message r INDEXED BY timeline_message_answers " +
        "WHERE r.account_id = q.account_id AND r.other_id = q.other_id AND r.direction = 'received' AND r.answers = q.message_id) " +
        "OR EXISTS (SELECT 1 FROM timeline_message r INDEXED BY timeline_message_covers " +
        "WHERE r.account_id = q.account_id AND r.other_id = q.other_id AND r.direction = 'received' " +
        "AND coalesce(r.covers, CASE WHEN r.answers IS NULL THEN r.at END) >= +q.at))",
      m.at,
      m.id,
      m.accountId,
    );
    return;
  }
  if (m.direction === "sent" && m.asks !== false) return;
  const other = m.direction === "sent" ? m.toId : m.fromId;
  if (m.direction === "received" && m.answers !== undefined)
    sql.exec(
      "UPDATE timeline_message SET over_at = ? WHERE message_id = ? AND account_id = ? AND direction = 'sent' " +
        "AND other_id = ? AND asks = 1 AND over_at IS NULL",
      m.at,
      m.answers,
      m.accountId,
      other,
    );
  else
    sql.exec(
      "UPDATE timeline_message SET over_at = ? WHERE seq IN (SELECT seq FROM timeline_message INDEXED BY timeline_message_open_to " +
        "WHERE account_id = ? AND other_id = ? AND direction = 'sent' AND asks = 1 AND over_at IS NULL AND at <= ? " +
        "ORDER BY at, seq LIMIT ?)",
      m.at,
      m.accountId,
      other,
      m.covers ?? m.at,
      MAX_ENDED,
    );
}

/** Whether a message of `accountId`'s, either way, is kept here from before `at`. */
function spokeBefore(sql: SqlStorage, accountId: number, at: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM timeline_message WHERE account_id = ? AND at < ? LIMIT 1",
        accountId,
        at,
      )
      .toArray().length > 0
  );
}

/** The agent heard a message it received: when it first did stays, beside when it was last given again. */
function hear(sql: SqlStorage, h: Timeline.Heard): void {
  if (h.again === true) {
    sql.exec(
      "UPDATE timeline_message SET heard_again_at = ? WHERE message_id = ? " +
        "AND account_id = ? AND direction = 'received'",
      h.at,
      h.id,
      h.accountId,
    );
    return;
  }
  sql.exec(
    "UPDATE timeline_message SET heard_at = ?, heard_in = ?, heard_as = ? WHERE message_id = ? " +
      "AND account_id = ? AND direction = 'received' AND heard_at IS NULL",
    h.at,
    h.session,
    h.delivery ?? null,
    h.id,
    h.accountId,
  );
}

/** How many steering notes `accountId` hasn't heard: the partial index timeline_message_unheard. */
function countUnheard(sql: SqlStorage, accountId: number): number {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM timeline_message INDEXED BY timeline_message_unheard " +
          "WHERE account_id = ? AND direction = 'received' AND steering = 1 AND heard_at IS NULL",
        accountId,
      )
      .toArray()[0]?.n ?? 0
  );
}

/** An agent's messages from a time up to, and not at, another. */
type Span = readonly [accountId: number, from: number, to: number];

/**
 * The messages of `spans` (the caller bounds them), or of those with `other` alone, or only the
 * steering notes they received, older than `before` by (at, seq), newest first.
 */
function selectMessages(
  sql: SqlStorage,
  spans: readonly Span[],
  other: number | null,
  steering: boolean,
  before: readonly [number, number],
  limit: number,
): MessageRow[] {
  return sql
    .exec<MessageRow>(
      "SELECT " +
        COLUMNS +
        " FROM json_each(?) AS span CROSS JOIN timeline_message " +
        "WHERE account_id = json_extract(span.value, '$[0]') " +
        "AND at >= json_extract(span.value, '$[1]') AND at < json_extract(span.value, '$[2]')" +
        (other === null ? "" : " AND other_id = ?") +
        (steering ? " AND direction = 'received' AND steering = 1" : "") +
        " AND (at, seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(spans),
      ...(other === null ? [] : [other]),
      ...before,
      limit,
    )
    .toArray();
}

type ActRow = {
  readonly seq: number;
  readonly at: number;
  readonly agentId: number;
  /** The entry as it was written (lib's Audit.Entry, from whichever version wrote it). */
  readonly entry: string;
};

/**
 * What was done to `agentIds` (the caller bounds them), as the audit log's copies here have it
 * (auth's entries `on` an agent), older than `before` by (at, seq), newest first. One range of the
 * log's index on `on` per agent; an agent's acts are few (made, goals, stops, funds), so its range
 * is sorted by when, not read in order.
 */
function selectActsOf(
  sql: SqlStorage,
  agentIds: readonly number[],
  /** Only acts of these `what`s; empty for every act. */
  what: readonly string[],
  before: readonly [number, number],
  limit: number,
): ActRow[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, json_extract(entry, '$.at') AS at, json_extract(entry, '$.on.id') AS agentId, " +
        "entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = 'agent' " +
        "AND json_extract(entry, '$.on.id') IN (SELECT value FROM json_each(?)) " +
        "AND (? = '[]' OR json_extract(entry, '$.what') IN (SELECT value FROM json_each(?))) " +
        "AND (json_extract(entry, '$.at'), seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(agentIds),
      JSON.stringify(what),
      JSON.stringify(what),
      ...before,
      limit,
    )
    .toArray();
}

/**
 * Keep a change of an agent's run, as its Account told it (account/run, once a change of its state,
 * session or cause): at its own since, so runs told together keep the order they happened in. An
 * ended run is kept by the session that ended (`last`); a none with no session ever is nothing to
 * keep.
 */
function insertRun(
  sql: SqlStorage,
  accountId: number,
  run: {
    readonly state: string;
    readonly since: number | null;
    readonly session: string | null;
    readonly cause: string | null;
    readonly last: string | null;
  },
  at: number,
): void {
  const session = run.state === "none" ? run.last : run.session;
  if (session === null) return;
  sql
    .exec(
      "INSERT INTO timeline_run (account_id, session, state, cause, at) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      accountId,
      session,
      run.state,
      run.cause,
      run.since ?? at,
    )
    .toArray();
}

/** A change of an agent's run, as the timeline's history keeps it (timeline_run). */
type RunRow = {
  readonly seq: number;
  readonly at: number;
  readonly accountId: number;
  readonly session: string;
  readonly state: string;
  readonly cause: string | null;
  /** Its session's first change kept: the session began here. */
  readonly first: number;
};

/**
 * Where an agent's newest run stands: by `run`, its row in the list, while it works or sleeps (Status.liveOf), else
 * as last kept, one seek of timeline_run_at. Null when none is known.
 */
function selectAgentNow(
  sql: SqlStorage,
  accountId: number,
  run: Listing.Run | undefined,
): Status.AgentNow | null {
  const live = Status.liveOf(run);
  if (live !== null) return live;
  const row = sql
    .exec<{ session: string; state: string; cause: string | null; at: number }>(
      "SELECT session, state, cause, at FROM timeline_run INDEXED BY timeline_run_at WHERE account_id = ? " +
        "ORDER BY at DESC, seq DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? null : Status.nowOf(row);
}

/**
 * The runs of `accountIds` (the caller bounds them), older than `before` by (at, seq), newest first,
 * each saying whether it's its session's first: one seek of timeline_run_of each.
 */
function selectRuns(
  sql: SqlStorage,
  accountIds: readonly number[],
  before: readonly [number, number],
  limit: number,
): RunRow[] {
  return sql
    .exec<RunRow>(
      "SELECT r.seq, r.at, r.account_id AS accountId, r.session, r.state, r.cause, " +
        "NOT EXISTS (SELECT 1 FROM timeline_run p INDEXED BY timeline_run_of WHERE p.account_id = r.account_id " +
        "AND p.session = r.session AND (p.at, p.seq) < (r.at, r.seq)) AS first " +
        "FROM timeline_run r WHERE r.account_id IN (SELECT value FROM json_each(?)) " +
        "AND (r.at, r.seq) < (?, ?) ORDER BY r.at DESC, r.seq DESC LIMIT ?",
      JSON.stringify(accountIds),
      ...before,
      limit,
    )
    .toArray();
}

type WithRow = {
  readonly id: string;
  readonly at: number;
  readonly seq: number;
  readonly text: string;
  readonly cut: number;
  readonly heardAt: number | null;
};

const WITH_COLUMNS =
  "SELECT message_id AS id, at, seq, substr(text, 1, ?) AS text, length(text) > ? AS cut, heard_at AS heardAt " +
  "FROM timeline_message INDEXED BY timeline_message_way " +
  "WHERE account_id = ? AND other_id = ? AND direction = ";

/** The newest message `other` sent agent `accountId`, its text cut to `max`: one index seek. */
function selectLastFrom(
  sql: SqlStorage,
  accountId: number,
  other: number,
  max: number,
): WithRow | undefined {
  return sql
    .exec<WithRow>(
      WITH_COLUMNS + "'received' ORDER BY at DESC, seq DESC LIMIT 1",
      max,
      max,
      accountId,
      other,
    )
    .toArray()[0];
}

/** The newest message agent `accountId` sent `other`, its text cut to `max`: one index seek. */
function selectLastTo(
  sql: SqlStorage,
  accountId: number,
  other: number,
  max: number,
): WithRow | undefined {
  return sql
    .exec<WithRow>(
      WITH_COLUMNS + "'sent' ORDER BY at DESC, seq DESC LIMIT 1",
      max,
      max,
      accountId,
      other,
    )
    .toArray()[0];
}

/** The newest questions of an agent's looked through for one it asked `other`: it may ask others too. */
const QUESTIONS_LOOKED = 50;

/**
 * The newest question agent `accountId` asked `other` in a message, its text cut to `max`: never what it has sent them
 * since, such as how it's getting on (githost#953). Through the index of its questions alone, so its other messages cost
 * nothing.
 */
function selectQuestionTo(
  sql: SqlStorage,
  accountId: number,
  other: number,
  max: number,
): WithRow | undefined {
  return sql
    .exec<WithRow>(
      "SELECT message_id AS id, at, seq, substr(text, 1, ?) AS text, length(text) > ? AS cut, heard_at AS heardAt " +
        "FROM timeline_message WHERE seq = (SELECT seq FROM (" +
        "SELECT seq, at, other_id, asks FROM timeline_message INDEXED BY timeline_message_asks " +
        "WHERE account_id = ? AND direction = 'sent' AND asks <> 0 ORDER BY at DESC, seq DESC LIMIT ?" +
        ") WHERE other_id = ? AND asks = 1 ORDER BY at DESC, seq DESC LIMIT 1)",
      max,
      max,
      accountId,
      QUESTIONS_LOOKED,
      other,
    )
    .toArray()[0];
}

/** Whether agent `accountId` hasn't heard the newest message `other` sent it: one index seek (timeline_message_way). */
function unheardFrom(
  sql: SqlStorage,
  accountId: number,
  other: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM (SELECT heard_at FROM timeline_message INDEXED BY timeline_message_way " +
          "WHERE account_id = ? AND other_id = ? AND direction = 'received' ORDER BY at DESC, seq DESC LIMIT 1) " +
          "WHERE heard_at IS NULL",
        accountId,
        other,
      )
      .toArray().length > 0
  );
}

/** The message `id` agent `accountId` sent, its text cut to `max`: one index seek. */
function selectSent(
  sql: SqlStorage,
  accountId: number,
  id: string,
  max: number,
): WithRow | undefined {
  return sql
    .exec<WithRow>(
      "SELECT message_id AS id, at, seq, substr(text, 1, ?) AS text, length(text) > ? AS cut, heard_at AS heardAt " +
        "FROM timeline_message WHERE message_id = ? AND account_id = ? AND direction = 'sent'",
      max,
      max,
      id,
      accountId,
    )
    .toArray()[0];
}

/** The first message agent `accountId` sent `other` after `since` (at, seq), cut the same: one index seek. */
function selectFirstTo(
  sql: SqlStorage,
  accountId: number,
  other: number,
  since: readonly [at: number, seq: number],
  max: number,
): WithRow | undefined {
  return sql
    .exec<WithRow>(
      WITH_COLUMNS + "'sent' AND (at, seq) > (?, ?) ORDER BY at, seq LIMIT 1",
      max,
      max,
      accountId,
      other,
      ...since,
    )
    .toArray()[0];
}

/** Whether `accountId` has a message with `other`, either way: one index seek. */
function spokeWith(sql: SqlStorage, accountId: number, other: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM timeline_message WHERE account_id = ? AND other_id = ? LIMIT 1",
        accountId,
        other,
      )
      .toArray().length > 0
  );
}

export type { ActRow, MessageRow, Span };
export {
  countUnheard,
  hear,
  insertMessage,
  spokeBefore,
  insertRun,
  selectAgentNow,
  selectFirstTo,
  selectLastFrom,
  selectLastTo,
  endQuestions,
  selectQuestionTo,
  selectSent,
  unheardFrom,
  selectRuns,
  selectActsOf,
  selectMessages,
  spokeWith,
  timelineMigrations as migrations,
  timelineMigrationsAfterListing as migrationsAfterListing,
};
