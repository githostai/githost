import assert from "node:assert/strict";
import { test } from "node:test";
import { goalOnPull, needsOf } from "../src/lib/goal-on-pull.ts";

type View = Parameters<typeof goalOnPull>[0];
const ME = 101;
const ORIGIN = "https://githost.example";
const open = {
  repo: "sam/boats",
  repoId: 4,
  number: 12,
  saidAt: undefined,
  openedAt: 3,
  mergedAt: null,
  commit: null,
};
const merged = { ...open, mergedAt: 5, commit: "3f2a" };

const done: View = {
  goal: null,
  asked: null,
  rest: null,
  met: { sentence: "Boats have names in their addresses", issue: null },
  mayCall: true,
  lastCall: {
    verdict: "done",
    reason: "Merged sam/boats#12.",
    evidence: [{ kind: "pull_request", ref: "sam/boats#12" }],
    overrules: null,
    pull: { what: "merged", repo: "sam/boats", number: 12, at: 5 },
    seq: 3,
    by: ME,
    at: 6,
    version: 2,
  },
};

void test("a merge that was their Done says so, with the goal it answered", () => {
  assert.deepEqual(goalOnPull(done, ME, merged, ORIGIN), {
    kind: "told",
    by: "merge",
    sentence: "Boats have names in their addresses",
    version: 2,
    mayCall: true,
  });
});

void test("and says nothing once that isn't what stands", () => {
  const { lastCall } = done;
  assert.ok(lastCall?.pull !== undefined);
  const { pull } = lastCall;
  const { pull: _pressed, ...pressed } = lastCall;
  for (const view of [
    // They pressed Done themselves, or somebody else merged it.
    { ...done, lastCall: pressed },
    { ...done, lastCall: { ...lastCall, by: ME + 1 } },
    // It answered with another pull request, or was sent back since.
    { ...done, lastCall: { ...lastCall, pull: { ...pull, number: 13 } } },
    { ...done, lastCall: { ...lastCall, verdict: "not_yet" as const } },
    { ...done, lastCall: null, met: null },
  ])
    assert.equal(goalOnPull(view, ME, merged, ORIGIN), null);
});

const says: View = {
  met: null,
  asked: null,
  rest: null,
  lastCall: null,
  mayCall: true,
  goal: {
    sentence: "Boats have names in their addresses",
    body: "",
    issue: null,
    state: "says_done",
    stateAt: 2,
    setBy: ME,
    setAt: 1,
    version: 2,
    claim: {
      at: 2,
      evidence: [{ kind: "pull_request", ref: "sam/boats#12" }],
    },
    started: true,
    heard: null,
  },
};

void test("before the merge, it tells the agent only where auth will take it as Done", () => {
  assert.deepEqual(goalOnPull(says, ME, open, ORIGIN), { kind: "tells" });
  assert.equal(goalOnPull(says, ME + 1, open, ORIGIN), null);
  assert.equal(goalOnPull(says, ME, { ...open, number: 13 }, ORIGIN), null);
  assert.equal(goalOnPull(done, ME, open, ORIGIN), null);
});

const goalOf = (view: View): NonNullable<View["goal"]> => {
  assert.ok(view.goal !== null);
  return view.goal;
};
const working: View = {
  ...says,
  goal: { ...goalOf(says), state: "working", claim: null },
};

void test("with the goal still open, it says that the agent goes on", () => {
  assert.deepEqual(goalOnPull(working, ME, open, ORIGIN), { kind: "goes-on" });
  assert.equal(goalOnPull(working, ME + 1, open, ORIGIN), null);
  assert.deepEqual(goalOnPull(working, ME, merged, ORIGIN), {
    kind: "going-on",
    mine: true,
  });
  assert.deepEqual(goalOnPull(working, ME + 1, merged, ORIGIN), {
    kind: "going-on",
    mine: false,
  });
});

void test("and nothing once the goal is another, was answered since, or nothing works on it", () => {
  const goal = goalOf(working);
  assert.ok(done.lastCall !== null);
  for (const view of [
    { ...working, goal: { ...goal, setAt: 6 } },
    { ...working, goal: { ...goal, started: false } },
    { ...working, lastCall: { ...done.lastCall, verdict: "not_yet" as const } },
  ])
    assert.equal(goalOnPull(view, ME, merged, ORIGIN), null);
});

