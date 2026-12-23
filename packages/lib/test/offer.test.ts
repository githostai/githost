// What an agent offers somebody to try (src/offer.ts, githost/githost#716).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { offerOf } from "../src/offer.ts";

const HERE = "https://githost.example";
const of = (markdown: string) => offerOf(markdown, HERE);
const PICTURE = "11111111-2222-4333-8444-555555555555";

void describe("offerOf", () => {
  void it("takes the first sentence, as plain words, with its link and picture", () => {
    assert.deepEqual(
      of(
        "**You can now [open a web page](https://githost.example/mara/tides/pages/index.html?x=1#top) that's in your `tides` repository.** Tried at 390.\n\n" +
          `![The page, on a phone](https://githost.example/mara/tides/images/${PICTURE})`,
      ),
      {
        words: "You can now open a web page that's in your tides repository.",
        href: "/mara/tides/pages/index.html?x=1#top",
        image: {
          src: `/mara/tides/images/${PICTURE}`,
          alt: "The page, on a phone",
        },
      },
    );
  });

  void it("reads past a heading, a picture, a list's mark and whom it's written to", () => {
    for (const before of [
      "### What's ready\n",
      "### What's ready\n\n",
      `![It](/mara/tides/images/${PICTURE})\n\n`,
      "- ",
      "@mara ",
      "@mara, @mara/tide-lead: **",
    ])
      assert.equal(
        of(`${before}You can [browse the tables](/mara/tides/wiki).`)?.href,
        "/mara/tides/wiki",
        before,
      );
  });

  void it("keeps an address elsewhere whole, written as a link or on its own", () => {
    assert.equal(
      of("You can [see tomorrow's tides](https://tides.example/tomorrow).")
        ?.href,
      "https://tides.example/tomorrow",
    );
    assert.deepEqual(
      of("You can see tomorrow's tides at https://tides.example/a.html. More."),
      {
        words: "You can see tomorrow's tides at https://tides.example/a.html.",
        href: "https://tides.example/a.html",
        image: null,
      },
    );
  });

  void it("offers nothing without a link in that sentence", () => {
    for (const words of [
      "",
      "You can save a key once and let agents use it.",
      "You can ignore the second warning.",
      "You can save a key once. The page is [here](/settings/keys).",
      "Closing. You can [save a key](/settings/keys).",
      "You can't [save a key](/settings/keys) yet.",
      "You cannot [save a key](/settings/keys) yet.",
      "Fixed: [keys](/settings/keys) save again.",
      "> You can [save a key](/settings/keys).",
      "```\nYou can [save a key](/settings/keys).\n```",
    ])
      assert.equal(of(words), null, words);
  });

  void it("takes no link to what's only about it, and goes on to the next", () => {
    for (const about of ["issues/12", "pull/3#files", "commit/abc1234"])
      assert.equal(
        of(`You can see why in [the log](/mara/tides/${about}).`),
        null,
      );
    assert.equal(
      of("You can use [#12](/mara/tides/issues/12) on [the page](/mara/tides).")
        ?.href,
      "/mara/tides",
    );
    // The issues themselves are a page to use, and elsewhere an issue is a page like any other.
    assert.equal(
      of("You can [search issues](/mara/tides/issues?q=x).")?.href,
      "/mara/tides/issues?q=x",
    );
  });

  void it("sends nobody to an address that isn't one, isn't https or hides who it's for", () => {
    for (const href of [
      "http://tides.example",
      "javascript:alert(1)",
      "//tides.example/x",
      "/\\tides.example",
      "/.//tides.example",
      "/a/..//tides.example",
      "https://githost.example//tides.example",
      "docs/tides.md",
      "https://githost.example@tides.example/",
      "https://",
    ])
      assert.equal(of(`You can [try it](${href}).`), null, href);
  });

  void it("shows no picture from elsewhere", () => {
    assert.equal(
      of("You can [try it](/mara/tides).\n\n![x](https://tides.example/x.png)")
        ?.image,
      null,
    );
  });

  void it("cuts a long sentence at a word, and reads a long paragraph quickly", () => {
    const words = of(
      `You can [try it](/mara/tides) ${"and again ".repeat(50)}.`,
    )?.words;
    assert.ok(words !== undefined && words.length <= 200, words);
    assert.match(words, / (?:and|again)…$/);
    const from = performance.now();
    of(`You can ${"[".repeat(50_000)}`);
    of(`You can ${"[a](".repeat(50_000)}`);
    of(`You can ${"![".repeat(50_000)}`);
    assert.ok(performance.now() - from < 1_000);
  });
});
