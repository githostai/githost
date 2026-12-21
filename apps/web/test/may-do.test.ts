// What an agent's page says it may do, from the grant auth holds (lib/account/may-do.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAY_REPOS,
  mayDo,
  mayDoRepos,
  type MayDoRead,
} from "../src/lib/account/may-do.ts";

const NOW = Date.UTC(2026, 11, 18);
type Answer = NonNullable<MayDoRead>;
type Covers = NonNullable<Answer["covers"]>;

const FULL: Covers = {
  scopes: { contents: "write", metadata: "read" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const answer = (covers: Covers | null, mayStart = true): Answer => ({
  grant: covers,
  version: 1,
  covers,
  chosen: null,
  mayStart,
});
const name = (id: number) => (id < 100 ? `ada/r${String(id)}` : undefined);
const shown = (read: MayDoRead, org = false) => {
  const m = mayDo(read, name, org, NOW);
  assert.ok(m !== null);
  return m;
};
/** Every sentence: all it can and can't do, or the one that says nothing it's given holds. */
const everything = (read: MayDoRead, org = false) => {
  const m = shown(read, org);
  return m.all.length > 0 ? m.all : [m.works.says];
};
const words = (covers: Covers | null, org = false, mayStart = true) =>
  everything(answer(covers, mayStart), org).map((m) => m.words);

const RUNS =
  "Can make agents, and start, steer, fund and retire those it made, and change what they may do";

void test("a refusal shows nothing", () => {
  assert.equal(mayDo(null, name, false, NOW), null);
});

void test("with no grant, its roles decide, and it runs the agents it makes", () => {
  assert.deepEqual(words(null), [
    "Has no limits but its role in each of",
    RUNS,
  ]);
});

void test("an organization's agent with no grant set reads as what it covers, not as unlimited", () => {
  const m = everything(
    {
      ...answer(
        { ...FULL, scopes: { metadata: "read", contents: "read" } },
        false,
      ),
      grant: null,
    },
    true,
  ).map((x) => x.words);
  assert.deepEqual(m, [
    "Can read metadata and contents, but can't change them",
    "Works everywhere it has a role",
    "Can't make repositories",
    "Can't make or start agents",
    "Never does more than the person it acts for could, in each of",
  ]);
});

void test("a full grant says each thing it allows, starting agents among them in their own words", () => {
  assert.deepEqual(
    words({
      ...FULL,
      scopes: { contents: "write", administration: "write" },
      makesRepos: true,
    }),
    [
      "Can read and change contents and administration",
      "Can't open pull requests",
      "Can't change workflow files or hooks",
      "Can make repositories",
      RUNS,
      "Is also held to its role in each of",
    ],
  );
});

void test("the models it starts agents on are said only where it starts agents", () => {
  const on = "Can start agents on Sonnet 5.5, up to high effort";
  const limits = { models: ["claude-sonnet-5-5"], effort: "high" };
  assert.ok(words({ ...FULL, ...limits }).includes(on));
  const doesnt = words({ ...FULL, ...limits }, false, false);
  assert.ok(!doesnt.includes(on));
  assert.ok(doesnt.includes("Can't make or start agents"));
});

void test("a narrow grant still reads what's public, and works in what it makes only where it makes any", () => {
  const narrow = words({ ...FULL, repos: [1] });
  assert.ok(narrow.includes("Can read any public repository, as anyone can"));
  assert.ok(narrow.includes("Can't make repositories"));
  assert.ok(
    words({ ...FULL, repos: [1], makesRepos: true }).includes(
      "Can make repositories, and works in those it makes",
    ),
  );
});

void test("files that take a permission of their own are said only of an agent that writes contents", () => {
  const workflows = "Can't change workflow files or hooks";
  const settings = "Can't change githost's settings file, .githost/config";
  const held = words(FULL);
  assert.ok(held.includes(workflows) && held.includes(settings));
  const both = words({
    ...FULL,
    scopes: { contents: "write", workflows: "write", administration: "write" },
  });
  assert.ok(!both.includes(workflows) && !both.includes(settings));
  const reads = words({ ...FULL, scopes: { contents: "read" } });
  assert.ok(!reads.includes(workflows) && !reads.includes(settings));
});

void test("branch and folder limits say nothing of an agent that can't write", () => {
  const m = words({
    ...FULL,
    scopes: { contents: "read" },
    refs: ["refs/heads/x"],
    paths: ["docs/"],
  });
  assert.ok(!m.some((w) => /^(Pushes|Changes)/.test(w)));
});

void test("a grant that has ended says only that: nothing else it says is true any more", () => {
  const m = everything(
    answer({ ...FULL, expiresAt: NOW, refs: ["refs/heads/x"] }),
  );
  assert.equal(m.length, 1);
  assert.match(
    m[0]?.words ?? "",
    /^githost refuses every request it makes as itself: its access ended on$/,
  );
  assert.equal(m[0]?.on, NOW);
});

void test("a grant that will end says when", () => {
  const last = everything(answer({ ...FULL, expiresAt: NOW + 1 })).at(-1);
  assert.equal(last?.on, NOW + 1);
});

void test("a grant of nothing says it can't act", () => {
  assert.deepEqual(words({ ...FULL, scopes: {}, repos: [] }, false, false), [
    "Has no permissions until its access is set",
  ]);
});

void test("its repositories are named where the viewer reads them, and the rest only counted", () => {
  const some = everything(answer({ ...FULL, repos: [1, 2, 100] })).find(
    (m) => m.words === "Works only in",
  );
  assert.deepEqual(some?.repos, ["ada/r1", "ada/r2"]);
  assert.equal(some.more, 1);
  const none = words({ ...FULL, repos: [100] });
  assert.ok(
    none.includes("Works only in 1 repository, which isn't shown to you"),
  );
});

void test("a long list names the first MAY_REPOS and counts the rest", () => {
  const read = answer({
    ...FULL,
    repos: Array.from({ length: MAY_REPOS + 5 }, (_, i) => i + 1),
  });
  assert.equal(mayDoRepos(read).length, MAY_REPOS);
  const m = everything(read).find((x) => x.words === "Works only in");
  assert.equal(m?.repos.length, MAY_REPOS);
  assert.equal(m.more, 5);
});

void test("limits on refs and folders are said as they're written; no limit says nothing", () => {
  const m = everything(
    answer({ ...FULL, refs: ["refs/heads/agent/*"], paths: ["docs/"] }),
  );
  assert.deepEqual(
    m.filter((x) => x.code.length > 0).map((x) => [x.words, x.code]),
    [
      ["Pushes and merges only to", ["refs/heads/agent/*"]],
      ["Changes files only in", ["docs/"]],
    ],
  );
  assert.ok(!words(FULL).some((w) => /^(Pushes|Changes)/.test(w)));
});

void test("a permission the page has no label for is still said", () => {
  assert.equal(
    words({ ...FULL, scopes: { new_thing: "write" } })[0],
    "Can read and change new thing",
  );
});

const works = (covers: Covers, org = false) => {
  const { says, limits } = shown(answer(covers), org).works;
  return {
    says: `${says.words}${says.repos.map((r) => ` ${r}`).join("")}${says.then}`,
    limits: limits.map((m) => m.words),
  };
};

void test("where it works and what it changes there are one sentence, with its limits under it", () => {
  assert.deepEqual(
    works({
      ...FULL,
      scopes: { contents: "write", issues: "write", pull_requests: "read" },
      repos: [1],
      refs: ["refs/heads/agent/*"],
    }),
    {
      says: "Works only in ada/r1, and can change code and issues there",
      limits: [
        "Can't open pull requests",
        "Pushes and merges only to",
        "Its role is set in each of",
      ],
    },
  );
  assert.equal(
    works({ ...FULL, scopes: { contents: "read" } }).says,
    "Works everywhere it has a role, and can only read there",
  );
});

void test("an organization's agent works where it has a role, whatever its grant names", () => {
  assert.deepEqual(works(FULL, true), {
    says: "Works everywhere it has a role, and can change code there",
    limits: [
      "Can't open pull requests",
      "Its role is set in each of",
      "The most it can do is changed through the API",
    ],
  });
  const unset = shown(
    {
      ...answer(
        { ...FULL, scopes: { metadata: "read", contents: "read" } },
        false,
      ),
      grant: null,
    },
    true,
  );
  assert.equal(
    unset.works.says.words,
    "Can only read, and only what its organization's members can",
  );
  assert.equal(unset.starts?.may, false);
});

void test("nobody has limited it: it says so, and it starts agents", () => {
  const m = shown(answer(null));
  assert.equal(m.works.limits[0]?.words, "Nobody has limited it");
  assert.equal(m.starts?.may, true);
});

void test("with nothing it says in force, whether it starts agents isn't said", () => {
  assert.equal(shown(answer({ ...FULL, expiresAt: NOW })).starts, null);
  assert.equal(
    shown(answer({ ...FULL, scopes: {}, repos: [] }, false)).starts,
    null,
  );
});

void test("a repository its grant names, and it has no role in, is said before anything it's given to do there", () => {
  const m = mayDo(
    answer({
      ...FULL,
      scopes: { contents: "write", pull_requests: "write" },
      repos: [1, 2, 3],
    }),
    name,
    false,
    NOW,
    (id) => (id === 1 ? "private" : id === 2 ? "public" : undefined),
  );
  assert.deepEqual(
    m?.works.limits
      .slice(0, 2)
      .map((l) => `${l.words} ${l.repos.join(" ")}${l.then}`),
    [
      "Has no role yet in ada/r1, so it can't see it",
      "Has no role yet in ada/r2, so it can't push there",
    ],
  );
  assert.deepEqual(m.noRole, ["ada/r1", "ada/r2"]);
  // It may open pull requests, so nothing says it can't.
  assert.ok(m.works.limits.every((l) => !/pull requests/.test(l.words)));
});

void test("a repository is added and taken away on the page where its grant keeps a list (githost#665)", () => {
  const listOf = { ...FULL, repos: [1, 2, 200] };
  const limits = (covers: Covers, org: boolean) =>
    shown(answer(covers), org).works.limits.map((m) => m.words);
  assert.equal(shown(answer(listOf)).adds, true);
  assert.equal(shown(answer(listOf), true).adds, true);
  // Each it's kept to that the viewer reads, by id; one they can't see isn't offered.
  assert.deepEqual(shown(answer(listOf)).kept, [
    { id: 1, name: "ada/r1" },
    { id: 2, name: "ada/r2" },
  ]);
  // A person's agent's list is wholly the page's; an organization's says what's left to the API.
  assert.ok(!limits(listOf, false).some((w) => w.includes("through the API")));
  assert.ok(
    limits(listOf, true).includes(
      "The most it can do is changed through the API",
    ),
  );
  // Every repository: nothing to add to or take from.
  assert.equal(shown(answer(FULL), true).adds, false);
  assert.deepEqual(shown(answer(FULL), true).kept, []);
  // Nobody set it a grant, or none limits it: no list.
  assert.equal(shown(answer(null)).adds, false);
  const unset = shown(
    { grant: null, version: 1, covers: listOf, chosen: null, mayStart: true },
    true,
  );
  assert.equal(unset.adds, false);
  assert.deepEqual(unset.kept, []);
});
