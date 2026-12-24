// A pull request the merge queue put out says why, for as long as that's how it stands (lib/left-queue.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { queueAnswerHolds, refusedByQueue } from "../src/lib/left-queue.ts";

const added = { event: "added_to_merge_queue" };
const out = (reason: string) => ({ event: "removed_from_merge_queue", reason });
const tide = {
  name: "tide-tables",
  missing: false,
  check_run_id: 7,
  workflow: true,
  url: null,
};

void test("put out by the queue, it says why, whatever was said since", () => {
  assert.equal(
    refusedByQueue([added, out("CI_FAILURE"), { event: "labeled" }])?.why,
    "checks failed on its queued merge",
  );
  assert.match(
    refusedByQueue([added, out("CI_TIMEOUT")])?.why ?? "",
    /in time/,
  );
});

void test("it names the checks its queued merge didn't pass, and whether they failed, were late or never came", () => {
  assert.deepEqual(
    refusedByQueue([added, { ...out("CI_FAILURE"), checks: [tide] }]),
    {
      why: "checks failed on its queued merge",
      how: "failed",
      checks: [tide],
    },
  );
  const late = (...missing: boolean[]) =>
    refusedByQueue([
      added,
      {
        ...out("CI_TIMEOUT"),
        checks: missing.map((m) => ({ ...tide, missing: m })),
      },
    ])?.how;
  assert.equal(late(), "late");
  assert.equal(late(true, false), "late");
  assert.equal(late(true, true), "missing");
  assert.deepEqual(refusedByQueue([added, out("CI_FAILURE")])?.checks, []);
});

void test("in line again, pushed to or moved to another base, the old refusal is over", () => {
  for (const event of [
    "added_to_merge_queue",
    "head_ref_pushed",
    "head_ref_force_pushed",
    "base_ref_changed",
  ])
    assert.equal(
      refusedByQueue([added, out("CI_FAILURE"), { event }]),
      undefined,
      event,
    );
});

void test("somebody taking it out is their own act, and a queue it never joined says nothing", () => {
  assert.equal(refusedByQueue([added, out("MANUAL")]), undefined);
  assert.equal(refusedByQueue([]), undefined);
});

void test("what the box answered goes once it isn't so: moved up, put out, in line again", () => {
  const first = { place: "1st", waiting: false };
  const out = { place: undefined, waiting: false };
  const waiting = { place: undefined, waiting: true };
  const added = "Added to the main merge queue, 1st in line.";
  assert.equal(queueAnswerHolds(added, first), true);
  assert.equal(queueAnswerHolds(added, out), false);
  assert.equal(
    queueAnswerHolds("Added to the main merge queue, 11th in line.", first),
    false,
  );
  const joins = "It joins the main merge queue once it's ready.";
  assert.equal(queueAnswerHolds(joins, waiting), true);
  assert.equal(queueAnswerHolds(joins, first), false);
  assert.equal(queueAnswerHolds("Removed from the merge queue.", out), true);
  assert.equal(queueAnswerHolds("Removed from the merge queue.", first), false);
  assert.equal(
    queueAnswerHolds("Merging is off. It won't merge by itself.", waiting),
    false,
  );
  assert.equal(queueAnswerHolds("Marked ready for review.", out), true);
});
