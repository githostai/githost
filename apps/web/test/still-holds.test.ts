import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { holdsWords, type Holds } from "../src/lib/account/holds-words.ts";

const nothing: Holds = {
  issues: 0,
  pulls: 0,
  roles: { count: 0, more: false, every: false },
  keys: { count: 0, more: false },
  agents: 0,
};

void test("what an agent still has is only what's so", () => {
  strictEqual(holdsWords(nothing), "");
  strictEqual(
    holdsWords({
      ...nothing,
      issues: 3,
      roles: { count: 2, more: false, every: false },
    }),
    "3 open issues and a role in 2 repositories",
  );
  strictEqual(
    holdsWords({
      issues: 1,
      pulls: 1,
      roles: { count: 1, more: false, every: false },
      keys: { count: 1, more: false },
      agents: 1,
    }),
    "1 open issue, 1 open pull request, a role in 1 repository, 1 saved key, and 1 agent under it",
  );
});

void test("past what's counted it says there are more, and a role in all of them says so", () => {
  strictEqual(
    holdsWords({
      ...nothing,
      roles: { count: 50, more: true, every: false },
      keys: { count: 4, more: true },
    }),
    "a role in 50 or more repositories and 4 or more saved keys",
  );
  strictEqual(
    holdsWords({ ...nothing, roles: { count: 50, more: true, every: true } }),
    "a role in all of its owner's repositories",
  );
});
