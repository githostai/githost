import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergeAsks,
  mergeLeft,
  mergeListsOf,
  withMergeLists,
} from "../src/merge-list.ts";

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

const ASKS =
  "Says it.\n\n### Before you merge\n\n- [x] Set the key\n- [ ] Tell Maja\n\n### After you merge\n\n- [ ] Throw the old list away";
const reader = {
  merged: false,
  writes: true,
  isPublic: false,
  relation: "none",
} as const;

void test("before the merge, that list whole; after it, what's left of it and the other", () => {
  assert.deepEqual(mergeAsks(ASKS, reader), {
    items: [
      { line: 4, text: "Set the key", done: true },
      { line: 5, text: "Tell Maja", done: false },
    ],
    more: 0,
    open: 1,
  });
  assert.deepEqual(
    mergeAsks(ASKS, { ...reader, merged: true })?.items.map((i) => i.text),
    ["Tell Maja", "Throw the old list away"],
  );
});

void test("it's shown to whoever may merge, and on a public repository only from people it knows", () => {
  assert.equal(mergeAsks(ASKS, { ...reader, writes: false }), undefined);
  assert.equal(mergeAsks(ASKS, { ...reader, isPublic: true }), undefined);
  assert.equal(
    mergeAsks(ASKS, { ...reader, isPublic: true, relation: "contributor" }),
    undefined,
  );
  assert.equal(
    mergeAsks(ASKS, { ...reader, isPublic: true, relation: "collaborator" })
      ?.open,
    1,
  );
});

void test("nothing asked shows nothing, and a long list says how much more there is", () => {
  assert.equal(mergeAsks("Says it.", reader), undefined);
  assert.equal(
    mergeAsks("### Before you merge\n\nNothing.", reader),
    undefined,
  );
  const long = mergeAsks(
    `## Before you merge\n${"- [ ] One more\n".repeat(7)}`,
    reader,
  );
  assert.deepEqual([long?.items.length, long?.more, long?.open], [5, 2, 7]);
});

void test("what's left after a merge is its first open line and how many more, for the same readers", () => {
  const { merged: _, ...who } = reader;
  assert.deepEqual(mergeLeft(ASKS, who), {
    first: { line: 5, text: "Tell Maja", done: false },
    more: 1,
  });
  const past = `## After you merge\n${"- [x] Done\n".repeat(6)}- [ ] The last`;
  assert.deepEqual(mergeLeft(past, who), {
    first: { line: 7, text: "The last", done: false },
    more: 0,
  });
  assert.equal(mergeLeft(ASKS.replaceAll("[ ]", "[x]"), who), undefined);
  assert.equal(mergeLeft(ASKS, { ...who, writes: false }), undefined);
  assert.equal(mergeLeft(ASKS, { ...who, isPublic: true }), undefined);
});
