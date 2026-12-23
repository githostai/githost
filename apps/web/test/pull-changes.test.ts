// A pull request's changes: what they're compared with, and what's said when they can't be read
// (lib/repo/pull-changes.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../src/lib/api-error.ts";
import { pullChanges } from "../src/lib/repo/pull-changes.ts";

const pull = {
  number: 7,
  open: true,
  base: { ref: "main", oid: "b0" },
  gone: false,
};
/** A read that answers its base, but throws `bad[base]`. */
const reads = (bad: Record<string, Error>) => {
  const asked: string[] = [];
  return {
    asked,
    read: (base: string) => {
      asked.push(base);
      const e = bad[base];
      return e === undefined ? Promise.resolve(base) : Promise.reject(e);
    },
  };
};
const there = () => Promise.resolve("t1");
const deleted = () => Promise.resolve(undefined);
const missing = new ApiError(404, "unknown ref main");

void test("open, it's compared with its branch; closed, with the commit kept", async () => {
  const r = reads({});
  assert.deepEqual(await pullChanges(pull, false, r.read, there), {
    read: "main",
    baseGone: false,
  });
  assert.deepEqual(
    await pullChanges({ ...pull, open: false }, false, r.read, there),
    { read: "b0", baseGone: false },
  );
});

void test("its base branch deleted, it's compared with the commit kept, and says so", async () => {
  const r = reads({ main: missing });
  assert.deepEqual(await pullChanges(pull, false, r.read, deleted), {
    read: "b0",
    baseGone: true,
  });
});

void test("a 404 with the branch there is a failed read, never compared with an older base", async () => {
  const r = reads({ main: missing });
  assert.deepEqual(await pullChanges(pull, true, r.read, there), {
    read: null,
    unread: { why: "failed", detail: null },
  });
  assert.deepEqual(r.asked, ["main"]);
});

void test("what's said: a deleted fork's words, the engine's refusal, or only that it failed", async () => {
  const said = async (e: Error, signedIn = false) => {
    const c = await pullChanges(pull, signedIn, reads({ main: e }).read, there);
    return c.read === null ? c.unread : c;
  };
  assert.deepEqual(
    await said(new ApiError(409, "no copy", { type: "head-gone" })),
    { why: "fork", detail: "no copy" },
  );
  assert.deepEqual(await said(new ApiError(422, "too far apart")), {
    why: "failed",
    detail: "too far apart",
  });
  for (const e of [new ApiError(502, "engine"), new ApiError(401, "no")])
    assert.deepEqual(await said(e), { why: "failed", detail: null });
});

void test("one whose commits aren't here asks for nothing", async () => {
  const r = reads({});
  assert.deepEqual(
    await pullChanges({ ...pull, gone: true }, true, r.read, there),
    { read: null, unread: { why: "gone" } },
  );
  assert.deepEqual(r.asked, []);
});

void test("a refusal, an ended session and a deploy's changeover are the whole page's", async () => {
  for (const e of [
    new ApiError(403, "no"),
    new ApiError(401, "signed out"),
    new HttpError({
      status: 503,
      type: "claims-key",
      message: "updating",
      retryAfter: 1,
    }),
    new Error("a bug"),
  ])
    await assert.rejects(
      pullChanges(pull, true, reads({ main: e }).read, there),
      (x) => x === e,
    );
});
