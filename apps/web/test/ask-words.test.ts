// What an agent asked the reader in a comment, in its words (lib/account/ask-words.ts): what the reader's Inbox
// holds there by that agent, and nobody else's or anywhere else's.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askShown,
  askWords,
  atWrote,
  fromMention,
  onOf,
  overOn,
  withoutMention,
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
        {
          by: BUILDER,
          passages: ["@adam see above"],
          wrote: { what: "comment", id: 4 },
        },
        {
          by: BUILDER,
          passages: ["@bo hi", "@Ada: which format, @ada?"],
          wrote: { what: "comment", id: 3 },
        },
        {
          by: BUILDER,
          passages: ["@ada an older one"],
          wrote: { what: "comment", id: 2 },
        },
      ],
      over: null,
    },
    {
      repoId: 7,
      type: "PullRequest",
      number: 4,
      mentions: [
        {
          by: SCOUT,
          passages: ["Is the parser fine, @ada?"],
          wrote: { what: "review_comment", id: 9 },
        },
      ],
      over: { at: 50, answered: true },
    },
  ];
  const on = (repoId: number | null, thing: string | null) => {
    const o = onOf(repoId, thing);
    assert.ok(o !== null);
    return o;
  };
  const said = askWords(asked, BUILDER, on(7, "issue/3"), "ada");
  assert.equal(said?.words, "Which format, @ada?");
  // A link opens at that comment, wherever on the page it is (githost#388).
  assert.equal(
    atWrote("/ada/x/issues/3", said.wrote),
    "/ada/x/issues/3#issuecomment-3",
  );
  const review = askWords(asked, SCOUT, on(7, "pull/4"), "ada");
  assert.equal(review?.words, "Is the parser fine, @ada?");
  assert.equal(
    atWrote("/ada/x/pull/4", review.wrote),
    "/ada/x/pull/4#discussion_r9",
  );
  // Answered since it was asked: the agent may not have read that yet. Asked again, it's open.
  assert.deepEqual(overOn(asked, on(7, "pull/4"), 40, 90), {
    at: 50,
    answered: true,
  });
  assert.equal(overOn(asked, on(7, "pull/4"), 60, 90), null);
  assert.equal(overOn(asked, on(7, "issue/3"), 40, 90), null);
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

void test("fromMention: a line begins at the sentence that names its reader (githost#1197)", () => {
  const said =
    "@oss/helper, thank you: the page reads well. I've approved it and closed the goal. @sam, this is ready for you to look at. Merge it when you're happy.";
  assert.equal(
    withoutMention(fromMention(said, "sam"), "sam"),
    "This is ready for you to look at. Merge it when you're happy.",
  );
  // Named inside a sentence, all of the sentence.
  assert.equal(
    fromMention("It's done. That was @Sam's idea, and it works.", "sam"),
    "That was @Sam's idea, and it works.",
  );
  // Somebody else's name that begins the same isn't theirs; and with none, nothing is left out.
  for (const words of ["Done. @sam/helper has it.", "Done. Next."])
    assert.equal(fromMention(words, "sam"), words);
});
