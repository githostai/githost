// forAstrosLog (src/lib/page-failure.ts): Astro logs a thrown error's stack, so that's what mustn't quote anybody.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { forAstrosLog } from "../src/lib/page-failure.ts";

void test("a page's error keeps what it is, and its stack says what a log may keep", () => {
  const error = new HttpError({
    status: 503,
    type: "unavailable",
    message: 'engine: near "my diary"',
  });
  assert.equal(forAstrosLog("/[owner]/[repo]", error), error);
  assert.equal(error.status, 503);
  assert.match(
    error.stack ?? "",
    /^page \/\[owner\]\/\[repo\]: HttpError 503 unavailable: engine: near "…"\n\s+at /,
  );
  assert.doesNotMatch(error.stack ?? "", /diary/);
  assert.equal(
    forAstrosLog("/", Object.freeze(new Error("x"))) instanceof Error,
    true,
  );
  assert.equal(forAstrosLog("/", "x"), "x");
});
