// A link that opens the new token's form filled in (lib/tokens.ts, githost#1011).
import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenAsked, tokenAskQuery } from "../src/lib/tokens.ts";

void test("what a page asks for is what the form fills in", () => {
  const ask = {
    repo: "acme/notes.v2",
    permissions: { contents: "write", workflows: "write" },
  } as const;
  const query = tokenAskQuery(ask);
  assert.equal(query.get("new"), "1");
  assert.deepEqual(tokenAsked(query), ask);
});

void test("the form opened by itself has nothing filled in", () => {
  assert.deepEqual(tokenAsked(new URLSearchParams("new=1")), {
    repo: "",
    permissions: {},
  });
});

void test("a link can't fill in full access, an organization, or what isn't a permission or a repository", () => {
  const query = new URLSearchParams(
    "new=1&access=full&org=acme&agents=write&contents=admin&issues=read&repo=acme/a acme/b",
  );
  assert.deepEqual(tokenAsked(query), {
    repo: "",
    permissions: { issues: "read" },
  });
});

void test("a repository a page has by name alone is acceptance's, and the form still fills it in", () => {
  const ask = { repo: "blank", permissions: {} };
  assert.equal(tokenAsked(tokenAskQuery(ask)).repo, "acceptance/blank");
});
