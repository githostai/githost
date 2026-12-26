// The name being typed after an @, and what taking a suggestion leaves in the draft (lib/mention-text.ts, githost#1122).
import assert from "node:assert/strict";
import { test } from "node:test";
import { begun, named, whomPath } from "../src/lib/mention-text.ts";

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
