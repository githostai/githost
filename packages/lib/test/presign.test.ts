// A part's presigned PUT signs its exact length with the host, so R2 refuses a PUT of any other. A whole
// object's signs its SHA-256 too.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { presignPart, presignPut } from "../src/presign.ts";

const R2 = {
  endpoint: new URL("https://account.r2.cloudflarestorage.com"),
  bucket: "packs",
  accessKeyId: "AKID",
  secretAccessKey: "secret",
};
const AT = new Date(Date.UTC(2026, 11, 15, 12));

void describe("presignPart", () => {
  void it("signs the part's length with the host", async () => {
    const url = new URL(
      await presignPart(R2, "tmp/imports/r1/x", "up", 1, 4, AT, 3600),
    );
    assert.equal(
      url.searchParams.get("X-Amz-SignedHeaders"),
      "content-length;host",
    );
    assert.equal(url.searchParams.get("partNumber"), "1");
  });

  void it("signs another length to another signature", async () => {
    const sig = async (bytes: number) =>
      new URL(
        await presignPart(R2, "tmp/imports/r1/x", "up", 1, bytes, AT, 3600),
      ).searchParams.get("X-Amz-Signature");
    assert.notEqual(await sig(4), await sig(5));
  });
});

void describe("presignPut", () => {
  // SHA-256 of "hello".
  const SHA =
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  void it("signs the bytes' length and SHA-256, and says what header to send", async () => {
    const put = await presignPut(R2, "lfs/r1/x", 5, SHA, AT, 3600);
    assert.equal(
      new URL(put.url).searchParams.get("X-Amz-SignedHeaders"),
      "content-length;host;x-amz-checksum-sha256",
    );
    assert.deepEqual(put.headers, {
      "x-amz-checksum-sha256": "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=",
    });
  });

  void it("signs another SHA-256 to another signature", async () => {
    const sig = async (sha: string) =>
      new URL(
        (await presignPut(R2, "lfs/r1/x", 5, sha, AT, 3600)).url,
      ).searchParams.get("X-Amz-Signature");
    assert.notEqual(await sig(SHA), await sig(SHA.replace("2c", "2d")));
  });
});
