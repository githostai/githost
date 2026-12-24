// A line of code cut into what Hl.astro draws (lib/hl.ts): colors, places it may break, and marks across them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runsOf, type Marks, type Piece } from "../src/lib/hl.ts";
import type { Tokens } from "../src/lib/diff.ts";

/** A part's text, whether or not all of it shows. */
const textOf = (part: Piece["parts"][number]): string =>
  typeof part === "string"
    ? part
    : part.around.map((a) => (typeof a === "string" ? a : a.unseen)).join("");

/** As it's drawn: a mark in [ ], a colored piece as kind(text), a break as |. */
const drawn = (tokens: Tokens | null, text: string, marks?: Marks): string =>
  runsOf(tokens, text, marks)
    .map((r) => {
      const inner = r.pieces
        .map((p) => {
          const t = p.parts.map(textOf).join("|");
          return (
            (p.cls === undefined ? t : `${p.cls.slice(2)}(${t})`) +
            (p.tail ? "|" : "")
          );
        })
        .join("");
      return r.marked ? `[${inner}]` : inner;
    })
    .join("");

const LINE = "const userName = load();";
const TOKENS: Tokens = [
  ["t-k", "const"],
  ["", " "],
  ["", "userName"],
  ["", " = "],
  ["t-f", "load"],
  ["", "();"],
];

void test("without marks, a line is its colors and nothing else", () => {
  assert.equal(drawn(TOKENS, LINE), "k(const) userName = f(load)();");
  assert.equal(drawn(null, LINE), LINE);
  assert.equal(drawn(null, ""), "");
});

void test("a mark covers exactly its stretch, across colors and inside one", () => {
  assert.equal(
    drawn(TOKENS, LINE, [[6, 14]]),
    "k(const) [userName] = f(load)();",
  );
  assert.equal(
    drawn(TOKENS, LINE, [[2, 19]]),
    "k(co)[k(nst) userName = f(lo)]f(ad)();",
  );
  assert.equal(drawn(null, LINE, [[0, LINE.length]]), `[${LINE}]`);
  assert.equal(
    drawn(TOKENS, LINE, [
      [0, 5],
      [17, 21],
    ]),
    "[k(const)] userName = [f(load)]();",
  );
});

void test("an indentation is marked as the spaces it is", () => {
  assert.equal(drawn(null, "    go();", [[0, 2]]), "[  ]  go();");
});

void test("a long run still breaks after its punctuation, marked or not, and never in a string", () => {
  const long = "first.second.third.fourth.fifth";
  assert.equal(drawn(null, long), "first.|second.|third.|fourth.|fifth");
  assert.equal(
    drawn(null, long, [[6, 13]]),
    "first.|[second.|]third.|fourth.|fifth",
  );
  assert.equal(drawn([["t-s", long]], long), `s(${long})`);
});

void test("whatever is cut, the line's text is the same", () => {
  for (let from = 0; from < LINE.length; from++)
    for (let to = from + 1; to <= LINE.length; to++)
      assert.equal(
        runsOf(TOKENS, LINE, [[from, to]])
          .flatMap((r) => r.pieces.flatMap((p) => p.parts.map(textOf)))
          .join(""),
        LINE,
      );
});

void test("a character that doesn't show is cut out with its code, and a run cut by a mark says it once", () => {
  const line = "a\u200b\u200bb";
  const parts = (marks?: Marks) =>
    runsOf(null, line, marks).flatMap((r) => r.pieces.flatMap((p) => p.parts));
  assert.deepEqual(parts(), [
    {
      around: ["a", { unseen: "\u200b\u200b", code: "\\u200B \u00d72" }, "b"],
    },
  ]);
  const cut = parts([[2, 4]]);
  assert.equal(cut.map(textOf).join(""), line);
  assert.deepEqual(
    cut.flatMap((p) =>
      typeof p === "string"
        ? []
        : p.around.flatMap((a) => (typeof a === "string" ? [] : [a.code])),
    ),
    ["\\u200B \u00d72", undefined],
  );
});
