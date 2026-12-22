// What the question before deleting a private repository for good says of the forks that go with it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { goingAlso, goingWords } from "../src/lib/account/deleted.ts";

void test("the private forks that go with a repository: named, then counted", () => {
  const words = (count: number, names: readonly string[], more = false) =>
    goingWords({ count, names, more });
  assert.equal(words(0, []), "");
  assert.equal(
    words(1, ["ines/harbor"]),
    "1 private fork goes with it for good: ines/harbor.",
  );
  assert.equal(
    words(2, ["ines/harbor", "omar/harbor"]),
    "2 private forks go with it for good: ines/harbor and omar/harbor.",
  );
  assert.equal(
    words(12, ["a/h", "b/h", "c/h"], true),
    "At least 12 private forks go with it for good: a/h, b/h, c/h, and 9 more.",
  );
});

void test("and that the forks of those forks go too", () => {
  const also = (count: number, more = false) =>
    goingAlso({ count, names: [], more });
  assert.equal(also(1), "Its owner is told. Any private forks of it go too.");
  assert.equal(
    also(2),
    "Their owners are told. Any private forks of those go too.",
  );
  assert.equal(also(1, true), also(2));
});
