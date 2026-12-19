// Where an agent runs, from its own choice and those of the agents above it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Place from "../src/place/place.ts";

const of = (
  place: Place.Place,
  runner: string | null = null,
): Place.Choice => ({ place, runner });

void describe("what holds for an agent", () => {
  void it("is nothing while nobody chose, and its own choice with none above it", () => {
    assert.equal(Place.holds([]), null);
    assert.deepEqual(Place.holds([of("githost")]), of("githost"));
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
      // Two above: the topmost counts for both.
      [
        [of("githost"), of("computer-or-githost"), of("computer")],
        of("computer"),
      ],
    ];
    for (const [choices, held] of cases)
      assert.deepEqual(Place.holds(choices), held, JSON.stringify(choices));
  });
});
