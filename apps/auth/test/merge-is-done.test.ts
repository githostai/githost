// Whether merging a pull request says its agent's goal is done, as its page says it by the button (githost#1038).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Goal from "../src/goal/goal.ts";

const ORIGIN = "https://githost.example";
const ME = 7;
const PULL = { repo: "mona/site", number: 12 };

const view = (
  over: Partial<NonNullable<Goal.View["goal"]>> = {},
  shown: readonly Goal.Evidence[] = [
    { kind: "pull_request", ref: "mona/site#12" },
  ],
): Pick<Goal.View, "goal" | "mayCall"> => ({
  mayCall: true,
  goal: {
    sentence: "Keep main green",
    body: "",
    issue: null,
    state: "says_done",
    stateAt: 2,
    setBy: ME,
    setAt: 1,
    version: 1,
    claim: { at: 2, evidence: shown },
    started: true,
    heard: null,
    ...over,
  },
});
const is = (v: Pick<Goal.View, "goal" | "mayCall">, me = ME) =>
  Goal.mergeIsDone(v, me, PULL, ORIGIN);

void test("merging the one pull request that shows it, by whoever set the goal", () => {
  assert.equal(is(view()), true);
  const address = { kind: "pull_request", ref: ORIGIN + "/mona/site/pull/12" };
  assert.equal(is(view({}, [{ ...address, kind: "pull_request" }])), true);
});

void test("nothing else is", () => {
  const more = { kind: "check_run", ref: "mona/site#ci" } as const;
  const shown = { kind: "pull_request", ref: "mona/site#12" } as const;
  for (const v of [
    view({ state: "working", claim: null }),
    view({ setBy: ME + 1 }),
    view({}, []),
    view({}, [shown, more]),
    view({}, [{ ...shown, ref: "mona/site#13" }]),
    { ...view(), mayCall: false },
    { goal: null, mayCall: true },
  ])
    assert.equal(is(v), false);
});
