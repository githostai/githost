import { expect, it } from "vitest";
import { toConfirm } from "../src/tools/to-confirm.ts";

// The first six are what small agents wrote (githost#1110).
it("finds the sentence that asks for something to be confirmed, as it was written", () => {
  for (const [text, said] of [
    [
      'Decision for review: the **gift card** (`kind: "gift"`) is taxed at the standard 19%. In Germany gift cards are often not taxed at sale, so please confirm this before merging.\n\nMore.',
      "In Germany gift cards are often not taxed at sale, so please confirm this before merging.",
    ],
    [
      "- Gift card (`kind`) falls under the default 19%. The issue doesn't say otherwise, so please check the gift card in particular.",
      "The issue doesn't say otherwise, so please check the gift card in particular.",
    ],
    [
      'Please confirm two products whose tax rate I took from `kind`: "Seed catalog" gets 7%; "Gift card" gets 19%.',
      'Please confirm two products whose tax rate I took from `kind`: "Seed catalog" gets 7%; "Gift card" gets 19%.',
    ],
    [
      "Judgment calls, for review:\n\n- **Gift card** (`kind: gift`) uses 19%.\n- Another",
      "Judgment calls, for review: Gift card (`kind: gift`) uses 19%.",
    ],
    [
      "### Choices to confirm:\n- The currency sign is `$`.",
      "Choices to confirm: The currency sign is `$`.",
    ],
    [
      "Choices to check:\n- The gift card (kind `gift`) gets 19%.",
      "Choices to check: The gift card (kind `gift`) gets 19%.",
    ],
    [
      "All pages build. One thing to check before merging: terracotta can crack in hard frost.",
      "One thing to check before merging: terracotta can crack in hard frost.",
    ],
    [
      "Prices are $29.75 incl. 19% tax, please double-check them.",
      "Prices are $29.75 incl. 19% tax, please double-check them.",
    ],
    [
      "Check the phone number before you merge",
      "Check the phone number before you merge",
    ],
  ] as const)
    expect(toConfirm(text), text).toBe(said);
  expect(toConfirm("Please confirm " + "this and that ".repeat(40))).toMatch(
    /^Please confirm .{200,230}\w…$/u,
  );
});

it("passes over what's quoted, code, what was already checked and a heading over no list", () => {
  for (const text of [
    'Courses still on the old data show "Date to be confirmed" or "Places to be confirmed" rather than a wrong figure.',
    "It has no `places`, so its places show as to be confirmed.",
    "The form now says “Please confirm your address”.",
    "Run `please check`.",
    "```\nplease confirm\n```",
    "I checked every page before merging main.",
    "I'll check it before merging.",
    "CI will verify the build before it's merged.",
    "Please check out the new page.",
    "How to confirm:\n- Open the page",
    "To check: `node build.js`, then open the page.",
    "Steps to check:\n- Open the page",
    "Nothing to confirm.\n\n- One",
    "",
  ])
    expect(toConfirm(text), text).toBeUndefined();
});
