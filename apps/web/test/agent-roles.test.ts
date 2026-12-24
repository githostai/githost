// What a list of agents says each may do (lib/agents.ts roleWords, githost#404).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  everywhereWords,
  roleWords,
  type OwnedAgent,
} from "../src/lib/agents.ts";

void test("an agent's row says the most it may do and where, and nothing where that isn't known", () => {
  const cases: [
    OwnedAgent["reposCount"],
    OwnedAgent["roles"],
    string | null,
  ][] = [
    [0, { every: "admin", highest: null }, "Admin in every repository"],
    [3, { every: "write", highest: "read" }, "Write in every repository"],
    [
      3,
      { every: "read", highest: "write" },
      "Read in every repository, up to Write in some",
    ],
    [1, { every: null, highest: "write" }, "Write in 1 repository"],
    [3, { every: null, highest: "admin" }, "Up to Admin in 3 repositories"],
    [3, { every: null, highest: "read" }, "Read in 3 repositories"],
    [30, { every: null, highest: "write" }, "Up to Write in 30+ repositories"],
    [0, { every: null, highest: null }, "None in any repository"],
    // Past what's counted, a higher one may be among the rest.
    [30, { every: null, highest: null }, null],
    [3, null, null],
    [null, null, null],
  ];
  for (const [n, roles, words] of cases)
    assert.equal(roleWords({ reposCount: n, roles }, 30), words);
});

void test("those with a role on every repository are named with it, and how many more there are", () => {
  const said = (
    shown: readonly (readonly [string, "read" | "write" | "admin"])[],
    total = shown.length,
  ) =>
    everywhereWords(
      shown.map(([login, role]) => ({ login, role })),
      total,
    )
      .map((w) => (typeof w === "string" ? w : w.login))
      .join("");
  assert.equal(said([]), "");
  assert.equal(
    said([["kite", "admin"]]),
    "kite has Admin in every repository.",
  );
  assert.equal(
    said([
      ["kite", "admin"],
      ["auk", "read"],
      ["coot", "read"],
    ]),
    "kite has Admin in every repository, and auk and coot have Read.",
  );
  assert.equal(
    said(
      [
        ["kite", "admin"],
        ["snipe", "write"],
        ["auk", "read"],
      ],
      4,
    ),
    "kite has Admin in every repository, snipe has Write, auk has Read, and 1 more has a role there.",
  );
});
