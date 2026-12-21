// slots/0012 on an Inbox: the rows slots/0010 found hold no ask, and it fills them by askOf's rule, so
// GET /ready doesn't start empty there; what the code has said since (an ask, its ask_at, Done, a
// review waiting on its author) it leaves as it is.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = join(import.meta.dirname, "../../apps/repo/migrations/slots");
const migration = (name: string): string =>
  readFileSync(join(dir, name), "utf8");

interface Old {
  key: string;
  reason: string;
  subject?: Record<string, string>;
  seen?: Record<string, unknown[]>;
  now: Record<string, unknown[]>;
  at: number;
}

const OLD: readonly Old[] = [
  {
    key: "asked",
    reason: "review_requested",
    now: { review: ["1", 5] },
    at: 10,
  },
  {
    key: "reviewed",
    reason: "review_requested",
    now: { review: ["1", 5], reviewed: ["1", 7] },
    at: 11,
  },
  {
    key: "assigned",
    reason: "assign",
    now: { assigned: ["1", 2] },
    at: 12,
  },
  {
    key: "closed",
    reason: "assign",
    now: { assigned: ["1", 2], state: ["closed", 3] },
    at: 13,
  },
  {
    key: "build",
    reason: "ci_activity",
    now: { event: ["failed", 4] },
    seen: { event: ["passed", 2] },
    at: 14,
  },
  {
    key: "read",
    reason: "ci_activity",
    now: { event: ["failed", 4] },
    seen: { event: ["failed", 4] },
    at: 15,
  },
  {
    key: "invited",
    reason: "invitation",
    subject: { type: "RepositoryInvitation" },
    now: { event: ["1", 1] },
    at: 16,
  },
];

/** An Inbox at slots/0009, holding `rows`. */
function before0010(rows: readonly Old[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const name of [
    "0007-tables.sql",
    "0008-no-lease.sql",
    "0009-unheard.sql",
  ])
    db.exec(migration(name));
  const insert = db.prepare(
    "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const o of rows)
    insert.run(
      o.key,
      JSON.stringify(o.subject ?? { type: "Issue" }),
      o.reason,
      JSON.stringify(o.seen ?? {}),
      JSON.stringify(o.now),
      o.at,
      o.at,
    );
  return db;
}

const asks = (db: DatabaseSync): unknown[] =>
  db
    .prepare("SELECT key, ask, ask_at, ask_done FROM slots ORDER BY key")
    .all()
    .map((r) => ({ ...r }));

void test("slots/0012 fills what's ready on the rows written before slots/0010", () => {
  const db = before0010(OLD);
  for (const name of [
    "0010-asks.sql",
    "0011-fewer-indexes.sql",
    "0012-asks-filled.sql",
  ])
    db.exec(migration(name));

  const rows = db
    .prepare("SELECT key, ask, ask_at, ask_done FROM slots ORDER BY key")
    .all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { key: "asked", ask: "review", ask_at: 10, ask_done: 0 },
      { key: "assigned", ask: "assigned", ask_at: 12, ask_done: 0 },
      { key: "build", ask: "build", ask_at: 14, ask_done: 0 },
      { key: "closed", ask: null, ask_at: null, ask_done: 0 },
      { key: "invited", ask: "invitation", ask_at: 16, ask_done: 0 },
      { key: "read", ask: null, ask_at: null, ask_done: 0 },
      { key: "reviewed", ask: null, ask_at: null, ask_done: 0 },
    ],
  );
  db.close();
});

void test("slots/0012 leaves what the code has said since slots/0010 as it is", () => {
  const db = before0010([
    // Written before 0010, then put away with Done after it.
    {
      key: "done",
      reason: "review_requested",
      now: { review: ["1", 5] },
      at: 10,
    },
    // Asked since 0010, so its ask and ask_at are the code's.
    { key: "live", reason: "mention", now: { mention: ["c1", 6] }, at: 20 },
    // A review request waiting on its author: askOf (onAuthor) holds it back.
    {
      key: "turn",
      reason: "review_requested",
      now: { review: ["1", 5], turn: ["0", 6] },
      at: 21,
    },
    // A computer's question about its transcripts, answered: nothing, whatever else it holds.
    {
      key: "transcripts",
      reason: "transcript_ask",
      subject: { type: "TranscriptAsk" },
      now: { ask: ["0", 7], mention: ["c2", 7] },
      at: 22,
    },
    // One not answered, which nobody put away.
    {
      key: "transcripts-open",
      reason: "transcript_ask",
      subject: { type: "TranscriptAsk" },
      now: { ask: ["1", 8] },
      at: 23,
    },
    // Not filled yet, beside them.
    { key: "old", reason: "assign", now: { assigned: ["1", 2] }, at: 12 },
  ]);
  db.exec(migration("0010-asks.sql"));
  db.exec(migration("0011-fewer-indexes.sql"));
  db.exec("UPDATE slots SET ask_done = 5 WHERE key = 'done'");
  db.exec("UPDATE slots SET ask = 'mention', ask_at = 3 WHERE key = 'live'");

  db.exec(migration("0012-asks-filled.sql"));
  const once = asks(db);
  assert.deepEqual(once, [
    { key: "done", ask: null, ask_at: null, ask_done: 5 },
    { key: "live", ask: "mention", ask_at: 3, ask_done: 0 },
    { key: "old", ask: "assigned", ask_at: 12, ask_done: 0 },
    { key: "transcripts", ask: null, ask_at: null, ask_done: 0 },
    { key: "transcripts-open", ask: "transcripts", ask_at: 23, ask_done: 0 },
    { key: "turn", ask: null, ask_at: null, ask_done: 0 },
  ]);
  // A second run changes nothing.
  db.exec(migration("0012-asks-filled.sql"));
  assert.deepEqual(asks(db), once);
  db.close();
});
