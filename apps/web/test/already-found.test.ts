// A read that fails about something already found is an error, never "Not found" (lib/already-found.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { alreadyFound } from "../src/lib/already-found.ts";
import { ApiError } from "../src/lib/api-error.ts";

const refused = (status: number) =>
  new HttpError({ status, type: "t", message: "refused" });
const thrownBy = (signedIn: boolean, e: Error) =>
  alreadyFound(signedIn, "Its files", () => Promise.reject(e)).then(
    () => assert.fail("it answered"),
    (x: unknown) => x,
  );

void test("a 404, and a stranger's 401, are the read's failure", async () => {
  for (const [signedIn, e] of [
    [false, new ApiError(404, "repository not found")],
    [true, refused(404)],
    [false, refused(401)],
  ] as const) {
    const x = await thrownBy(signedIn, e);
    assert.ok(x instanceof Error);
    assert.ok(!(x instanceof ApiError) && !(x instanceof HttpError));
    assert.equal(x.message, "Its files couldn't be read");
    assert.equal(x.cause, e);
  }
});

void test("anything else is thrown as it came", async () => {
  for (const [signedIn, e] of [
    [true, refused(401)],
    [false, refused(403)],
    [false, new ApiError(409, "gone", { type: "head-gone" })],
    [false, refused(503)],
  ] as const)
    assert.equal(await thrownBy(signedIn, e), e);
});
