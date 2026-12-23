// What a repository's pages offer somebody its owner has blocked (githost#363): reading, and nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { viewerCan } from "../src/lib/can.ts";
import { abilities } from "../src/lib/collab.ts";

const permissions = {
  admin: false,
  maintain: false,
  push: false,
  triage: false,
  pull: true,
};

void test("somebody blocked is offered no new issue, and is still shown what they may read", () => {
  assert.equal(viewerCan({ permissions }, "issues:write"), true);
  assert.equal(
    viewerCan({ permissions, blocked: true }, "issues:write"),
    false,
  );
  assert.equal(
    viewerCan({ permissions, blocked: true }, "contents:read"),
    true,
  );
});

void test("on a conversation, the refusal's own words stand where the box would be", () => {
  const can = abilities(
    { name: "mara", kind: "user", admin: false },
    { role: "reader", protected: [], blocked: true },
    {
      user: { login: "mara", type: "User" },
      state: "open",
      locked: false,
    } as Parameters<typeof abilities>[2],
  );
  assert.deepEqual(can.can_comment, {
    ok: false,
    why: "Whoever owns this repository has blocked you: you can read here, and change nothing.",
  });
  assert.ok(Object.values(can).every((c) => !c.ok));
});
