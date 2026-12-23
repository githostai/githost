// What a login box's text asks for, and what the line under it says (lib/people-box/login-text.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mayBeWhole,
  standingWords,
  suggests,
  typedLogin,
} from "../src/lib/people-box/login-text.ts";

void test("a login is read as typed, without its @ and in any case", () => {
  assert.equal(typedLogin(" @Ines "), "ines");
  assert.equal(typedLogin("Harbor/Builder-7"), "harbor/builder-7");
  assert.equal(typedLogin("harbor/"), "harbor/");
  for (const no of ["", "@", "/x", "a b", "a/b/c", "ines@harbor.test", "a%"])
    assert.equal(typedLogin(no), undefined, no);
});

void test("two letters suggest, or an owner and a slash; an owner and a slash is nobody yet", () => {
  assert.deepEqual(["a", "ab", "a/"].map(suggests), [false, true, true]);
  assert.deepEqual(["a", "harbor/", "harbor/b"].map(mayBeWhole), [
    true,
    false,
    true,
  ]);
});

void test("the line says who isn't in the organization only when it answered so", () => {
  const ines = { login: "ines", agent: false };
  assert.equal(
    standingWords({ ...ines, member: false }, "harbor"),
    "Not in harbor yet.",
  );
  assert.equal(
    standingWords({ ...ines, member: true }, "harbor"),
    "In harbor.",
  );
  assert.equal(standingWords(ines, "harbor"), undefined);
  assert.equal(standingWords({ ...ines, member: false }, undefined), undefined);
  assert.equal(
    standingWords(
      { login: "ines/scout", agent: true, member: false },
      "harbor",
    ),
    undefined,
  );
});

void test("an old login and a revoked account are said before the rest", () => {
  assert.equal(
    standingWords(
      { login: "ines", agent: false, was: "inez", member: false },
      "harbor",
    ),
    "Was inez. Not in harbor yet.",
  );
  assert.equal(
    standingWords(
      { login: "ines/scout", agent: true, revoked: true, member: false },
      "harbor",
    ),
    "Revoked, so it can't use a role.",
  );
});
