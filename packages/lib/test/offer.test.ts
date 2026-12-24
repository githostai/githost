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
        more: true,
      },
    );
  });

  void it("opens this githost's own pages where it's served without https, and nobody else's", () => {
    const here = "http://tides.local:8787";
    const at = (href: string) =>
      offerOf(`You can [browse the tables](${href}).`, here)?.href;
    assert.equal(at(`${here}/mara/tides/wiki`), "/mara/tides/wiki");
    for (const href of [
      `${here}//elsewhere.example`,
      `${here}.elsewhere.example/x`,
      "http://elsewhere.example/x",
    ])
      assert.equal(at(href), undefined, href);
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
        more: true,
      },
    );
  });

  void it("says whether the comment goes on after that sentence", () => {
    const it = "You can [open a boat by its name](/mara/tides).";
    for (const all of [
      it,
      `### Done\n\n${it}`,
      `${it}\n\n![It](/mara/tides/images/${PICTURE})`,
      `**${it}**`,
    ])
      assert.equal(of(all)?.more, false, all);
    for (const goesOn of [
      `${it} The numbered addresses are gone.`,
      `${it}\n\nThat let me take out the lookup by number.`,
      `${it}\n\n- The numbers are gone.`,
    ])
      assert.equal(of(goesOn)?.more, true, goesOn);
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

  void it("offers no address longer than an offer may keep, as it's written once it's an address", () => {
    const long = `https://example.com/${"é".repeat(1_500)}`;
    assert.equal(of(`You can [try it](${long})`), null);
    assert.equal(
      of(
        `You can [try it](/try).\n\n![It](/mara/tides/images/${"é".repeat(1_500)})`,
      )?.image,
      null,
    );
  });

  void it("finds a picture among what only looks like one", () => {
    const src = `/mara/tides/images/${PICTURE}`;
    for (const text of [
      `![not one] ![It](${src})`,
      `![no address]() ![It](${src})`,
      `![It]( <${src}> "Its title")`,
      `![elsewhere](https://elsewhere.example/a.png) ![It](${src})`,
      `![too long](${"a".repeat(5_000)}) ![It](${src})`,
    ])
      assert.deepEqual(
        of(`You can [try it](/try).\n\n${text}`)?.image,
        { src, alt: "It" },
        text.slice(0, 60),
      );
  });

  void it("takes no longer over a comment written to slow it down than over any other", () => {
    const long = 65_000;
    const fill = (part: string) =>
      part.repeat(Math.ceil(long / part.length)).slice(0, long);
    const parts = [
      "a",
      "![](",
      "![",
      "![]",
      "![](a",
      "![a](b) ",
      "[",
      "[a](",
      "[](a",
      "[[a]",
      "(",
      "https://.",
      "https://a.",
      "* ",
      "@a ",
      "<",
      ".)",
      '!"',
      "# a\n",
      "\n \n",
      "\n\t",
      " ",
    ];
    const starts = [
      "You can [try it](/try).\n\n![](",
      "You can [try it](/try).\n\n",
      "You can ",
      "",
    ];
    // Warm, so what's timed is the reading and not its compiling.
    for (const part of parts) of(starts[1] + fill(part).slice(0, 2_000));
    for (const start of starts)
      for (const part of parts)
        for (const end of ["", ")", "](/x)"]) {
          const text = start + fill(part) + end;
          // The quickest of three: a busy machine slows one, and never all of a slow pattern's.
          const took = Math.min(
            ...[0, 1, 2].map(() => {
              const t = performance.now();
              of(text);
              return performance.now() - t;
            }),
          );
          assert.ok(
            took < 50,
            `${JSON.stringify(start)} then ${JSON.stringify(part)}: ${took.toFixed(1)} ms`,
          );
        }
  });
});
