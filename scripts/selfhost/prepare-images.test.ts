// What the deploy makes of Cloudflare's answers while it gets an image ready (prepare-images.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import { prepareImages } from "./prepare-images.ts";

const answer = (status: string, reason?: string): CfResult => ({
  code: 0,
  stdout: JSON.stringify({ image: "x", status, reason }),
  stderr: "",
});

/** A Cloudflare that gives each image its answers in turn, its last one for good, on a clock that waiting moves. */
function cloudflare(answers: Record<string, CfResult[]>) {
  let at = 0;
  const asked: string[] = [];
  return {
    asked,
    run: (args: string[]): Promise<CfResult> => {
      const image = args.at(-1) ?? "";
      asked.push(image);
      const left = answers[image] ?? [];
      const next = left.length > 1 ? left.shift() : left[0];
      return Promise.resolve(next ?? { code: 1, stdout: "", stderr: "none" });
    },
    now: () => at,
    wait: (ms: number): Promise<void> => {
      at += ms;
      return Promise.resolve();
    },
  };
}

void describe("getting images ready before a deploy", () => {
  void it("asks again until one is ready, an error on the way included", async () => {
    const cf = cloudflare({
      a: [
        answer("pending", "image preparation scheduled"),
        answer("error", "runtime image build failed"),
        answer("ready"),
      ],
    });
    assert.deepEqual(
      await prepareImages([{ key: "agent", image: "a", optional: false }], cf),
      [{ key: "agent", optional: false, problem: undefined }],
    );
    assert.deepEqual(cf.asked, ["a", "a", "a"]);
  });

  void it("gives up on one at the limit with the last thing said of it, and says the others are ready", async () => {
    const cf = cloudflare({
      a: [answer("ready")],
      b: [answer("pending", "runtime image build failed")],
    });
    assert.deepEqual(
      await prepareImages(
        [
          { key: "agent", image: "a", optional: false },
          { key: "dc-base", image: "b", optional: true },
        ],
        { ...cf, limitMs: 60_000 },
      ),
      [
        { key: "agent", optional: false, problem: undefined },
        {
          key: "dc-base",
          optional: true,
          problem: "pending: runtime image build failed",
        },
      ],
    );
    assert.equal(cf.asked.filter((i) => i === "b").length, 4);
  });

  void it("says what a failed command said, rather than throwing", async () => {
    const cf = cloudflare({
      a: [{ code: 1, stdout: "", stderr: "too many calls\n" }],
    });
    const [only] = await prepareImages(
      [{ key: "agent", image: "a", optional: false }],
      { ...cf, limitMs: 0 },
    );
    assert.equal(only?.problem, "too many calls");
  });
});
