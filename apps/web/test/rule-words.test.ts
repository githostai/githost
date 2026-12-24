// A branch rule as the rules page says it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as Protection from "@githost/repo/protection";
import {
  besideWords,
  notAllowed,
  onceDeleted,
  ruleAlso,
  ruleInShort,
  ruleWords,
  saysNotAllowed,
  stillHeld,
  refusedByMod,
} from "../src/lib/rule-words.ts";

const open = {
  reviews: null,
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: true,
  deletions: true,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
  exclude: [],
  checksOnCreate: false,
  name: null,
  off: null,
  blockCreations: false,
};

void test("a rule that asks for nothing says nothing", () => {
  assert.deepEqual(ruleWords(open), []);
});

void test("a rule says each thing a change has to pass", () => {
  assert.deepEqual(
    ruleWords({
      ...open,
      reviews: {
        count: 2,
        dismissStale: true,
        lastPush: true,
        codeOwners: true,
      },
      checks: { strict: true, contexts: ["build"], runner: ["build"] },
      conversationResolution: true,
      linearHistory: true,
      forcePushes: false,
      deletions: false,
    }),
    [
      "Changes go through a pull request with 2 approvals.",
      "A new push takes back the approvals given before it.",
      "Someone other than whoever pushed last has to approve.",
      "The owners of the files changed have to approve.",
      "Every review conversation has to be resolved.",
      "These checks have to pass, with the branch up to date:",
      "History stays linear: no merge commits.",
      "Force pushes are refused.",
      "Deleting the branch is refused.",
    ],
  );
});

void test("a locked branch says so to any reader, and not who may push all the same", () => {
  for (const enforceAdmins of [true, false])
    assert.deepEqual(ruleWords({ ...open, lock: true, enforceAdmins }), [
      "The branch is locked.",
    ]);
});

void test("no approval asked for, no word of approvals", () => {
  assert.deepEqual(
    ruleWords({
      ...open,
      reviews: {
        count: 0,
        dismissStale: true,
        lastPush: false,
        codeOwners: false,
      },
      checks: { strict: false, contexts: [], runner: [] },
    }),
    ["Changes go through a pull request."],
  );
});

void test("a rule that refuses new branches says so", () => {
  assert.deepEqual(ruleWords({ ...open, blockCreations: true }), [
    "Creating a branch it covers is refused.",
  ]);
});

void test("a refusal's reason is a sentence of its own", () => {
  assert.equal(
    notAllowed("Whoever owns this repository has blocked you"),
    "You aren't allowed to do that here. Whoever owns this repository has blocked you.",
  );
  assert.equal(
    notAllowed("you can't approve it."),
    "You aren't allowed to do that here. You can't approve it.",
  );
  assert.ok(saysNotAllowed(notAllowed("Forbidden")));
  assert.ok(!saysNotAllowed("Unknown action."));
});

void test("a rule in a line says what a change needs to get in", () => {
  const rule = (o: Partial<Protection.Rule>): Protection.Rule => ({
    reviews: null,
    checks: null,
    enforceAdmins: true,
    linearHistory: false,
    forcePushes: false,
    deletions: false,
    blockCreations: false,
    lock: false,
    conversationResolution: false,
    bypass: [],
    bypassTeams: [],
    mergeQueue: null,
    exclude: [],
    checksOnCreate: false,
    name: null,
    off: null,
    ...o,
  });
  const reviews = (count: number) => ({
    count,
    dismissStale: false,
    lastPush: false,
    codeOwners: false,
  });
  const checks = (...contexts: string[]) => ({
    strict: false,
    contexts,
    runner: [],
  });
  const said: [Partial<Protection.Rule>, string][] = [
    [{}, "A push or a pull request"],
    [{ reviews: reviews(0) }, "A pull request"],
    [{ checks: checks("test") }, "A push or a pull request with 1 check"],
    [
      { reviews: reviews(2), checks: checks("test", "lint") },
      "A pull request with 2 approvals and 2 checks",
    ],
    [
      { reviews: reviews(1), blockCreations: true },
      "A pull request with 1 approval. New branches are refused",
    ],
    [
      { lock: true, reviews: reviews(1), enforceAdmins: true },
      "Locked: nothing can be pushed to it",
    ],
    [
      { lock: true, enforceAdmins: false },
      "Locked: only administrators can push to it",
    ],
  ];
  for (const [o, line] of said) assert.equal(ruleInShort(rule(o)), line);
});

const one = {
  count: 1,
  dismissStale: true,
  lastPush: false,
  codeOwners: false,
};

void test("the administrators' list says what else a rule holds, and nothing of a plain one", () => {
  assert.deepEqual(
    ruleAlso({ ...open, reviews: one, forcePushes: false, deletions: false }),
    [],
  );
  assert.deepEqual(
    ruleAlso({
      ...open,
      reviews: { ...one, codeOwners: true },
      conversationResolution: true,
      linearHistory: true,
      enforceAdmins: false,
      bypass: [7],
      bypassTeams: [{ id: 3, slug: "pilots" }],
    }),
    [
      "Also asks for code owners' approval, resolved conversations and no merge commits.",
      "Allows force pushes and deleting the branch.",
      "It doesn't hold administrators.",
      "2 people or teams can skip its approvals.",
    ],
  );
  assert.deepEqual(
    ruleAlso({ ...open, forcePushes: false, deletions: false, bypass: [7] }),
    ["1 person or team can skip its approvals."],
  );
});

