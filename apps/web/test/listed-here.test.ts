import assert from "node:assert/strict";
import { test } from "node:test";
import { listedHere } from "../src/lib/people.ts";

void test("an agent whose role comes to nothing isn't counted among those with one (githost#825)", () => {
  assert.equal(
    listedHere(
      [
        { key: "admin", total: 1 },
        { key: "none", total: 1 },
      ],
      undefined,
    ),
    "1 user or agent with a role here, and where it comes from. 1 agent without one.",
  );
  assert.equal(
    listedHere([{ key: "admin", total: 2 }], undefined),
    "2 users and agents with a role here, and where it comes from.",
  );
});

void test("no number where a group's total isn't known, or one group is shown", () => {
  const plain = "Users and agents with a role here, and where it comes from.";
  assert.equal(
    listedHere([{ key: "admin", total: 1 }, { key: "read" }], undefined),
    plain,
  );
  assert.equal(listedHere([], undefined), plain);
  assert.equal(listedHere([{ key: "write" }], "write"), plain);
  assert.doesNotMatch(listedHere([{ key: "none" }], "none"), /with a role/);
});