void test("asked since to put it online, it says when they asked; sent back for anything else, or by somebody else, nothing", () => {
  const { lastCall } = done;
  assert.ok(lastCall !== null);
  const asked = {
    ...lastCall,
    verdict: "not_yet" as const,
    reason: 'Please put it online.\n\nCall `watch` with `live`: "3f2a".',
    at: 9,
  };
  const says = (call: typeof asked) =>
    goalOnPull({ ...working, lastCall: call }, ME, merged, ORIGIN);
  const on = { kind: "asked-online", at: 9 } as const;
  assert.deepEqual(says(asked), { ...on, needs: undefined });
  assert.equal(says({ ...asked, reason: "The hours are wrong." }), null);
  assert.equal(says({ ...asked, by: ME + 1 }), null);
  // Then it asks them something back, and only an answer ends that: they'd wait for each other (githost#1136).
  const question = {
    on: "mention",
    account: ME,
    repoId: 4,
    thing: "pull/12",
    asks: true,
    at: 10,
  } as const;
  const needs = (
    what: NonNullable<View["rest"]>["what"][number],
    saidAt?: number,
  ) =>
    goalOnPull(
      {
        ...working,
        lastCall: asked,
        rest: {
          as: "waiting",
          on: ["mention"],
          what: [what],
          personOnly: true,
          at: 11,
          wakeAt: null,
          lookAt: null,
        },
      },
      ME,
      { ...merged, saidAt },
      ORIGIN,
    );
  assert.deepEqual(needs(question), { ...on, needs: "answer" });
  for (const other of [
    { ...question, answeredAt: 12 },
    { ...question, account: ME + 1 },
    { ...question, at: 8 },
    { ...question, asks: undefined },
  ])
    assert.deepEqual(needs(other), { ...on, needs: undefined });
  // Answered on this page, it's answered, though its agent may be away and not have read that; asked elsewhere, or after, not.
  assert.deepEqual(needs(question, 12), { ...on, needs: undefined });
  assert.deepEqual(needs(question, 9), { ...on, needs: "answer" });
  for (const elsewhere of [
    { ...question, thing: "issue/13" },
    { ...question, repoId: 5 },
    { ...question, on: "message", repoId: null, thing: "message/a1" },
  ])
    assert.deepEqual(needs(elsewhere, 12), { ...on, needs: "answer" });
});

void test("a question open in its session is the reader's only where they may answer it", () => {
  const open = { mine: true, permission: false, signIn: false, asleep: false };
  assert.equal(needsOf(open), "answer");
  assert.equal(needsOf({ ...open, permission: true }), "permission");
  assert.equal(needsOf({ ...open, signIn: true }), "sign-in");
  assert.equal(needsOf({ ...open, mine: false }), undefined);
  assert.equal(needsOf(null), undefined);
});

void test("said done after the merge: the merge answers it, or the card says that it asks", () => {
  assert.equal(goalOnPull(says, ME, merged, ORIGIN), null);
  const more: View = {
    ...says,
    goal: {
      ...goalOf(says),
      claim: {
        at: 6,
        evidence: [
          { kind: "pull_request", ref: "sam/boats#12" },
          { kind: "pull_request", ref: "sam/boats#13" },
        ],
      },
    },
  };
  assert.deepEqual(goalOnPull(more, ME, merged, ORIGIN), {
    kind: "asks",
    version: 2,
  });
  const none = { ...goalOf(says), claim: { at: 6, evidence: [] } };
  // Said after the merge and not settled by it: sent back since, or it landed with another's merge.
  const again = { ...goalOf(says), stateAt: 6 };
  for (const goal of [none, again])
    assert.deepEqual(goalOnPull({ ...says, goal }, ME, merged, ORIGIN), {
      kind: "asks",
      version: 2,
    });
  assert.equal(goalOnPull(more, ME + 1, merged, ORIGIN), null);
  assert.equal(goalOnPull(more, ME, open, ORIGIN), null);
});

void test("Done pressed on its page is for the pull request it opened while it had that goal (githost#1136)", () => {
  const { lastCall } = done;
  assert.ok(lastCall !== null);
  const { pull: _merge, ...call } = lastCall;
  const pressed: View = {
    ...done,
    lastCall: call,
    asked: {
      sentence: "Boats have names in their addresses",
      issue: null,
      setAt: 1,
      version: 2,
      claimedAt: 5,
      call,
      ended: "done",
      byYou: true,
      endedAt: 6,
    },
  };
  assert.deepEqual(goalOnPull(pressed, ME, merged, ORIGIN), {
    kind: "told",
    by: "you",
    sentence: "Boats have names in their addresses",
    version: 2,
    mayCall: true,
  });
  // Opened before it had that goal, or after it was done: another job's work.
  for (const openedAt of [0, 7])
    assert.equal(
      goalOnPull(pressed, ME, { ...merged, openedAt }, ORIGIN),
      null,
    );
});

void test("still asking, it can be asked to put online only what it opened on that goal", () => {
  const none = { ...goalOf(says), claim: { at: 6, evidence: [] } };
  assert.deepEqual(
    goalOnPull({ ...says, goal: none }, ME, { ...merged, openedAt: 0 }, ORIGIN),
    { kind: "asks", version: undefined },
  );
});
