// The stream aspect's DO SQL: StreamEvent and its one-row StreamCursor. Every statement is by
// primary key or a seq range bounded by MAX_DELIVER.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { Ingest } from "@githost/repo/tenant";
import migration0001 from "../../migrations/stream/0001-initial.sql";
import migration0002 from "../../migrations/stream/0002-grant-seq.sql";
import migration0003 from "../../migrations/stream/0003-epoch.sql";
import migration0004 from "../../migrations/stream/0004-no-due.sql";
import migration0005 from "../../migrations/stream/0005-standing.sql";
import * as Stream from "./stream.ts";

/** The stream aspect's migrations, spread into the Domain's list. Append only. */
const streamMigrations: readonly Migration[] = [
  { aspect: "stream", version: 1, name: "initial", sql: migration0001 },
  { aspect: "stream", version: 2, name: "grant-seq", sql: migration0002 },
  { aspect: "stream", version: 3, name: "epoch", sql: migration0003 },
  { aspect: "stream", version: 4, name: "no-due", sql: migration0004 },
  { aspect: "stream", version: 5, name: "standing", sql: migration0005 },
];

/**
 * The last seq given out: the newest event held, or, once all were acked, the last of those. Counted
 * from both because neither alone is enough: an event's insert doesn't rewrite the cursor, and
 * ackThrough stores this in the same statement that moves acked, before its prune deletes the events.
 */
const LAST_SEQ =
  "max(lastSeq, coalesce((SELECT max(seq) FROM StreamEvent), 0))";

function selectCursor(sql: SqlStorage): Stream.Cursor {
  return sql
    .exec<{
      lastSeq: number;
      acked: number;
      standingSeq: number | null;
      epoch: number;
    }>(
      "SELECT " +
        LAST_SEQ +
        " AS lastSeq, acked, standingSeq, epoch FROM StreamCursor WHERE id = 1",
    )
    .one();
}

/** Number `fact` and keep it: its seq. One row written, and the cursor's too for a standing. */
function appendEvent(sql: SqlStorage, fact: Stream.Fact, at: number): number {
  const seq = selectCursor(sql).lastSeq + 1;
  sql
    .exec(
      "INSERT INTO StreamEvent (seq, event) VALUES (?, ?) RETURNING seq",
      seq,
      JSON.stringify({ ...fact, seq, at }),
    )
    .one();
  if (fact.type === "account/standing")
    sql
      .exec(
        "UPDATE StreamCursor SET standingSeq = ? WHERE id = 1 RETURNING id",
        seq,
      )
      .one();
  return seq;
}

/** The events after `acked`, in seq order, at most MAX_DELIVER. */
function selectPending(sql: SqlStorage, acked: number): Ingest.AccountEvent[] {
  return sql
    .exec<{ event: string }>(
      "SELECT event FROM StreamEvent WHERE seq > ? ORDER BY seq LIMIT ?",
      acked,
      Stream.MAX_DELIVER,
    )
    .toArray()
    .map((row) => parseEvent(row.event));
}

/** One event still held, by its seq; undefined once it's acked. */
function selectEvent(
  sql: SqlStorage,
  seq: number,
): Ingest.AccountEvent | undefined {
  const row = sql
    .exec<{ event: string }>("SELECT event FROM StreamEvent WHERE seq = ?", seq)
    .toArray()[0];
  return row === undefined ? undefined : parseEvent(row.event);
}

const EVENT_TYPES: ReadonlySet<string> = new Set<
  Ingest.AccountEvent["type"] | "account/session"
>([
  "account/created",
  "account/renamed",
  "account/profile",
  "account/deleted",
  "account/deletion",
  "account/plan",
  "account/caps",
  "account/revoked",
  "account/retired",
  "account/standing",
  "account/chain",
  // No longer recorded (githost#373). One recorded before is still sent, never deleted here: its seq
  // could be given out again. This goes once no Account holds one.
  "account/session",
  "account/run",
  "account/spend",
  "account/model",
  "account/goal",
  "account/machine",
]);

/**
 * A stored event is one: appendEvent wrote it from a typed Fact, so its envelope is what's checked
 * here, and its fields are the ones its type was written with.
 */
function isStoredEvent(value: unknown): value is Ingest.AccountEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "seq") === "number" &&
    typeof Reflect.get(value, "at") === "number" &&
    typeof Reflect.get(value, "accountId") === "number" &&
    EVENT_TYPES.has(String(Reflect.get(value, "type")))
  );
}

function parseEvent(text: string): Ingest.AccountEvent {
  const value: unknown = JSON.parse(text);
  if (!isStoredEvent(value)) throw new Error("stream event: malformed row");
  return value;
}

/**
 * The Tenant has applied every event up to `acked`: move the cursor (never back) and prune them.
 * The new acked, as the cursor now holds it.
 */
function ackThrough(sql: SqlStorage, acked: number): number {
  const row = sql
    .exec<{ acked: number }>(
      "UPDATE StreamCursor SET acked = max(acked, min(?, " +
        LAST_SEQ +
        ")), lastSeq = " +
        LAST_SEQ +
        " WHERE id = 1 RETURNING acked",
      acked,
    )
    .one();
  sql
    .exec("DELETE FROM StreamEvent WHERE seq <= ? RETURNING seq", row.acked)
    .toArray();
  return row.acked;
}

/** Begin the stream again under `epoch`, from seq 1, with nothing in it. */
function startEpoch(sql: SqlStorage, epoch: number): void {
  sql.exec("DELETE FROM StreamEvent RETURNING seq").toArray();
  sql
    .exec(
      "UPDATE StreamCursor SET epoch = ?, lastSeq = 0, acked = 0, standingSeq = NULL WHERE id = 1 RETURNING id",
      epoch,
    )
    .one();
}

/** The oldest event still held, or undefined when none is. */
function selectOldestSeq(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ seq: number }>("SELECT seq FROM StreamEvent ORDER BY seq LIMIT 1")
    .toArray()[0]?.seq;
}

export {
  ackThrough,
  appendEvent,
  selectCursor,
  selectEvent,
  selectOldestSeq,
  selectPending,
  startEpoch,
  streamMigrations as migrations,
};
