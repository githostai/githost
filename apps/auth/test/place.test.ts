// Where an agent runs, from its own choice and those of the agents above it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Place from "../src/place/place.ts";

const of = (
  place: Place.Place,
  runner: string | null = null,
): Place.Choice => ({ place, runner });

/** r1 and r2 are computers; harbor-3 is a codespace of theirs. */
const holds = (choices: readonly Place.Choice[]) =>
  Place.holds(choices, (id) => id === "harbor-3");

void describe("what holds for an agent", () => {
  void it("is nothing while nobody chose, and its own choice with none above it", () => {
    assert.equal(holds([]), null);
    assert.deepEqual(holds([of("githost")]), of("githost"));
  });

  void it("is never more than what holds above it", () => {
    const cases: readonly [Place.Choice[], Place.Choice][] = [
      // Its own narrows what's above.
      [[of("computer"), of("computer-or-githost")], of("computer")],
      [[of("githost"), of("computer-or-githost")], of("githost")],
      [[of("computer", "r1"), of("computer")], of("computer", "r1")],
      // It can't widen it, nor go somewhere else.
      [[of("computer-or-githost"), of("computer")], of("computer")],
      [[of("githost"), of("computer")], of("computer")],
      [[of("computer"), of("githost")], of("githost")],
      [[of("computer", "r2"), of("computer", "r1")], of("computer", "r1")],
      // In their codespaces: any of them or one, never a computer or githost, whichever side says so.
      [[of("computer"), of("codespaces")], of("codespaces")],
      [[of("codespaces"), of("computer")], of("codespaces")],
      [[of("computer-or-githost"), of("codespaces")], of("codespaces")],
      [[of("codespaces"), of("computer-or-githost")], of("codespaces")],
      [[of("githost"), of("codespaces")], of("codespaces")],
      [[of("codespaces"), of("githost")], of("githost")],
      [[of("computer", "r1"), of("codespaces")], of("codespaces")],
      [[of("codespaces"), of("computer", "r1")], of("computer", "r1")],
      [
        [of("computer", "harbor-3"), of("codespaces")],
        of("computer", "harbor-3"),
      ],
      [
        [of("codespaces"), of("computer", "harbor-3")],
        of("computer", "harbor-3"),
      ],
      // Two above: the topmost counts for both.
      [
        [of("githost"), of("computer-or-githost"), of("computer")],
        of("computer"),
      ],
    ];
    for (const [choices, held] of cases)
      assert.deepEqual(holds(choices), held, JSON.stringify(choices));
  });
});

void describe("where the next start goes", () => {
  const next = (
    holds: Place.Choice | null,
    ran: Place.Ran | null,
    computers: boolean,
    besideGithost = false,
  ) => Place.nextOf({ holds, ran, besideGithost, computers });

  void it("is where it last ran, else its owner's computers, else githost", () => {
    assert.deepEqual(next(null, "githost", true), of("githost"));
    assert.deepEqual(next(null, "computer", true), of("computer"));
    assert.deepEqual(next(null, null, true), of("computer"));
    assert.deepEqual(next(null, null, false), of("githost"));
    assert.deepEqual(next(null, "githost", false), of("githost"));
    // Its computer removed, with none left: back where it could have started (githost#237).
    assert.deepEqual(next(null, "computer", false), of("githost"));
  });

  void it("is beside a starter at work on githost, for one that never ran and nobody chose for", () => {
    assert.deepEqual(next(null, null, true, true), of("githost"));
    assert.deepEqual(next(null, "computer", true, true), of("computer"));
    assert.deepEqual(next(of("computer"), null, true, true), of("computer"));
  });

  void it("is what a person chose, whatever it ran on", () => {
    const choices = [
      of("githost"),
      of("computer-or-githost"),
      of("computer", "r1"),
      of("codespaces"),
    ];
    for (const choice of choices)
      for (const ran of ["githost", "computer", null] as const)
        assert.deepEqual(next(choice, ran, true), choice);
    for (const ran of ["githost", "computer", null] as const)
      assert.equal(next(of("computer"), ran, false), Place.NO_COMPUTER);
  });

  // It spends its owner's money: every other way there is a fault.
  void it("is githost unasked, with no starter there, only where it ran there, or there's no computer and nobody chose one", () => {
    for (const ran of ["githost", "computer", null] as const)
      for (const computers of [true, false])
        for (const holds of [
          null,
          of("computer"),
          of("computer", "r1"),
          of("codespaces"),
        ]) {
          const to = next(holds, ran, computers);
          const there = to !== Place.NO_COMPUTER && Place.onGithost(to.place);
          const allowed = holds === null && (ran === "githost" || !computers);
          assert.equal(
            there,
            allowed,
            JSON.stringify({ ran, computers, holds }),
          );
        }
  });
});
