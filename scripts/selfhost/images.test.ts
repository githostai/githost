// The images a deploy takes from the registry (images.ts): of the tags CI pushed for a stage on a
// moving base, `<layer>-<base digest>`, the one made last, whatever its layer; none when CI has built none.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newestBuilt, type RegistryClient } from "./images.ts";

function fake(
  images: Record<string, { digest: string; created?: number }>,
): RegistryClient {
  return {
    manifest: (_repo, ref) =>
      Promise.resolve(
        images[ref] === undefined ? null : { digest: images[ref].digest },
      ),
    tags: () => Promise.resolve(Object.keys(images)),
    created: (_repo, ref) => Promise.resolve(images[ref]?.created),
  };
}

void describe("newestBuilt", () => {
  void it("takes the tag made last, whatever its layer or base digest", async () => {
    const reg = fake({
      "src-aaa-111111111111": { digest: "sha256:old", created: 1_000 },
      "src-bbb-333333333333": { digest: "sha256:new", created: 3_000 },
      "src-aaa-222222222222": { digest: "sha256:between", created: 2_000 },
    });
    assert.deepEqual(await newestBuilt(reg, "acct/githost-dc-rust"), {
      tag: "src-bbb-333333333333",
      digest: "sha256:new",
    });
  });

  void it("refuses to guess among several tags none of which says when it was made", async () => {
    const reg = fake({
      "src-aaa-111111111111": { digest: "sha256:a" },
      "src-aaa-222222222222": { digest: "sha256:b" },
    });
    await assert.rejects(
      newestBuilt(reg, "acct/githost-dc-rust"),
      /2 tags have no creation time/,
    );
  });

  void it("is undefined when CI has pushed none", async () => {
    assert.equal(
      await newestBuilt(fake({}), "acct/githost-dc-rust"),
      undefined,
    );
  });
});
