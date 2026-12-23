// How a session started, in the words the agent page, its Sessions list and the session page share (program#393).
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesNobody, startedParts, startedText } from "../src/lib/started.ts";

void test("by hand, or by its lead: Started by whoever, linked", () => {
  assert.equal(
    startedText({ startedBy: "mona", cause: null }),
    "Started by mona",
  );
  assert.deepEqual(startedParts({ startedBy: "mona", cause: null }), [
    { text: "Started by " },
    { text: "mona", href: "/mona" },
  ]);
  assert.deepEqual(
    startedParts({ startedBy: "githost/planner", cause: null })[1],
    { text: "githost/planner", href: "/agents/githost/planner" },
  );
  assert.equal(
    startedText({ startedBy: "mona", cause: null }, { viewer: "mona" }),
    "Started by you",
  );
  assert.equal(startedText({ startedBy: "", cause: null }), "Started");
  // On somebody's own computer githost knows whose token it was, not who sat there.
  assert.equal(
    startedText(
      { startedBy: "mona", cause: null, runner: "machine:m1" },
      { viewer: "mona" },
    ),
    "Started in Claude Code on its computer",
  );
});

void test("by an assignment: who assigned it, and the issue by title where there's room", () => {
  const cause = {
    kind: "assignment",
    repo: "githost/program",
    number: 393,
    pull: false,
    title: "Leading many agents",
  } as const;
  assert.equal(
    startedText({ startedBy: "mona", cause }),
    "mona assigned it Leading many agents",
  );
  assert.equal(
    startedText({ startedBy: "mona", cause }, { short: true }),
    "mona assigned it githost/program#393",
  );
  assert.equal(
    startedText({ startedBy: "mona", cause: { ...cause, title: undefined } }),
    "mona assigned it githost/program#393",
  );
  assert.equal(
    startedParts({ startedBy: "mona", cause })[2]?.href,
    "/githost/program/issues/393",
  );
  assert.equal(
    startedParts({ startedBy: "mona", cause: { ...cause, pull: true } })[2]
      ?.href,
    "/githost/program/pull/393",
  );
  assert.equal(
    startedText({ startedBy: "mona", cause }, { viewer: "mona", short: true }),
    "You assigned it githost/program#393",
  );
});

void test("by a rule: its name, and the repository it's a rule in", () => {
  const s = {
    startedBy: "mona",
    cause: { kind: "rule", repo: "githost/program", hook: "staleStatus" },
  } as const;
  assert.equal(
    startedText(s),
    "Started by staleStatus, a rule in githost/program",
  );
  assert.equal(startedParts(s)[3]?.href, "/githost/program");
});

void test("nobody is named for one begun in a window, and whoever assigned it still is (githost#916)", () => {
  const cause = { kind: "rule", repo: "a/b", hook: "h" } as const;
  assert.equal(namesNobody({ cause: null, runner: "machine:m1" }), true);
  assert.equal(namesNobody({ cause: null, runner: "r1" }), false);
  assert.equal(namesNobody({ cause, runner: "machine:m1" }), false);
});
