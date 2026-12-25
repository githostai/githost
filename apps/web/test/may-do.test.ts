// What an agent's page says it may do, from its roles and its switch (lib/account/may-do.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Starts } from "@githost/auth/agents";
import {
  ADD_ROLES,
  addRole,
  justTaken,
  losesWords,
  MAY_REPOS,
  mayDo,
  nowHas,
  takingWords,
  said,
  type MaySentence,
  type RolesRead,
} from "../src/lib/account/may-do.ts";

void test("Add a repository… gives write, triage or read, and no other role a form might send (#894)", () => {
  assert.deepEqual(
    ADD_ROLES.map((r) => r.key),
    ["write", "triage", "read"],
  );
  assert.equal(addRole("read"), "read");
  for (const sent of ["", "admin", "maintain", "Write", "pull"])
    assert.equal(addRole(sent), undefined);
  assert.equal(
    nowHas("wren", "read", ["a/b", "a/c", "a/d"]),
    "wren now has Read in a/b, a/c and a/d",
  );
});

void test("what an agent below loses is its role on every repository, those one by one, or both (#906)", () => {
  assert.deepEqual(
    [
      losesWords({ role: "write", repositories: 0 }),
      losesWords({ role: null, repositories: 1 }),
      losesWords({ role: "admin", repositories: 3 }),
      losesWords({ role: null, repositories: 100 }),
    ],
    [
      "Write on every repository",
      "its role in 1 repository",
      "Admin on every repository, and its role in 3 repositories",
      "its role in 100 or more repositories",
    ],
  );
  assert.equal(mayDo({ ...none, every: "admin" }, null, "ada")?.every, "admin");
  assert.equal(mayDo(none, null, "ada")?.every, null);
});

void test("the question says what the agent keeps, and where those below lose a role (#906)", () => {
  const loser = (n: number, role: "write" | null = null) => ({
    accountId: n,
    login: `ada/a${String(n)}`,
    role,
    repositories: 1,
  });
  const by = { loses: [], more: 0, keeps: [], keepsMore: false };
  const taking = {
    role: "admin",
    givenAt: 1,
    agents: [],
    next: null,
    known: true,
    by,
  } as const;
  const all = takingWords(taking, "wren", "ada");
  assert.equal(all.keeps, "wren has no role in any of ada's repositories");
  assert.equal(all.there, "there");
  assert.deepEqual(all.at, []);
  const some = takingWords(
    {
      ...taking,
      agents: [loser(1), loser(2, "write")],
      by: {
        ...by,
        loses: [
          { name: "kit", agents: 2 },
          { name: "log", agents: 1 },
        ],
        keeps: ["map", "tide"],
      },
    },
    "wren",
    "ada",
  );
  assert.equal(some.keeps, "wren keeps its role only in ada/map and ada/tide");
  assert.deepEqual(some.at, [
    { where: "Every repository", words: "1 agent loses its role" },
    { where: "ada/kit", words: "2 agents lose their role" },
    { where: "ada/log", words: "1 agent loses its role" },
  ]);
  // Which of its keys go is by where its role goes: not where it keeps one, nor anywhere but the owner's.
  assert.equal(some.there, "in the others");
  assert.deepEqual(
    ["ada/kit", "Ada/Map", "ada/tide", "bea/kit"].map((r) => some.goes?.(r)),
    [true, false, false, false],
  );
  // The only one is named; and past what's named, a count.
  const many = takingWords(
    {
      ...taking,
      agents: [loser(1)],
      by: {
        ...by,
        loses: [{ name: "kit", agents: 1 }],
        keeps: ["map", "tide"],
        keepsMore: true,
      },
    },
    "wren",
    "ada",
  );
  assert.deepEqual(many.at, [
    { where: "ada/kit", words: "ada/a1 loses its role" },
  ]);
  assert.match(many.keeps, /in more than 2 repositories$/);
  // Not every one it keeps is named, so nothing is said of its keys.
  assert.equal(many.goes, null);
  assert.equal(takingWords({ ...taking, by: null }, "wren", "ada").goes, null);
});

const none: RolesRead = { every: null, rows: [], more: false };
const starts: Starts = { mayStart: true, models: null, effort: null };
const words = (xs: readonly MaySentence[] | undefined) =>
  (xs ?? []).map((m) => m.words);
