// Who's told that githost-runner's list can't be used, and how often (githost/githost#1182).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NOTHING_TOLD,
  STANDS_MS,
  TOLD_MOST,
  storedTold,
  toldAfter,
  toldUpTo,
  type ListTold,
} from "../src/release/runner-list-told.ts";
import { refuse, type Refused } from "../src/release/runner-list.ts";

const HOUR = 3_600_000;
const AT = 1_800_000_000_000;
const forged = refuse("its signature is wrong", true);
const away = refuse("GitHub didn't give it");

/** What's said over hourly reads, each titled line once with the hour it was decided in. */
function said(...reads: readonly (Refused | undefined)[]): string[] {
  let told: ListTold = NOTHING_TOLD;
  return reads.flatMap((fault, hour) => {
    told = toldAfter(fault, told, AT + hour * HOUR);
    const { telling } = told;
    told = storedTold(JSON.parse(JSON.stringify(toldUpTo(told, undefined))));
    return telling === undefined ? [] : [`${String(hour)} ${telling.title}`];
  });
}

void describe("telling administrators of githost-runner's list", () => {
  void it("says a wrong signature at the first read, once, and once when it's right again", () => {
    const lines = said(undefined, forged, forged, forged, undefined, undefined);
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /^1 .*can't use.*its signature is wrong\./);
    assert.match(lines[1] ?? "", /^4 .*can use.*again/);
  });

  void it("says what may pass by itself only once it has lasted", () => {
    assert.equal(STANDS_MS, 2 * HOUR);
    assert.deepEqual(said(away, away, undefined, away, away, undefined), []);
    const lines = said(away, away, away, away, undefined);
    assert.deepEqual(
      lines.map((l) => l[0]),
      ["2", "4"],
    );
  });

  void it("says each new fault while it's out, and none twice", () => {
    const lines = said(forged, away, forged, away, away, forged, undefined);
    assert.deepEqual(
      lines.map((l) => l[0]),
      ["0", "3", "6"],
    );
    // Told of again when it comes back after the list was right.
    assert.equal(said(forged, undefined, forged).length, 3);
  });

  void it("stops at a number of them, so nobody is told every hour", () => {
    const many = Array.from({ length: TOLD_MOST + 10 }, (_, i) =>
      refuse(`its number, ${String(i)}, is lower`, true),
    );
    assert.equal(said(...many).length, TOLD_MOST);
  });

  void it("goes on from the last administrator told, and ends with the last page", () => {
    const told = toldAfter(forged, NOTHING_TOLD, AT);
    assert.equal(told.telling?.after, "");
    const next = toldUpTo(told, "kit");
    assert.deepEqual(next.telling, { ...told.telling, after: "kit" });
    assert.deepEqual(next.faults, told.faults);
    assert.equal(toldUpTo(next, undefined).telling, undefined);
  });

  void it("starts from nothing where what's stored can't be read", () => {
    for (const value of [undefined, null, 1, [], { telling: { at: 1 } }])
      assert.deepEqual(storedTold(value), NOTHING_TOLD);
  });
});
