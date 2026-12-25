import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeListsOf, withMergeLists, withTick } from "../src/merge-list.ts";

const LISTED =
  "Closes #1.\n\n### Before you merge\n\n- [ ] Set the key\n- [ ] Tell Maja\n\n### After you merge\n\n- [ ] Look at it";

void test("what whoever merges has to do goes at the description's end, each list under its heading", () => {
  const lines = { before: ["Set the key", "Tell Maja"], after: ["Look at it"] };
  assert.equal(withMergeLists("", "Closes #1.\n", lines), LISTED);
  assert.equal(
    withMergeLists("", undefined, { after: ["Look at it"] }),
    "### After you merge\n\n- [ ] Look at it",
  );
  // Nothing to do leaves the description as it was.
  assert.equal(withMergeLists("", "Closes #1.\n", {}), "Closes #1.\n");
  assert.equal(withMergeLists("", "Hi", { before: [" "], after: [] }), "Hi");
});

void test("each is one box, however it was written", () => {
  assert.equal(
    withMergeLists("", "", {
      before: ["- [ ] Set the key\n  on the server", "[x] Tell Maja"],
    }),
    "### Before you merge\n\n- [ ] Set the key on the server\n- [ ] Tell Maja",
  );
});

void test("the lists are read back, by their headings, and nothing else is", () => {
  assert.deepEqual(mergeListsOf(LISTED.replace("[ ] Tell", "[x] Tell")), {
    before: [
      { text: "Set the key", done: false, line: 4 },
      { text: "Tell Maja", done: true, line: 5 },
    ],
    after: [{ text: "Look at it", done: false, line: 9 }],
  });
  const none = { before: [], after: [] };
  for (const body of [
    "**Before you merge:** set the key.\n- [ ] Mine",
    "## Checks\n- [ ] Before you merge",
    "```md\n### Before you merge\n- [ ] Set the key\n```",
    "<!--\n### Before you merge\n- [ ] Set the key\n-->\nCloses #1.",
    "### Before you merge\n\nNothing.\n\n### Tests\n- [ ] Mine",
  ])
    assert.deepEqual(mergeListsOf(body), none, body);
  assert.deepEqual(
    mergeListsOf("# before you merge #\r\n* [X] Set the key\r\n").before,
    [{ text: "Set the key", done: true, line: 1 }],
  );
  assert.deepEqual(
    mergeListsOf("<!-- a note -->\n## After you merge\n1. [ ] Look at it")
      .after,
    [{ text: "Look at it", done: false, line: 2 }],
  );
});

void test("a rewritten description keeps the lists it doesn't speak of, and what was ticked", () => {
  const was = LISTED.replace("[ ] Tell", "[x] Tell");
  assert.equal(
    withMergeLists(was, "Closes #1, and #2.", {}),
    was.replace("Closes #1.", "Closes #1, and #2."),
  );
  // Written from what the agent read before somebody ticked it, or took a tick back.
  assert.equal(withMergeLists(was, LISTED, {}), was);
  assert.equal(withMergeLists(LISTED, was, {}), LISTED);
  // One list changes, and the other stays.
  assert.equal(
    withMergeLists(was, undefined, { before: ["Tell Maja", "Ring Bo"] }),
    was.replace(
      "- [ ] Set the key\n- [x] Tell Maja",
      "- [x] Tell Maja\n- [ ] Ring Bo",
    ),
  );
  assert.equal(
    withMergeLists(was, undefined, { before: [], after: [] }).trimEnd(),
    "Closes #1.",
  );
});

void test("a tick changes its own box and nothing else, wherever an edit has moved it", () => {
  const body =
    "Says it.\n- [ ] Tell Maja\n\n### Before you merge\r\n\r\n- [ ] Set the key\r\n* [ ] Tell Maja\n";
  const ticked = withTick(body, { line: 6, text: "Tell Maja" }, true);
  const says = body.replace("* [ ] Tell Maja", "* [x] Tell Maja");
  assert.equal(ticked, says);
  const moved = `New first line.\n${says}`;
  assert.equal(
    withTick(moved, { line: 6, text: "Tell Maja" }, false),
    `New first line.\n${body}`,
  );
  assert.equal(
    withTick(body, { line: 5, text: "Set the key" }, true),
    body.replace("[ ] Set the key", "[x] Set the key"),
  );
});

void test("a box that no longer says so isn't ticked, nor one outside the lists", () => {
  const body = "- [ ] Tell Maja\n\n### Before you merge\n\n- [ ] Set the key";
  assert.equal(withTick(body, { line: 4, text: "Set a key" }, true), undefined);
  assert.equal(withTick(body, { line: 0, text: "Tell Maja" }, true), undefined);
});

void test("a code fence left open doesn't take the lists in", () => {
  const body = withMergeLists(LISTED, "Run:\n````\nnode x.js", {});
  assert.deepEqual(
    mergeListsOf(body).before.map((b) => b.text),
    ["Set the key", "Tell Maja"],
  );
  // Kept by the next edit too.
  assert.equal(withMergeLists(body, body, {}), body);
});

void test("a long line anybody may write takes no time to speak of", () => {
  const wide = " ".repeat(60_000);
  const body = [
    `# a${wide}b`,
    `# ${wide}`,
    `# a ${"#".repeat(60_000)}b`,
    "### Before you merge",
    `- [ ] a${wide}b`,
    `- [ ] ${wide}`,
    ...Array.from({ length: 2_000 }, (_, i) => `- [ ] ${String(i)}`),
  ].join("\n");
  const from = performance.now();
  assert.equal(mergeListsOf(body).before.length, 2_001);
  withMergeLists(body, body, { after: [`a${wide}b`] });
  assert.ok(performance.now() - from < 1_000);
});
