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

void test("what it may spend is said, and what having no budget means", () => {
  const said = (left: number | null, byPerson = true) =>
    spendWords("mona/scout", left, byPerson);
  assert.equal(said(20_000_000), "It can spend $20.00.");
  assert.equal(said(-5), "It can spend $0.00.");
  assert.equal(said(null), "Nothing limits what scout can spend.");
  // One an agent made spends from whoever is above it.
  assert.equal(
    said(null, false),
    "It has no budget of its own, so it spends from the agents above it.",
  );
});
