import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { type Asked, unheard } from "../src/lib/repo/unheard.ts";

const ASKED: readonly Asked[] = [
  { did: "rename", to: "ada/new" },
  { did: "transfer", to: "acme" },
  { did: "delete", restore: "Settings › Repositories" },
];
const lost = new HttpError({
  status: 503,
  type: "unavailable",
  message: "Part of githost isn't answering just now.",
});

void test("a rename, a move or a delete that got no answer may have happened, and says where to look", () => {
  for (const asked of ASKED) {
    const said = unheard(lost, "ada/old", asked) ?? "";
    assert.match(said, /didn't answer, so ada\/old may (?:be|have) /);
    assert.ok(said.includes(asked.did === "delete" ? asked.restore : asked.to));
    assert.doesNotMatch(said, /nothing|all still here|couldn't/i);
  }
});

void test("an error that says what happened keeps its own words", () => {
  for (const [status, type] of [
    [403, "forbidden"],
    [409, "conflict"],
    [503, "grant-pending"],
  ] as const)
    assert.equal(
      unheard(new HttpError({ status, type, message: "Why" }), "ada/old", {
        did: "transfer",
        to: "acme",
      }),
      null,
    );
});
