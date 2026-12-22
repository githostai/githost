// The rate limits as time passes (src/ratelimit/ratelimit-ops.ts), on a real Account's storage with
// the clock given: the primary window is fixed, from its first counted request to its reset, and the
// secondary limit slides. tests/api/limits.ts holds the rest end to end, where no window ends.
import { env, runInDurableObject } from "cloudflare:test";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { Caps, Meter } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import * as RateLimitMemory from "../../src/ratelimit/ratelimit-memory.ts";
import * as RateLimitOps from "../../src/ratelimit/ratelimit-ops.ts";
import * as RateLimitSql from "../../src/ratelimit/ratelimit-sql.ts";
import * as Account from "../../src/account/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";

const ACCOUNT = ACCOUNTS.agent;

const T0 = 1_800_000_000_000;
const HOUR_MS = 3_600_000;

const meter = (m: Partial<Meter> = {}): Meter => ({
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
  ...m,
});

/** `fn` with an Account's storage and no caps, a fresh wake's memory, and a charge at `at` ms past T0. */
async function onAccount(
  fn: (
    charge: (
      at: number,
      m?: Partial<Meter>,
      signedIn?: boolean,
    ) => ReturnType<typeof RateLimitOps.charge>,
    store: RateLimitMemory.Store,
  ) => void,
): Promise<void> {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: ACCOUNT })),
    (_instance, state) => {
      applyAspectMigrations(state.storage, RateLimitSql.migrations);
      RateLimitSql.deleteCap(state.storage.sql, ACCOUNT);
      const store: RateLimitMemory.Store = {
        sql: state.storage.sql,
        rate: RateLimitMemory.empty(),
      };
      fn(
        (at, m, signedIn = false) =>
          RateLimitOps.charge(store, {
            accountId: ACCOUNT,
            meter: meter(m),
            tokenId: null,
            signedIn,
            now: T0 + at,
          }),
        store,
      );
    },
  );
}

const capped = (store: RateLimitMemory.Store, caps: Partial<Caps> | null) =>
  RateLimitOps.setCaps(store, ACCOUNT, { caps }, T0);

