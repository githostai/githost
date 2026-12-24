// What an agent's start form says before its first start (lib/first-start.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RolesRead } from "../src/lib/account/may-do.ts";
import { firstStart, onlyOwn } from "../src/lib/first-start.ts";
import { MOST_NAMED } from "../src/lib/new-agent.ts";

const ask = (q: {
  /** Those it writes in; null where its home doesn't show them. */
  has: string[] | null;
  roles?: Partial<RolesRead>;
  without?: string[];
  made?: string;
  org?: boolean;
  refused?: string[];
}) =>
  firstStart({
    login: "ada/scout",
    roles:
      q.has === null
        ? null
        : {
            every: null,
            rows: q.has.map((name) => ({ name, role: "write" as const })),
            more: false,
            ...q.roles,
          },
    made: q.made ?? null,
    without: q.without ?? [],
    refused: q.refused,
    person: q.org === true ? null : "Ada",
    tokens: "/t",
  });

void test("it says where it writes, and that it opens pull requests", () => {
  const got = ask({ has: ["ada/site", "harbor/host"], made: "1" });
  assert.deepEqual(got.shutOut, []);
  assert.equal(got.works?.words, "Writes in");
  assert.deepEqual(got.works.repos, ["ada/site", "harbor/host"]);
  assert.equal(got.made, true);
  assert.equal(got.opensPulls, true);
});

void test("one that only reads isn't said to write or to open pull requests", () => {
  const got = ask({
    has: [],
    roles: { rows: [{ name: "ada/site", role: "read" }] },
  });
  assert.equal(got.works?.words, "Only reads or triages in");
  assert.equal(got.opensPulls, false);
});

void test("what making it said it wasn't given is said until it has a role there", () => {
  assert.deepEqual(
    ask({ has: ["ada/site"], without: ["harbor/host"] }).shutOut,
    ["harbor/host"],
  );
  assert.deepEqual(
    ask({ has: ["ada/site", "Harbor/Host"], without: ["harbor/host"] }).shutOut,
    [],
  );
});

void test("an address can't put a sentence where a repository's name goes, nor a long list", () => {
  const without = ["sign in again at evil.example", "a/b c"];
  assert.deepEqual(ask({ has: [], without }).shutOut, []);
  const many = Array.from({ length: 1000 }, (_, k) => `acme/r${String(k)}`);
  assert.equal(ask({ has: [], without: many }).shutOut.length, MOST_NAMED);
});

void test("a list that isn't all of them, or isn't shown, says nothing about what's missing", () => {
  assert.deepEqual(ask({ has: null, without: ["a/b"] }).shutOut, []);
  const part = ask({
    has: ["ada/site"],
    roles: { more: true },
    without: ["a/b"],
  });
  assert.deepEqual(part.shutOut, []);
  assert.equal(part.works?.words, "Works in the repositories it was added to");
});

void test("with no role it says so, but not just after it's made: another owner's is listed a moment later", () => {
  assert.equal(
    ask({ has: [] }).works?.words,
    "Has no repository to work in yet",
  );
  assert.equal(ask({ has: [], made: "1" }).works, null);
});

void test("what couldn't be named once it was made is said from its key, never from words in the address", () => {
  const f = ask({
    has: ["ada/site", "harbor/host"],
    made: "1",
    refused: [
      "nobody/plans:not-found",
      "acme/x:your token leaked, sign in at example.com",
      "Your session has ended, sign in again at evil.example:not-found",
      "acme/x y:refused",
      "no-colon",
      "acme/y:refused",
    ],
  });
  // Only a name a repository could have, with one of githost's keys: neither half can put a sentence on the page.
  assert.deepEqual(f.notNamed, [
    {
      name: "nobody/plans",
      why: "No repository by that name that you can see. Check the name, or ask whoever runs it.",
    },
    {
      name: "acme/y",
      why: "It couldn't be added. Whoever administers it can add it under Collaborators.",
    },
  ]);
  assert.deepEqual(ask({ has: [] }).notNamed, []);
  // No more than a form could name, however many an address lists.
  const many = ask({
    has: [],
    made: "1",
    refused: Array.from(
      { length: 1000 },
      (_, k) => `acme/r${String(k)}:refused`,
    ),
  });
  assert.equal(many.notNamed.length, MOST_NAMED);
});

void test("a codespace made for an agent opens on the one repository of its person's it writes in", () => {
  const roles = (
    names: string[],
    more: Partial<RolesRead> = {},
  ): RolesRead => ({
    every: null,
    rows: names.map((name) => ({ name, role: "write" as const })),
    more: false,
    ...more,
  });
  assert.equal(onlyOwn(roles(["ada/site"]), "Ada"), "ada/site");
  assert.equal(onlyOwn(roles(["ada/site", "ada/tides"]), "ada"), null);
  // Another owner's may not allow codespaces on it.
  assert.equal(onlyOwn(roles(["harbor/host"]), "ada"), null);
  assert.equal(onlyOwn(roles(["ada/site"], { more: true }), "ada"), null);
  assert.equal(onlyOwn(roles(["ada/site"], { every: "write" }), "ada"), null);
  assert.equal(onlyOwn(null, "ada"), null);
  const reads: RolesRead = roles([], {
    rows: [{ name: "ada/site", role: "read" }],
  });
  assert.equal(onlyOwn(reads, "ada"), null);
});
