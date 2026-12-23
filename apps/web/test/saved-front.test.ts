import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../src/lib/api-error.ts";
import { orNone } from "../src/lib/repo/front.ts";
import { onlySaved } from "../src/lib/repo/saved.ts";

const refs = (...names: string[]): { name: string }[] =>
  names.map((name) => ({ name }));

const EARLIER = "refs/heads/ended/ada/scout/20261222T080000Z";
const LATER = "refs/heads/ended/ines/20261223T090000Z-notes";

void test("a repository with nothing but saved work says whose it is and when, newest first", () => {
  assert.deepEqual(onlySaved(refs(EARLIER, LATER, "refs/tags/v1"), undefined), [
    {
      branch: "ended/ines/20261223T090000Z-notes",
      whose: "ines",
      at: Date.UTC(2026, 11, 23, 9),
    },
    {
      branch: "ended/ada/scout/20261222T080000Z",
      whose: "ada/scout",
      at: Date.UTC(2026, 11, 22, 8),
    },
  ]);
});

void test("a branch somebody pushed, or one that may be past those read, and it isn't a new repository", () => {
  assert.deepEqual(onlySaved(refs(EARLIER, "refs/heads/draft"), undefined), []);
  assert.deepEqual(onlySaved(refs(EARLIER), { branches: true }), []);
  assert.deepEqual(onlySaved([], undefined), []);
});

void test("a stranger's front page goes on without a README only where no branch is shown to them", async () => {
  const missing = new ApiError(404, "unknown ref main");
  const read = () => Promise.reject(missing);
  assert.equal(await orNone(read(), async () => false), null);
  await assert.rejects(
    orNone(read(), async () => true),
    missing,
  );
  const broken = new ApiError(503, "try again");
  await assert.rejects(
    orNone(Promise.reject(broken), async () => false),
    broken,
  );
});
