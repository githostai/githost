import assert from "node:assert/strict";
import { test } from "node:test";
import { filled } from "../src/lib/slots.ts";

const slots = (of: Record<string, string>) => {
  const drawn: string[] = [];
  return {
    drawn,
    has: (name: string) => name in of,
    render: (name: string) => {
      drawn.push(name);
      return Promise.resolve(of[name] ?? "");
    },
  };
};

void test("a slot that comes out empty isn't filled, and one that has something is drawn once, as it is", async () => {
  const s = slots({ why: " \n ", default: " <p>Late</p> " });
  assert.equal(await filled(s, "why"), "");
  assert.equal(await filled(s), " <p>Late</p> ");
  assert.equal(await filled(s, "none"), "");
  assert.deepEqual(s.drawn, ["why", "default"]);
});
