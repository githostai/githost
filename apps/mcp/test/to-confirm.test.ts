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
    expect(toConfirm(text)[0], text).toBe(said);
  expect(toConfirm("Please confirm " + "this and that ".repeat(40))[0]).toMatch(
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
    "The open questions were left to me, so I chose: left-align the page.",
    "Open questions, not wishes: the page says so",
    "How I answered the open questions:\n1. **Scope:** a small change",
    "Open questions: none.",
    "## Open questions\n\n- None",
    "Let me know if you have any questions.",
    "Tell me if there's anything else.",
    "",
  ])
    expect(toConfirm(text), text).toEqual([]);
});

// The first five are what agents wrote on 73: three about gift cards, two about a price (githost#1166).
it("finds each thing that's asked: every item of a list, an open question, and what to be told", () => {
  for (const [text, said] of [
    [
      '- Gift cards and "other" items use the 19% default. The issue doesn\'t say otherwise; tell me if gift cards should be treated differently.\n- `seed-catalog` is kind `books`, so it gets 7%.',
      [
        "The issue doesn't say otherwise; tell me if gift cards should be treated differently.",
      ],
    ],
    [
      "Open questions for whoever reviews: gift cards and the bird feeder fall under the 19% default. The issue only specifies books and seeds, so I haven't confirmed that gift cards are taxed at all.",
      [
        "Open questions for whoever reviews: gift cards and the bird feeder fall under the 19% default. The issue only specifies books and seeds, so I haven't confirmed that gift cards are taxed at all.",
      ],
    ],
    [
      "Judgement calls to check:\n- `seed-catalog` is `kind: books`, so it gets 7%.\n  Its kind says so.\n- Gift card and bird feeder (`gift`, `other`) get the general 19%.\n\nScreenshots: list page.\n- Not one of them",
      [
        "Judgement calls to check: `seed-catalog` is `kind: books`, so it gets 7%.",
        "Judgement calls to check: Gift card and bird feeder (`gift`, `other`) get the general 19%.",
      ],
    ],
    [
      "- The `$` sign is my assumption; the site doesn't say what currency it uses, so tell me if it should be different.",
      [
        "The `$` sign is my assumption; the site doesn't say what currency it uses, so tell me if it should be different.",
      ],
    ],
    [
      "Open question: prices are shown with `$`. The issue doesn't name a currency, so tell me if it should be something else.",
      [
        "Open question: prices are shown with `$`. The issue doesn't name a currency, so tell me if it should be something else.",
      ],
    ],
    [
      "## Open questions\n\n1. Are gift cards taxed?\n2. Is the catalog a book?",
      [
        "Open questions: Are gift cards taxed?",
        "Open questions: Is the catalog a book?",
      ],
    ],
    [
      "Please confirm the 7%.\n\nPlease confirm the 7%. Please check the phone number.",
      ["Please confirm the 7%.", "Please check the phone number."],
    ],
  ] as const)
    expect(toConfirm(text), text).toEqual(said);
  expect(
    toConfirm("To check:\n- one\n- two\n- three\n- four\n- five\n- six"),
  ).toHaveLength(5);
});
