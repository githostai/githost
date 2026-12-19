// Whom a text mentions (src/mentions.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_NAMED, mentionsOf } from "../src/mentions.ts";

void describe("mentionsOf", () => {
  void it("takes people and agents, in lower case, each once, in order", () => {
    assert.deepEqual(
      mentionsOf("@Wren and (@acme/clerk), then @wren again: thanks @ines."),
      ["wren", "acme/clerk", "ines"],
    );
  });

  void it("takes none from an email, a word, a path or code", () => {
    assert.deepEqual(
      mentionsOf(
        "a@b.com x@wren docs/@types `@ines` \n```\n@acme/clerk\n```\n@",
      ),
      [],
    );
  });

  void it("stops at MAX_NAMED", () => {
    const text = Array.from(
      { length: MAX_NAMED + 5 },
      (_, i) => `@p${String(i)}`,
    ).join(" ");
    const got = mentionsOf(text);
    assert.equal(got.length, MAX_NAMED);
    assert.equal(got[0], "p0");
  });
});
