// repo's githost-stuck consumer (src/stuck/stuck-queue.ts): what a container's object says is stuck reaches the
// directory, naming nobody, and goes when the object says it's over.
import { createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { createExecutionContext } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import type { StuckMessage } from "@githost/lib/stuck-message";
import { processBatch } from "../src/stuck/stuck-queue.ts";
import { applyDirectory } from "./directory.ts";

beforeAll(async () => {
  await applyDirectory(env.directory);
});

/** One message as Cloudflare hands it over, and whether it was acked. */
async function sent(body: unknown): Promise<boolean> {
  const batch = createMessageBatch("githost-stuck", [
    { id: "m1", timestamp: new Date(), attempts: 1, body },
  ]);
  await processBatch(env, batch);
  const ended = await getQueueResult(batch, createExecutionContext());
  return ended.explicitAcks.includes("m1");
}

const stuck = async () =>
  (
    await env.directory
      .prepare("SELECT step, means, kind, number FROM stuck_steps")
      .all()
  ).results;

it("puts what a container has stuck in the directory, and takes it out once it's over", async () => {
  const now = Date.now();
  const said = {
    object: "c1",
    steps: [
      {
        type: "container/forget",
        means: "stored",
        since: now - 3_600_000,
        until: now + 3_600_000,
      },
    ],
  } satisfies StuckMessage;
  expect(await sent(said)).toBe(true);
  expect(await stuck()).toEqual([
    {
      step: "container/forget",
      means: "stored",
      kind: "computers",
      number: 0,
    },
  ]);
  expect(await sent({ object: "c1", steps: [] })).toBe(true);
  expect(await stuck()).toEqual([]);
});

it("tries again later one it can't read", async () => {
  expect(await sent({ object: "c1", steps: [{ type: "x" }] })).toBe(false);
  expect(await stuck()).toEqual([]);
});
