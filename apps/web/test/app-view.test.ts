// What a person does on an app's picture (lib/workspace/app-view.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Doing,
  Pace,
  keyFor,
  type Pressed,
  sizeFor,
} from "../src/lib/workspace/app-view.ts";

const press = (key: string, held: Partial<Pressed> = {}): Pressed => ({
  key,
  code: "",
  keyCode: 0,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  isComposing: false,
  ...held,
});

void describe("an app's picture", () => {
  void it("sends the app its keys, and leaves the browser its own", () => {
    const sent = (e: Pressed, mac = false): unknown => {
      const k = keyFor(e, mac);
      return typeof k === "object" ? [k.key, k.text, k.mods] : k;
    };
    assert.deepEqual(sent(press("a")), ["a", "a", 0]);
    assert.deepEqual(sent(press("A", { shiftKey: true })), ["A", "A", 8]);
    assert.deepEqual(sent(press("Enter")), ["Enter", "\r", 0]);
    assert.deepEqual(sent(press("Tab")), ["Tab", "", 0]);
    assert.deepEqual(sent(press("Escape")), ["Escape", "", 0]);
    // Select all: Control on Linux and Windows, ⌘ on a Mac, and Control where the app runs.
    assert.deepEqual(sent(press("a", { ctrlKey: true })), ["a", "", 2]);
    assert.deepEqual(sent(press("a", { metaKey: true }), true), ["a", "", 2]);
    // A Mac's Option writes a letter.
    assert.deepEqual(sent(press("ß", { altKey: true }), true), ["ß", "ß", 0]);
    for (const key of ["r", "t", "w", "l", "v", "1"])
      assert.equal(sent(press(key, { metaKey: true }), true), undefined, key);
    assert.equal(sent(press("F5")), undefined);
    assert.equal(sent(press("c", { ctrlKey: true })), "copy");
    assert.equal(sent(press("x", { metaKey: true }), true), "cut");
    assert.equal(sent(press("F6")), "leave");
    assert.equal(sent(press("k", { isComposing: true })), undefined);
    assert.equal(sent(press("Unidentified")), undefined);
  });

  void it("says when by the machine's clock, whatever this one's says", () => {
    const doing = new Doing();
    const when = (here: number): unknown => doing.does({ go: "/" }, here);
    assert.deepEqual(when(100), []);
    doing.heard(1_000_000, 5);
    assert.deepEqual(when(25), [{ go: "/", at: 1_000_020 }]);
    // Told late, by a second: the better one stands.
    doing.heard(1_000_100, 1105);
    assert.deepEqual(when(1105), [{ go: "/", at: 1_001_100 }]);
    doing.heard(1_002_000, 1205);
    assert.deepEqual(when(1205), [{ go: "/", at: 1_002_000 }]);
    doing.dropped();
    assert.deepEqual(when(1300), []);
  });

  void it("doesn't take a scroll that's still coasting for having read a refusal", () => {
    const doing = new Doing();
    doing.heard(0, 0);
    assert.equal(doing.scrolls({ wheel: 1 }, 1000).length, 1);
    doing.late(1);
    for (let here = 1016; here < 2000; here += 16)
      assert.deepEqual(doing.scrolls({ wheel: 1 }, here), []);
    assert.deepEqual(doing.scrolls({ wheel: 1 }, 2300), [
      { heard: 1 },
      { wheel: 1, at: 2300 },
    ]);
    assert.equal(doing.scrolls({ wheel: 1 }, 2316).length, 1);
    // What's typed still waits for a press.
    assert.deepEqual(doing.types({ text: "a" }, 2400), []);
  });

  void it("after a refusal or a drop sends nothing typed until the person has looked", () => {
    // Somebody types without a pause while the line stalls and drops, and presses in the app now and then.
    for (let seed = 1; seed <= 2000; seed++) {
      let state = seed;
      const random = (below: number): number => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return (state >> 8) % below;
      };
      const doing = new Doing();
      doing.heard(0, 0);
      let line: object[] = [];
      let refusing: number | undefined;
      let refusals = 0;
      // Each stretch is what's typed from one press in the app to the next.
      let stretch = 0;
      let next = 0;
      const taken = new Map<number, number[]>();
      const says: number[] = [];
      for (let k = 0; k < 120; k++) {
        const what = random(10);
        if (what === 0) {
          stretch += 1;
          next = 0;
          doing.goesOn();
          line.push(...doing.does({ press: true }, k));
        } else line.push(...doing.types({ text: [stretch, next++] }, k));
        if (random(40) === 0) {
          line = [];
          says.length = 0;
          refusing = undefined;
          doing.dropped();
          doing.heard(0, 0);
        }
        // Some of what's on the line arrives, and one in some is judged late.
        for (const m of line.splice(0, random(4))) {
          if ("heard" in m) {
            if (m.heard === refusing) refusing = undefined;
            continue;
          }
          if (refusing === undefined && random(15) === 0) {
            refusing = ++refusals;
            says.push(refusing);
          }
          if (refusing !== undefined || !("text" in m)) continue;
          const [s, n] = m.text as [number, number];
          taken.set(s, [...(taken.get(s) ?? []), n]);
        }
        if (random(3) === 0)
          for (const late of says.splice(0)) doing.late(late);
      }
      for (const [s, ns] of taken)
        assert.deepEqual(
          ns,
          ns.map((_, i) => i),
          `seed ${String(seed)}, stretch ${String(s)}`,
        );
    }
  });

  void it("is smooth for what somebody does, and slow for what goes on by itself", () => {
    // Pictures as fast as they're asked for, 40 ms apart, two on their way at once.
    const run = (pace: Pace, from: number, ms: number): [number, number] => {
      let n = 0;
      const free = [from, from];
      for (;;) {
        const k = (free[0] ?? 0) <= (free[1] ?? 0) ? 0 : 1;
        const here = (free[k] ?? 0) + 40;
        if (here > from + ms) return [n, here];
        n += 1;
        free[k] = here + pace.drawn(here);
      }
    };
    const pace = new Pace();
    const [first, at] = run(pace, 0, 3000);
    assert.equal(first, 150);
    const [later, on] = run(pace, at, 60_000);
    assert.ok(later >= 110 && later <= 130, String(later));
    pace.acted(on);
    const [smooth, then] = run(pace, on, 2000);
    assert.equal(smooth, 100);
    const [, slow] = run(pace, then, 10_000);
    pace.smooth(slow);
    const [asked, after] = run(pace, slow, 60_000);
    assert.ok(asked >= 2990, String(asked));
    const [ended] = run(pace, after + 5000, 60_000);
    assert.ok(ended < 280, String(ended));
  });

  void it("never waits for a page that changes now and then", () => {
    const pace = new Pace();
    for (let here = 0; here < 3_600_000; here += 1000)
      assert.equal(pace.drawn(here), 0);
  });

  void it("asks for a page as wide as it's to be, as sharp as the screen and no sharper", () => {
    const space = { width: 600, height: 800 };
    assert.deepEqual(sizeFor(space, "fit", 2), [600, 800, 2]);
    assert.deepEqual(sizeFor(space, "fit", 3), [600, 800, 2]);
    assert.deepEqual(sizeFor(space, "phone", 2), [390, 800, 2]);
    // Drawn at under half its size, so a pixel each is already as sharp as it shows.
    assert.deepEqual(sizeFor(space, "desktop", 2), [1280, 1707, 1]);
    assert.deepEqual(
      sizeFor({ width: 390, height: 700 }, "phone", 3),
      [390, 700, 2],
    );
  });
});
