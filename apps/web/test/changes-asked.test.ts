import assert from "node:assert/strict";
import { test } from "node:test";
import {
  notReadYet,
  pushedSinceAsked,
  yoursAgain,
} from "../src/lib/changes-asked.ts";

const asked = (by: string, commit: string | null) => ({ by, commit });

void test("changes asked for at the newest commit stand as they are", () => {
  assert.equal(pushedSinceAsked([], "new"), undefined);
  assert.equal(pushedSinceAsked([asked("you", "new")], "new"), undefined);
  assert.equal(
    pushedSinceAsked([asked("you", "old"), asked("ada", "new")], "new"),
    undefined,
  );
  assert.equal(pushedSinceAsked([asked("you", null)], "new"), undefined);
});

void test("once somebody has pushed, it says so, and whose review it waits for", () => {
  assert.deepEqual(pushedSinceAsked([asked("you", "old")], "new"), {
    headline: "New commits since you asked for changes",
    waits: "Merging waits for you to review it again.",
  });
  assert.deepEqual(
    pushedSinceAsked([asked("ada", "old"), asked("you", "older")], "new"),
    {
      headline: "New commits since you and ada asked for changes",
      waits: "Merging waits for you and ada to review it again.",
    },
  );
  assert.deepEqual(
    pushedSinceAsked(
      [asked("ada", "old"), asked("you", "old"), asked("bo", "old")],
      "new",
    ),
    {
      headline: "New commits since changes were asked for",
      waits: "Merging waits for the 3 who asked to review it again.",
    },
  );
});

void test("it's the reader's turn only where they alone asked, and something has come since", () => {
  const mine = [asked("you", "old")];
  assert.equal(
    yoursAgain(mine, "new", "tide-tables", false),
    "tide-tables has pushed since you asked for changes",
  );
  assert.equal(
    yoursAgain(mine, "new", undefined, true),
    "New commits since you asked for changes",
  );
  assert.equal(
    yoursAgain(mine, "new", "tide-tables", true),
    "tide-tables has pushed, but hasn't read what you asked for yet",
  );
  for (const not of [
    [],
    [asked("you", "new")],
    [asked("ada", "old")],
    [asked("you", "old"), asked("ada", "old")],
  ])
    assert.equal(yoursAgain(not, "new", "tide-tables", false), undefined);
});

void test("what becomes of a request nobody has read says who will, and who won't", () => {
  assert.equal(
    notReadYet("lead", undefined),
    "lead still gets your request, so you needn't ask again.",
  );
  assert.equal(
    notReadYet("lead", "stopped"),
    "lead is stopped, and reads your request once it's started again.",
  );
  assert.equal(
    notReadYet("lead", "retired"),
    "lead is retired, so it won't read your request.",
  );
});
