import assert from "node:assert/strict";
import { test } from "node:test";
import { pushedSinceAsked } from "../src/lib/changes-asked.ts";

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
