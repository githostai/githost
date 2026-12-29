// What a start does, given the agent's live session (githost#857): each row of "What starting an agent does"
// (docs/contributing/runners.md), and which one wins where two fit. That a start then does what's decided is held by
// the tests that start a real agent's object (test/workerd).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Session from "../src/session/session.ts";
import {
  byHand,
  decide,
  LOST_WAIT_MS,
  lookAgain,
} from "../src/session/starting.ts";

type Live = NonNullable<Parameters<typeof decide>[0]>;

const NOW = 1_800_000_000_000;

/** A session at work on a computer. */
const working: Live = {
  id: "s1",
  state: "running",
  since: NOW - 60_000,
  runner: "r1",
  place: "computer",
  guide: null,
  model: "claude-haiku-5-5",
  effort: "low",
  nativeId: "n1",
  stopCause: null,
  wakeRefused: null,
  waitsUntil: null,
  failedTurn: null,
  offlineAt: null,
};
const asleep: Live = { ...working, state: "asleep" };
const unfunded: Live = {
  ...asleep,
  stopCause: "budget",
  wakeRefused: "its budget is spent",
};
const keyless: Live = {
  ...asleep,
  stopCause: "no-key",
  wakeRefused: "there's no secret for its model",
};
const stopped: Live = {
  ...asleep,
  stopCause: "turn-refused",
  wakeRefused: "its last turn failed: Claude refused it",
};
const modelless: Live = { ...stopped, stopCause: "no-model" };
const lost: Live = {
  ...asleep,
  stopCause: "machine-lost",
  wakeRefused: "machine-lost: Ada's laptop went offline",
};
const longLost: Live = { ...lost, offlineAt: NOW - LOST_WAIT_MS };
/** Its person stopped githost-runner on its computer. */
const switchedOff: Live = {
  ...asleep,
  wakeRefused: "Ada's laptop was stopped by its person",
};
const inCodespace: Live = { ...asleep, place: "codespace", runner: "c1" };
const inWindow: Live = { ...asleep, runner: "machine:w1" };

const plain: Session.StartBody = {
  runner: null,
  goal: null,
  message: null,
  fresh: false,
  resume: false,
};
const fresh = { ...plain, fresh: true };
const elsewhere = { ...plain, runner: "r2" };
const onModel = { ...plain, model: "claude-opus-5-6" };
const goal = { text: "Fix the tides page" };

const never = {
  begunByMessage: () => false,
  takenOver: () => false,
};
const begunByMessage = { ...never, begunByMessage: () => true };
const takenOver = { ...never, takenOver: () => true };

/** What `decide` answers, in a word: what it does, or why it's refused. */
const says = (
  live: Live | undefined,
  body: Session.StartBody = plain,
): string => {
  const d = decide(live, body, NOW);
  const word = (one: Exclude<typeof d, { does: "asks-computer" }>): string =>
    one.does === "refuses" ? "refused: " + one.why : one.does;
  return d.does === "asks-computer"
    ? `offline: ${word(d.offline)}, online: ${word(d.online)}`
    : word(d);
};

