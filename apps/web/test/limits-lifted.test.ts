// A person's limits on where they push do nothing while something beside their own grant lets them write
// (the Tenant's `narrowing`): which source that is, for the pages to name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { alsoThrough, liftedBy } from "../src/lib/access.ts";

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

void test("a row names every way in beside the highest and what was given here (githost#1071)", () => {
  const direct = { kind: "direct", role: "write" } as const;
  const team = (name: string) =>
    ({ kind: "team", team: name, role: "read" }) as const;
  const base = { kind: "org", role: "read" } as const;
  // What was given here is the highest: each of the others.
  assert.deepEqual(alsoThrough([direct, team("pilots"), base]), {
    named: [team("pilots"), base],
    more: 0,
  });
  // A team is: the first sentence says so, and what was given here.
  const gauge = { ...team("gauge"), role: "write" } as const;
  assert.deepEqual(alsoThrough([gauge, direct, team("pilots")]), {
    named: [team("pilots")],
    more: 0,
  });
  assert.deepEqual(
    alsoThrough(
      [gauge, ..."abcde"].map((s) => (typeof s === "string" ? team(s) : s)),
    ),
    {
      named: [team("a"), team("b"), team("c")],
      more: 2,
    },
  );
  // Nothing to say of one way in, an owner, or an agent's role on every repository, which its row has.
  assert.deepEqual(alsoThrough([direct]).named, []);
  assert.deepEqual(
    alsoThrough([{ kind: "org", role: "admin", owns: true }, team("a")]).named,
    [],
  );
  assert.deepEqual(
    alsoThrough([direct, { kind: "all", role: "read" }]).named,
    [],
  );
});
