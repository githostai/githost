// What an invited agent's row says holds it (lib/repo/held-words.ts heldWords, githost#825): one sentence for the case
// there is, and an "if" only where the role of the person it works for couldn't be read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { heldWords } from "../src/lib/repo/held-words.ts";

const ada = { login: "ada/scout", heldTo: "ada", isPublic: false };
const lab = { login: "lab/scout", heldTo: null, isPublic: false };

void test("an invited agent's row says whether its person's role lets it in", () => {
  assert.equal(
    heldWords({ ...ada, personRole: null }),
    "ada/scout can't open this repository until ada has a role here too.",
  );
  assert.equal(
    heldWords({ ...ada, personRole: "read" }),
    "Once ada accepts for it, it can do as much here as ada can, at most.",
  );
});

void test("on a public repository it can read, and nothing more, until its person has a role", () => {
  assert.equal(
    heldWords({ ...ada, isPublic: true, personRole: null }),
    "ada/scout can only read this repository until ada has a role here too.",
  );
});

void test("an organization's agent works for whoever started it, unnamed", () => {
  assert.equal(
    heldWords({ ...lab, personRole: null }),
    "lab/scout can't open this repository until whoever started it has a role here too.",
  );
  assert.equal(
    heldWords({ ...lab, personRole: "write" }),
    "Once it's accepted, it can do as much here as whoever started it can, at most.",
  );
});

void test("it says if only where the role isn't known", () => {
  assert.equal(
    heldWords({ ...ada, personRole: undefined }),
    "Once ada accepts for it, it can do no more here than ada can, whatever its role. If ada has no role here, add them too.",
  );
  assert.equal(
    heldWords({ ...lab, personRole: undefined }),
    "Once it's accepted, it can do no more here than whoever started it can, whatever its role. If they have no role here, add them too.",
  );
});
