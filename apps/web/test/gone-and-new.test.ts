// Which sentences are gone from a page's new version, and which are new (githost#1095).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  besidesWords,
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
  assert.deepEqual(html(was, now), {
    gone: [RULES[1]],
    fresh: [],
    still: [],
    was: 4,
  });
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
      still: [],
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
    still: [],
    was: 2,
  });
});

void test("scripts, styles, comments and the head aren't the page's words, and a quoted > doesn't end a tag", () => {
  const was = `<head><title>Old</title></head><script>const a = "Gone."</script><!-- Gone. --><p title="a > b">Open.</p>`;
  assert.deepEqual(html(was, `<style>p { color: red }</style><p>Open.</p>`), {
    gone: [],
    fresh: [],
    still: [],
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
    still: [],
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

void test("a sentence that was there twice and now once is gone from one place", () => {
  const boat = (name: string, rule: string): string =>
    `<h2>${name}</h2><p>${rule}</p>`;
  const rule = "Life jackets are required.";
  const was = boat("Kayak", rule) + boat("Boat", rule);
  const now = `<h2>Kayak</h2>${boat("Boat", rule)}`;
  assert.deepEqual(html(was, now), {
    gone: [rule],
    fresh: [],
    still: [rule],
    was: 3,
  });
  // One more of it is no loss.
  assert.deepEqual(html(now, was).gone, []);
});

void test("what changed besides the words is noticed, wherever it hides", () => {
  const was = `<head><title>Hire</title></head><h1>Hire</h1><p class="rule">No dogs.</p><a href="/pay">Pay here</a><img src="a.png" alt="No dogs on board"><script>const price=5</script>`;
  const change = (from: string, to: string): boolean => {
    assert.ok(was.includes(from));
    return besidesWords(was, was.replace(from, to), "html");
  };
  for (const [from, to] of [
    ["/pay", "https://elsewhere.example"],
    ["price=5", "price=500"],
    ["No dogs on board", ""],
    [`<p class="rule">`, `<p class="rule" hidden>`],
    [
      `<p class="rule">No dogs.</p>`,
      `<div hidden><p class="rule">No dogs.</p></div>`,
    ],
    [`<p class="rule">No dogs.</p>`, `<p class="rule"><s>No dogs.</s></p>`],
    [
      `<p class="rule">No dogs.</p>`,
      `<noscript><p class="rule">No dogs.</p></noscript>`,
    ],
    [`<script>`, `<style>.rule { display: none }</style><script>`],
    ["<title>Hire", "<title>Boats"],
  ] as const)
    assert.equal(change(from, to), true, to);
  // Words that changed, a paragraph that's added and a page laid out anew aren't.
  assert.equal(change("No dogs.", "Dogs are welcome."), false);
  assert.equal(change("<h1>", `<p class="note">Hello.</p>\n<h1>`), false);
  assert.equal(change("<h1>Hire</h1>", "<div><h2>Hire</h2></div>"), false);
});

void test("in Markdown, a link's address and a ticked box are besides the words, and a list has nothing else", () => {
  const was = "Pay [here](/pay).\n\n- [ ] Boats checked\n";
  const md = (now: string): boolean => besidesWords(was, now, "markdown");
  assert.equal(md(was.replace("/pay", "/other")), true);
  assert.equal(md(was.replace("[ ]", "[x]")), true);
  assert.equal(md(`${was}\nSee [the map](/map).\n`), false);
  assert.equal(besidesWords("a,1", "a,2", "lines"), false);
});
