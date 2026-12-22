// What /agents shows of a status's issue (lib/account/spoke.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { type Spoke, withIssuesRead } from "../src/lib/account/spoke-words.ts";

const spoke = (
  id: number,
  issue: Spoke["said"] extends infer S
    ? S extends { issue: infer I }
      ? I
      : never
    : never,
): Spoke => ({
  id,
  login: "harbor/agent-" + String(id),
  said: { text: "On it.", at: 10, issue },
  withheld: false,
  elsewhere: false,
  madeAt: 0,
  creator: null,
  working: false,
  starting: false,
  waiting: false,
  asleep: false,
  asks: null,
  wroteBack: null,
  retired: false,
  trouble: null,
  goal: null,
  withMe: null,
});

void test("a status's issue shows only where the viewer reads its repository, and its words stay", () => {
  const rows = [
    spoke(1, { repo: "harbor/Docs", number: 4 }),
    spoke(2, { repo: "acme/vault", number: 9 }),
    spoke(3, null),
  ];
  const shown = withIssuesRead(rows, new Set(["harbor/docs"]));
  assert.deepEqual(
    shown.map((r) => r.said?.issue ?? null),
    [{ repo: "harbor/Docs", number: 4 }, null, null],
  );
  assert.deepEqual(
    shown.map((r) => r.said?.text),
    ["On it.", "On it.", "On it."],
  );
});
