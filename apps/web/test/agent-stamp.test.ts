// lib/account/agent-stamp.ts: what an open agent's page asks every few seconds, from its home's one row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { behind, nowOf } from "../src/lib/account/agent-stamp.ts";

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
  machine: null,
  wroteBack: null,
  asks: null,
  incident: null,
  held: null,
  status: { id: 3 },
  spend: { exhaustedAt: null },
  withMe: { last: { at: 95, heardAt: null }, next: null },
  ...over,
});

const { stamp, at } = nowOf(row({}), undefined);

void test("the newest thing it shows is when it last moved", () => {
  assert.equal(at, 100);
});

void test("a turn's spend alone isn't a change; the page reads that in its own time", () => {
  assert.equal(nowOf(row({}), undefined).stamp, stamp);
  assert.notEqual(
    nowOf(row({ spend: { exhaustedAt: 160 } }), undefined).stamp,
    stamp,
  );
});

void test("its machine going off is a change, so an open page stops saying it's still on (githost#1081)", () => {
  const of = (state: "Available" | "Shutdown") =>
    nowOf(row({ machine: { state } }), undefined).stamp;
  assert.notEqual(of("Available"), of("Shutdown"));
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
  for (const over of moved)
    assert.notEqual(nowOf(row(over), undefined).stamp, stamp);
});

void test("a turn of its session starting or ending is one, though its home hasn't heard; its session unread isn't an error", () => {
  const turn = (activity: "working" | "idle", activitySince: number) =>
    nowOf(row({}), {
      state: "running",
      asking: null,
      usage: { activity, activitySince },
    });
  const working = turn("working", 130);
  assert.notEqual(turn("idle", 150).stamp, working.stamp);
  assert.equal(turn("idle", 150).at, 150);
  assert.equal(turn("working", 130).stamp, working.stamp);
  assert.equal(nowOf(row({}), undefined).at, 100);
});

void test("a page read while its question was being answered is behind, though nothing newer has a time", () => {
  const asks = nowOf(row({}), {
    state: "running",
    asking: { since: 150 },
    usage: null,
  });
  const done = nowOf(row({}), { state: "running", asking: null, usage: null });
  assert.equal(asks.asking, 150);
  assert.ok(behind(done, { since: 200, asking: 150 }));
  assert.ok(!behind(done, { since: 200, asking: null }));
  assert.ok(!behind(asks, { since: 200, asking: 150 }));
  assert.ok(behind(asks, { since: 200, asking: null }));
  assert.ok(behind(done, { since: 90, asking: null }));
});
