import assert from "node:assert/strict";
import { test } from "node:test";
import { BEHIND, Pace, type Sight } from "../src/lib/workspace/pace.ts";

/** Plays things that happen at given times, and says what showed when. */
function play(
  happened: readonly (readonly [number, Sight])[],
  until = 60_000,
): { at: number; sight: Sight }[] {
  const pace = new Pace();
  const shown: { at: number; sight: Sight }[] = [];
  let i = 0;
  for (let now = 0; now <= until; now += 10) {
    for (let h = happened[i]; h !== undefined && h[0] <= now; h = happened[++i])
      pace.add(h[1], now);
    for (let n = pace.next(now); "show" in n; n = pace.next(now))
      shown.push({ at: now, sight: n.show });
  }
  return shown;
}
const look = (path: string): Sight => ({ kind: "look", path });
const change = (path: string): Sight => ({ kind: "change", path });
const run = (step: string): Sight => ({ kind: "run", step });
const ran = (step: string, failed = false): Sight => ({
  kind: "ran",
  step,
  failed,
});

void test("a real burst: the failure, the file, its change and the next command are each seen", () => {
  // The times of a recorded turn: a read, an edit, its lines and a command within 1.6 s of a failed test.
  const shown = play([
    [600, run("a")],
    [3770, ran("a", true)],
    [4130, look("area.js")],
    [4940, look("area.js")],
    [4990, change("area.js")],
    [5690, run("b")],
    [6870, change("area.test.js")],
    [10_860, ran("b")],
  ]);
  assert.deepEqual(
    shown.map((s) => s.sight),
    [
      run("a"),
      ran("a", true),
      look("area.js"),
      look("area.js"),
      change("area.js"),
      run("b"),
      change("area.test.js"),
      ran("b"),
    ],
  );
  const at = (s: Sight): number =>
    shown.find((x) => JSON.stringify(x.sight) === JSON.stringify(s))?.at ?? -1;
  // The failure stays long enough to be read, and the change shows as it lands: its face is there already.
  assert.equal(at(look("area.js")) - at(ran("a", true)), 900);
  assert.ok(at(change("area.js")) - 4990 <= 50);
});

void test("many files read in a moment: it goes to the last, and isn't late", () => {
  const shown = play(
    Array.from({ length: 20 }, (_, i) => [i * 20, look(`f${i}`)] as const),
  );
  assert.ok(shown.length < 10, `${shown.length} of 20 shown`);
  assert.deepEqual(shown.at(-1)?.sight, look("f19"));
  assert.ok((shown.at(-1)?.at ?? 0) - 380 <= BEHIND);
});

void test("glances are left out before a change is", () => {
  const shown = play([
    [0, change("a")],
    [10, look("b")],
    [20, look("c")],
    [30, look("d")],
    [40, change("e")],
    [50, look("f")],
    [60, run("t")],
  ]).map((s) => s.sight);
  assert.ok(shown.some((s) => s.kind === "change" && s.path === "e"));
  assert.deepEqual(shown.at(-1), run("t"));
});

void test("whatever comes, the newest shows within the limit, and an end never without its beginning", () => {
  // Made up, the same each time.
  let seed = 7;
  const r = (n: number): number => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % n;
  };
  for (let round = 0; round < 200; round++) {
    const happened: (readonly [number, Sight])[] = [];
    let at = 0;
    for (let i = 0; i < 40; i++) {
      at += r(4) === 0 ? r(3000) : r(200);
      const k = r(4);
      if (k === 0) happened.push([at, look(`f${r(8)}`)]);
      else if (k === 1) happened.push([at, change(`f${r(8)}`)]);
      else {
        happened.push([at, run(`s${i}`)]);
        at += r(1500);
        happened.push([at, ran(`s${i}`)]);
      }
    }
    const shown = play(happened, at + 5000);
    const last = happened.at(-1);
    assert.deepEqual(shown.at(-1)?.sight, last?.[1]);
    assert.ok((shown.at(-1)?.at ?? 0) - (last?.[0] ?? 0) <= BEHIND + 10);
    for (const [i, s] of shown.entries())
      if (s.sight.kind === "ran") {
        const { step } = s.sight;
        assert.ok(
          shown
            .slice(0, i)
            .some((b) => b.sight.kind === "run" && b.sight.step === step),
          "an end without its beginning",
        );
      }
  }
});
