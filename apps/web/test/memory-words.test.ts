import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasLargerSize,
  mostWords,
  stillLittle,
} from "../src/lib/memory-words.ts";

const at = (left: number) => ({ total: 4320, left, most: null });

void describe("a codespace almost out of memory", () => {
  void it("memory is said once little is left, and goes on being said until the machine says there's room", () => {
    assert.equal(stillLittle(null, at(500)), null);
    assert.deepEqual(stillLittle(null, at(399)), at(399));
    assert.deepEqual(stillLittle(at(399), at(500)), at(500));
    assert.equal(stillLittle(at(500), null), null);
  });

  void it("what uses the most is an agent's work by its largest program, or the person's own program", () => {
    assert.deepEqual(
      mostWords({ agent: "c9r/harbor", program: "node tsc", used: 2150 }),
      {
        before: "harbor uses the most, 2.1 GB, and the largest part is ",
        after: ".",
      },
    );
    assert.deepEqual(
      mostWords({ agent: null, program: "node vite", used: 1229 }),
      {
        before: "",
        after: " uses the most, 1.2 GB.",
      },
    );
  });

  void it("only the largest size offers no larger one", () => {
    assert.equal(hasLargerSize(at(100)), true);
    assert.equal(hasLargerSize({ ...at(100), total: 12_900 }), false);
  });
});
