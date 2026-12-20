import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CfResult, RATE_WAIT_MAX_S, patient, rateLimited } from "./cf.ts";

const failed = (stderr: string): CfResult => ({ code: 1, stdout: "", stderr });
const ok: CfResult = { code: 0, stdout: "{}", stderr: "" };

void describe("a refusal for too many API calls", () => {
  void it("waits what Cloudflare said, or its whole window, and never past it", () => {
    assert.equal(
      rateLimited(failed("429 Too Many Requests; retryAfter: 42")),
      42,
    );
    assert.equal(rateLimited(failed("[971] Please wait")), RATE_WAIT_MAX_S);
    assert.equal(
      rateLimited(failed("HTTP 429, Retry-After: 9000")),
      RATE_WAIT_MAX_S,
    );
  });

  void it("isn't any other failure, nor a success", () => {
    assert.equal(
      rateLimited(failed("[10007] This Worker does not exist")),
      undefined,
    );
    assert.equal(rateLimited(ok), undefined);
  });

  void it("is asked once more after the wait, and only once", async () => {
    const waited: number[] = [];
    let calls = 0;
    const refused = failed("429 Too Many Requests; retryAfter: 3");
    const run = patient(
      async () => (++calls === 1 ? refused : ok),
      async (ms) => void waited.push(ms),
      () => {},
    );
    assert.deepEqual(await run(["deploy"]), ok);
    assert.deepEqual([calls, waited], [2, [3000]]);

    calls = 0;
    const always = patient(
      async () => (calls++, refused),
      async () => {},
      () => {},
    );
    assert.deepEqual(await always(["deploy"]), refused);
    assert.equal(calls, 2);
  });

  void it("doesn't wait on anything else", async () => {
    let calls = 0;
    const run = patient(
      async () => (calls++, failed("[10007] gone")),
      async () => assert.fail("waited"),
      () => {},
    );
    await run(["workers"]);
    assert.equal(calls, 1);
  });
});