void test("deleting a rule says what anyone who can write could then do", () => {
  const shut = { ...open, forcePushes: false, deletions: false };
  assert.equal(
    onceDeleted(
      {
        ...shut,
        reviews: one,
        checks: { strict: false, contexts: ["build"], runner: [] },
      },
      "main",
      true,
    ),
    "Anyone who can write here, agents included, can then push straight to main, without a pull request, an approval or a passing check; and replace the commits there with a force push.",
  );
  assert.equal(
    onceDeleted(
      { ...shut, reviews: { ...one, count: 0 }, blockCreations: true },
      "release/*",
      false,
    ),
    "Anyone who can write here, agents included, can then push straight to any branch that release/* covers, without a pull request; replace the commits there with a force push; delete such a branch; and start a new one.",
  );
  assert.equal(
    onceDeleted(
      { ...open, checks: { strict: false, contexts: ["build"], runner: [] } },
      "docs",
      false,
    ),
    "Anyone who can write here, agents included, can then push or merge into docs while its checks fail.",
  );
  // Asking only for the last push's approval is asking for one.
  assert.match(
    onceDeleted(
      { ...open, reviews: { ...one, count: 0, lastPush: true } },
      "docs",
      false,
    ),
    /without a pull request or an approval/,
  );
});

void test("a mod's refusal reads as a sentence, by its title, without the branch's full name", () => {
  const large = refusedByMod(
    "mod no-large-files/noLargeFiles refused refs/heads/main:\n  video.bin is 11.5 MB, and files here stay under 10 MB.\n  Keep it on a release instead.",
  );
  assert.equal(large?.file, "no-large-files");
  assert.equal(
    large.words("Keep large files out"),
    "The mod “Keep large files out” refused it: video.bin is 11.5 MB, and files here stay under 10 MB.\nKeep it on a release instead.",
  );
  assert.equal(
    refusedByMod(
      "mod triage/no-merges refused refs/heads/main:\n  no merges on Fridays",
    )?.words(),
    "The mod triage refused it: no merges on Fridays.",
  );
  const none = refusedByMod(
    "githost refused refs/heads/main:\n  the hooks couldn't read this change (busy); try again",
  );
  assert.equal(none?.file, undefined);
  assert.equal(
    none?.words(),
    "githost refused it: the hooks couldn't read this change (busy); try again.",
  );
  assert.equal(
    refusedByMod(
      "labels.ts refused refs/heads/main:\n  its hooks gave no answer",
    )?.words(),
    "The mod labels.ts refused it: its hooks gave no answer.",
  );
  assert.equal(refusedByMod("protected: main needs a pull request"), undefined);
  assert.equal(refusedByMod("The base branch moved."), undefined);
});

void test("a rule says which branches it leaves out, to everyone and in the administrators' list", () => {
  const rule = { ...open, exclude: ["refs/heads/wip/**", "refs/heads/main"] };
  assert.deepEqual(ruleWords(rule), ["It doesn't cover wip/** and main."]);
  assert.ok(ruleAlso(rule).includes("It doesn't cover wip/** and main."));
});

void test("a rule's page names the others that hold its branches, and what still does without it (githost#1047)", () => {
  const whole = (...p: string[]) => ({
    whole: p.map((x) => "refs/heads/" + x),
    part: [],
  });
  const part = { whole: [], part: ["refs/heads/release/1"] };
  assert.equal(besideWords("main", whole()), undefined);
  assert.equal(
    besideWords("main", whole("**")),
    "The rule for ** covers main too, and a change there has to meet both.",
  );
  assert.equal(
    besideWords("main", whole("**", "m*")),
    "The rules for ** and m* cover main too, and a change there has to meet every one.",
  );
  assert.equal(
    besideWords("release/*", part),
    "The rule for release/1 covers some of the same branches, and a change to those has to meet both.",
  );
  assert.equal(stillHeld("main", whole(), "Anyone can."), "Anyone can.");
  assert.equal(
    stillHeld("main", whole("**"), "Anyone can."),
    "The rule for ** still covers main.",
  );
  assert.equal(
    stillHeld("release/*", part, "Anyone can."),
    "Anyone can. The rule for release/1 still covers some of those branches.",
  );
});

void test("a rule says what its ruleset is called, and that its checks hold a new branch", () => {
  const rule = {
    ...open,
    name: "Protect main",
    checks: { strict: false, contexts: ["test"], runner: [] },
    checksOnCreate: true,
  };
  const words = ruleWords(rule);
  assert.equal(words[0], "Its ruleset is called “Protect main”.");
  assert.ok(
    words.includes("A new branch starts from a commit that has passed them."),
  );
  assert.equal(ruleAlso(rule)[0], "Its ruleset is called “Protect main”.");
  assert.equal(
    ruleWords(open).some((l) => l.includes("called")),
    false,
  );
});
