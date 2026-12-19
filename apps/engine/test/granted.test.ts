// What the engine's client makes of a refusal: one of the Repo's own grant is the engine failing
// (502), never the status a reader is given; a refusal of what was asked passes as it came.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { granted } from "../src/granted.ts";

const answer = (status: number, type: string): Response =>
  toHttpErrorResponse(new HttpError({ status, type, message: "why" }));

void describe("granted", () => {
  void it("throws a refused grant as the engine's failure", async () => {
    for (const [status, type] of [
      [401, "grant-invalid"],
      [401, "claims-expired"],
      [403, "grant-purpose"],
      [403, "grant-repo"],
    ] as const)
      await assert.rejects(
        granted(answer(status, type)),
        { status: 502, type: "engine-grant" },
        type,
      );
  });

  void it("passes every other answer on, its body unread", async () => {
    const large = Response.json(
      { error: "too large", code: "too_large" },
      { status: 403 },
    );
    assert.equal(await granted(large), large);
    assert.deepEqual(await large.json(), {
      error: "too large",
      code: "too_large",
    });
    const missing = answer(404, "not-found");
    assert.equal(await granted(missing), missing);
    const ok = new Response("pack");
    assert.equal(await (await granted(ok)).text(), "pack");
  });
});
