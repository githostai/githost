// Which of a commit's checks failed, said at the top of its page (src/lib/ci/failed-checks.ts, githost#1130).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRun, CommitStatus } from "../src/lib/api.ts";
import { failedChecks } from "../src/lib/ci/failed-checks.ts";

const creator = { login: "harbor/lead", type: "Bot" } as const;
const run = (
  id: number,
  name: string,
  conclusion: CheckRun["conclusion"],
  title: string | null = null,
): CheckRun => ({
  id,
  name,
  status: "completed",
  conclusion,
  started_at: null,
  completed_at: null,
  details_url: null,
  output: { title, summary: null, text: null, annotations_count: 0 },
  creator,
  workflow_run_id: null,
});
const status = (
  context: string,
  state: CommitStatus["state"],
  description: string | null = null,
): CommitStatus => ({
  id: 1,
  context,
  state,
  description,
  target_url: null,
  creator,
  updated_at: "2026-12-26T00:00:00Z",
});

void test("each that failed, with what it said where that's more than its name", () => {
  assert.deepEqual(
    failedChecks(
      [
        run(1, "links", "failure", "1 broken link"),
        run(2, "build", "timed_out", "build"),
        run(3, "types", "success"),
      ],
      [status("deploy", "error", "No token"), status("size", "success")],
    ),
    [
      { name: "links", said: "1 broken link" },
      { name: "build", said: undefined },
      { name: "deploy", said: "No token" },
    ],
  );
});

void test("a check that passed when it ran again didn't fail, and neither did a canceled one", () => {
  assert.deepEqual(
    failedChecks(
      [
        run(5, "links", "success"),
        run(4, "links", "failure"),
        run(6, "build", "cancelled"),
      ],
      [status("deploy", "pending")],
    ),
    [],
  );
});
