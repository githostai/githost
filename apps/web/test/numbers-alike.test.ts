// New prices on many pages are one list, each page with its old number and its new one (githost#1108).
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords } from "../src/lib/changed-words.ts";
import { goneAndNew, titlesOf } from "../src/lib/gone-and-new.ts";
import { type NumbersPage, numbersAlike } from "../src/lib/numbers-alike.ts";

const page = (path: string, before: string, after: string): NumbersPage => {
  const { gone, fresh } = goneAndNew(before, after, "html");
  return {
    path,
    titles: titlesOf(after, "html"),
    words: changedWords(gone, fresh),
  };
};
const room = (name: string, price: number, more = ""): string =>
  `<title>The ${name} room</title><h1>The ${name} room</h1><p>A night in the ${name} room is $${String(price)}.</p>${more}`;
const rooms = (more: (name: string) => string = () => ""): NumbersPage[] =>
  (
    [
      ["Heron", 60, 65],
      ["Lark", 75, 8],
      ["Swan", 63, 68],
    ] as const
  ).map(([name, was, now]) =>
    page(
      `rooms/${name.toLowerCase()}.html`,
      room(name, was),
      room(name, now, more(name)),
    ),
  );
/** Each list's rows, as they'd be read. */
const read = (pages: readonly NumbersPage[]): string[][] =>
  numbersAlike(pages).lists.flatMap((l) =>
    l.sentences.map((s) =>
      s.rows.map(
        (r) =>
          `${r.pages.map((p) => p.name).join(", ")}${r.also === "" ? "" : ` (${r.also})`}: ${r.was} → ${r.now}`,
      ),
    ),
  );

void test("a price of its own on every page is a line for each, by what the page calls itself", () => {
  assert.deepEqual(read(rooms()), [
    ["Heron: $60 → $65", "Lark: $75 → $8", "Swan: $63 → $68"],
  ]);
  const { lists, listed } = numbersAlike(rooms());
  assert.equal(
    lists[0]?.sentences[0]?.such?.map((r) => r.text).join(""),
    "A night in the Heron room is $60. $65.",
  );
  assert.equal(listed.size, 3);
});

void test("a page where anything else changed isn't in it", () => {
  const lost = page(
    "rooms/owl.html",
    room("Owl", 81, "<p>Children under 12 need an adult.</p>"),
    room("Owl", 86),
  );
  const word = page(
    "rooms/jay.html",
    room("Jay", 90),
    room("Jay", 95).replace("night", "week"),
  );
  const { listed } = numbersAlike([...rooms(), lost, word]);
  assert.deepEqual(
    [...listed],
    rooms().map((p) => p.path),
  );
  // Nor is one with a new sentence that the others don't have.
  assert.equal(
    numbersAlike(
      rooms((n) => (n === "Lark" ? "<p>Now with a bath.</p>" : "")),
    ).listed.has("rooms/lark.html"),
    false,
  );
  assert.deepEqual(
    numbersAlike(rooms(() => "<p>From January.</p>")).lists[0]?.fresh,
    ["From January."],
  );
});

void test("the very same numbers on every page are no list, and one page that differs is the last line", () => {
  const call = (path: string, now: string): NumbersPage =>
    page(path, "<p>Call us on 555-0100.</p>", `<p>Call us on ${now}.</p>`);
  const same = ["a.html", "b.html", "c.html"].map((p) => call(p, "555-0199"));
  assert.deepEqual(numbersAlike(same).lists, []);
  assert.deepEqual(read([call("0.html", "555-0190"), ...same]), [
    [
      "a.html, b.html, c.html: 555-0100 → 555-0199",
      "0.html: 555-0100 → 555-0190",
    ],
  ]);
});

void test("a price in an element of its own, and one of two prices", () => {
  const of = (html: (price: number) => string): string[][] =>
    read([
      page("a.html", html(75), html(80)),
      page("b.html", html(85), html(90)),
    ]);
  const rows = [["a.html: $75 → $80", "b.html: $85 → $90"]];
  assert.deepEqual(
    of((n) => `<p><strong>$${String(n)}</strong></p>`),
    rows,
  );
  assert.deepEqual(
    of((n) => `<p>A night: <strong>$${String(n)}</strong></p>`),
    rows,
  );
  // The half day's price stayed, and isn't the same on both: it isn't told as a change.
  const boat = (day: number, half: number): string =>
    `<p>A day on the water is $${String(day)}, and half a day $${String(half)}.</p>`;
  assert.deepEqual(
    read([
      page("a.html", boat(75, 40), boat(80, 40)),
      page("b.html", boat(85, 45), boat(90, 45)),
    ]),
    rows,
  );
});

void test("a name in the sentence that the page doesn't go by is said", () => {
  const wrong = page(
    "rooms/kite.html",
    room("Kite", 87).replace("the Kite", "the Dove"),
    room("Kite", 92).replace("the Kite", "the Dove"),
  );
  assert.deepEqual(read([...rooms().slice(0, 1), wrong]), [
    ["Heron: $60 → $65", "Kite (Dove): $87 → $92"],
  ]);
});

void test("a price says how far it moved, and a line says so where all of them moved alike but a few", () => {
  const moves = (
    was: readonly string[],
    now: readonly string[],
  ): [string | undefined, (string | undefined)[]] => {
    const of = (n: string): string => `<p>It's ${n} here.</p>`;
    const s = numbersAlike(
      was.map((w, i) => page(`${String(i)}.html`, of(w), of(now[i] ?? ""))),
    ).lists[0]?.sentences[0];
    return [s?.inAll, (s?.rows ?? []).map((r) => r.by)];
  };
  assert.deepEqual(moves(["$60", "$75", "$1,200"], ["$65", "$8", "$1,215"]), [
    undefined,
    ["+$5", "−$67", "+$15"],
  ]);
  assert.deepEqual(moves(["$60", "$75.50"], ["$64", "$79.50"]), [
    "All 2 went up by $4.",
    ["+$4", "+$4"],
  ]);
  assert.deepEqual(moves(["£9", "£8"], ["£8.50", "£7.50"]), [
    "All 2 went down by £0.50.",
    ["−£0.50", "−£0.50"],
  ]);
  // The few that moved otherwise are named, and with more of them the list has to do.
  const by = (...ups: number[]): string | undefined =>
    moves(
      ups.map((_, i) => `$${String(50 + i)}`),
      ups.map((up, i) => `$${String(50 + i + up)}`),
    )[0];
  assert.equal(by(5, 5, 15, 5), "3 went up by $5, 2.html up by $15.");
  assert.equal(
    by(5, 5, 15, 5, 5, 5, -40, 15, 5),
    "6 went up by $5, 2.html and 7.html up by $15, 6.html down by $40.",
  );
  assert.equal(by(5, 6, 5, 6), undefined);
  // A year, a time, a telephone number, or another money: only what it was and is.
  for (const [was, now] of [
    [
      ["2026", "2025"],
      ["2027", "2027"],
    ],
    [
      ["9:00", "9:30"],
      ["10:30", "10:00"],
    ],
    [
      ["$5", "$6"],
      ["$7", "€8"],
    ],
  ] as const)
    assert.deepEqual(moves(was, now), [undefined, [undefined, undefined]]);
});
