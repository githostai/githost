import assert from "node:assert/strict";
import { test } from "node:test";
import { opened } from "../src/lib/workspace/shared-file.ts";
import {
  clear,
  drop,
  dropTerminal,
  keep,
  keepOpen,
  keepTerminal,
  kept,
  keptOpen,
  keptTerminal,
  sweep,
  unsavedIn,
} from "../src/lib/workspace/unsaved.ts";

/** A tab's storage, with room for so many characters. */
function tab(room = Infinity): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      if (v.length > room) throw new Error("full");
      m.set(k, v);
    },
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const file = opened("a\n", "1");

void test("what one person left is theirs alone, and goes when another opens a page", () => {
  const s = tab();
  assert.ok(keep(s, "ada/tide", "a.ts", { login: "ada", file, text: "b\n" }));
  keepOpen(s, "ada/tide", "ada", {
    paths: ["a.ts", "b.ts"],
    on: "b.ts",
    mine: ["a.ts"],
  });
  assert.equal(kept(s, "ada/tide", "a.ts", "ada")?.text, "b\n");
  assert.deepEqual(unsavedIn(s, "ada/tide", "ada"), ["a.ts"]);
  assert.deepEqual(keptOpen(s, "ada/tide", "ada"), {
    paths: ["a.ts", "b.ts"],
    on: "b.ts",
    mine: ["a.ts"],
  });
  assert.equal(kept(s, "ada/tide", "a.ts", "bo"), undefined);
  assert.equal(keptOpen(s, "ada/tide", "bo"), undefined);
  // Another machine whose name begins the same has none of it.
  assert.deepEqual(unsavedIn(s, "ada/tid", "ada"), []);
  sweep(s, "ada");
  assert.equal(s.length, 2);
  s.setItem("other", "x");
  sweep(s, "bo");
  assert.equal(s.length, 1);
});

void test("the terminal in front is its person's, on that machine, until it ends or they sign out", () => {
  const s = tab();
  keepTerminal(s, "ada/tide", "ada", { id: "t2", full: true });
  assert.deepEqual(keptTerminal(s, "ada/tide", "ada"), {
    id: "t2",
    full: true,
  });
  assert.equal(keptTerminal(s, "ada/tide", "bo"), undefined);
  assert.equal(keptTerminal(s, "ada/tid", "ada"), undefined);
  // It's no file of theirs.
  assert.deepEqual(unsavedIn(s, "ada/tide", "ada"), []);
  sweep(s, "bo");
  assert.equal(s.length, 0);
  keepTerminal(s, "ada/tide", "ada", { id: "t2", full: false });
  dropTerminal(s, "ada/tide");
  assert.equal(keptTerminal(s, "ada/tide", "ada"), undefined);
});

void test("with no room for it, an older copy doesn't stay to come back in its place", () => {
  const s = tab(200);
  assert.ok(keep(s, "o/n", "a", { login: "ada", file, text: "old" }));
  assert.equal(
    keep(s, "o/n", "a", { login: "ada", file, text: "new".repeat(200) }),
    false,
  );
  assert.equal(kept(s, "o/n", "a", "ada"), undefined);
});

void test("saved, it goes; signed out, nothing is kept again by a page still open", () => {
  const s = tab();
  keep(s, "o/n", "a", { login: "ada", file, text: "b" });
  drop(s, "o/n", "a");
  assert.equal(s.length, 0);
  keep(s, "o/n", "a", { login: "ada", file, text: "b" });
  clear(s);
  keep(s, "o/n", "a", { login: "ada", file, text: "b" });
  keepOpen(s, "o/n", "ada", { paths: ["a"], on: "a", mine: [] });
  keepTerminal(s, "o/n", "ada", { id: "t1", full: false });
  assert.equal(s.length, 0);
});
