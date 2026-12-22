// The one Ready for you rule (lib/ready-list.ts): its order and its rules, as Notifications reads them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksWhenArchived,
  isYours,
  readyOrder,
} from "../src/lib/ready-list.ts";

void test("an incident comes first, then the newest, whatever it is", () => {
  const lines = [
    { name: "an old failure", incident: false, since: 2 },
    { name: "an old incident", incident: true, since: 1 },
    { name: "a new question", incident: false, since: 9 },
    { name: "a new incident", incident: true, since: 3 },
    { name: "a review", incident: false, since: 5 },
  ];
  assert.deepEqual(
    lines.sort(readyOrder).map((l) => l.name),
    [
      "a new incident",
      "an old incident",
      "a new question",
      "a review",
      "an old failure",
    ],
  );
});

void test("an agent is yours when its owner is you or one of your organizations, in any case", () => {
  const own = new Set(["ada", "atlas"]);
  assert.equal(isYours("Atlas", own), true);
  assert.equal(isYours("harbor", own), false);
  assert.equal(isYours(undefined, own), false);
});

void test("in an archived repository only an invitation or a key still asks", () => {
  for (const type of ["PullRequest", "Issue", "CheckSuite", "Commit"])
    assert.equal(asksWhenArchived({ type }), false, type);
  for (const type of ["RepositoryInvitation", "KeyAsk"])
    assert.equal(asksWhenArchived({ type }), true, type);
});
