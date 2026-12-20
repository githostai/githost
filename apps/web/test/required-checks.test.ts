// A branch rule's required checks, saved from a form that may be older than the rule (lib/protection.ts
// checksAfter): each action applies only its own change to the list as stored now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checksAfter, type RequiredRow } from "../src/lib/protection.ts";

// The form was loaded with build alone; lint was added from another tab since.
const loaded: RequiredRow[] = [{ context: "build", source: "runner" }];
const stored: RequiredRow[] = [...loaded, { context: "lint", source: "any" }];

void test("adding from an old form keeps a check added since", () => {
  assert.deepEqual(
    checksAfter(stored, {
      kind: "add",
      row: { context: "test", source: "any" },
    }),
    [...stored, { context: "test", source: "any" }],
  );
});

void test("removing from an old form removes only that check", () => {
  assert.deepEqual(checksAfter(stored, { kind: "remove", context: "build" }), [
    { context: "lint", source: "any" },
  ]);
});

void test("saving an old form changes who may answer what it showed, and keeps the rest as stored", () => {
  const sources = new Map(loaded.map((r) => [r.context, "any" as const]));
  assert.deepEqual(checksAfter(stored, { kind: "sources", sources }), [
    { context: "build", source: "any" },
    { context: "lint", source: "any" },
  ]);
});

void test("a check removed since isn't brought back by an old form's save", () => {
  const sources = new Map(
    [...loaded, { context: "gone", source: "any" as const }].map((r) => [
      r.context,
      r.source,
    ]),
  );
  assert.deepEqual(checksAfter(loaded, { kind: "sources", sources }), loaded);
});

void test("adding a check already stored leaves the list as it is", () => {
  assert.deepEqual(
    checksAfter(stored, {
      kind: "add",
      row: { context: "lint", source: "runner" },
    }),
    stored,
  );
});
