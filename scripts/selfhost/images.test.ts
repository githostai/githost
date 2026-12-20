// How a stage on a moving base is named (images.ts): the base's linux/amd64 image from MCR's list, and
// the tag the deploy and CI both give it, this commit's layer and that image.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { amd64Of, onBase } from "./images.ts";

void describe("a devcontainer base's image", () => {
  void it("is the list's linux/amd64 one", () => {
    const index = {
      manifests: [
        {
          digest: "sha256:arm",
          platform: { architecture: "arm64", os: "linux" },
        },
        {
          digest: "sha256:amd",
          platform: { architecture: "amd64", os: "linux" },
        },
        {
          digest: "sha256:att",
          platform: { architecture: "unknown", os: "unknown" },
        },
      ],
    };
    assert.equal(amd64Of("devcontainers/rust", index), "sha256:amd");
    assert.throws(
      () => amd64Of("devcontainers/rust", { manifests: [] }),
      /devcontainers\/rust: MCR lists no linux\/amd64 image/,
    );
    assert.throws(() => amd64Of("devcontainers/rust", null), /no linux\/amd64/);
  });

  void it("names the tag after the layer and twelve hex of the base's digest", () => {
    assert.equal(
      onBase("src-0123456789abcdef01234567", `sha256:${"ab".repeat(32)}`),
      "src-0123456789abcdef01234567-abababababab",
    );
  });
});
