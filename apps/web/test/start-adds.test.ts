// What a start form says of an agent with nowhere to work, and its button where a press also adds the agent to a
// repository (githost#1002).
import assert from "node:assert/strict";
import { test } from "node:test";
import { firstStart } from "../src/lib/first-start.ts";
import { startLabel } from "../src/lib/where.ts";

const none = { every: null, rows: [], more: false } as const;
const of = (over: Partial<Parameters<typeof firstStart>[0]>) =>
  firstStart({
    login: "ada/scout",
    roles: none,
    made: "1",
    without: [],
    person: "ada",
    tokens: "/settings/tokens",
    ...over,
  });

void test("made with no repository named, it says that it has none, and the form leads to adding one", () => {
  const made = of({ nowhere: true });
  assert.equal(made.nowhere, true);
  assert.notEqual(made.works, null);
});

void test("made with one named, which its list may not show yet, nothing says that it has none", () => {
  const made = of({});
  assert.equal(made.nowhere, false);
  assert.equal(made.works, null);
  // One it was named for and wasn't given is said by its name instead.
  assert.equal(of({ without: ["ada/notes"], made: null }).nowhere, false);
});

void test("the button says when a press also adds the agent", () => {
  assert.equal(startLabel("$20"), "Start, with a $20 limit");
  assert.equal(startLabel("$20", true), "Add it and start, with a $20 limit");
  assert.equal(startLabel(null, true), "Add it and start");
});
