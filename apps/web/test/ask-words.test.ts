// What an agent asked the reader in a comment, in its words (lib/account/asked-in.ts): the reader's Inbox
// quote there, by that agent, and nobody else's or anywhere else's.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askShown,
  askWords,
  type Quoted,
} from "../src/lib/account/ask-words.ts";

const line = (
  repoId: number,
  href: string,
  author: string | null,
  quote: string,
): Quoted => ({
  repoId,
  href,
  said: { author, quote },
});

void test("an agent's question is its own words that mention the reader on that issue or pull request, in that repository (githost#681)", () => {
  const lines = [
    line(
      7,
      "https://githost.ai/acme/atlas/issues/3",
      "acme/builder-1",
      "Which format should the export use?",
    ),
    line(
      7,
      "https://githost.ai/acme/atlas/issues/31",
      "acme/scout",
      "Not this one",
    ),
    line(8, "https://githost.ai/acme/other/issues/3", "acme/scout", "Nor this"),
    line(
      7,
      "https://githost.ai/acme/atlas/pull/4/files",
      "acme/scout",
      "Is the new parser fine?",
    ),
    line(7, "https://githost.ai/acme/atlas/issues/5", null, "Someone gone"),
  ];
  assert.equal(
    askWords(lines, "acme/Builder-1", 7, "issue/3"),
    "Which format should the export use?",
  );
  assert.equal(askWords(lines, "acme/scout", 7, "issue/3"), null);
  assert.equal(
    askWords(lines, "acme/scout", 7, "pull/4"),
    "Is the new parser fine?",
  );
  assert.equal(askWords(lines, "acme/scout", 7, "issue/5"), null);
  assert.equal(askWords(lines, "acme/scout", null, "issue/31"), null);
  assert.equal(askWords(lines, "acme/scout", 7, "commit/abc1234"), null);
});

void test("a long question is cut after its last sentence that fits, and mid-sentence only where the first is too long (githost#681)", () => {
  const q =
    "Before I change the export: should dates stay in the reader's own time zone, as the page shows them, or go out in UTC so that two people comparing files see the same values? I've kept the zone for now and noted where it would change, so either answer is a small edit.";
  assert.equal(
    askShown(q),
    "Before I change the export: should dates stay in the reader's own time zone, as the page shows them, or go out in UTC so that two people comparing files see the same values?",
  );
  assert.equal(askShown("Short one? Yes."), "Short one? Yes.");
  const long = "word ".repeat(80).trim();
  const cut = askShown(long);
  assert.ok(cut.endsWith("word…") && cut.length <= 251, cut);
  assert.equal(
    askShown("v1.2 is out " + "and ".repeat(70) + "done."),
    ("v1.2 is out " + "and ".repeat(70))
      .slice(0, 250)
      .replace(/\s+\S*$/, "")
      .replace(/\s+$/, "") + "…",
  );
});
