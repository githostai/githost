// Which sentences are gone from a page's new version, and which are new (githost#1095).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  goneAndNew,
  leastLikeLast,
  textKind,
} from "../src/lib/gone-and-new.ts";

const RULES = [
  "Bring the boat back by six.",
  "Children under 12 wear a life jacket and go with an adult.",
  "Dogs are welcome.",
];
const html = (before: string, after: string) =>
  goneAndNew(before, after, "html");

void test("a rule lost from a page whose rules were one line of the file is the one thing gone", () => {
  const was = `<h1>Rates</h1><p>${RULES.join(" ")}</p>`;
  const now = `<h1>Rates</h1>\n<ul>\n  <li>${RULES[0] ?? ""}</li>\n  <li>Dogs are\n  welcome</li>\n</ul>`;
  assert.deepEqual(html(was, now), { gone: [RULES[1]], fresh: [], was: 4 });
});

void test("a page laid out anew, with its sentences moved, has lost nothing", () => {
  const was = `<table><tr><td>Marigold</td><td>$49.50</td></tr></table><p>Dogs are <b>welcome</b>. It&rsquo;s open.</p>`;
  const now = `<div class="card"><p>It's open.</p><p>Dogs are welcome.</p></div><table><tbody><tr>\n<td>Marigold</td>\n<td><strong>$49.50</strong></td>\n</tr></table>`;
  assert.deepEqual(html(was, now).gone, []);
  assert.deepEqual(html(was, now).fresh, []);
});

void test("a sentence with something added isn't said to be still there", () => {
  assert.deepEqual(
    html(
      "<p>Children wear a life jacket.</p>",
      "<p>Children wear a life jacket if they ask.</p>",
    ),
    {
      gone: ["Children wear a life jacket."],
      fresh: ["Children wear a life jacket if they ask."],
      was: 1,
    },
  );
});

void test("a table goes by its rows, so a changed price shows with whose it is", () => {
  const row = (price: string): string =>
    `<table><tr><th>Boat</th><th>Day</th></tr><tr><td>Teal</td><td>${price}</td></tr></table>`;
  assert.deepEqual(html(row("$88"), row("$undefined")), {
    gone: ["Teal · $88"],
    fresh: ["Teal · $undefined"],
    was: 2,
  });
});

void test("scripts, styles, comments and the head aren't the page's words, and a quoted > doesn't end a tag", () => {
  const was = `<head><title>Old</title></head><script>const a = "Gone."</script><!-- Gone. --><p title="a > b">Open.</p>`;
  assert.deepEqual(html(was, `<style>p { color: red }</style><p>Open.</p>`), {
    gone: [],
    fresh: [],
    was: 1,
  });
});

void test("Markdown goes by its paragraphs, items and rows, whatever its lines were wrapped at", () => {
  const was =
    "# Rules\n\nBring the boat\nback by six. Dogs are **welcome**.\n\n- [ ] Wear a [jacket](/j)\n\n| Boat | Day |\n| --- | ---: |\n| Teal | $88 |\n";
  const now =
    "## Rules\n\nBring the boat back by six.\nDogs are welcome.\n\n| Boat | Day |\n|---|---|\n| Teal | $79 |\n";
  assert.deepEqual(goneAndNew(was, now, "markdown"), {
    gone: ["Wear a jacket", "Teal · $88"],
    fresh: ["Teal · $79"],
    was: 6,
  });
});

void test("only a file whose words are for people is read", () => {
  assert.deepEqual(
    [
      "a/rates.html",
      "README.md",
      "till/prices.csv",
      "src/till.ts",
      "x.svg",
    ].map(textKind),
    ["html", "markdown", "lines", undefined, undefined],
  );
});

void test("no page makes it slow, however it's written", () => {
  for (const part of [
    "<p ",
    `<p a='`,
    "<script",
    "<!--",
    "</",
    "<",
    "&#",
    "a. ",
  ]) {
    const long = part.repeat(100_000);
    const from = performance.now();
    for (const kind of ["html", "markdown"] as const)
      goneAndNew(long, `${long}b`, kind);
    assert.ok(performance.now() - from < 3_000, part);
  }
});

void test("of a page put another way, the rule that was lost stands last, next to Merge, and none is dropped", () => {
  const gone = [
    "Bring the boat back to the pier by six.",
    "Dogs are welcome on every boat.",
    "Children under 12 wear a life jacket.",
    "We keep a deposit of $50 until you're back.",
  ];
  const fresh = [
    "Boat back to the pier by six, please.",
    "Dogs are welcome.",
    "A deposit of $50 is kept until you're back.",
  ];
  const order = leastLikeLast(gone, fresh);
  assert.equal(order.at(-1), gone[2]);
  assert.deepEqual([...order].sort(), [...gone].sort());
  assert.deepEqual(leastLikeLast(gone, []), gone);
  // A heading of one word takes no rule's place next to Merge, though nothing new is like it.
  assert.deepEqual(leastLikeLast(["Questions?", "No dogs."], ["Ask us."]), [
    "Questions?",
    "No dogs.",
  ]);
});
