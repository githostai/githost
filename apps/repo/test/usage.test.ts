// The usage aspect's ops over real DO SQL. TenantDomain isn't composed yet, so each case borrows a
// fresh RepoDomain's storage (never constructed) and applies only the usage aspect's migrations.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import * as PlanConfig from "@githost/lib/plan-config";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as QueueSql from "@githost/lib/queue-sql";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as UsageOps from "../src/tenant/usage/usage-ops.ts";
import * as UsageSql from "../src/tenant/usage/usage-sql.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";
import { USES } from "../src/tenant/usage/usage.ts";

const NOW = Date.UTC(2026, 11, 14, 12);
const GB = 1_000_000_000;
/** A reservation's id. */
const ID = /^r\d+$/;

const FREE: Usage.Limits = {
  unlimited: false,
  plan: "free",
  label: "Free",
  account: "mona",
  page: "https://githost.test/settings/billing",
  grace: 1.1,
  storageBytes: GB,
  repoCount: 3,
  ciSeconds: 60_000,
};

let next = 0;

/** Run `fn` over a fresh object's SQL, with the usage tables. */
async function withUsage(fn: (sql: SqlStorage) => void): Promise<void> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "usage-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, [
        ...QueueSql.migrations,
        ...UsageSql.migrations,
      ]);
      fn(state.storage.sql);
    },
  );
}

/** The HttpError `fn` throws; fails when it throws none. */
function thrown(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected an HttpError");
}

/** Rows written so far, index entries left out. */
const totalChanges = (sql: SqlStorage): number =>
  sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;

/** When a total was told: each later than the one before. */
let at = 1;

/** Store `bytes` for `repoId` through a reservation and its settle, which tells its total. */
function store(sql: SqlStorage, repoId: number, bytes: number): void {
  const { reservationId } = UsageOps.reserve(
    sql,
    { repoId, bytes, use: "push" },
    () => [],
    NOW,
  );
  UsageOps.settle(
    sql,
    { repoId, reservationId, stored: { bytes, at: at++ } },
    NOW,
  );
}

/** Rows `run` reads through `sql`. */
function rowsRead(sql: SqlStorage, run: (sql: SqlStorage) => void): number {
  const cursors: { readonly rowsRead: number }[] = [];
  const counted = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  run(counted);
  return cursors.reduce((n, c) => n + c.rowsRead, 0);
}

