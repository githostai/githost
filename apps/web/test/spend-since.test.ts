// What an agent spent since its work last showed (lib/account/spend-since.ts): said only where spending
// has outrun the work for a while, from its last push, its start, or as far back as its activity was read.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OUTRAN_AFTER,
  OUTRAN_SPENT,
  outranOf,
  workSeen,
} from "../src/lib/account/spend-since.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 12);
/** Five minutes' spending, `hoursAgo` back, in dollars. */
const slot = (hoursAgo: number, usd: number) =>
  [NOW - hoursAgo * H, usd * 1_000_000] as const;

void test("its newest push is when its work last showed, whatever the order", () => {
  assert.deepEqual(
    workSeen(
      [
        { kind: "issue_comment.created", at: NOW - H },
        { kind: "refs.pushed", at: NOW - 9 * H },
        { kind: "refs.pushed", at: NOW - 3 * H },
      ],
      false,
      NOW - 50 * H,
    ),
    { kind: "push", at: NOW - 3 * H },
  );
});

void test("with no push, its start where all its activity was read, and otherwise as far back as was read", () => {
  const events = [
    { kind: "issue_comment.created", at: NOW - H },
    { kind: "issues.opened", at: NOW - 7 * H },
  ];
  assert.deepEqual(workSeen(events, true, NOW - 50 * H), {
    kind: "start",
    at: NOW - 50 * H,
  });
  assert.deepEqual(workSeen(events, false, NOW - 50 * H), {
    kind: "older",
    at: NOW - 7 * H,
  });
  assert.equal(workSeen([], false, NOW - 50 * H), null);
});

void test("it says what went since its push, to five minutes, once that's enough and long enough ago", () => {
  const seen = { kind: "push", at: NOW - 9 * H } as const;
  const slots = [slot(1, 40), slot(5, 40), slot(9 + 1 / 30, 40), slot(10, 40)];
  // The slot that began two minutes before the push holds some of what went since: it counts.
  assert.deepEqual(outranOf(slots, seen, NOW), {
    spent: 120_000_000,
    over: "since",
    seen,
  });
});

void test("while spend and work keep pace it says nothing", () => {
  // Too little since.
  assert.equal(
    outranOf(
      [slot(1, OUTRAN_SPENT / 1_000_000 - 1)],
      { kind: "push", at: NOW - 9 * H },
      NOW,
    ),
    null,
  );
  // Plenty, but it pushed a moment ago.
  assert.equal(
    outranOf(
      [slot(0.5, 200)],
      { kind: "push", at: NOW - OUTRAN_AFTER + 60_000 },
      NOW,
    ),
    null,
  );
  assert.equal(outranOf([slot(1, 200)], null, NOW), null);
});

void test("past a day, it's the last day's spend, which is all the slots hold", () => {
  const seen = { kind: "start", at: NOW - 50 * H } as const;
  assert.deepEqual(outranOf([slot(2, 30), slot(20, 30)], seen, NOW), {
    spent: 60_000_000,
    over: "day",
    seen,
  });
});
