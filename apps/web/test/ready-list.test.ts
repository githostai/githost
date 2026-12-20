// The one Ready for you rule (lib/ready-list.ts): its order and its kinds, as Notifications reads them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksWhenArchived,
  isYours,
  readyOrder,
  readyTier,
  threadKind,
  wrong,
} from "../src/lib/ready-list.ts";

void test("one order for every page: gone wrong, then asked by name, then what agents wait on", () => {
  const t = (reason: string, type = "PullRequest", repository: unknown = {}) =>
    threadKind({ reason, subject: { type }, repository });
  assert.equal(t("account", "Incident", null), "incident");
  assert.equal(t("account", "Notice", null), "failure");
  assert.equal(t("budget", "AccountNotice", null), "failure");
  assert.equal(t("ci_activity", "CheckSuite"), "build");
  assert.equal(t("review_requested"), "review");
  assert.equal(t("team_mention"), "mention");
  assert.equal(t("invitation", "RepositoryInvitation"), "ask");
  assert.deepEqual(
    (["incident", "failure", "build", "review", "merge"] as const).map(wrong),
    [true, true, true, false, false],
  );
  const lines = [
    { name: "merge", tier: readyTier("merge", false), since: 1 },
    { name: "asked", tier: readyTier("review", true), since: 3 },
    { name: "build", tier: readyTier("build", false), since: 9 },
    { name: "failure", tier: readyTier("failure", false), since: 2 },
    { name: "incident", tier: readyTier("incident", false), since: 10 },
  ];
  assert.deepEqual(
    lines.sort(readyOrder).map((l) => l.name),
    ["incident", "failure", "build", "asked", "merge"],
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
