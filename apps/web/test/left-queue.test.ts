// A pull request the merge queue put out says why, for as long as that's how it stands (lib/left-queue.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { queueAnswerHolds, refusedByQueue } from "../src/lib/left-queue.ts";

const added = { event: "added_to_merge_queue" };
const out = (reason: string) => ({ event: "removed_from_merge_queue", reason });

void test("put out by the queue, it says why, whatever was said since", () => {
  assert.equal(
    refusedByQueue([added, out("CI_FAILURE"), { event: "labeled" }]),
    "checks failed on its queued merge",
  );
  assert.match(refusedByQueue([added, out("CI_TIMEOUT")]) ?? "", /in time/);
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
    queueAnswerHolds("It won't join the merge queue.", waiting),
    false,
  );
  assert.equal(queueAnswerHolds("Marked ready for review.", out), true);
});
