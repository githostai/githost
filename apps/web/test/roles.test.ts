// What the start form reads of a goal as it's typed, and why a role can't be started in.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  goalRepo,
  repoTyped,
  rolesUnread,
  roleWrong,
  type RolesHere,
} from "../src/lib/roles.ts";

const here: RolesHere = {
  repo: "maya/field-guide",
  folder: "roles",
  roles: [
    { role: "worker", model: null, effort: null, wrong: null },
    { role: "bad", model: null, effort: null, wrong: "roles/bad.md is empty" },
  ],
  more: false,
  wrong: null,
};

void test("a goal names its repository only as an issue", () => {
  assert.equal(goalRepo("maya/field-guide#12"), "maya/field-guide");
  assert.equal(goalRepo(" maya/field-guide#12: the map "), "maya/field-guide");
  for (const v of ["", "maya/field-guide", "#12", "see maya/field-guide#12"])
    assert.equal(goalRepo(v), null, v);
});

void test("a repository is owner/name", () => {
  assert.equal(repoTyped(" maya/field-guide "), "maya/field-guide");
  for (const v of ["", "maya", "maya/a/b", "maya/a b", "maya/a#1"])
    assert.equal(repoTyped(v), null, v);
});

void test("why a role can't be started in", () => {
  assert.equal(roleWrong(here, "worker"), null);
  assert.equal(roleWrong(here, "bad"), "roles/bad.md is empty.");
  assert.match(roleWrong(here, "gone") ?? "", /^There’s no gone\.md in maya/);
  // Past what's listed, the start decides.
  assert.equal(roleWrong({ ...here, more: true }, "gone"), null);
  assert.match(roleWrong({ ...here, roles: [] }, "worker") ?? "", /no roles/);
  assert.equal(roleWrong(rolesUnread("maya/x", "Why."), "worker"), "Why.");
});
