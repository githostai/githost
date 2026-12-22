// Where "Block …" leads from a comment's menu and a profile, and where it isn't shown (githost#740).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Me, RepoPermissions } from "../src/lib/api.ts";
import { blockFrom, blockMine } from "../src/lib/account/block-links.ts";

const person: Me = { name: "ada", kind: "user", admin: false };
const agent: Me = { name: "ada/helper", kind: "agent", admin: false };
const may = (admin: boolean): RepoPermissions => ({
  admin,
  maintain: true,
  push: true,
  triage: true,
  pull: true,
});
const own = { owner: "Ada", ownerIsOrg: false, permissions: may(true) };
const org = { owner: "harbor", ownerIsOrg: true, permissions: may(true) };

void test("a comment in your own repository leads to your list, with the login filled in", () => {
  assert.equal(
    blockFrom(person, own, "ines"),
    "/settings/blocked_users?login=ines#bl-new-h",
  );
  assert.equal(
    blockFrom(person, own, "ines/scout"),
    "/settings/blocked_users?login=ines%2Fscout#bl-new-h",
  );
});

void test("in an organization's, it leads to the organization's list, for an administrator alone", () => {
  assert.equal(
    blockFrom(person, org, "ines"),
    "/orgs/harbor/settings/blocked_users?login=ines#bl-new-h",
  );
  assert.equal(
    blockFrom(person, { ...org, permissions: may(false) }, "ines"),
    undefined,
  );
});

void test("an organization's own agent isn't offered to its administrators", () => {
  assert.equal(blockFrom(person, org, "Harbor/lead"), undefined);
});

void test("somebody else's repository has none, though you administer it", () => {
  assert.equal(blockFrom(person, { ...own, owner: "mara" }, "ines"), undefined);
});

void test("none for yourself, your own agents, an agent looking, or nobody signed in", () => {
  for (const login of ["ada", "Ada", "ada/helper"]) {
    assert.equal(blockFrom(person, own, login), undefined, login);
    assert.equal(blockMine(person, login), undefined, login);
  }
  assert.equal(blockFrom(agent, own, "ines"), undefined);
  assert.equal(blockFrom(null, own, "ines"), undefined);
  assert.equal(
    blockMine(person, "adamant"),
    "/settings/blocked_users?login=adamant#bl-new-h",
  );
});
