// Why a site administrator stepped in (src/reason.ts), as it goes from a front to an object.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_REASON,
  readReason,
  reasonHeader,
  reasonOf,
} from "../src/reason.ts";

void describe("a reason", () => {
  const carried = (text: string): string | undefined =>
    readReason(new Headers(reasonHeader(reasonOf(text))));

  void it("arrives as one line of its own words, in any script", () => {
    assert.equal(
      carried("  she lost\n her phone\u202e "),
      "she lost her phone",
    );
    assert.equal(carried("電話をなくした 📱"), "電話をなくした 📱");
    assert.equal(carried(" \n\t "), undefined);
    assert.equal(carried("📱".repeat(MAX_REASON + 1)), "📱".repeat(MAX_REASON));
  });

  void it("arrives where half a character was sent", () => {
    assert.equal(carried("lost \ud83d phone"), "lost \ufffd phone");
  });

  void it("is none where the header doesn't read", () => {
    assert.equal(
      readReason(new Headers({ "x-githost-reason": "%E0%A4%A" })),
      undefined,
    );
  });
});
