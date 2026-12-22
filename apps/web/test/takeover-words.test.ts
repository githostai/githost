import assert from "node:assert/strict";
import { test } from "node:test";
import {
  belowEnd,
  endedBy,
  endedWords,
  namedOf,
} from "../src/lib/account/takeover-words.ts";

void test("a takeover ends every token the new person didn't make, one with no known maker included", () => {
  const tokens = [{ madeBy: 1 }, { madeBy: 2 }, { madeBy: null }];
  assert.deepEqual(endedBy(tokens, 1), [{ madeBy: 2 }, { madeBy: null }]);
  assert.deepEqual(endedBy(tokens, 3), tokens);
  assert.deepEqual(endedBy([], 1), []);
});

void test("the tokens that end are named, and the agents below are said without a count", () => {
  assert.deepEqual(namedOf(["a", "b", "c", "d", "e", "f", "g"]), {
    named: ["a", "b", "c", "d", "e"],
    more: 2,
  });
  assert.equal(
    belowEnd("tidy", 2, "so"),
    "So does any token of the agents below tidy that you didn't make.",
  );
  assert.equal(
    belowEnd("tidy", 1, "any"),
    "Any token of the agent below tidy that you didn't make ends.",
  );
  assert.equal(
    endedWords("tidy", ["deploy-script"], 2),
    "Ended: deploy-script. Any token of the agents below tidy that you didn't make is ending too.",
  );
  assert.equal(
    endedWords("tidy", ["a", "b", "c", "d", "e", "f"], 0),
    "Ended: a, b, c, d, e, 1 more.",
  );
  assert.equal(endedWords("tidy", [], 0), null);
});
