// What an agent heard, folded (lib/heard.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { folds, heardPieces, heardRuns, heardWords } from "../src/lib/heard.ts";
import type { DeliveryPart } from "../src/lib/transcript.ts";

const from = (login: string, who = "an agent"): DeliveryPart => ({
  kind: "message",
  from: login,
  who,
  text: "x",
});
const notice: DeliveryPart = { kind: "subject", text: "x", href: null };

void test("three in a row fold, with the steps between and not the steps around", () => {
  const e = (id: string, heard: boolean | null) => ({ id, heard });
  const shape = (xs: ReturnType<typeof e>[]) =>
    heardRuns(xs).map((x) => ("id" in x ? x.id : x.map((y) => y.id)));
  assert.deepEqual(
    shape([
      e("s", null),
      e("a", true),
      e("t", null),
      e("b", true),
      e("c", true),
      e("u", null),
      e("w", false),
    ]),
    ["s", ["a", "t", "b", "c"], "u", "w"],
  );
  assert.deepEqual(
    shape([e("a", true), e("b", true), e("w", false), e("c", true)]),
    ["a", "b", "w", "c"],
  );
  assert.deepEqual(shape([]), []);
});

void test("a person's words never fold", () => {
  assert.equal(folds([from("ada/lead"), notice]), true);
  assert.equal(folds([from("ada/lead"), from("ada", "your person")]), false);
});

void test("the line counts what it heard and names who it's from", () => {
  assert.equal(
    heardWords([from("a/x"), from("a/x"), from("a/y")]),
    "3 messages from x and y",
  );
  assert.equal(
    heardWords(
      ["v", "w", "x", "y", "z"].map((l) => from(`a/${l}`)).concat(notice),
    ),
    "5 messages from v, w, x and 2 others, and 1 notice from githost",
  );
  assert.equal(heardWords([notice, notice, notice]), "3 notices from githost");
  // Each name is one piece, with its comma, so a line breaks between names and never inside one.
  assert.deepEqual(
    heardPieces([from("a/docs-lead"), from("a/design-chief"), from("a/x")])
      .filter((p) => p.name)
      .map((p) => p.text),
    ["docs-lead,", "design-chief", "x"],
  );
});
