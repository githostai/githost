// What the upload page and the release form say when a person has sent too much (src/lib/file-chooser.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { notTooSoon, Said, tooMuch } from "../src/lib/file-chooser.ts";

void test("a refusal for coming too soon says when to try again, in whole minutes", () => {
  for (const [after, when] of [
    [null, "a minute"],
    ["0", "a minute"],
    ["41", "a minute"],
    ["61", "2 minutes"],
    ["3600", "60 minutes"],
  ] as const)
    assert.equal(
      tooMuch(after),
      `you've sent a lot in a short time. Try again in ${when}.`,
    );
});

void test("a save refused so is said on the page; any other answer is the page's to read", () => {
  assert.throws(
    () =>
      notTooSoon(
        new Response(null, { status: 429, headers: { "retry-after": "90" } }),
      ),
    (e) =>
      e instanceof Said &&
      e.message ===
        "You've sent a lot in a short time. Try again in 2 minutes. What you typed and chose is still here.",
  );
  for (const status of [200, 409, 500])
    assert.equal(notTooSoon(new Response(null, { status })).status, status);
});
