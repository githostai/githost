// What an agent asked the reader in a comment, in its words (lib/account/ask-words.ts): what the reader's Inbox
// holds there by that agent, and nobody else's or anywhere else's.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askShown,
  askWords,
  onOf,
  type AskedThere,
} from "../src/lib/account/ask-words.ts";

const BUILDER = 5;
const SCOUT = 6;

void test("an agent's question is its own newest words that mention the reader there, without the mention they open with (githost#681)", () => {
  const asked: AskedThere[] = [
    {
      repoId: 7,
      type: "Issue",
      number: 3,
      mentions: [
        { by: BUILDER, passages: ["@adam see above"] },
        { by: BUILDER, passages: ["@bo hi", "@Ada: which format, @ada?"] },
        { by: BUILDER, passages: ["@ada an older one"] },
      ],
    },
    {
      repoId: 7,
      type: "PullRequest",
      number: 4,
      mentions: [{ by: SCOUT, passages: ["Is the parser fine, @ada?"] }],
    },
  ];
  const on = (repoId: number | null, thing: string | null) => {
    const o = onOf(repoId, thing);
    assert.ok(o !== null);
    return o;
  };
  assert.equal(
    askWords(asked, BUILDER, on(7, "issue/3"), "ada"),
    "Which format, @ada?",
  );
  assert.equal(
    askWords(asked, SCOUT, on(7, "pull/4"), "ada"),
    "Is the parser fine, @ada?",
  );
  // Another agent's, another repository's, and the issue of a pull request's number.
  assert.equal(askWords(asked, SCOUT, on(7, "issue/3"), "ada"), null);
  assert.equal(askWords(asked, BUILDER, on(8, "issue/3"), "ada"), null);
  assert.equal(askWords(asked, SCOUT, on(7, "issue/4"), "ada"), null);
  assert.equal(onOf(null, "issue/3"), null);
  assert.equal(onOf(7, "commit/abc1234"), null);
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
