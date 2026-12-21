// lib/account/agent-stamp.ts: what an open agent's page asks every few seconds, from its home's one row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nowOf } from "../src/lib/account/agent-stamp.ts";

type Row = Parameters<typeof nowOf>[0];
const row = (over: Partial<Row>): Row =>
  ({
    changedAt: 100,
    saidAt: 90,
    revokedAt: null,
    retiredAt: null,
    budgetSpentAt: null,
    run: { state: "asleep", since: 80, session: "s1", resting: null },
    stop: null,
    incident: null,
    held: null,
    status: { id: 3 },
    spend: { spent: 1, budget: 5, allotted: 0, exhaustedAt: null },
    withMe: { chain: [], last: { at: 95, heardAt: null }, next: null },
    ...over,
  }) as unknown as Row;

const { stamp, at } = nowOf(row({}));

void test("the newest thing it shows is when it last moved", () => {
  assert.equal(at, 100);
});

void test("a turn's spend alone isn't a change; the page reads that in its own time", () => {
  const spent = { spent: 2, budget: 5, allotted: 0, exhaustedAt: null };
  assert.equal(nowOf(row({ spend: spent })).stamp, stamp);
});

void test("starting, going to rest, speaking and hearing the reader each are one", () => {
  const moved: Partial<Row>[] = [
    { run: { state: "running", since: 110, session: "s2", resting: null } },
    { run: { state: "asleep", since: 80, session: "s1", resting: 120 } },
    { saidAt: 130 },
    {
      withMe: { chain: [], last: { at: 95, heardAt: 140 }, next: null },
    } as unknown as Partial<Row>,
    {
      withMe: { chain: [], last: { at: 95, heardAt: null }, next: { at: 150 } },
    } as unknown as Partial<Row>,
  ];
  for (const over of moved) assert.notEqual(nowOf(row(over)).stamp, stamp);
});
