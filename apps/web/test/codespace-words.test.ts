// What a codespace of a person's own is said to be doing, from what its machine, its person and Claude Code say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BY_KIND } from "../src/components/states.ts";
import {
  changesItself,
  codespaceStanding,
  offeredAt,
  whileLimited,
  whyAsSentence,
} from "../src/lib/codespace-words.ts";

void test("one that agents may start on says so, asleep too, and asks for a sign-in only then", () => {
  const cases = [
    ["Available", false, false, 0, "awake"],
    ["Available", false, true, 0, "awake"],
    ["Available", true, false, 0, "sign_in"],
    ["Available", true, true, 0, "standing_by"],
    ["Available", true, null, 0, "standing_by"],
    // Those there may be at work or asleep: awake is true of both.
    ["Available", true, true, 2, "awake"],
    ["Shutdown", false, false, 0, "asleep"],
    ["Shutdown", true, false, 0, "sign_in"],
    ["Shutdown", true, true, 0, "standing_by"],
  ] as const;
  for (const [state, standingBy, signedIn, agents, standing] of cases) {
    assert.equal(
      codespaceStanding({
        state,
        standingBy,
        signedIn,
        agents,
        working: null,
        held: null,
        accessEndedAt: null,
        locked: null,
      }),
      standing,
    );
    assert.notEqual(BY_KIND.codespace[standing]?.word, undefined);
  }
});

void test("at a limit for the month nothing asks for what a codespace can't do (githost#163)", () => {
  const at = (
    limit: "minutes" | "cost",
    state: "Available" | "Shutdown",
    standing: "sign_in" | "standing_by" | "working",
  ) => whileLimited([{ state, standing }], limit)[0]?.standing;
  for (const limit of ["minutes", "cost"] as const) {
    assert.equal(at(limit, "Shutdown", "sign_in"), "asleep");
    assert.equal(at(limit, "Shutdown", "standing_by"), "asleep");
    assert.equal(at(limit, "Available", "working"), "working");
    // Letting agents into one asleep starts nothing, and holds for when it can.
    assert.deepEqual(offeredAt(limit, "Shutdown"), {
      start: false,
      agents: true,
      letGo: false,
    });
  }
  // At the plan's minutes one that's up stays up while it's used; at a limit on cost it's about to sleep.
  assert.equal(at("minutes", "Available", "sign_in"), "sign_in");
  assert.equal(at("cost", "Available", "sign_in"), "awake");
  for (const [limit, may] of [
    ["minutes", true],
    ["cost", false],
  ] as const)
    assert.deepEqual(offeredAt(limit, "Available"), {
      start: false,
      agents: may,
      letGo: may,
    });
  assert.deepEqual(offeredAt(undefined, "Shutdown"), {
    start: true,
    agents: true,
    letGo: true,
  });
});

void test("one between the two, or that failed, says only that", () => {
  const cases = [
    ["Queued", "queued"],
    ["Starting", "starting"],
    ["ShuttingDown", "stopping"],
    ["Failed", "failed"],
  ] as const;
  for (const [state, standing] of cases) {
    assert.equal(
      codespaceStanding({
        state,
        standingBy: true,
        signedIn: true,
        agents: 1,
        working: null,
        held: null,
        accessEndedAt: null,
        locked: null,
      }),
      standing,
    );
    assert.notEqual(BY_KIND.codespace[standing]?.word, undefined);
  }
});

void test("one whose person's access to its repository ended says that, whatever its machine is doing", () => {
  for (const state of ["Available", "Shutdown", "Failed"] as const)
    assert.equal(
      codespaceStanding({
        state,
        standingBy: true,
        signedIn: true,
        agents: 2,
        working: null,
        held: null,
        accessEndedAt: 1,
        locked: null,
      }),
      "access_ended",
    );
  assert.equal(BY_KIND.codespace["access_ended"]?.word, "Access ended");
});

void test("one that's locked says it's stopped, whatever its machine is doing", () => {
  for (const state of ["Available", "ShuttingDown", "Shutdown"] as const)
    assert.equal(
      codespaceStanding({
        state,
        standingBy: true,
        signedIn: true,
        agents: 0,
        working: null,
        held: { count: 1 },
        accessEndedAt: null,
        locked: { at: 1, token: "deploys" },
      }),
      "locked",
    );
  assert.equal(BY_KIND.codespace["locked"]?.word, "Stopped");
});

void test("why a codespace couldn't start reads as a sentence, whoever said it", () => {
  assert.equal(
    whyAsSentence("this githost runs no containers"),
    "This githost runs no containers.",
  );
  assert.equal(
    whyAsSentence("No machine was free. Start it again to try once more."),
    "No machine was free. Start it again to try once more.",
  );
  assert.equal(whyAsSentence("  out of disk!  "), "Out of disk!");
});

void test("one its person stopped with agents held there reads asleep, though agents may work in it", () => {
  const stopped = {
    state: "Shutdown",
    signedIn: true,
    standingBy: true,
    agents: 0,
    working: null,
    accessEndedAt: null,
    locked: null,
  } as const;
  assert.equal(codespaceStanding({ ...stopped, held: null }), "standing_by");
  assert.equal(codespaceStanding({ ...stopped, held: { count: 1 } }), "asleep");
});

void test("one up with agents there says whether any is awake, once its runner has said", () => {
  const up = {
    state: "Available",
    signedIn: true,
    standingBy: true,
    agents: 2,
    held: { count: 1 },
    accessEndedAt: null,
    locked: null,
  } as const;
  assert.equal(codespaceStanding({ ...up, working: 1 }), "working");
  assert.equal(codespaceStanding({ ...up, working: 0 }), "standing_by");
  assert.equal(codespaceStanding({ ...up, working: null }), "awake");
  assert.equal(BY_KIND.codespace["working"]?.word, "Agents awake");
});

void test("the list follows one that's up, and one asleep whose agents a message could wake", () => {
  const asleep = {
    state: "Shutdown",
    agents: 0,
    accessEnded: null,
    locked: null,
  } as const;
  assert.equal(changesItself({ ...asleep, state: "Available" }), true);
  assert.equal(changesItself({ ...asleep, agents: 1 }), true);
  assert.equal(changesItself(asleep), false);
  assert.equal(changesItself({ ...asleep, agents: 1, locked: {} }), false);
  assert.equal(changesItself({ ...asleep, agents: 1, accessEnded: 5 }), false);
});
