// lib/projects/role-held.ts: a role on a Project below what the organization gives anyway says so.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  moreByBase,
  moreThanGiven,
  teamMoreThanGiven,
} from "../src/lib/projects/role-held.ts";

void test("a team given less than the base role is told what every member can do", () => {
  assert.equal(
    moreByBase("read", "write", "harbor"),
    "every member of harbor can write to it",
  );
  assert.equal(
    teamMoreThanGiven("write", "admin", "harbor"),
    "Its members are given Write, but every member of harbor is an admin of it.",
  );
  for (const [role, base] of [
    ["read", "none"],
    ["read", "read"],
    ["write", "read"],
    ["admin", "admin"],
  ] as const)
    assert.equal(moreByBase(role, base, "harbor"), undefined);
});

void test("a person's row says so for a member or an owner, and never for somebody from outside", () => {
  const inside = { members: [1, 2], owners: [2] };
  const says = (id: number, role: "read" | "write" | "admin") =>
    moreThanGiven(id, role, "write", "harbor", inside);
  assert.equal(
    says(1, "read"),
    "Given Read, but every member of harbor can write to it.",
  );
  assert.equal(says(1, "write"), undefined);
  assert.equal(
    says(2, "write"),
    "Given Write, but still an admin, as an owner of harbor.",
  );
  assert.equal(says(2, "admin"), undefined);
  assert.equal(says(3, "read"), undefined);
  // The organization didn't say who's in it.
  assert.equal(
    moreThanGiven(1, "read", "admin", "harbor", undefined),
    undefined,
  );
});
