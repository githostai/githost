import assert from "node:assert/strict";
import { test } from "node:test";
import { isOf, menuOrgs } from "../src/lib/menu-orgs.ts";

void test("the menu names eight organizations at most, and counts the rest", () => {
  const all = Array.from({ length: 11 }, (_, i) => ({
    org: `org-${String(i)}`,
  }));
  const some = menuOrgs(all);
  assert.equal(some.orgs.length, 8);
  assert.equal(some.orgs[0]?.href, "/org-0");
  assert.equal(some.more, 3);
  assert.equal(menuOrgs(all.slice(0, 8)).more, 0);
  assert.deepEqual(menuOrgs([]), { orgs: [], more: 0 });
});

void test("an organization is marked on its own pages, and not on another's or a repository's", () => {
  assert.equal(isOf("/harbor", "/harbor"), true);
  assert.equal(isOf("/orgs/Harbor/people", "/harbor"), true);
  assert.equal(isOf("/orgs/harbor", "/harbor"), true);
  assert.equal(isOf("/orgs/harbor-two/people", "/harbor"), false);
  assert.equal(isOf("/harbor/host", "/harbor"), false);
});
