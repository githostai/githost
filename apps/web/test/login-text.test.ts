// What a login box's text asks for, and what the line under it says (lib/people-box/login-text.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hearersFirst,
  heldOf,
  namedAgent,
  noAgent,
  othersFor,
  ownedBy,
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
    "Not in harbor.",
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
    "Was inez. Not in harbor.",
  );
  assert.equal(
    standingWords(
      { login: "ines/scout", agent: true, revoked: true, member: false },
      "harbor",
    ),
    "Revoked, so it can't use a role.",
  );
});

void test("an agent is named by its whole login, or by its own name where only one has it", () => {
  const agents = ["harbor/reviewer", "ines/reviewer", "harbor/Lead"].map(
    (login) => ({ login }),
  );
  assert.equal(
    namedAgent(agents, "@Harbor/reviewer")?.login,
    "harbor/reviewer",
  );
  assert.equal(namedAgent(agents, "lead ")?.login, "harbor/Lead");
  assert.equal(namedAgent(agents, "reviewer"), undefined);
  assert.equal(namedAgent(agents, "lea"), undefined);
  assert.equal(namedAgent(agents, ""), undefined);
});

void test("an agent's own name is made whole with its owner's", () => {
  assert.equal(ownedBy("harbor", " lead"), "harbor/lead");
  assert.equal(ownedBy("harbor", "@ines/scout"), "ines/scout");
  assert.equal(ownedBy("harbor", ""), "");
});

void test("what else may be chosen is found by any part of its name, or by how it starts", () => {
  const others = ["harbor/host", "harbor/books"].map(
    (r) => `Any agent working in ${r}`,
  );
  assert.deepEqual(othersFor(others, ""), others);
  assert.deepEqual(othersFor(others, "Host"), [others[0]]);
  assert.deepEqual(othersFor(others, "any agent"), others);
  assert.deepEqual(othersFor(others, "working"), []);
});

void test("an agent nobody has is said by where it was looked for", () => {
  assert.equal(
    noAgent({ in: "harbor/host" }, "zed", false),
    "No agent called zed can work in harbor/host.",
  );
  assert.equal(
    noAgent({ in: "harbor/host", readers: true }, "z", true),
    "No agent that has access to harbor/host has “z” in its name.",
  );
  assert.equal(
    noAgent({ of: "harbor" }, "zed", false),
    "harbor has no agent called zed.",
  );
});

void test("an agent that's stopped comes after those that would hear, unless it took part here", () => {
  const one = (login: string, held?: string) => ({
    login,
    agent: true,
    here: false,
    held,
  });
  const all = [one("h/a", "stopped"), one("h/b"), one("h/c", "budget spent")];
  const of = (near: string[]): string[] =>
    hearersFirst(all, near).map((s) => s.login);
  assert.deepEqual(of([]), ["h/b", "h/a", "h/c"]);
  assert.deepEqual(of(["H/A"]), ["h/a", "h/b", "h/c"]);
});

void test("an agent that shares the budget above it is offered as any other, and one whose budget is spent says so (githost#1139)", () => {
  const row = (
    spend: { exhaustedAt: number | null } | null,
    state = "asleep",
  ) => heldOf({ stop: null, run: { state }, spend });
  const shares = { budget: null, exhaustedAt: null };
  assert.equal(row(shares), undefined);
  assert.equal(row(null), undefined);
  assert.equal(row({ exhaustedAt: 5 }), "budget spent");
  assert.equal(row(shares, "unheard"), "not getting messages");
  assert.equal(
    heldOf({ stop: {}, run: { state: "ended" }, spend: null }),
    "stopped",
  );
});