void describe("what any start does with the agent's live session", () => {
  void it("starts where there's none, or only a window asleep on somebody's machine, which it takes over from", () => {
    assert.deepEqual(decide(undefined, plain, NOW), {
      does: "starts",
      over: undefined,
    });
    assert.deepEqual(decide(inWindow, plain, NOW), {
      does: "starts",
      over: inWindow,
    });
  });

  void it("is busy where it's at work, or asleep for nothing a start gets past", () => {
    for (const state of ["starting", "running", "stopping"] as const)
      assert.equal(says({ ...working, state }), "refused: busy");
    assert.equal(says({ ...working, runner: "machine:w1" }), "refused: busy");
    assert.equal(says(asleep), "refused: busy");
    // It waits for its owner's Claude limit, which a start doesn't lift.
    assert.equal(
      says({ ...stopped, waitsUntil: NOW + 60_000 }),
      "refused: busy",
    );
  });

  void it("wakes one asleep for want of budget or a key, and one something stopped, where it is", () => {
    for (const live of [unfunded, keyless, stopped]) {
      assert.equal(says(live), "goes-on");
      assert.equal(says(live, { ...plain, goal, message: "Hi" }), "goes-on");
      assert.equal(says(live, { ...plain, runner: "r1" }), "goes-on");
      assert.equal(says(live, elsewhere), "refused: stays-where-it-is");
    }
    // The place's name is as good as its runner's.
    const onGithost: Live = { ...stopped, place: "githost", runner: "k1" };
    assert.equal(says(onGithost, { ...plain, runner: "githost" }), "goes-on");
  });

  void it("restarts one it would wake where the start asks for what a wake can't change, with its conversation", () => {
    const role = { program: "ada/tides", role: "worker" };
    for (const live of [stopped, unfunded, keyless])
      for (const asks of [
        { model: "claude-opus-5-6" },
        { effort: "high" },
        { repos: ["ada/tides"] },
        { remoteControl: false },
        { role },
      ]) {
        const renews = { does: "renews", live, resumes: true, stays: true };
        assert.deepEqual(decide(live, { ...plain, ...asks }, NOW), renews);
        // It moves nowhere for that.
        assert.equal(
          says(live, { ...elsewhere, ...asks }),
          "refused: stays-where-it-is",
        );
        const young = { ...live, nativeId: null };
        assert.deepEqual(decide(young, { ...plain, ...asks }, NOW), {
          ...renews,
          live: young,
          resumes: false,
        });
      }
    // Choosing nothing, or naming what it has, changes nothing.
    for (const live of [stopped, unfunded, keyless])
      for (const asks of [
        { model: null, effort: null, role: null },
        { model: "claude-haiku-5-5", effort: "low" },
      ])
        assert.equal(says(live, { ...plain, ...asks }), "goes-on");
  });

  void it("asks whether its computer is offline still, and waits for it before it starts elsewhere", () => {
    assert.equal(says(lost), "offline: waits, online: refused: busy");
    assert.equal(says(longLost), "offline: moves, online: refused: busy");
    // From when the computer left, and not from when githost gave the session up.
    assert.equal(
      says({ ...lost, since: NOW - LOST_WAIT_MS }),
      "offline: moves, online: refused: busy",
    );
    assert.equal(
      says({ ...lost, since: NOW - LOST_WAIT_MS, offlineAt: NOW - 1 }),
      "offline: waits, online: refused: busy",
    );
  });

  void it("doesn't wait where the start names a place or says not to, and can't hold something new to do", () => {
    for (const body of [elsewhere, { ...plain, wait: false }])
      assert.equal(says(lost, body), "offline: moves, online: refused: busy");
    for (const body of [
      { ...plain, goal },
      { ...plain, message: "Hi" },
    ]) {
      assert.equal(
        says(lost, body),
        "offline: refuses-to-wait, online: refused: busy",
      );
      assert.equal(
        says(longLost, body),
        "offline: moves, online: refused: busy",
      );
    }
  });

  void it("leaves one its person switched the computer off under, however long ago, unless the start says otherwise", () => {
    const longOff = { ...switchedOff, since: NOW - 10 * LOST_WAIT_MS };
    assert.equal(says(longOff), "refused: busy");
    for (const body of [elsewhere, { ...plain, wait: false }])
      assert.equal(
        says(longOff, body),
        "offline: moves, online: refused: busy",
      );
  });

  void it("leaves a codespace only for a place the start names", () => {
    assert.equal(says(inCodespace), "refused: busy");
    assert.equal(says(inCodespace, elsewhere), "leaves-codespace");
    // Awake there, it's at work.
    assert.equal(
      says({ ...inCodespace, state: "running" }, elsewhere),
      "refused: busy",
    );
    // Something stopped it there: it goes on there, or leaves.
    const failed: Live = { ...stopped, place: "codespace", runner: "c1" };
    assert.equal(says(failed), "goes-on");
    assert.equal(says(failed, { ...plain, runner: "codespaces" }), "goes-on");
    assert.equal(says(failed, elsewhere), "leaves-codespace");
    // Out of budget there, it doesn't: that row comes first.
    assert.equal(
      says({ ...unfunded, place: "codespace", runner: "c1" }, elsewhere),
      "refused: stays-where-it-is",
    );
  });

  void it("renews any live one with `fresh`, whatever else fits, except on somebody's own machine", () => {
    for (const live of [
      { ...working, state: "starting" as const },
      working,
      unfunded,
      stopped,
      lost,
      inCodespace,
    ]) {
      assert.deepEqual(
        decide(live, { ...fresh, ...elsewhere, fresh: true }, NOW),
        {
          does: "renews",
          live,
          resumes: false,
          stays: false,
        },
      );
      assert.deepEqual(decide(live, { ...fresh, resume: true }, NOW), {
        does: "renews",
        live,
        resumes: true,
        stays: false,
      });
    }
    // One that never began a conversation has none to go on with.
    const young = { ...working, nativeId: null };
    assert.deepEqual(decide(young, { ...fresh, resume: true }, NOW), {
      does: "renews",
      live: young,
      resumes: false,
      stays: false,
    });
    assert.equal(says(undefined, fresh), "refused: no-session");
    assert.equal(says(inWindow, fresh), "refused: on-machine");
    assert.equal(
      says({ ...inWindow, state: "running" }, fresh),
      "refused: on-machine",
    );
  });
});

