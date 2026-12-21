// A stranger's address, counted on its own object (src/address/address-domain.ts): every request
// of one address reaches the one object, however many callers it comes from, and
// each limit is counted apart from the others.
import { env, evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

let next = 0;
/** A fresh address for each case, as lib's addressKey names one. */
const address = (): string => "203.0.113." + String((next += 1));

describe("an address's limits", () => {
  it("refuses past the limit, counting every caller's requests together", async () => {
    const at = address();
    // Forty callers, each with a stub of its own.
    const callers = Array.from({ length: 40 }, () =>
      env.AddressDomain.getByName(at),
    );
    const answers = await Promise.all(
      Array.from({ length: 650 }, (_, i) =>
        callers[i % callers.length]!.charge("PageLimiter"),
      ),
    );
    expect(answers.filter((ok) => ok)).toHaveLength(600);
  });

  it("counts each limit apart, and each address apart", async () => {
    const at = address();
    const one = env.AddressDomain.getByName(at);
    for (let i = 0; i < 60; i++)
      expect(await one.charge("AnonLimiter")).toBe(true);
    expect(await one.charge("AnonLimiter")).toBe(false);
    // Its page views and raw files are its own, and another address's anonymous calls too.
    expect(await one.charge("PageLimiter")).toBe(true);
    expect(await one.charge("RawLimiter")).toBe(true);
    expect(
      await env.AddressDomain.getByName(address()).charge("AnonLimiter"),
    ).toBe(true);
  });

  it("keeps its count across a sleep, to within a tenth of the limit", async () => {
    const at = address();
    const stub = env.AddressDomain.getByName(at);
    for (let i = 0; i < 599; i++) await stub.charge("PageLimiter");
    // Put to sleep, as 10 seconds without a request does: its memory goes, its last save stays.
    await evictDurableObject(env.AddressDomainAsIs.getByName(at));
    const after = env.AddressDomain.getByName(at);
    let under = 0;
    for (let i = 0; i < 100; i++)
      if (await after.charge("PageLimiter")) under += 1;
    // Saved at 540, so at most 59 more are under, and the minute is never handed out again.
    expect(under).toBeLessThanOrEqual(60);
    expect(await after.charge("PageLimiter")).toBe(false);
  });
});
