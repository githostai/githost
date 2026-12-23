// lib/projects/role-held.ts: a role on a Project below what the organization gives anyway says so.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moreByBase, moreThanGiven } from "../src/lib/projects/role-held.ts";

void test("a team given less than the base role is told what every member can do", () => {
  assert.equal(
    moreByBase("read", "write", "harbor"),
    "every member of harbor can write to it",
  );
  assert.equal(
    moreByBase("write", "admin", "harbor"),
    "every member of harbor is an admin of it",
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
    moreThanGiven({ id, login: "ines" }, role, "write", "harbor", inside);
  assert.equal(
    says(1, "read"),
    "Can do more here: every member of harbor can write to it.",
  );
  assert.equal(says(1, "write"), undefined);
  assert.equal(
    says(2, "write"),
    "Still an admin here: ines is an owner of harbor.",
  );
  assert.equal(says(2, "admin"), undefined);
  assert.equal(says(3, "read"), undefined);
  // The organization didn't say who's in it.
  assert.equal(
    moreThanGiven(
      { id: 1, login: "ines" },
      "read",
      "admin",
      "harbor",
      undefined,
    ),
    undefined,
  );
});
