// What's typed in a terminal before it's connected goes in whole or not at all (githost/program#474).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_MS, type Early, typedEarly } from "../src/lib/typed-early.ts";

const world = () => {
  const sent: string[] = [];
  const told: Early[] = [];
  const line = { open: false };
  const early = typedEarly({
    send: (text) => {
      if (line.open) sent.push(text);
      return line.open;
    },
    told: (now) => told.push(now),
  });
  return { sent, told, line, early };
};

void test("what's typed before it opens goes in whole, ahead of what comes after", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sent, told, line, early } = world();
  for (const key of "echo ") early.typed(key);
  t.mock.timers.tick(HOLD_MS - 1);
  assert.deepEqual(sent, []);
  line.open = true;
  early.opened();
  early.typed("hi\r");
  assert.deepEqual(sent, ["echo ", "hi\r"]);
  assert.deepEqual(told, ["waits", "none"]);
  // Nothing is left to throw away later, or to send twice.
  t.mock.timers.tick(HOLD_MS);
  early.opened();
  assert.equal(sent.length, 2);
  assert.equal(told.length, 2);
});

void test("after too long none of it goes in, nor the rest of the line, until they ask to type again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sent, told, line, early } = world();
  early.typed("rm -r build");
  t.mock.timers.tick(HOLD_MS);
  assert.deepEqual(told, ["waits", "unsent"]);
  line.open = true;
  early.opened();
  early.typed("/old\r");
  assert.deepEqual(sent, []);
  early.again();
  early.typed("ls\r");
  assert.deepEqual(sent, ["ls\r"]);
  assert.deepEqual(told, ["waits", "unsent", "none"]);
});

void test("a terminal that ended keeps nothing for another", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sent, told, line, early } = world();
  early.typed("ls");
  early.stop();
  line.open = true;
  early.opened();
  t.mock.timers.tick(HOLD_MS);
  assert.deepEqual(sent, []);
  assert.deepEqual(told, ["waits", "none"]);
});
