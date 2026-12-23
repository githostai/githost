// When a commit's page says "Authored by" outright (lib/repo/own-commit.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_IDS } from "@githost/directory/read";
import { ownCommit } from "../src/lib/repo/own-commit.ts";

const ORIGIN = "https://githost.test";
const own = (email: string, pusher: string): boolean =>
  ownCommit(email, pusher, ORIGIN);

void test("the author is who pushed, by githost's own address for them", () => {
  assert.equal(own("7+mara@noreply.githost.test", "mara"), true);
  assert.equal(own("Mara@noreply.githost.test", "mara"), true);
  const agent = `${String(AGENT_IDS + 1)}+harbor.scout@noreply.githost.test`;
  assert.equal(own(agent, "harbor/scout"), true);
});

void test("somebody else's commit, or one githost can't place, stays the commit's word", () => {
  assert.equal(own("7+mara@noreply.githost.test", "ines"), false);
  assert.equal(own("mara@example.com", "mara"), false);
  assert.equal(own("7+mara@noreply.elsewhere.test", "mara"), false);
  // A person's login with a dot, and an agent whose address reads the same.
  assert.equal(
    own("7+harbor.scout@noreply.githost.test", "harbor/scout"),
    false,
  );
});
