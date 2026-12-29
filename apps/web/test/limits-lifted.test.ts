// A person's limits on where they push do nothing while something beside their own grant lets them write
// (the Tenant's `narrowing`): which source that is, for the pages to name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { liftedBy } from "@githost/lib/lifted-by";
import { alsoThrough, everyMembers, nobodyAdded } from "../src/lib/access.ts";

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
  // What was given here is the highest: every team. What each member has isn't said of one.
  assert.deepEqual(alsoThrough([direct, base, team("pilots")]), {
    teams: [team("pilots")],
    more: 0,
  });
  // A team is: the first sentence says so, and what was given here.
  const gauge = { ...team("gauge"), role: "write" } as const;
  assert.deepEqual(alsoThrough([gauge, direct, team("pilots")]), {
    teams: [team("pilots")],
    more: 0,
  });
  assert.deepEqual(
    alsoThrough([gauge, ...["a", "b", "c", "d", "e"].map(team)]),
    { teams: [team("a"), team("b"), team("c")], more: 2 },
  );
  // Nothing to say of one way in, an owner, or an agent's role on every repository, which its row has.
  assert.deepEqual(alsoThrough([direct]).teams, []);
  assert.deepEqual(
    alsoThrough([{ kind: "org", role: "admin", owns: true }, team("a")]).teams,
    [],
  );
  assert.deepEqual(
    alsoThrough([direct, { kind: "all", role: "read" }]).teams,
    [],
  );
});

void test("what every member has at least comes from any member's row, never an owner's", () => {
  const base = { kind: "org", role: "read" } as const;
  const owner = { kind: "org", role: "admin", owns: true } as const;
  assert.deepEqual(
    everyMembers([
      { sources: [owner] },
      { sources: [{ kind: "team", team: "core", role: "write" }, base] },
    ]),
    base,
  );
  assert.equal(everyMembers([{ sources: [owner] }]), undefined);
});

void test("a person's own private repository says they have let nobody else in, and never hints at others (githost#388)", () => {
  const own = {
    visibility: "private",
    org: undefined,
    yours: true,
    beside: { everywhere: false },
  } as const;
  assert.equal(nobodyAdded(own), "You haven't given anybody else access.");
  assert.match(
    nobodyAdded({ ...own, beside: { everywhere: true } }),
    /^Your agents that have a role on every .* You haven't given anybody else/,
  );
  // Somebody who isn't told, or isn't its owner, reads nothing that may be untrue.
  for (const other of [
    { ...own, yours: false },
    { ...own, beside: undefined },
  ])
    assert.equal(nobodyAdded(other), "No one is added directly.");
  assert.match(nobodyAdded({ ...own, visibility: "public" }), /^Anyone can/);
  assert.match(nobodyAdded({ ...own, org: "acme" }), /through acme or its/);
});
