// slots/0010 on an Inbox written before it: the rows it finds hold no ask, and it fills them by askOf's
// rule, so GET /ready doesn't start empty on an Inbox that wakes for the first time since.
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

void test("slots/0010 fills what's ready on the rows written before it", () => {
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
  for (const o of OLD)
    insert.run(
      o.key,
      JSON.stringify(o.subject ?? { type: "Issue" }),
      o.reason,
      JSON.stringify(o.seen ?? {}),
      JSON.stringify(o.now),
      o.at,
      o.at,
    );

  db.exec(migration("0010-asks.sql"));
  db.exec(migration("0011-fewer-indexes.sql"));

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
