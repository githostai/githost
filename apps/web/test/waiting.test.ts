// Who starts by itself once there's a way to run it, in words (lib/account/waiting.ts, githost#870).
import assert from "node:assert/strict";
import { test } from "node:test";
import { onWords, spendWords } from "../src/lib/account/waiting.ts";

void test("what a waiting agent starts on says who asked", () => {
  const mona = { id: 1, login: "mona" };
  const on = { repo: "harbor/host", number: 12, pull: false };
  assert.equal(onWords({ by: mona, on: null }, "Mona"), "your message");
  assert.equal(onWords({ by: mona, on: null }, "ines"), "mona's message");
  assert.equal(
    onWords({ by: mona, on }, "mona"),
    "harbor/host#12, which you assigned",
  );
  assert.equal(
    onWords({ by: mona, on }, "ines"),
    "harbor/host#12, which mona assigned",
  );
});

void test("what it may spend is said, and that it has no budget of its own", () => {
  assert.equal(spendWords(20_000_000), "It can spend $20.00.");
  assert.equal(spendWords(-5), "It can spend $0.00.");
  assert.equal(spendWords(null), "It has no budget of its own.");
});
