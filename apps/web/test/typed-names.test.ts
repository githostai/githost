// lib/repo/typed-names-pure.ts: an agent of the repository's owner is found by the name its pages show (githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  namesToAsk,
  settle,
  twoCalled,
} from "../src/lib/repo/typed-names-pure.ts";

const FULL = "harbor/host";
const ids = new Map([
  ["harbor/platform-head", 7],
  ["harbor/mara", 8],
  ["mara", 9],
]);
const nobody = new Set<string>();

void test("a bare name is asked for as a login and as the owner's agent", () => {
  assert.deepEqual(namesToAsk(["platform-head", "mara/scout"], FULL), [
    "platform-head",
    "harbor/platform-head",
    "mara/scout",
  ]);
});

void test("a bare name is the owner's agent, and only the owner's", () => {
  const whom = settle(
    ["Platform-Head", "harbor/platform-head", "nobody"],
    FULL,
    ids,
    nobody,
  );
  assert.equal(whom.get("platform-head")?.id, 7);
  assert.equal(whom.get("harbor/platform-head")?.id, 7);
  assert.equal(whom.has("nobody"), false);
  assert.equal(settle(["platform-head"], "tides/host", ids, nobody).size, 0);
});

void test("called the same as a person, it's the agent, unless the person works there", () => {
  assert.deepEqual(twoCalled(["mara", "platform-head"], FULL, ids), ["mara"]);
  assert.deepEqual(settle(["mara"], FULL, ids, nobody).get("mara"), {
    id: 8,
    login: "harbor/mara",
  });
  assert.deepEqual(settle(["mara"], FULL, ids, new Set(["Mara"])).get("mara"), {
    id: 9,
    login: "mara",
  });
});
