// What an agent asked the reader in a comment, in its words (lib/account/asked-in.ts): the reader's Inbox
// quote there, by that agent, and nobody else's or anywhere else's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askWords, type Quoted } from "../src/lib/account/ask-words.ts";

const line = (
  repoId: number,
  href: string,
  author: string | null,
  quote: string,
): Quoted => ({
  repoId,
  href,
  quote: { author, quote },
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
