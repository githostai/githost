// A person's limits on where they push do nothing while something beside their own grant lets them write
// (the Tenant's `narrowing`): which source that is, for the pages to name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { liftedBy } from "../src/lib/access.ts";

void test("a team or the base permission that gives Write lifts a direct grant's limits", () => {
  const direct = { kind: "direct", role: "write" } as const;
  const team = { kind: "team", team: "core", role: "maintain" } as const;
  const base = { kind: "org", role: "write" } as const;
  assert.deepEqual(liftedBy([team, direct]), team);
  assert.deepEqual(liftedBy([base, direct]), base);
});

void test("a grant of its own, or a source that only reads, lifts nothing", () => {
  assert.equal(liftedBy([{ kind: "direct", role: "admin" }]), undefined);
  assert.equal(
    liftedBy([
      { kind: "direct", role: "write" },
      { kind: "team", team: "docs", role: "triage" },
      { kind: "org", role: "read" },
    ]),
    undefined,
  );
});
