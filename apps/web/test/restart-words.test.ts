import assert from "node:assert/strict";
import { test } from "node:test";
import { restartedWords } from "../src/lib/account/restart-words.ts";

void test("one press for several says who goes on, who was left alone, and who wasn't restarted and why", () => {
  assert.equal(
    restartedWords({ restarting: ["scout", "box"], refused: [], fine: [] }),
    "Restarting scout and box. They go on with the same conversation, and read what was sent to them meanwhile.",
  );
  assert.equal(
    restartedWords({
      restarting: ["scout"],
      refused: [{ name: "lens", why: "somebody opened its window" }],
      fine: ["box", "reef"],
    }),
    "Restarting scout. It goes on with the same conversation, and reads what was sent to it meanwhile. " +
      "box and reef get messages again, so nothing was cut off there. " +
      "lens wasn't restarted: somebody opened its window.",
  );
  assert.equal(
    restartedWords({ restarting: [], refused: [], fine: ["box"] }),
    "box gets messages again, so nothing was cut off there.",
  );
});
