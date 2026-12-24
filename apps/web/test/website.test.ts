// A repository's website: what a person may type, and what its page links.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { websiteLink, websiteOf } from "../src/lib/repo/website.ts";

void describe("a repository's website", () => {
  void it("is kept as it was typed, with https:// before one that leaves it out", () => {
    for (const [typed, kept] of [
      ["", null],
      ["  ", null],
      [" https://tides.example/a ", "https://tides.example/a"],
      ["http://tides.example", "http://tides.example"],
      ["tides.example/docs", "https://tides.example/docs"],
      ["localhost:8080", "https://localhost:8080"],
      ["javascript:alert(1)", undefined],
      ["mailto:mara@tides.example", undefined],
      ["not a website", undefined],
    ] as const)
      assert.equal(websiteOf(typed), kept, typed);
  });

  void it("is linked only where it's a page's address, whoever put it there", () => {
    assert.deepEqual(websiteLink("https://tides.example/"), {
      href: "https://tides.example/",
      text: "tides.example",
    });
    for (const other of [null, undefined, "", "tides", "javascript:alert(1)"])
      assert.equal(websiteLink(other), undefined);
  });
});