void describe("what a start somebody made themselves does first", () => {
  void it("is what any start does, for most", () => {
    for (const live of [undefined, working, unfunded, stopped, lost, modelless])
      assert.equal(byHand(live, plain, never), undefined);
    assert.equal(byHand(stopped, onModel, never), undefined);
  });

  void it("takes the place of one a message began until that has come up, and `fresh` renews it as any other", () => {
    const starting: Live = { ...working, state: "starting" };
    assert.deepEqual(byHand(starting, plain, begunByMessage), {
      does: "replaces",
      live: starting,
    });
    assert.deepEqual(byHand(working, plain, begunByMessage), {
      does: "refuses",
      why: "begun-by-message",
    });
    assert.equal(byHand(starting, fresh, begunByMessage), undefined);
  });

  void it("begins afresh for whoever took the agent over while it slept, whatever stopped it", () => {
    for (const live of [asleep, unfunded, stopped, modelless, inCodespace])
      for (const body of [plain, elsewhere, onModel])
        assert.deepEqual(byHand(live, body, takenOver), {
          does: "begins-afresh",
          live,
          asleep: true,
        });
    assert.equal(byHand(working, plain, takenOver), undefined);
    // Its computer gone, it waits or moves as any does; a window on somebody's machine is taken over from.
    for (const live of [lost, longLost, switchedOff, inWindow])
      assert.equal(byHand(live, plain, takenOver), undefined);
  });

  void it("begins afresh on another model where its own isn't there, asleep or at work", () => {
    const failedTurn = { cause: "no-model" as const, why: "", at: NOW };
    const up: Live = { ...working, failedTurn };
    assert.deepEqual(byHand(modelless, onModel, never), {
      does: "begins-afresh",
      live: modelless,
      asleep: true,
    });
    assert.deepEqual(byHand(up, onModel, never), {
      does: "begins-afresh",
      live: up,
      asleep: false,
    });
    // Naming none, it goes on asking for the one it has.
    assert.equal(byHand(up, { ...plain, model: null }, never), undefined);
    assert.equal(
      byHand({ ...up, runner: "machine:w1" }, onModel, never),
      undefined,
    );
  });

  // These two come of the order the rows stand in, and aren't known to be meant.
  void it("begins afresh on another model even where its computer is gone, and drops the conversation of a restart", () => {
    const failedTurn = { cause: "no-model" as const, why: "", at: NOW };
    const gone: Live = { ...longLost, failedTurn };
    assert.deepEqual(byHand(gone, onModel, never), {
      does: "begins-afresh",
      live: gone,
      asleep: true,
    });
    assert.deepEqual(
      byHand(modelless, { ...onModel, fresh: true, resume: true }, never),
      { does: "begins-afresh", live: modelless, asleep: true },
    );
  });

  void it("reads who took it over, and what began it, only where that decides", () => {
    const unasked = {
      begunByMessage: () => assert.fail("asked what began it"),
      takenOver: () => assert.fail("asked who took it over"),
    };
    assert.equal(byHand(undefined, plain, unasked), undefined);
    assert.equal(byHand(working, fresh, unasked), undefined);
    assert.equal(
      byHand(lost, plain, { ...unasked, begunByMessage: () => false }),
      undefined,
    );
  });
});

void describe("a start looks again once its runner is picked", () => {
  const nothing = {
    renewed: undefined,
    movesFrom: undefined,
    first: undefined,
    asleep: false,
  };
  const busy = { does: "refuses", why: "busy" };
  const ahead = { does: "goes-ahead", over: undefined, leaves: undefined };

  void it("goes ahead where nothing is live still, and is busy where something began meanwhile", () => {
    assert.deepEqual(lookAgain<Live>(nothing, undefined), ahead);
    assert.deepEqual(lookAgain(nothing, working), busy);
    assert.deepEqual(lookAgain(nothing, asleep), busy);
    assert.deepEqual(lookAgain(nothing, inWindow), {
      ...ahead,
      over: inWindow,
    });
  });

  void it("renews the one it found, whatever that does now, and only asleep where that's what it was asked for", () => {
    const renewed = asleep;
    assert.deepEqual(lookAgain({ ...nothing, renewed }, asleep), ahead);
    assert.deepEqual(lookAgain({ ...nothing, renewed }, working), ahead);
    assert.deepEqual(
      lookAgain({ ...nothing, renewed, asleep: true }, working),
      busy,
    );
    assert.deepEqual(
      lookAgain({ ...nothing, renewed }, { ...asleep, id: "s2" }),
      busy,
    );
    assert.deepEqual(lookAgain({ ...nothing, renewed }, undefined), busy);
  });

  void it("moves off the one it found only while that's asleep in the same place, or gone", () => {
    const movesFrom = longLost;
    assert.deepEqual(lookAgain({ ...nothing, movesFrom }, longLost), {
      ...ahead,
      leaves: longLost,
    });
    assert.deepEqual(lookAgain({ ...nothing, movesFrom }, undefined), ahead);
    for (const now of [
      working,
      { ...asleep, id: "s2" },
      { ...asleep, runner: "r2" },
    ])
      assert.deepEqual(lookAgain({ ...nothing, movesFrom }, now), busy);
  });

  void it("takes the place of the one a message began only until that has come up", () => {
    const renewed: Live = { ...working, state: "starting" };
    const was = { ...nothing, renewed, first: renewed.id };
    assert.deepEqual(lookAgain(was, renewed), ahead);
    assert.deepEqual(lookAgain(was, working), {
      does: "refuses",
      why: "begun-by-message",
    });
    assert.deepEqual(lookAgain(was, { ...renewed, id: "s2" }), busy);
    assert.deepEqual(lookAgain(was, undefined), busy);
  });
});