describe("rate limits as time passes", () => {
  it("holds the primary limit to the window's end, then starts a new one with the next request", async () => {
    await onAccount((charge, store) => {
      capped(store, { core: 2 });
      const first = charge(0);
      expect(first.core).toEqual({
        limit: 2,
        used: 1,
        remaining: 1,
        reset: (T0 + HOUR_MS) / 1000,
      });
      // The window is fixed: a later request doesn't move its end.
      expect(charge(HOUR_MS / 2).core.reset).toBe(first.core.reset);
      const over = charge(HOUR_MS - 10_000);
      expect([over.refused, over.retryAfter, over.core.used]).toEqual([
        "primary",
        10,
        2,
      ]);
      // A conditional one is refused at nothing left too, though it may cost nothing.
      expect(
        charge(HOUR_MS - 5000, { cost: 0, conditional: true }).refused,
      ).toBe("primary");
      const next = charge(HOUR_MS + 30_000);
      expect([next.refused, next.core]).toEqual([
        null,
        {
          limit: 2,
          used: 1,
          remaining: 1,
          reset: (T0 + 2 * HOUR_MS + 30_000) / 1000,
        },
      ]);
    });
  });

  it("slides the secondary limit: a write is refused until the oldest leaves the minute, and the hour", async () => {
    await onAccount((charge, store) => {
      capped(store, { writesPerMinute: 2, writesPerHour: 3 });
      const write = (at: number) => {
        const s = charge(at, { write: true });
        return [s.refused, s.retryAfter, s.core.used];
      };
      expect(write(0)).toEqual([null, 0, 1]);
      expect(write(20_000)).toEqual([null, 0, 2]);
      // The first leaves at 60 s; a refused write charges nothing.
      expect(write(40_000)).toEqual(["secondary", 20, 2]);
      expect(charge(41_000).refused).toBeNull();
      expect(write(61_000)).toEqual([null, 0, 4]);
      // Three in the hour: the next waits for the first to leave it.
      expect(write(HOUR_MS - 30_000)).toEqual(["secondary", 30, 4]);
      expect(write(HOUR_MS + 1000)[0]).toBeNull();
    });
  });

  it("counts page views apart from the API's requests, and refuses them past their own limit", async () => {
    await onAccount((charge) => {
      const limit = RateLimitOps.LIMITS.web;
      const last = charge(0, { resource: "web", cost: limit });
      expect([last.refused, last.web.remaining, last.core.used]).toEqual([
        null,
        0,
        0,
      ]);
      expect(charge(1000, { resource: "web" }).refused).toBe("primary");
      expect(charge(1000).refused).toBeNull();
    });
  });

  it("counts what a person does signed in apart from everything done with their tokens", async () => {
    await onAccount((charge) => {
      const { core, web, writesPerMinute } = RateLimitOps.LIMITS;
      for (const spent of [false, true]) {
        // Each set in turn is used up: requests, pages and writes.
        const at = spent ? 2 * HOUR_MS : 0;
        for (let i = 0; i < writesPerMinute; i++)
          charge(at, { write: true }, spent);
        expect(charge(at, { write: true }, spent).refused).toBe("secondary");
        charge(at, { cost: core - writesPerMinute }, spent);
        charge(at, { resource: "web", cost: web }, spent);
        expect(charge(at, {}, spent).refused).toBe("primary");
        expect(charge(at, { resource: "web" }, spent).refused).toBe("primary");
        // The other still has all of its own.
        const write = charge(at, { write: true }, !spent);
        const page = charge(at, { resource: "web" }, !spent);
        expect([write.refused, write.core.used, page.web.used]).toEqual([
          null,
          1,
          1,
        ]);
      }
    });
  });

  it("gives a person's open pages an allowance of their own, and a token's browser none", async () => {
    await onAccount((charge, store) => {
      const { web, byPage } = RateLimitOps.LIMITS;
      const asks = { resource: "web", byPage: true } as const;
      // An hour of open pages uses up theirs, and somebody can still open one.
      charge(0, { ...asks, cost: web * byPage }, true);
      expect(charge(0, asks, true).refused).toBe("primary");
      expect(charge(0, { resource: "web" }, true).web.used).toBe(1);
      // In a browser a token opened, whatever it says asked, it's a page.
      expect(charge(0, { ...asks, cost: web }).refused).toBeNull();
      expect(charge(0, asks).refused).toBe("primary");
      expect(charge(0, { resource: "web" }).refused).toBe("primary");
      // An administrator's raise lifts both.
      capped(store, { web: web * 2 });
      expect(charge(0, asks, true).web.limit).toBe(web * 2 * byPage);
    });
  });

  it("changes the caps it's told and leaves the rest as they are", async () => {
    await onAccount((_charge, store) => {
      capped(store, { web: 9000, writesPerHour: 700 });
      // An owner's change, and their null, never undo what an administrator set.
      const owner = (caps: unknown) =>
        RateLimitOps.setCaps(
          store,
          ACCOUNT,
          RateLimitOps.parseCapsChange({ caps }, false),
          T0,
        ).caps;
      const set = { core: 100, graphql: null, web: 9000 };
      const writes = { writesPerMinute: null, writesPerHour: 700 };
      expect(owner({ core: 100 })).toEqual({ ...set, ...writes });
      expect(owner(null)).toEqual({ ...set, core: null, ...writes });
      expect(capped(store, { web: null }).caps?.writesPerHour).toBe(700);
      // The last one put back leaves no row.
      expect(capped(store, { writesPerHour: null }).caps).toBeNull();
      expect(
        RateLimitOps.capsOf(
          { sql: store.sql, rate: RateLimitMemory.empty() },
          ACCOUNT,
        ),
      ).toBeNull();
    });
  });

  it("opens the page that answers what a person just sent, past the limit, once", async () => {
    await onAccount((charge) => {
      const page = { resource: "web" } as const;
      charge(0, { ...page, cost: RateLimitOps.LIMITS.web }, true);
      charge(0, { ...page, cost: RateLimitOps.LIMITS.web });
      expect(charge(0, page, true).refused).toBe("primary");
      charge(1000, { write: true }, true);
      // Not for what an open page asks, nor for a token's browser.
      expect(charge(1500, page).refused).toBe("primary");
      expect(charge(2000, page, true).refused).toBeNull();
      expect(charge(2500, page, true).refused).toBe("primary");
      // Nor long after.
      charge(3000, { write: true }, true);
      expect(charge(60_000, page, true).refused).toBe("primary");
    });
  });

  it("opens pages again at once when an administrator raises the limit on them", async () => {
    await onAccount((charge, store) => {
      charge(0, { resource: "web", cost: RateLimitOps.LIMITS.web });
      expect(charge(1000, { resource: "web" }).refused).toBe("primary");
      capped(store, { web: 20_000 });
      const next = charge(2000, { resource: "web" });
      expect([next.refused, next.web.limit, next.web.remaining]).toEqual([
        null,
        20_000,
        17_999,
      ]);
      // Kept in its row, so it holds once the object wakes again.
      const woken = { sql: store.sql, rate: RateLimitMemory.empty() };
      expect(RateLimitOps.capsOf(woken, ACCOUNT)?.web).toBe(20_000);
    });
  });
});
