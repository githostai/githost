import assert from "node:assert/strict";
import { test } from "node:test";
import { withCodes } from "../src/unseen.ts";

void test("a character nobody sees is written as its code, and the rest stays as it is", () => {
  const at = (c: number): string => String.fromCodePoint(c);
  for (const c of [
    0x00, 0x0d, 0x1b, 0x7f, 0xa0, 0xad, 0x200b, 0x200d, 0x202e, 0x2066, 0x2800,
    0x3000, 0x3164, 0xfeff,
  ])
    assert.equal(
      withCodes("a" + at(c) + "b"),
      "a\\u" + c.toString(16).toUpperCase().padStart(4, "0") + "b",
    );
  assert.equal(withCodes(at(0xe0041)), "\\u{E0041}");
  const plain = 'for f in *.ts; do\n\techo "$f" # été 日本 ✅\ndone';
  assert.equal(withCodes(plain), plain);
});