describe("the payer's limits", () => {
  const plans = (minutes: number, over: object = {}): string =>
    JSON.stringify({
      default: "free",
      plans: {
        free: { label: "Free", limits: { ciMinutes: minutes } },
        paid: { label: "Paid", limits: { ciMinutes: 3000 } },
      },
      ...over,
    });
  const payer = (PLANS: string, login = "mona"): UsageOps.Payer => ({
    env: { PLANS, PUBLIC_ORIGIN: "https://githost.test/" },
    login,
    organization: true,
  });
  const free = (minutes: number, account = "mona"): Usage.Limits => ({
    unlimited: false,
    plan: "free",
    label: "Free",
    account,
    page: "https://githost.test/orgs/" + account + "/settings/billing",
    grace: 1.1,
    storageBytes: Number.MAX_SAFE_INTEGER,
    repoCount: Number.MAX_SAFE_INTEGER,
    ciSeconds: minutes * 60,
  });

  it("follow an edited PLANS and a new login, and write only what differs", async () => {
    await withUsage((sql) => {
      // Given no plan: the default, with no fact needed.
      UsageOps.followPlan(sql, payer(plans(500)));
      expect(UsageOps.limitsOf(sql)).toEqual(free(500));
      const before = totalChanges(sql);
      UsageOps.followPlan(sql, payer(plans(500)));
      expect(totalChanges(sql)).toBe(before);
      UsageOps.followPlan(sql, payer(plans(2000)));
      expect(UsageOps.limitsOf(sql)).toEqual(free(2000));
      UsageOps.followPlan(sql, payer(plans(2000), "lisa"));
      expect(UsageOps.limitsOf(sql)).toEqual(free(2000, "lisa"));
    });
  });

  it("are the plan it was given while PLANS has it, else the default, whichever that is", async () => {
    await withUsage((sql) => {
      const none = payer(plans(500));
      UsageOps.assignPlan(sql, none, "paid");
      expect(UsageOps.limitsOf(sql)).toMatchObject({
        plan: "paid",
        ciSeconds: 180_000,
      });
      const gone = payer(
        plans(500, {
          plans: { free: { label: "Free", limits: { ciMinutes: 500 } } },
        }),
      );
      UsageOps.followPlan(sql, gone);
      expect(UsageOps.limitsOf(sql)).toEqual(free(500));
      // Back in PLANS, it's the account's again.
      UsageOps.followPlan(sql, none);
      expect(UsageOps.limitsOf(sql)).toMatchObject({ plan: "paid" });
      // Never given one: it moves with the default.
      UsageOps.assignPlan(sql, none, null);
      expect(UsageOps.limitsOf(sql)).toEqual(free(500));
      UsageOps.followPlan(sql, payer(plans(500, { default: "paid" })));
      expect(UsageOps.limitsOf(sql)).toMatchObject({ plan: "paid" });
    });
  });

  it("are none with PLANS unset, and stay as they were when it can't be read", async () => {
    await withUsage((sql) => {
      // Nothing worked out yet and nothing to read: refused nothing.
      UsageOps.followPlan(sql, payer("{"));
      expect(UsageOps.limitsOf(sql).unlimited).toBe(true);
      UsageOps.assignPlan(sql, payer(plans(500)), "free");
      UsageOps.followPlan(sql, payer("{"));
      expect(UsageOps.limitsOf(sql)).toEqual(free(500));
      UsageOps.followPlan(sql, payer(""));
      expect(UsageOps.limitsOf(sql)).toEqual({ unlimited: true, plan: "free" });
      UsageOps.followPlan(sql, payer(plans(500)));
      expect(UsageOps.limitsOf(sql)).toEqual(free(500));
    });
  });

  it("keep the plan a row from before usage/11 holds, and make no row on a new object", async () => {
    for (const stored of [true, false]) {
      next += 1;
      await runInDurableObject(
        env.RepoDomain.getByName("usage-" + String(next)),
        (_instance: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const at10 = UsageSql.migrations.filter((m) => m.version <= 10);
          applyAspectMigrations(state.storage, [
            ...QueueSql.migrations,
            ...at10,
          ]);
          if (stored)
            sql
              .exec(
                "INSERT INTO limits (id, unlimited, plan, grace, storage_bytes, repo_count, ci_seconds) VALUES (1, 0, 'paid', 1.1, 1, 1, 1) RETURNING id",
              )
              .one();
          applyAspectMigrations(state.storage, [
            ...QueueSql.migrations,
            ...UsageSql.migrations,
          ]);
          expect(
            sql.exec("SELECT plan, assigned FROM limits").toArray(),
          ).toEqual(stored ? [{ plan: "paid", assigned: "paid" }] : []);
        },
      );
    }
  });
});

