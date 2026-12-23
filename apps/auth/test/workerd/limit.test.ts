// A stranger's address, counted on its own object (src/limit/limit-domain.ts): every request
// of one address reaches the one object, however many callers it comes from, and
// each limit is counted apart from the others.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

let next = 0;
/** A fresh address for each case, as lib's addressKey names one. */
const address = (): string => "203.0.113." + String((next += 1));

describe("an address's limits", () => {
  it("refuses past the limit, counting every caller's requests together", async () => {
    const at = address();
    // Forty callers, each with a stub of its own.
    const callers = Array.from({ length: 40 }, () =>
      env.LimitDomain.getByName(at),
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
    const one = env.LimitDomain.getByName(at);
    for (let i = 0; i < 60; i++)
      expect(await one.charge("AnonLimiter")).toBe(true);
    expect(await one.charge("AnonLimiter")).toBe(false);
    // Its page views and raw files are its own, and another address's anonymous calls too.
    expect(await one.charge("PageLimiter")).toBe(true);
    expect(await one.charge("RawLimiter")).toBe(true);
    expect(
      await env.LimitDomain.getByName(address()).charge("AnonLimiter"),
    ).toBe(true);
  });

  it("keeps its count across a sleep, to within a tenth of the limit", async () => {
    const at = address();
    const stub = env.LimitDomain.getByName(at);
    for (let i = 0; i < 599; i++) await stub.charge("PageLimiter");
    // Put to sleep, as 10 seconds without a request does: its memory goes, its last save stays.
    await evictDurableObject(env.LimitDomainAsIs.getByName(at));
    const after = env.LimitDomain.getByName(at);
    let under = 0;
    for (let i = 0; i < 100; i++)
      if (await after.charge("PageLimiter")) under += 1;
    // Saved at 540, so at most 59 more are under, and the minute is never handed out again.
    expect(under).toBeLessThanOrEqual(60);
    expect(await after.charge("PageLimiter")).toBe(false);
  });

  it("closed, refuses until it opens, across a sleep, and lets its other limits be", async () => {
    const at = address();
    const until = Date.now() + 60_000;
    const stub = env.LimitDomain.getByName(at);
    await stub.close("GithubAppLimiter", until);
    // A shorter one doesn't open it sooner.
    await stub.close("GithubAppLimiter", until - 30_000);
    await evictDurableObject(env.LimitDomainAsIs.getByName(at));
    const after = env.LimitDomain.getByName(at);
    expect(await after.charge("GithubAppLimiter")).toBe(false);
    expect(await after.closedUntil("GithubAppLimiter")).toBe(until);
    expect(await after.charge("PageLimiter")).toBe(true);
    expect(await after.closedUntil("PageLimiter")).toBe(0);
  });

  it("opens again when its time has come", async () => {
    const stub = env.LimitDomain.getByName(address());
    await stub.close("GithubAppLimiter", Date.now() - 1);
    expect(await stub.closedUntil("GithubAppLimiter")).toBe(0);
    expect(await stub.charge("GithubAppLimiter")).toBe(true);
  });

  it("keeps no storage for an address under its limits", async () => {
    const at = address();
    // Charged once, woken again (which reads what it saved), and charged once more.
    expect(await env.LimitDomain.getByName(at).charge("PageLimiter")).toBe(
      true,
    );
    await evictDurableObject(env.LimitDomainAsIs.getByName(at));
    expect(await env.LimitDomain.getByName(at).charge("PageLimiter")).toBe(
      true,
    );
    const size = (name: string) =>
      runInDurableObject(
        env.LimitDomainAsIs.getByName(name),
        (_: unknown, state: { storage: { sql: { databaseSize: number } } }) =>
          state.storage.sql.databaseSize,
      );
    // As much as an object nobody has charged at all, where one that saved holds more.
    const untouched = await size(address());
    expect(await size(at)).toBe(untouched);
    const saver = address();
    for (let i = 0; i < 60; i++)
      await env.LimitDomain.getByName(saver).charge("PageLimiter");
    expect(await size(saver)).toBeGreaterThan(untouched);
  });
});
