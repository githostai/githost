// What the question before Base permissions go says when nobody loses a repository (githost#1063).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BaseOnly, nobodyLoses } from "../src/lib/account/base-only.ts";

const only = (
  count: number,
  keep: number,
  losses: { repositories: number; count: number } | undefined,
): BaseOnly => ({
  count,
  logins: [],
  more: false,
  keep,
  losses: losses === undefined ? undefined : { ...losses, people: [] },
});

void test("with none but public repositories nobody loses one, whoever has only the base role", () => {
  const said = "harbor has none that aren't public";
  assert.equal(
    nobodyLoses(only(3, 0, { repositories: 0, count: 0 }), "harbor"),
    said,
  );
  assert.equal(
    nobodyLoses(only(0, 0, { repositories: 0, count: 0 }), "harbor"),
    said,
  );
});

void test("an organization of owners has nobody to lose one", () => {
  assert.equal(
    nobodyLoses(only(0, 0, { repositories: 4, count: 0 }), "harbor"),
    "harbor has no members besides its owners",
  );
});

void test("members who were given every one keep them", () => {
  assert.equal(
    nobodyLoses(only(0, 2, { repositories: 4, count: 0 }), "harbor"),
    "each member has every one from a team, or was given it directly",
  );
});

void test("it's silent where somebody loses one, or it isn't known", () => {
  for (const o of [
    only(1, 0, { repositories: 4, count: 0 }),
    only(0, 1, { repositories: 4, count: 1 }),
    only(0, 200, undefined),
  ])
    assert.equal(nobodyLoses(o, "harbor"), undefined);
});
