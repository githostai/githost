import assert from "node:assert/strict";
import { test } from "node:test";
import { arrived, itsOwn, wayOn } from "../src/lib/pass-over.ts";

void test("the step a form was sent from is passed over once it's done, and not before", () => {
  assert.deepEqual(arrived({ leaving: ["a"], passed: [] }, "z", "done"), {
    leaving: [],
    passed: ["a"],
  });
  assert.deepEqual(
    arrived({ leaving: ["b"], passed: ["a"] }, "z", "done").passed,
    ["a", "b"],
  );
  // Refused: the page it comes back to has the words in it, and the one before may be wanted.
  assert.deepEqual(arrived({ leaving: ["a"], passed: [] }, "z", "other"), {
    leaving: [],
    passed: [],
  });
  // Answered in its own place: it's the page they're on.
  assert.deepEqual(
    arrived({ leaving: ["a"], passed: [] }, "a", "done").passed,
    [],
  );
  assert.deepEqual(
    arrived({ leaving: [], passed: ["a"] }, "z", "done").passed,
    ["a"],
  );
});

void test("a form answered with itself, as a preview is, has every one of its steps passed over once it's done", () => {
  const preview = arrived({ leaving: ["a"], passed: [] }, "b", "again");
  assert.deepEqual(preview, { leaving: ["a"], passed: [] });
  assert.deepEqual(
    arrived({ ...preview, leaving: [...preview.leaving, "b"] }, "z", "done")
      .passed,
    ["a", "b"],
  );
  // Left for another page after the preview: neither is.
  assert.deepEqual(arrived(preview, "z", "other").passed, []);
});

void test("an address is told apart from the one before it only where they're the same", () => {
  const sent = "https://githost.test/agents/a/b/messages?done=Sent.#write";
  assert.equal(
    itsOwn(sent, "https://githost.test/agents/a/b/messages", 3),
    null,
  );
  assert.equal(itsOwn(sent, null, 3), null);
  assert.equal(
    itsOwn(sent, sent, 3),
    "https://githost.test/agents/a/b/messages?done=Sent.&step=3#write",
  );
  // The second has a number by then, so a third differs from it as it is. Only steps next to each other need to.
  assert.equal(itsOwn(sent, itsOwn(sent, sent, 3), 4), null);
});

void test("landing on one goes on the way the reader was going", () => {
  const passed = ["a", "b"];
  const step = (key: string, index: number) => ({ key, index });
  assert.equal(wayOn(passed, step("b", 2), step("c", 3)), "back");
  assert.equal(wayOn(passed, step("a", 1), step("list", 0)), "forward");
  assert.equal(wayOn(passed, step("c", 3), step("a", 1)), null);
  assert.equal(wayOn(passed, step("b", 2), step("b", 2)), null);
});
