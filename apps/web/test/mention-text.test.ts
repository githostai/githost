// The name being typed after an @, and what taking a suggestion leaves in the draft (lib/mention-text.ts, githost#1122).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  begun,
  named,
  narrowed,
  noteFor,
  whomPath,
} from "../src/lib/mention-text.ts";

/** `draft` with its caret at the `|`. */
const at = (draft: string) => {
  const caret = draft.indexOf("|");
  const text = draft.replace("|", "");
  return { text, begun: begun(text, caret) };
};
/** The draft once `login` is taken there, its caret as `|`. */
const taken = (draft: string, login: string): string => {
  const { text, begun: b } = at(draft);
  assert.ok(b !== undefined);
  const { words, caret } = named(text, b, login);
  const now = text.slice(0, b.from) + words + text.slice(b.to);
  return `${now.slice(0, caret)}|${now.slice(caret)}`;
};

void test("an @ begins a name, as does what's typed after it", () => {
  assert.equal(at("@|").begun?.typed, "");
  assert.equal(at("Hello @ti|").begun?.typed, "ti");
  assert.equal(at("Look, (@harbor/|").begun?.typed, "harbor/");
  assert.equal(at("one\n@harbor/tide-ta|").begun?.typed, "harbor/tide-ta");
  assert.equal(at("@ti|de please").begun?.typed, "ti");
});

void test("an email address, code, a quote and a finished name begin none", () => {
  for (const no of [
    "mara@har|",
    "@mara |",
    "no name|",
    "`@ti|`",
    "```\n@ti|\n```",
    "> @ti|",
    "@@ti|",
    "@a/b/c|",
  ])
    assert.equal(at(no).begun, undefined, no);
});

void test("a name that's taken stands whole, and writing goes on after it", () => {
  assert.equal(taken("@ti|", "harbor/tide"), "@harbor/tide |");
  assert.equal(taken("Hi @ti|, look", "harbor/tide"), "Hi @harbor/tide|, look");
  assert.equal(taken("@ti| look", "harbor/tide"), "@harbor/tide |look");
  assert.equal(taken("@ti|de.", "harbor/tide"), "@harbor/tide|.");
  assert.equal(taken("@ti|\nmore", "mara"), "@mara|\nmore");
});

void test("the read is asked for people too, and whom to put first", () => {
  assert.equal(
    whomPath("harbor/host", "ti", ["harbor/lead", "mara"]),
    "/-/read/agents?repo=harbor%2Fhost&people=1&text=ti&near=harbor%2Flead%2Cmara",
  );
  assert.equal(
    whomPath("harbor/host", "", []),
    "/-/read/agents?repo=harbor%2Fhost&people=1&text=",
  );
});

void test("typed on after an owner, an answer that held everybody is narrowed without asking again", () => {
  const one = (login: string) => ({
    login,
    agent: login.includes("/"),
    here: false,
  });
  const people = ["tim", "harbor/tide-tables", "harbor/chart-tidy"].map(one);
  const of = (typed: string, was = "harbor/"): string[] | undefined =>
    narrowed({ typed: was, people }, typed)?.map((p) => p.login);
  assert.deepEqual(of("harbor/tid"), ["harbor/tide-tables"]);
  assert.deepEqual(of("HARBOR/chart"), ["harbor/chart-tidy"]);
  assert.deepEqual(of("harbor/tix"), []);
  assert.equal(of("har"), undefined, "fewer letters may find others");
  assert.equal(
    of("tid", "ti"),
    undefined,
    "it may be a word of what one was asked for",
  );
  const full = Array.from({ length: 10 }, (_, i) =>
    one(`harbor/ti${String(i)}`),
  );
  assert.equal(
    narrowed({ typed: "harbor/", people: full }, "harbor/ti1"),
    undefined,
  );
});

void test("taking a name writes the name, and nothing of what the agent said", () => {
  assert.equal(
    taken("Ask @ti|", "harbor/tide-tables"),
    "Ask @harbor/tide-tables |",
  );
});

void test("a list that found nobody says so, only to a reader it offers somebody, and one that was cut says there are more", () => {
  assert.match(noteFor("photo", 0, false, true) ?? "", /“photo”/);
  assert.equal(noteFor("p", 0, false, true), undefined, "one letter");
  assert.equal(
    noteFor("mara", 0, false, false),
    undefined,
    "a passer-by isn't told who works here, so nobody found is no news",
  );
  assert.equal(noteFor("", 10, true, true), "Type to find more");
  assert.equal(noteFor("ti", 2, false, true), undefined);
});
