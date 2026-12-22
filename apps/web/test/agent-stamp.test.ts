// lib/account/agent-stamp.ts: what an open agent's page asks every few seconds, from its home's one row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nowOf } from "../src/lib/account/agent-stamp.ts";

type Row = Parameters<typeof nowOf>[0];
const row = (over: Partial<Row>): Row => ({
  changedAt: 100,
  saidAt: 90,
  revokedAt: null,
  retiredAt: null,
  run: {
    state: "asleep",
    since: 80,
    session: "s1",
    resting: null,
    cause: null,
    last: null,
  },
  stop: null,
  wroteBack: null,
  asks: null,
  incident: null,
  held: null,
  status: { id: 3 },
  spend: { exhaustedAt: null },
  withMe: { last: { at: 95, heardAt: null }, next: null },
  ...over,
});

const { stamp, at } = nowOf(row({}));

void test("the newest thing it shows is when it last moved", () => {
  assert.equal(at, 100);
});

void test("a turn's spend alone isn't a change; the page reads that in its own time", () => {
  assert.equal(nowOf(row({})).stamp, stamp);
  assert.notEqual(nowOf(row({ spend: { exhaustedAt: 160 } })).stamp, stamp);
});

void test("starting, going to rest, speaking and hearing the reader each are one", () => {
  const moved: Partial<Row>[] = [
    {
      run: {
        state: "running",
        since: 110,
        session: "s2",
        resting: null,
        cause: null,
        last: null,
      },
    },
    {
      run: {
        state: "asleep",
        since: 80,
        session: "s1",
        resting: 120,
        cause: null,
        last: null,
      },
    },
    { saidAt: 130 },
    { withMe: { last: { at: 95, heardAt: 140 }, next: null } },
    { withMe: { last: { at: 95, heardAt: null }, next: { at: 150 } } },
  ];
  for (const over of moved) assert.notEqual(nowOf(row(over)).stamp, stamp);
});
