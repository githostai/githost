// What an agent's start form says before its first start (lib/first-start.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mayDo } from "../src/lib/account/may-do.ts";
import { firstStart } from "../src/lib/first-start.ts";
import { MOST_NAMED } from "../src/lib/new-agent.ts";

const NAMES = new Map([
  [1, "ada/site"],
  [2, "harbor/host"],
]);
const COVERS = {
  scopes: { contents: "write", pull_requests: "write" },
  repos: [1, 2],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
} as const;
const ask = (q: {
  has: string[] | null;
  without?: string[];
  part?: string[];
  made?: string;
  org?: boolean;
  refused?: string[];
}) =>
  firstStart({
    login: "ada/scout",
    may: mayDo(
      {
        grant: COVERS,
        version: 1,
        chosen: null,
        mayStart: true,
        covers: COVERS,
      },
      (id) => NAMES.get(id),
      q.org === true,
      0,
    ),
    made: q.made ?? null,
    without: q.without ?? [],
    part: q.part ?? [],
    refused: q.refused,
    has: q.has,
    person: q.org === true ? null : "Ada",
    tokens: "/t",
  });

void test("with access everywhere it was named for, it says where it works", () => {
  const got = ask({ has: ["Ada/Site", "harbor/host"], made: "1" });
  assert.deepEqual(got.shutOut, []);
  assert.deepEqual(got.works?.repos, ["ada/site", "harbor/host"]);
  assert.equal(got.made, true);
  assert.equal(got.opensPulls, true);
});

void test("its owner's own repository it has no role in is said, whenever it's started", () => {
  const got = ask({ has: ["harbor/host"] });
  assert.deepEqual(got.shutOut, ["ada/site"]);
  assert.deepEqual(got.works?.repos, ["harbor/host"]);
});

void test("another owner's is said only where making it said so: a team can give it access unlisted", () => {
  assert.deepEqual(ask({ has: ["ada/site"] }).shutOut, []);
  assert.deepEqual(
    ask({ has: ["ada/site"], without: ["Harbor/Host"] }).shutOut,
    ["harbor/host"],
  );
});

void test("once it's given access, the address that said otherwise says nothing", () => {
  const got = ask({
    has: ["ada/site", "harbor/host"],
    without: ["harbor/host"],
  });
  assert.deepEqual(got.shutOut, []);
});

void test("a repository the address names and its grant doesn't is never repeated", () => {
  assert.deepEqual(ask({ has: [], without: ["evil/place"] }).shutOut, [
    "ada/site",
  ]);
});

void test("shut out everywhere, it promises neither work nor pull requests", () => {
  const got = ask({ has: [], without: ["harbor/host"] });
  assert.equal(got.works, null);
  assert.equal(got.opensPulls, false);
});

void test("a list that isn't all of them says nothing about what's missing", () => {
  assert.deepEqual(ask({ has: null, without: ["harbor/host"] }).shutOut, []);
});

void test("an organization's own agent works where its grant says, with no role to list", () => {
  assert.deepEqual(ask({ has: [], org: true }).shutOut, []);
});

void test("a public repository it only takes part in is said apart, until it has a role there", () => {
  const got = ask({ has: ["ada/site"], part: ["harbor/host"] });
  assert.deepEqual(got.takesPart, ["harbor/host"]);
  assert.deepEqual(got.shutOut, []);
  assert.deepEqual(got.works?.repos, ["ada/site"]);
  assert.deepEqual(
    ask({ has: ["ada/site", "harbor/host"], part: ["harbor/host"] }).takesPart,
    [],
  );
});

void test("an organization's agent names no repository in its sentence, and still says the public one it only takes part in", () => {
  const first = ask({
    has: ["harbor/host"],
    part: ["ada/site"],
    made: "1",
    org: true,
  });
  assert.deepEqual(first.takesPart, ["ada/site"]);
  assert.deepEqual(first.shutOut, []);
  assert.notEqual(first.works, null);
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
