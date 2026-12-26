// What's said above a table that goes on past a phone's edge (githost#1100).
import assert from "node:assert/strict";
import { test } from "node:test";
import { goesOn } from "../src/lib/table-goes-on.ts";

void test("it names the columns out of sight, and always the last", () => {
  assert.equal(goesOn([]), undefined);
  assert.equal(goesOn(["Total"]), "More to the right: Total");
  assert.equal(
    goesOn(["November", "Total"]),
    "More to the right: November and Total",
  );
  assert.equal(
    goesOn(["A", "B", "Total"]),
    "More to the right: A, B and Total",
  );
  assert.equal(
    goesOn(["A", "B", "C", "D", "Total"]),
    "More to the right: A, 3 more and Total",
  );
});

void test("a column without a heading is counted, since it has no name to give", () => {
  assert.equal(goesOn([""]), "1 more column to the right");
  assert.equal(goesOn(["A", ""]), "2 more columns to the right");
});
