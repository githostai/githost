// Work that ends somebody's access, on the queues that bring it: a failure is tried for days, and said.
import { query, reads } from "@githost/directory/d1";
import { stuckQuery } from "@githost/directory/stuck";
import { applyD1Migrations, env } from "cloudflare:test";
import type { MessageBatch } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import { resources } from "../../resources.ts";
import { consumeMemberLeft } from "../../src/agents/agents-queue.ts";
import type { Env } from "../../src/cloudflare.ts";
import { consumeCredentialLeaked } from "../../src/credential/leaked-queue.ts";
import { errorResponse } from "../../src/error-response.ts";
import { KEPT_RETRIES, keptDelay, startDelay } from "../../src/queue-retry.ts";

const LEAKED = {
  kind: "credential-leaked",
  accountId: 9,
  hashes: ["a".repeat(64)],
  where: "in a push to acme/atlas",
  kept: false,
};
const LEFT = { kind: "member-left", orgId: 7, memberId: 9, at: 1 };

/** The Worker's env, but every Account answers with `fails`. */
const failing = (fails: () => Response): Env => ({
  ...env,
  AccountDomain: new Proxy(env.AccountDomain, {
    get: (of, key): unknown =>
      key === "get" || key === "getByName"
        ? () => ({ fetch: () => Promise.resolve(fails()) })
        : Reflect.get(of, key, of),
  }),
});

/** One message's delivery: what became of it. */
async function deliver(
  consume: (env: Env, batch: MessageBatch<unknown>) => Promise<void>,
  body: unknown,
  attempts: number,
  status: number,
  /** When it was put on its queue. */
  sent = 0,
): Promise<string> {
  let became = "nothing";
  await consume(
    failing(() => errorResponse(new HttpError({ status, message: "no" }))),
    {
      queue: "githost-test",
      messages: [
        {
          id: "m",
          timestamp: new Date(sent),
          body,
          attempts,
          ack: () => {
            became = "let go";
          },
          retry: (o) => {
            became = `again in ${String(o?.delaySeconds)}`;
          },
        },
      ],
      metadata: { metrics: { backlogCount: 1, backlogBytes: 1 } },
      ackAll: () => undefined,
      retryAll: () => undefined,
    },
  );
  return became;
}

beforeEach(async () => {
  await applyD1Migrations(env.directory, inject("directoryMigrations"));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("work that ends somebody's access", () => {
  it.each([
    ["a leaked token", consumeCredentialLeaked, LEAKED],
    ["a member's leaving", consumeMemberLeft, LEFT],
  ])("%s is tried hourly, and logged as stuck", async (_, consume, body) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await deliver(consume, body, 1, 500)).toBe("again in 2");
    expect(String(said.mock.lastCall?.[0])).not.toContain("STUCK");
    expect(await deliver(consume, body, 11, 500)).toBe("again in 3600");
    expect(String(said.mock.lastCall?.[0])).toMatch(/^STUCK .* 9\b/);
    // The seal was refused, not the work.
    expect(await deliver(consume, body, 11, 403)).toBe("again in 3600");
    // No such account: there's nothing to end.
    expect(await deliver(consume, body, 11, 404)).toBe("let go");
    // One this code can't read is kept for the code that can.
    const newer = { kind: "newer" };
    expect(await deliver(consume, newer, 11, 500)).toBe("again in 3600");
    expect(String(said.mock.lastCall?.[0])).toMatch(/^STUCK /);
  });

  it.each([
    ["a leaked token", consumeCredentialLeaked, LEAKED, 9],
    ["a member's leaving", consumeMemberLeft, LEFT, 7],
  ])(
    "%s is said to be stuck to whoever runs the instance, until it's through",
    async (_, consume, body, number) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const stuck = () => query(reads(env.directory), stuckQuery(Date.now()));
      const its = {
        step: "queue/" + body.kind,
        means: "access",
        kind: "account",
        number,
        since: 0,
      };
      await deliver(consume, body, 6, 500);
      expect(await stuck()).toEqual([]);
      await deliver(consume, body, 7, 500);
      expect(await stuck()).toEqual([its]);
      // Put back on its queue after three days, it's the same message, whatever order its words come in.
      const back = Object.fromEntries(
        Object.entries({ ...body, again: true }).reverse(),
      );
      await deliver(consume, back, 1, 500, 3 * 86_400_000);
      expect(await stuck()).toEqual([its]);
      await deliver(consume, back, 2, 404);
      expect(await stuck()).toEqual([]);
    },
  );

  it("is let go before Cloudflare deletes it, so githost-dead hears", () => {
    let s = 0;
    for (let n = 1; n <= KEPT_RETRIES; n++) s += keptDelay(n);
    expect(s).toBeGreaterThan(2.5 * 86_400);
    expect(s).toBeLessThan(3.5 * 86_400);
    const of = new Map(
      resources("production").queues.consumers.map((c) => [
        c.queue,
        c.maxRetries,
      ]),
    );
    expect(of.get("githost-credential-leaked")).toBe(KEPT_RETRIES);
    expect(of.get("githost-member-left")).toBe(KEPT_RETRIES);
    // A start somebody asked for: over two hours, as githost-dead tells them (repo's lost-starts.ts).
    let start = 0;
    for (let n = 1; n <= (of.get("githost-mod-start") ?? 0); n++)
      start += startDelay(n);
    expect(start).toBeGreaterThan(2 * 3600);
    expect(start).toBeLessThan(4 * 3600);
  });
});