describe("usage", () => {
  it("reads the largest repositories only for a refusal, and only those, however many are the same size", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      for (let repoId = 1; repoId <= 200; repoId++)
        sql.exec(
          "INSERT INTO usage_repos (repo_id, bytes) VALUES (?, 4096)",
          repoId,
        );
      expect(
        rowsRead(sql, (counted) => {
          expect(UsageOps.largestRepos(counted)).toHaveLength(3);
        }),
      ).toBeLessThanOrEqual(4);
      UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1, use: "push" },
        () => {
          throw new Error("a push that fits reads no repository");
        },
        NOW,
      );
    });
  });

  it("reserves under the limit, warning at 80%", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const first = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 100_000_000, use: "push" },
        () => [],
        NOW,
      );
      expect(first.reservationId).toMatch(ID);
      expect(first.warnings).toEqual([]);
      const second = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 750_000_000, use: "artifact" },
        () => [],
        NOW,
      );
      expect(second.reservationId).toMatch(ID);
      expect(second.reservationId).not.toBe(first.reservationId);
      expect(second.warnings).toEqual([{ limit: "storage", level: 80 }]);
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(850_000_000);
    });
  });

  it("holds room for every use, the table admitting each", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      for (const use of USES)
        expect(
          UsageOps.reserve(sql, { repoId: 1, bytes: 1_000, use }, () => [], NOW)
            .reservationId,
        ).toMatch(ID);
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(
        1_000 * USES.length,
      );
    });
  });

  it("refuses past limit × grace, 403 over-limit naming the largest repositories", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 600_000_000);
      store(sql, 2, 300_000_000);
      // 900 MB stored; refusing starts at 1.1 GB, so 150 MB fits (with a 100% warning) and 300 MB doesn't.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 150_000_000, use: "push" },
          () => [],
          NOW,
        ).warnings,
      ).toEqual([{ limit: "storage", level: 100 }]);
      const largest = [
        { name: "mona/small", bytes: 1_000 },
        { name: "mona/kiosk", bytes: 600_000_000 },
        { name: "mona/docs", bytes: 300_000_000 },
        { name: "mona/tiny", bytes: 5_000 },
      ];
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 100_000_000, use: "release-asset" },
          () => largest,
          NOW,
        ),
      );
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "This release asset upload would add 100 MB to mona's 1.05 GB of storage, past 1.1 GB, " +
          "where the Free plan (1 GB) refuses new storage. To store it, free space by deleting releases, " +
          "artifacts or caches you no longer need, or repositories (largest: mona/kiosk 600 MB, mona/docs 300 MB, " +
          "mona/tiny 5 kB; a deleted one counts until it's deleted for good, in 90 days or when you do it sooner), " +
          "or upgrade. Nothing of it was kept.",
      );
      // The same, for a program.
      expect(e.planLimit).toEqual({
        code: "storage_limit",
        account: "mona",
        plan: "free",
        used: 1_050_000_000,
        included: GB,
        refusedAt: 1_100_000_000,
        setBy: "plan",
        until: null,
        page: "https://githost.test/settings/billing",
      });
      // Nothing was held by the refusal.
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(150_000_000);
    });
  });

  it("holds what's left for a push of unknown size, never refusing it for its guess", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 1_090_000_000);
      // 10 MB left before 1.1 GB: a chunked push's 16 MiB guess holds those 10 MB, and the commit
      // asks for anything more with the size it stored (git-receive.ts commitChecked).
      const held = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 16 * 1024 * 1024, use: "push", guess: true },
        () => [],
        NOW,
      );
      expect(held.bytes).toBe(10_000_000);
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(10_000_000);
      // It stored 25 MB: the rest is refused naming the push's size and what was stored before it.
      const rest = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 15_000_000, use: "push", along: 10_000_000 },
          () => [],
          NOW,
        ),
      );
      expect(rest.message).toContain(
        "This push would add 25 MB to mona's 1.09 GB of storage, past 1.1 GB",
      );
      // Room held by that guess isn't storage: another small chunked push started meanwhile holds
      // nothing and isn't refused for it. The first stores 1 MB and settles; the second's commit
      // then asks for its 1 MB, and both land.
      const second = UsageOps.reserve(
        sql,
        { repoId: 2, bytes: 16 * 1024 * 1024, use: "push", guess: true },
        () => [],
        NOW,
      );
      expect(second.bytes).toBe(0);
      UsageOps.settle(
        sql,
        {
          repoId: 1,
          reservationId: held.reservationId,
          stored: { bytes: 1_091_000_000, at: at++ },
        },
        NOW,
      );
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 1_000_000, use: "push", along: second.bytes },
          () => [],
          NOW,
        ).bytes,
      ).toBe(1_000_000);
    });
  });

  it("gives what nobody chose to bring only the room before warnings start, and a push after it still goes through", async () => {
    const spare = {
      repoId: 1,
      bytes: 500_000_000,
      use: "push",
      guess: true,
      spare: true,
      fetching: true,
    } as const;
    const push = { repoId: 2, bytes: 200_000_000, use: "push" } as const;
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 600_000_000);
      // What another push holds is that push's.
      UsageOps.reserve(sql, { ...push, bytes: 100_000_000 }, () => [], NOW);
      const held = UsageOps.reserve(sql, spare, () => [], NOW);
      expect(held.bytes).toBe(99_999_999);
      expect(held.warnings).toEqual([]);
      // It took all of that: nobody hears a thing, and there's still room for a push.
      expect(
        UsageOps.settle(
          sql,
          {
            repoId: 1,
            reservationId: held.reservationId,
            stored: { bytes: 699_999_999, at: at++ },
          },
          NOW,
        ),
      ).toBeNull();
      expect(UsageOps.reserve(sql, push, () => [], NOW).bytes).toBe(push.bytes);
    });
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 800_000_000);
      expect(
        thrown(() => UsageOps.reserve(sql, spare, () => [], NOW)).message,
      ).toContain("no spare room");
      expect(UsageOps.reserve(sql, push, () => [], NOW).bytes).toBe(push.bytes);
    });
    // Without a limit, all it asks for.
    await withUsage((sql) => {
      store(sql, 1, 800_000_000);
      expect(UsageOps.reserve(sql, spare, () => [], NOW).bytes).toBe(
        spare.bytes,
      );
    });
  });

  it("refuses a guess once what's stored is past the limit, and a counted push past it at its commit", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 1_100_000_000);
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 16 * 1024 * 1024, use: "push", guess: true },
          () => [],
          NOW,
        ),
      );
      expect(e.message).toContain("so pushes and uploads are refused");
    });
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 700_000_000);
      // A counted push under 80% holds nothing, and says so: its commit asks for all it stored.
      const held = UsageOps.reserve(
        sql,
        {
          repoId: 1,
          bytes: 16 * 1024 * 1024,
          use: "push",
          guess: true,
          counted: true,
        },
        () => [],
        NOW,
      );
      expect(held).toMatchObject({ reservationId: "", bytes: 0 });
      const rest = thrown(() =>
        UsageOps.reserve(
          sql,
          {
            repoId: 1,
            bytes: 500_000_000,
            use: "push",
            along: held.bytes,
            counted: true,
          },
          () => [],
          NOW,
        ),
      );
      expect(rest.message).toContain(
        "This push would add 500 MB to mona's 700 MB of storage, past 1.1 GB",
      );
    });
  });

  it("refuses any push once storage is at where refusing starts", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      UsageOps.settle(
        sql,
        { repoId: 1, stored: { bytes: 1_100_000_000, at: 1 } },
        NOW,
      );
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 0, use: "push" },
          () => [{ name: "mona/kiosk", bytes: 1_100_000_000 }],
          NOW,
        ),
      );
      expect(e.type).toBe("over-limit");
      expect(e.message).toContain(
        "past 1.1 GB, so pushes and uploads are refused",
      );
      expect(e.message).toContain(
        "(largest: mona/kiosk 1.1 GB; a deleted one counts until",
      );
      // A create's slot alone takes no storage.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 0, use: "push", repo: true },
          () => [],
          NOW,
        ).reservationId,
      ).toMatch(ID);
      // Deleting branches adds nothing and is a way to free some.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 0, use: "push", deletes: true },
          () => [],
          NOW,
        ).reservationId,
      ).toMatch(ID);
    });
  });

  it("says where storage stands from 80%, by what's stored and never by what's held", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const push = (bytes: number) =>
        UsageOps.reserve(sql, { repoId: 1, bytes, use: "push" }, () => [], NOW)
          .notice;
      store(sql, 1, 700_000_000);
      expect(push(200_000_000)).toBeUndefined();
      expect(push(0)).toBeUndefined();
      const stored = { bytes: 820_000_000, at: at++ };
      UsageOps.settle(sql, { repoId: 1, stored }, NOW);
      expect(push(0)).toBe(
        "storage 820 MB of 1 GB (82%) on the Free plan. Over 1.1 GB, pushes and uploads are " +
          "refused. Free space or upgrade: https://githost.test/settings/billing",
      );
    });
  });

  it("answers a crossing of 80% and of 100% once each, and again only after going back under", async () => {
    await withUsage((sql) => {
      let total = 0;
      const add = (bytes: number) => {
        total += bytes;
        return again();
      };
      const again = () =>
        UsageOps.settle(
          sql,
          { repoId: 1, stored: { bytes: total, at: total } },
          NOW,
        )?.level ?? null;
      expect(add(100_000_000)).toBeNull();
      UsageOps.setLimits(sql, null, FREE);
      expect(add(600_000_000)).toBeNull();
      expect(add(100_000_000)).toBe(80);
      expect(again()).toBeNull();
      expect(add(50_000_000)).toBeNull();
      expect(add(150_000_000)).toBe(100);
      // Under 100% again, and under 80%: what was told is settled, each time.
      const some = { bytes: 850_000_000, at: 1.5 * GB };
      expect(
        UsageOps.settle(sql, { repoId: 1, stored: some }, NOW),
      ).toMatchObject({ level: 0, used: 850_000_000, included: GB });
      const freed = { bytes: 700_000_000, at: 2 * GB };
      expect(
        UsageOps.settle(sql, { repoId: 1, stored: freed }, NOW),
      ).toMatchObject({ level: 0, used: 700_000_000 });
      const back = { bytes: 1.2 * GB, at: 3 * GB };
      expect(
        UsageOps.settle(sql, { repoId: 1, stored: back }, NOW)?.level,
      ).toBe(100);
    });
  });

  it("settles storage once a repository leaves for good (githost#868)", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 500_000_000);
      store(sql, 2, 400_000_000);
      expect(UsageOps.forget(sql, 2)).toMatchObject({
        level: 0,
        used: 500_000_000,
        included: GB,
      });
      expect(UsageOps.forget(sql, 2)).toBeNull();
      expect(UsageOps.forget(sql, 1)).toBeNull();
    });
  });

  it("settles what a new plan eases, and tells a CI level again once it's crossed again (githost#868)", async () => {
    await withUsage((sql) => {
      const period = UsageOps.periodOf(NOW);
      const charge = (chargeKey: string, seconds: number) =>
        UsageOps.ciCharge(sql, { chargeKey, period, seconds }, NOW).notice
          ?.level;
      const move = (limits: Usage.Limits) => {
        const before = UsageOps.limitsOf(sql);
        UsageOps.setLimits(sql, null, limits);
        return UsageOps.eased(sql, before, NOW);
      };
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 900_000_000);
      expect(charge("a", FREE.ciSeconds)).toBe(100);
      const minutes = Math.ceil(FREE.ciSeconds / 60);
      // Twice as much of both: under 80% of each now.
      const twice = {
        ...FREE,
        label: "Pro",
        storageBytes: 2 * GB,
        ciSeconds: 2 * FREE.ciSeconds,
      };
      expect(move(twice)).toEqual([
        {
          metric: "storage",
          period,
          used: 900_000_000,
          included: 2 * GB,
          plan: "Pro",
        },
        {
          metric: "ci",
          period,
          used: minutes,
          included: 2 * minutes,
          plan: "Pro",
        },
      ]);
      expect(move(twice)).toEqual([]);
      expect(charge("b", Math.ceil(0.7 * FREE.ciSeconds))).toBe(80);
      // Limits one and not the other; then nothing.
      const { NO_LIMIT } = PlanConfig;
      expect(move({ ...twice, ciSeconds: NO_LIMIT })).toMatchObject([
        { metric: "ci", included: null },
      ]);
      // Tighter again: nothing's eased.
      expect(move(FREE)).toEqual([]);
      expect(move({ unlimited: true, plan: "self-host" })).toMatchObject([
        { metric: "storage", included: null, plan: "self-host" },
      ]);
    });
  });

  it("never refuses or warns when unlimited, nor before any plan", async () => {
    await withUsage((sql) => {
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 50 * GB, use: "cache-entry", repo: true },
          () => [],
          NOW,
        ).warnings,
      ).toEqual([]);
      UsageOps.setLimits(sql, null, { unlimited: true, plan: "self-host" });
      store(sql, 1, 100 * GB);
      UsageOps.ciCharge(
        sql,
        { chargeKey: "k", period: "2026-12", seconds: 10_000_000 },
        NOW,
      );
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 100 * GB, use: "push" },
          () => [],
          NOW,
        ).warnings,
      ).toEqual([]);
      expect(UsageOps.ciAdmit(sql, { repoId: 1 }, NOW)).toEqual({
        warnings: [],
      });
      expect(UsageOps.usage(sql, NOW).limits).toEqual({
        unlimited: true,
        plan: "self-host",
      });
    });
  });

  it("sets what a repository tells, releasing the reservation, however often it's told", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const { reservationId } = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1_000_000, use: "push" },
        () => [],
        NOW,
      );
      const body = {
        repoId: 1,
        reservationId,
        stored: { bytes: 900_000, at: 5 },
      };
      UsageOps.settle(sql, body, NOW);
      UsageOps.settle(sql, body, NOW);
      const u = UsageOps.usage(sql, NOW).usage;
      expect(u.storageBytes).toBe(900_000);
      expect(u.reservedBytes).toBe(0);
      expect(UsageOps.largestRepos(sql)).toEqual([
        { repoId: 1, bytes: 900_000 },
      ]);
      const settled = (b: Omit<Usage.SettleBody, "repoId">) => {
        UsageOps.settle(sql, { repoId: 1, ...b }, NOW);
        const { storageBytes, repoCount } = UsageOps.usage(sql, NOW).usage;
        return [storageBytes, repoCount, UsageOps.largestRepos(sql).length];
      };
      expect(settled({ id: "another", repos: 1 })).toEqual([900_000, 1, 1]);
      // A delete releases the slot and nothing else: the bytes are kept for a restore.
      expect(settled({ id: "delete-1", repos: -1 })).toEqual([900_000, 0, 1]);
      // What expires meanwhile comes off; gone for good, all that's left does, once.
      expect(settled({ stored: { bytes: 800_000, at: 6 } })).toEqual([
        800_000, 0, 1,
      ]);
      // A total told late, from before that, changes nothing.
      expect(settled({ stored: { bytes: 900_000, at: 5 } })).toEqual([
        800_000, 0, 1,
      ]);
      for (let i = 0; i < 2; i++)
        expect(settled({ gone: true })).toEqual([0, 0, 0]);
    });
  });

  it("releases an abandoned reservation when it expires", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      UsageOps.reserve(
        sql,
        { repoId: 1, bytes: GB, use: "push" },
        () => [],
        NOW,
      );
      expect(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 200_000_000, use: "push" },
          () => [],
          NOW,
        ),
      ).toThrow(HttpError);
      const later = NOW + UsageOps.RESERVATION_TTL_MS;
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(0);
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 200_000_000, use: "push" },
          () => [],
          later,
        ).reservationId,
      ).toMatch(ID);
    });
  });

  it("reads what's reserved as one row, releasing what expired a few at a time", async () => {
    await withUsage((sql) => {
      const reserve = (repoId: number, now: number) =>
        UsageOps.reserve(
          sql,
          { repoId, bytes: 1_000, use: "push", repo: true },
          () => [],
          now,
        );
      const first = reserve(1, NOW).reservationId;
      for (let i = 2; i <= 25; i++) reserve(i, NOW);
      /** What the rows still held add up to, beside the total the meters read. */
      const held = () =>
        sql
          .exec<{ bytes: number; repos: number }>(
            "SELECT COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(repo), 0) AS repos FROM reservations WHERE held = 1",
          )
          .one();
      const queued = () =>
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'usage/expired'",
          )
          .one().n;
      expect(held()).toEqual({ bytes: 25_000, repos: 25 });
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(25_000);
      // All 25 expire together: a reading releases ten, writes no more than they and the total
      // and the queue's message, and leaves the rest to usage/expired.
      const later = NOW + UsageOps.RESERVATION_TTL_MS;
      const before = totalChanges(sql);
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(15_000);
      expect(totalChanges(sql) - before).toBeLessThanOrEqual(10 + 1 + 1);
      expect(held()).toEqual({ bytes: 15_000, repos: 15 });
      expect(queued()).toBe(1);
      // A reservation made meanwhile holds until it's settled, and is counted beside them.
      const { reservationId } = reserve(26, later);
      UsageOps.releaseExpired(sql, later, UsageOps.PRUNE_PAGE);
      expect(held()).toEqual({ bytes: 1_000, repos: 1 });
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(1_000);
      // A settle after its reservation expired takes nothing off twice; one held, only its own.
      UsageOps.settle(
        sql,
        { repoId: 1, reservationId: first, stored: { bytes: 900, at: 1 } },
        later,
      );
      UsageOps.settle(
        sql,
        { repoId: 26, reservationId, stored: { bytes: 900, at: 2 } },
        later,
      );
      expect(held()).toEqual({ bytes: 0, repos: 0 });
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(0);
      UsageOps.prune(sql, later + UsageOps.KEEP_MS);
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(0);
    });
  });

  it("totals what reservations from before usage/9 hold, the expired ones left out", async () => {
    next += 1;
    const stub = env.RepoDomain.getByName(
      "usage-" + String(next),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        applyAspectMigrations(state.storage, [
          ...QueueSql.migrations,
          ...UsageSql.migrations.filter((m) => m.version < 9),
        ]);
        const now = Date.now();
        const insert = (bytes: number, repo: number, expiresAt: number) =>
          sql.exec(
            "INSERT INTO reservations (repo_id, bytes, repo, use_kind, created_at, expires_at) VALUES (1, ?, ?, 'push', ?, ?)",
            bytes,
            repo,
            expiresAt - UsageOps.RESERVATION_TTL_MS,
            expiresAt,
          );
        insert(1_000, 1, now + 60_000);
        insert(2_000, 0, now + 60_000);
        insert(4_000, 1, now - 60_000);
        applyAspectMigrations(state.storage, [
          ...QueueSql.migrations,
          ...UsageSql.migrations,
        ]);
        expect(UsageSql.selectReserved(sql)).toEqual({
          bytes: 3_000,
          repos: 1,
        });
        expect(UsageOps.usage(sql, now).usage.reservedBytes).toBe(3_000);
      },
    );
  });

  it("counts a settle that comes after its reservation expired, once", async () => {
    await withUsage((sql) => {
      const { reservationId } = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1_000, use: "push" },
        () => [],
        NOW,
      );
      const later = NOW + UsageOps.RESERVATION_TTL_MS + 1;
      UsageOps.prune(sql, later);
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(0);
      for (let i = 0; i < 2; i++) {
        UsageOps.settle(
          sql,
          { repoId: 1, reservationId, stored: { bytes: 900, at: 1 } },
          later,
        );
        expect(UsageOps.usage(sql, later).usage.storageBytes).toBe(900);
      }
      // One nothing settles is forgotten with the ids, after the keep.
      UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1_000, use: "push" },
        () => [],
        NOW,
      );
      UsageOps.prune(sql, later + UsageOps.KEEP_MS);
      expect(
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM reservations").one()
          .n,
      ).toBe(0);
    });
  });

  it("starts a counted repository's row at no bytes, for what it stores later", async () => {
    await withUsage((sql) => {
      const { reservationId } = UsageOps.reserve(
        sql,
        { repoId: 4, bytes: 0, use: "push", repo: true },
        () => [],
        NOW,
      );
      UsageOps.settle(
        sql,
        { repoId: 4, reservationId, stored: { bytes: 0, at: 0 } },
        NOW,
      );
      expect(
        sql.exec("SELECT repo_id AS repoId, bytes FROM usage_repos").toArray(),
      ).toEqual([{ repoId: 4, bytes: 0 }]);
    });
  });

  it("writes one row to reserve a push and three to settle it, and one when it stored nothing", async () => {
    await withUsage((sql) => {
      let total = 0;
      const push = (bytes: number): [number, number] => {
        total += bytes;
        const a = totalChanges(sql);
        const { reservationId } = UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 1_000, use: "push" },
          () => [],
          NOW,
        );
        const b = totalChanges(sql);
        UsageOps.settle(
          sql,
          { repoId: 1, reservationId, stored: { bytes: total, at: 1 + total } },
          NOW,
        );
        return [b - a, totalChanges(sql) - b];
      };
      // Statements' rows; the meter adds each index entry (tests/system/rows-actions.ts). The
      // reservation and its settle each move the total of what's reserved, a row.
      expect(push(900)).toEqual([2, 4]);
      expect(push(800)).toEqual([2, 4]);
      expect(push(0)).toEqual([2, 2]);
    });
  });

  it("holds no room for a push whose bytes are counted, until it would pass 80%", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const reserve = (bytes: number, counted: boolean): string =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes, use: "push", counted },
          () => [],
          NOW,
        ).reservationId;
      const before = totalChanges(sql);
      expect(reserve(1_000, true)).toBe("");
      expect(totalChanges(sql)).toBe(before);
      // A wiki's push isn't counted: the Tenant hears no facts from it, so it's held and settled.
      expect(reserve(1_000, false)).toMatch(ID);
      expect(reserve(0.8 * GB, true)).toMatch(ID);
    });
  });

  it("sets a repository's total as its facts tell it, whichever way it comes last", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const bytes = (): number => UsageOps.usage(sql, NOW).usage.storageBytes;
      UsageOps.told(sql, 1, { bytes: 500, at: 1 });
      const before = totalChanges(sql);
      expect(UsageOps.told(sql, 1, { bytes: 500, at: 1 })).toBeNull();
      expect(totalChanges(sql)).toBe(before);
      expect(bytes()).toBe(500);
      // One told with a reservation has it all too, and the facts that come after add nothing.
      const { reservationId } = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 300, use: "push" },
        () => [],
        NOW,
      );
      const stored = { bytes: 800, at: 2 };
      for (let i = 0; i < 2; i++)
        UsageOps.settle(sql, { repoId: 1, reservationId, stored }, NOW);
      UsageOps.told(sql, 1, stored);
      UsageOps.told(sql, 1, { bytes: 500, at: 1 });
      expect(bytes()).toBe(800);
      // Gone from this payer, it counts nothing; told again, all of it.
      UsageOps.forget(sql, 1);
      expect(bytes()).toBe(0);
      expect(UsageOps.largestRepos(sql)).toEqual([]);
      UsageOps.told(sql, 1, stored);
      expect(bytes()).toBe(800);
      // The crossing of 80% is told once.
      expect(UsageOps.told(sql, 1, { bytes: 0.8 * GB, at: 3 })).toMatchObject({
        level: 80,
      });
      expect(UsageOps.told(sql, 1, { bytes: 0.8 * GB + 9, at: 4 })).toBeNull();
    });
  });

  it("counts repositories at create, refusing at the limit", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      for (const repoId of [1, 2]) {
        const { reservationId } = UsageOps.reserve(
          sql,
          { repoId, bytes: 0, use: "push", repo: true },
          () => [],
          NOW,
        );
        // Settled without `repos`: the reservation's slot counts.
        UsageOps.settle(
          sql,
          { repoId, reservationId, stored: { bytes: 0, at: 0 } },
          NOW,
        );
      }
      // The third is held (and warned at 100%), the fourth refused while it is.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 3, bytes: 0, use: "push", repo: true },
          () => [],
          NOW,
        ).warnings,
      ).toEqual([{ limit: "repos", level: 100 }]);
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 4, bytes: 0, use: "push", repo: true },
          () => [],
          NOW,
        ),
      );
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "mona owns 3 repositories, as many as the Free plan allows. Delete one you no longer need, or upgrade.",
      );
      expect(UsageOps.usage(sql, NOW).usage.repoCount).toBe(2);
    });
  });

  it("refuses a new CI dispatch past limit × grace", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      UsageOps.ciCharge(
        sql,
        { chargeKey: "run:1", period: "2026-12", seconds: 60_000 },
        NOW,
      );
      expect(UsageOps.ciAdmit(sql, { repoId: 1 }, NOW)).toEqual({
        warnings: [{ limit: "ci", level: 100 }],
      });
      UsageOps.ciCharge(
        sql,
        { chargeKey: "run:2", period: "2026-12", seconds: 6_000 },
        NOW,
      );
      const e = thrown(() => UsageOps.ciAdmit(sql, { repoId: 1 }, NOW));
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "mona has used 1100 CI minutes in December, past 1100 (the Free plan includes 1000), " +
          "so no workflow job starts on githost's machines until January 1 (UTC). Upgrade to run sooner. " +
          "Jobs already running finish; pushes, clones and the API keep working.",
      );
      // An agent's or a codespace's machine is refused alike, from the same minutes.
      expect(UsageOps.machineMinutesRefusal(sql, NOW)).toMatchObject({
        status: 403,
        type: "over-limit",
        message:
          "mona has used 1100 minutes of machine time and CI in December, past 1100 " +
          "(the Free plan includes 1000), so no agent or codespace starts on githost's machines " +
          "until January 1 (UTC). Upgrade to run sooner. What's already running goes on, and " +
          "nothing saved is lost.",
        planLimit: {
          code: "ci_minutes_limit",
          account: "mona",
          setBy: "plan",
          used: 1100,
          included: 1000,
          refusedAt: 1100,
          until: Date.UTC(2027, 0, 1),
        },
      });
      expect(
        UsageOps.machineMinutesRefusal(sql, Date.UTC(2027, 0, 1)),
      ).toBeNull();
      // A new period starts fresh.
      expect(
        UsageOps.ciAdmit(sql, { repoId: 1 }, Date.UTC(2027, 0, 1)),
      ).toEqual({ warnings: [] });
    });
  });

  it("charges CI once per key, in its period, with each notice once", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      const charge = {
        chargeKey: "run:1",
        period: "2026-12",
        seconds: 49_999.2,
      };
      expect(UsageOps.ciCharge(sql, charge, NOW)).toEqual({
        applied: 50_000,
        fresh: true,
        notice: { period: "2026-12", level: 80 },
      });
      expect(UsageOps.ciCharge(sql, charge, NOW)).toEqual({
        applied: 0,
        fresh: false,
        notice: null,
      });
      // A late charge for last month counts there, not in this period.
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:0", period: "2026-11", seconds: 30_000 },
          NOW,
        ),
      ).toEqual({ applied: 30_000, fresh: true, notice: null });
      expect(UsageOps.usage(sql, NOW).usage.ciSeconds).toBe(50_000);
      expect(UsageOps.usage(sql, Date.UTC(2026, 10, 30)).usage.ciSeconds).toBe(
        30_000,
      );
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:2", period: "2026-12", seconds: 10_000 },
          NOW,
        ).notice,
      ).toEqual({ period: "2026-12", level: 100 });
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:3", period: "2026-12", seconds: 10 },
          NOW,
        ).notice,
      ).toBeNull();
    });
  });

  it("records engine seconds once by id, never limited", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, { ...FREE, ciSeconds: 0 });
      UsageOps.recordEngine(sql, { id: "push-1", seconds: 90.5 }, NOW);
      UsageOps.recordEngine(sql, { id: "push-1", seconds: 90.5 }, NOW);
      UsageOps.recordEngine(sql, { id: "push-2", seconds: 30 }, NOW);
      expect(UsageOps.usage(sql, NOW).usage.engineSeconds).toBe(121);
    });
  });

  it("answers limits, counters and warnings", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, null, FREE);
      store(sql, 1, 900_000);
      UsageOps.settle(sql, { repoId: 1, id: "create-1", repos: 1 }, NOW);
      UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1_000, use: "push" },
        () => [],
        NOW,
      );
      const answer: Usage.UsageAnswer = UsageOps.usage(sql, NOW);
      expect(answer).toEqual({
        limits: FREE,
        usage: {
          storageBytes: 900_000,
          reservedBytes: 1_000,
          repoCount: 1,
          ciSeconds: 0,
          period: "2026-12",
          engineSeconds: 0,
        },
        warnings: [],
      });
    });
  });

  it("refuses a malformed body with 400 contract", async () => {
    await withUsage((sql) => {
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: -1, use: "push" },
          () => [],
          NOW,
        ),
      );
      expect(e.status).toBe(400);
      expect(e.type).toBe("contract");
    });
  });
});
