import assert from "node:assert/strict";
import { test } from "node:test";

import { keptOf, restoredWords } from "../src/lib/repo/history-words.ts";

void test("a kept text reads as it was written, with a discarded review's comments on lines", () => {
  assert.deepEqual(keptOf("issue/5/title", '"Rows split"'), {
    kind: "text",
    text: "Rows split",
    lines: [],
  });
  assert.deepEqual(
    keptOf(
      "pending/9",
      JSON.stringify({
        body: "",
        comments: [{ path: "src/a.ts", line: 3, body: "Why?" }],
      }),
    ),
    { kind: "text", text: "", lines: [{ where: "src/a.ts:3", text: "Why?" }] },
  );
});

void test("anything else is named facts, without the ids it's stored by", () => {
  assert.deepEqual(
    keptOf(
      "issue/5/state",
      JSON.stringify({
        state: "closed",
        stateReason: "not_planned",
        closedBy: null,
        actorId: 101,
      }),
    ),
    {
      kind: "facts",
      facts: [
        { name: "State", value: "closed" },
        { name: "State reason", value: "not planned" },
      ],
    },
  );
});

void test("what's kept as ids says how many, or none", () => {
  const facts = (thing: string, v: unknown) => {
    const k = keptOf(thing, JSON.stringify(v));
    return k.kind === "facts" ? k.facts : k.kind;
  };
  assert.deepEqual(facts("issue/5/labels", [4, 9]), [
    { name: "Labels", value: "2" },
  ]);
  assert.deepEqual(facts("issue/5/assignees", []), [
    { name: "Assignees", value: "None" },
  ]);
  assert.deepEqual(facts("issue/5/milestone", 3), [
    { name: "Milestone", value: "#3" },
  ]);
  assert.deepEqual(facts("issue/5/milestone", null), [
    { name: "Milestone", value: "None" },
  ]);
});

void test("a restore says what came back", () => {
  assert.equal(restoredWords("issue/5/title"), "an earlier title");
  assert.equal(restoredWords("pull/2/base"), "the base branch it had");
  assert.equal(restoredWords("comment/77"), "a comment from its history");
  assert.equal(restoredWords("unknown/1"), "an earlier version");
});
