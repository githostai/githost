import assert from "node:assert/strict";
import { test } from "node:test";
import { withMergeLists } from "../src/merge-list.ts";

void test("what whoever merges has to do goes at the description's end, each list under its heading", () => {
  assert.equal(
    withMergeLists(
      "Closes #1.\n",
      ["Set the key", "Tell Maja"],
      ["Look at it"],
    ),
    "Closes #1.\n\n### Before you merge\n\n- [ ] Set the key\n- [ ] Tell Maja\n\n### After you merge\n\n- [ ] Look at it",
  );
  assert.equal(
    withMergeLists(undefined, [], ["Look at it"]),
    "### After you merge\n\n- [ ] Look at it",
  );
});

void test("nothing to do leaves the description as it was", () => {
  assert.equal(withMergeLists("Closes #1.\n", [], []), "Closes #1.\n");
  assert.equal(withMergeLists(undefined, [" "], []), undefined);
});

void test("each is one box, however it was written", () => {
  assert.equal(
    withMergeLists(
      "",
      ["- [ ] Set the key\n  on the server", "[x] Tell Maja"],
      [],
    ),
    "### Before you merge\n\n- [ ] Set the key on the server\n- [ ] Tell Maja",
  );
});
