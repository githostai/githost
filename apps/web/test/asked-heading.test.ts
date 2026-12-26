// Whose request the card says it is (githost#1095).
import assert from "node:assert/strict";
import { test } from "node:test";
import { askedHeading } from "../src/lib/asked-heading.ts";

void test("the heading says who asked, and never lets the work's author stand for them", () => {
  const says = (by: readonly string[], me?: string) =>
    askedHeading(
      by.map((login) => ({ by: { login } })),
      "tide-tables",
      me,
      (l) => l,
    );
  assert.equal(says(["mara"], "mara"), "You asked for");
  assert.equal(says(["mara", "mara"], "ines"), "mara asked for");
  assert.equal(says(["mara"]), "mara asked for");
  assert.equal(says(["tide-tables"], "mara"), "The request");
  assert.equal(says(["mara", "ines"], "mara"), "The requests");
});
