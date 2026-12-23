// What a person does on an app's picture (lib/workspace/app-view.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  keyFor,
  MachineClock,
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
    const clock = new MachineClock();
    assert.equal(clock.at(100), undefined);
    clock.heard(1_000_000, 5);
    assert.equal(clock.at(25), 1_000_020);
    // Told late, by a second: the better one stands.
    clock.heard(1_000_100, 1105);
    assert.equal(clock.at(1105), 1_001_100);
    clock.heard(1_002_000, 1205);
    assert.equal(clock.at(1205), 1_002_000);
    clock.forget();
    assert.equal(clock.at(30), undefined);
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
