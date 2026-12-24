// Whether an agent holds a role where its goal's issue is, as its page asks before it says that it doesn't (githost#1002).
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdsIn } from "../src/lib/account/may-do.ts";

const rows = [{ name: "harbor/Books", role: "read" }] as const;

void test("a role in the repository itself counts, however it's cased", () => {
  const roles = { every: null, rows, more: false };
  assert.equal(holdsIn(roles, "Harbor/books", "ada"), true);
  assert.equal(holdsIn(roles, "harbor/tides", "ada"), false);
});

void test("a role in all of its owner's repositories counts for its owner's, and for nobody else's", () => {
  const roles = { every: "write", rows: [], more: false } as const;
  assert.equal(holdsIn(roles, "Ada/notes", "ada"), true);
  assert.equal(holdsIn(roles, "harbor/books", "ada"), false);
});
