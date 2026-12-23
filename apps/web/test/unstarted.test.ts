// What the merge box says of a commit whose workflows never started (lib/unstarted.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { unstartedWords } from "../src/lib/unstarted.ts";

const check = (summary: string | null, workflow_run_id: number | null = 5) => ({
  workflow_run_id,
  output: { title: "Not started", summary, text: null, annotations_count: 0 },
});

void test("a commit whose workflows never started says why and what starts them, without the error", () => {
  const why =
    "This commit's workflows didn't start. githost tried for 6 hours. Push again to start them.";
  assert.equal(
    unstartedWords([
      check(null),
      check(why + "\n\nThe last error: the engine is down"),
    ]),
    why,
  );
  // Somebody's own report can't speak for githost, and a workflow that can't be read is its own matter.
  assert.equal(unstartedWords([check(why, null)]), undefined);
  assert.equal(unstartedWords([check("It has more than 256 jobs")]), undefined);
  assert.equal(unstartedWords([]), undefined);
});
