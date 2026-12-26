// A sentence with a few words changed is shown once, those words marked (githost#1103).
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords, type Run } from "../src/lib/changed-words.ts";

const drawn = (runs: readonly Run[] | undefined): string =>
  (runs ?? [])
    .map(({ is, text }) => {
      const t = text.trim();
      return is === "same" ? t : is === "gone" ? `[-${t}-]` : `[+${t}+]`;
    })
    .join(" ");
const one = (was: string, now: string): string =>
  drawn(changedWords([was], [now]).changed[0]);

void test("a rule turned round by one word shows that word", () => {
  assert.equal(
    one(
      "Children under 12 need an adult in the boat with them.",
      "Children under 12 need no adult in the boat with them.",
    ),
    "Children under 12 need [-an-] [+no+] adult in the boat with them.",
  );
  assert.equal(
    one("You can't fish in the harbor.", "You can fish in the harbor."),
    "You [-can't-] [+can+] fish in the harbor.",
  );
});

void test("a number's point, sign and currency are part of it", () => {
  assert.equal(
    one("The deposit is $1.50 a day.", "The deposit is $150 a day."),
    "The deposit is [-$1.50-] [+$150+] a day.",
  );
  assert.equal(
    one("It fell to -5 at night.", "It fell to 5 at night."),
    "It fell to [--5-] [+5+] at night.",
  );
});

void test("a price list's rows are paired by the boat, not by the price", () => {
  const { changed, gone, fresh } = changedWords(
    ["boat 1,80.00", "boat 2,60.00", "boat 3,40.00"],
    ["boat 1,60.00", "boat 2,40.00", "boat 3,20.00"],
  );
  assert.deepEqual(changed.map(drawn), [
    "boat 1, [-80.00-] [+60.00+]",
    "boat 2, [-60.00-] [+40.00+]",
    "boat 3, [-40.00-] [+20.00+]",
  ]);
  assert.deepEqual([gone, fresh], [[], []]);
  assert.equal(
    one("Marigold · $49.50", "Marigold · $45.00"),
    "Marigold · [-$49.50-] [+$45.00+]",
  );
});

void test("a comma or a capital isn't marked, and is counted", () => {
  const { changed, alike, gone, fresh } = changedWords(
    ["When you rent, bring a card.", "Ask at the hut, or call."],
    ["When You rent bring a card.", "Ask at the hut or phone."],
  );
  assert.equal(alike, 1);
  assert.deepEqual(changed.map(drawn), [
    "Ask at the hut or [-call.-] [+phone.+]",
  ]);
  assert.deepEqual([gone, fresh], [[], []]);
});

void test("what isn't plainly one sentence stays gone and new", () => {
  const gone = ["Children under 12 wear a life jacket.", "Dogs are welcome."];
  const fresh = ["Every boat has a life jacket for children.", "We like dogs."];
  assert.deepEqual(changedWords(gone, fresh), {
    changed: [],
    telling: 0,
    alike: 0,
    gone,
    fresh,
  });
});

void test("a sentence whose number or no changed comes last, the rest in the page's order", () => {
  const { changed, telling } = changedWords(
    [
      "Dogs must stay on a lead in the boat.",
      "We have rented boats here since the nineties.",
      "Please bring your boat back to the pier.",
    ],
    [
      "Dogs can stay on a lead in the boat.",
      "We have rented out boats here since the nineties.",
      "Please bring the boat back to the pier.",
    ],
  );
  assert.deepEqual(changed.map(drawn), [
    "We have rented [+out+] boats here since the nineties.",
    "Please bring [-your-] [+the+] boat back to the pier.",
    "Dogs [-must-] [+can+] stay on a lead in the boat.",
  ]);
  assert.equal(telling, 1);
});

void test("a page too long to pair is left as two lists, and the longest that's paired is quick", () => {
  const page = (words: number, last: string): string[] =>
    Array.from(
      { length: 20 },
      (_, i) => `Row ${String(i)} ${"word ".repeat(words)}${last}`,
    );
  const long = page(98, "old");
  assert.deepEqual(changedWords(long, page(98, "new")).gone, long);
  const at = performance.now();
  assert.equal(
    changedWords(page(97, "old"), page(97, "new")).changed.length,
    20,
  );
  const took = performance.now() - at;
  assert.ok(took < 1000, `it took ${took.toFixed(0)} ms`);
  console.log(`longest: ${took.toFixed(0)} ms`);
});
