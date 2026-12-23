// A branch rule as the rules page says it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as Protection from "@githost/repo/protection";
import {
  notAllowed,
  ruleInShort,
  ruleWords,
  saysNotAllowed,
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
      { lock: true, reviews: reviews(1) },
      "Locked: nothing can be pushed to it",
    ],
  ];
  for (const [o, line] of said) assert.equal(ruleInShort(rule(o)), line);
});