const works = (read: Partial<RolesRead>) => {
  const w = mayDo({ ...none, ...read }, null, "ada")?.works;
  assert.ok(w !== null && w !== undefined);
  return { says: w.says.words, limits: words(w.limits) };
};
const PUBLIC = "Can read any public repository, as anyone can";
const ANY_FILE = "Can change any file, workflow files and hooks included";

void test("what the viewer isn't shown is left out, and with neither there's no section", () => {
  assert.equal(mayDo(null, null, "ada"), null);
  assert.equal(mayDo(null, starts, "ada")?.works, null);
  assert.equal(mayDo(none, null, "ada")?.starts, null);
});

void test("with no role anywhere it reads what's public, and nothing says it can change a file", () => {
  assert.deepEqual(works({}), {
    says: "Has no repository to work in yet",
    limits: [PUBLIC],
  });
});

void test("where it writes, it can change any file, workflow files and hooks included", () => {
  const site = { name: "ada/site", role: "write" } as const;
  const docs = { name: "ada/docs", role: "read" } as const;
  assert.deepEqual(works({ rows: [site] }), {
    says: "Works in the repositories below",
    limits: [ANY_FILE, PUBLIC],
  });
  // Not everywhere, or not known to be: only where it writes.
  const some =
    "Where it writes, it can change any file, workflow files and hooks included";
  assert.deepEqual(works({ rows: [site, docs] }).limits, [some, PUBLIC]);
  assert.deepEqual(works({ rows: [site], more: true }).limits, [some, PUBLIC]);
  assert.deepEqual(works({ rows: [docs] }).limits, [PUBLIC]);
});

void test("roles the viewer can't see aren't said to be none", () => {
  assert.equal(
    works({ more: true }).says,
    "Works in the repositories it was added to",
  );
});

void test("a role on every repository is said as one, and from write up it can make more", () => {
  assert.deepEqual(works({ every: "write" }), {
    says: "Writes in every repository of ada's, new ones included",
    limits: [ANY_FILE, "Can make repositories", PUBLIC],
  });
  assert.deepEqual(works({ every: "read" }), {
    says: "Reads every repository of ada's, new ones included",
    limits: [PUBLIC],
  });
});

void test("whether it starts agents, and on what, only while it may", () => {
  const on = (s: Partial<Starts>) =>
    mayDo(null, { ...starts, ...s }, "ada")?.starts;
  assert.equal(on({})?.says.words, "Can make agents, and start and steer them");
  assert.deepEqual(on({})?.limits, []);
  assert.match(
    words(on({ models: ["claude-sonnet-5-5"] })?.limits).join(),
    /^Can start agents on Sonnet 5\.5$/,
  );
  const off = on({ mayStart: false, models: ["claude-sonnet-5-5"] });
  assert.equal(off?.says.words, "Can't make or start agents");
  assert.deepEqual(off.limits, []);
});

void test("a sentence names so many repositories, and counts the rest", () => {
  const names = Array.from(
    { length: MAY_REPOS + 2 },
    (_, i) => `a/r${String(i)}`,
  );
  const s = said("Writes in", names);
  assert.equal(s.repos.length, MAY_REPOS);
  assert.equal(s.more, 2);
});

void test("a repository just taken away isn't listed, though the list hears of it a moment later (#902)", () => {
  const rows = [{ name: "ada/notes" }, { name: "ada/tides" }];
  const now = 1_000_000;
  const kept = [{ name: "ada/tides" }];
  assert.deepEqual(justTaken(rows, "Ada/notes", now - 2_000, now), {
    took: "Ada/notes",
    rows: kept,
  });
  assert.deepEqual(justTaken(kept, "ada/notes", now - 900_000, now), {
    took: "ada/notes",
    rows: kept,
  });
  // Added again since, or never taken away: the list is right, and nothing says it's gone.
  for (const at of [now - 900_000, Number.NaN])
    assert.deepEqual(justTaken(rows, "ada/notes", at, now), {
      took: null,
      rows,
    });
  assert.deepEqual(justTaken(rows, null, 0, now), { took: null, rows });
});
