// What the form for bringing a project from GitHub (/new/import) says where GitHub shows nothing (githost#1180).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lookRefused,
  typedIn,
  withheldWords,
} from "../src/lib/account/bring-words.ts";
import { heldName } from "../src/lib/account/held-name.ts";
import { whyStopped } from "../src/lib/repo/github-import-words.ts";

const refused = (type: string, hasToken = false, message = "") =>
  lookRefused({ type, message, retryAfter: 540 }, hasToken);

void test("a project nobody is shown may be private, which the form says how to bring", () => {
  assert.equal(refused("github-not-found")?.at, "project");
  assert.match(refused("github-not-found")?.why ?? "", /private/);
  assert.equal(refused("github-not-found", true)?.at, "token");
});

void test("what's used up says when to try again", () => {
  assert.match(refused("github-limit")?.why ?? "", /about 9 minutes/);
  assert.equal(refused("github-limit", true)?.at, "token");
  // Whoever gave no token needn't wait for githost's share; one that's used up is no help.
  assert.equal(refused("github-limit")?.tokenHelps, true);
  assert.equal(refused("github-limit", true)?.tokenHelps, undefined);
});

void test("a name that a deleted repository holds says both ways on, and leads to where it is (githost#1180)", () => {
  const held = heldName({ type: "restorable" }, "ines", "ines", "fair");
  assert.match(held?.why ?? "", /^ines\/fair was deleted/);
  assert.match(held?.why ?? "", /another name, or delete the old one for good/);
  assert.equal(held?.link.href, "/settings/repositories");
  assert.equal(
    heldName({ type: "restorable" }, "ines", "harbor", "fair")?.link.href,
    "/orgs/harbor/settings/repositories",
  );
  assert.equal(
    heldName({ type: "validation" }, "ines", "ines", "fair"),
    undefined,
  );
});

void test("a githost with no GitHub app asks for a token, and neither blames itself nor says to wait (githost#1180)", () => {
  const alone = refused("github-alone");
  assert.equal(alone?.tokenHelps, true);
  assert.match(alone.why, /GitHub app of its own/);
  assert.doesNotMatch(alone.why, /minute|try again|as much as it may/i);
});

void test("what was typed wrong is said beside it, and anything else isn't swallowed", () => {
  assert.equal(
    refused("validation", false, "repository: owner/name on github.com")?.at,
    "project",
  );
  assert.equal(
    refused("validation", true, "token: that isn't a GitHub token")?.at,
    "token",
  );
  assert.equal(refused("internal"), undefined);
});

void test("a project is private unless Public was chosen", () => {
  const form = new FormData();
  form.set("project", " https://github.com/octo/atlas ");
  assert.deepEqual(typedIn(form), {
    project: "https://github.com/octo/atlas",
    owner: "",
    name: "",
    visibility: "private",
  });
  form.set("visibility", "public");
  assert.equal(typedIn(form).visibility, "public");
});

void test("a token that may not read part of a private project is told which, and the one way on", () => {
  assert.match(
    withheldWords(["issues", "pulls"]),
    /^This token can read the code, but not the issues or pull requests\. Make another with the link above/,
  );
  assert.match(
    withheldWords(["issues"]),
    /can read the code and pull requests, but not the issues\./,
  );
  assert.match(
    withheldWords(["contents", "issues", "pulls"]),
    /^This token can't read the project's code, issues, or pull requests\./,
  );
});

void test("a copy that stopped at one list names it, and one with no code yet says what it said", () => {
  const code = {
    state: "here",
    step: "checking",
    bytes: 1,
    heardAt: 1,
  } as const;
  assert.match(
    whyStopped({ list: "pulls", code }, "forbidden"),
    /doesn't show githost the pull requests/,
  );
  assert.match(
    whyStopped(
      { list: "issues", code: { ...code, state: "missing" } },
      "forbidden",
    ),
    /refused to show githost this repository/,
  );
  assert.match(
    whyStopped({ list: "pulls", code }, "token"),
    /stopped accepting/,
  );
});
