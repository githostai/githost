// The machine-time aspect's ops over real DO SQL (as places.test.ts): what a payer's cloud machines
// cost in a month, and when nothing new starts on one.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as MachineTimeOps from "../src/tenant/machine-time/machine-time-ops.ts";
import * as MachineTimeSql from "../src/tenant/machine-time/machine-time-sql.ts";

const T0 = Date.UTC(2026, 11, 15, 12);
const HOUR = 3600_000;
const RATES = MachineTimeOps.ratesOf('{"standard-1": 0.1, "standard-4": 0.4}');
const SMALL = { agentId: 7, size: "standard-1" } as const;
const LARGE = { agentId: 8, size: "standard-4" } as const;

let next = 0;

async function withMachines(fn: (sql: SqlStorage) => void): Promise<void> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "machine-time-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MachineTimeSql.migrations);
      fn(state.storage.sql);
    },
  );
}

const used = (sql: SqlStorage, runners: readonly string[], at: number) =>
  MachineTimeOps.state(sql, runners, RATES, at).usedMicros;

describe("machine time", () => {
  it("counts what runs now, and a charge moves it without changing the sum", async () => {
    await withMachines((sql) => {
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.hold(sql, "b", LARGE, true, T0);
      expect(used(sql, ["a", "b"], T0 + HOUR)).toBe(500_000);
      const stretch = { runnerId: "a", ...SMALL, from: T0, to: T0 + HOUR };
      MachineTimeOps.charge(sql, { ...stretch, end: false }, RATES);
      expect(used(sql, ["a", "b"], T0 + HOUR)).toBe(500_000);
      // A renewal starts nothing afresh.
      MachineTimeOps.hold(sql, "a", SMALL, false, T0 + 2 * HOUR);
      expect(used(sql, ["a", "b"], T0 + 2 * HOUR)).toBe(1_000_000);
      const last = { ...stretch, from: T0 + HOUR, to: T0 + 2 * HOUR };
      MachineTimeOps.charge(sql, { ...last, end: true }, RATES);
      expect(used(sql, ["b"], T0 + 2 * HOUR)).toBe(1_000_000);
      expect(used(sql, ["b"], T0 + 3 * HOUR)).toBe(1_400_000);
    });
  });

  it("stops counting one whose place ran out, and charges it when its end is heard", async () => {
    await withMachines((sql) => {
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(used(sql, [], T0 + HOUR)).toBe(0);
      MachineTimeOps.charge(
        sql,
        { runnerId: "a", ...SMALL, from: T0, to: T0 + HOUR, end: true },
        RATES,
      );
      expect(used(sql, [], T0 + 2 * HOUR)).toBe(100_000);
    });
  });

  it("charges the size it started at, though the next start asked for another", async () => {
    await withMachines((sql) => {
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.charge(
        sql,
        {
          runnerId: "a",
          agentId: 7,
          size: "standard-4",
          from: T0,
          to: T0 + HOUR,
          end: true,
        },
        RATES,
      );
      expect(used(sql, [], T0 + HOUR)).toBe(100_000);
    });
  });

  it("gives each month its own part of a stretch across its turn", async () => {
    await withMachines((sql) => {
      const turn = Date.UTC(2027, 0, 1);
      MachineTimeOps.hold(sql, "a", SMALL, true, turn - HOUR);
      // Before it's charged, the new month counts from its own start.
      expect(used(sql, ["a"], turn + HOUR)).toBe(100_000);
      MachineTimeOps.charge(
        sql,
        {
          runnerId: "a",
          ...SMALL,
          from: turn - HOUR,
          to: turn + 2 * HOUR,
          end: true,
        },
        RATES,
      );
      expect(used(sql, [], turn - 1)).toBe(100_000);
      expect(used(sql, [], turn + 2 * HOUR)).toBe(200_000);
    });
  });

  it("refuses a start at the limit, and allows one when it's raised, lifted, or the month turns", async () => {
    await withMachines((sql) => {
      const start = (at: number) => () => {
        const refused = MachineTimeOps.refusal(sql, ["a"], RATES, at);
        if (refused !== null) throw refused;
      };
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(start(T0 + 100 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, { limitMicros: 1_000_000 }, T0);
      expect(start(T0 + 10 * HOUR - 60_000)).not.toThrow();
      expect(start(T0 + 10 * HOUR)).toThrow(
        /reached their limit for the month, \$1\.00, .* until January 1 \(UTC\)/,
      );
      MachineTimeOps.setLimit(sql, { limitMicros: 2_000_000 }, T0);
      expect(start(T0 + 10 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, { limitMicros: 0 }, T0);
      expect(start(T0)).toThrow(/\$0\.00/);
      MachineTimeOps.setLimit(sql, { limitMicros: null }, T0);
      expect(start(T0 + 100 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, { limitMicros: 1_000_000 }, T0);
      expect(start(Date.UTC(2027, 0, 1, 1))).not.toThrow();
    });
  });

  it("says when the limit will be reached, since when once it is, and forgets when it's raised", async () => {
    await withMachines((sql) => {
      const at = (now: number) =>
        MachineTimeOps.limitedAt(sql, ["a", "b"], RATES, now);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(at(T0)).toBeNull();
      MachineTimeOps.setLimit(sql, { limitMicros: 1_000_000 }, T0);
      expect(at(T0)).toBe(T0 + 10 * HOUR);
      expect(at(T0 + HOUR)).toBe(T0 + 10 * HOUR);
      // Another starts: sooner. $0.80 is left at $0.50 an hour.
      MachineTimeOps.hold(sql, "b", LARGE, true, T0 + 2 * HOUR);
      expect(at(T0 + 2 * HOUR)).toBe(T0 + 3.6 * HOUR);
      // Seen reached: from then on that's when it was.
      expect(at(T0 + 4 * HOUR)).toBe(T0 + 4 * HOUR);
      expect(at(T0 + 5 * HOUR)).toBe(T0 + 4 * HOUR);
      MachineTimeOps.setLimit(sql, { limitMicros: 100_000_000 }, T0);
      expect(at(T0 + 5 * HOUR)).toBe(T0 + 5 * HOUR + 196.6 * HOUR);
      // Not this month.
      MachineTimeOps.setLimit(sql, { limitMicros: 900_000_000 }, T0);
      expect(at(T0 + 5 * HOUR)).toBeNull();
    });
  });

  it("tells once at 80% and once at each limit, naming who used the most", async () => {
    await withMachines((sql) => {
      const due = (now: number) =>
        MachineTimeOps.noticeDue(sql, ["a", "b"], RATES, now);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.hold(sql, "b", LARGE, true, T0);
      expect(due(T0 + 9 * HOUR)).toBeNull();
      MachineTimeOps.setLimit(sql, { limitMicros: 5_000_000 }, T0);
      expect(due(T0 + 7 * HOUR)).toBeNull();
      expect(due(T0 + 8 * HOUR)).toEqual({
        period: "2026-12",
        level: 80,
        used: 4_000_000,
        included: 5_000_000,
        agents: [
          { id: 8, micros: 3_200_000 },
          { id: 7, micros: 800_000 },
        ],
      });
      expect(due(T0 + 9 * HOUR)).toBeNull();
      expect(due(T0 + 10 * HOUR)).toMatchObject({ level: 100 });
      // Set to what it is: nothing new to hear.
      MachineTimeOps.setLimit(sql, { limitMicros: 5_000_000 }, T0);
      expect(due(T0 + 10 * HOUR)).toBeNull();
      // Raised: told again as they come near it, and at it.
      MachineTimeOps.setLimit(sql, { limitMicros: 10_000_000 }, T0);
      expect(due(T0 + 11 * HOUR)).toBeNull();
      expect(due(T0 + 16 * HOUR)).toMatchObject({ level: 80 });
      expect(due(T0 + 20 * HOUR)).toMatchObject({ level: 100 });
    });
  });

  it("keeps one waiting that was refused again while it was being told", async () => {
    await withMachines((sql) => {
      MachineTimeSql.putWait(sql, "a");
      MachineTimeSql.putWait(sql, "b");
      const told = MachineTimeSql.selectWaits(sql, 20);
      expect(told.map((w) => w.runnerId)).toEqual(["a", "b"]);
      MachineTimeSql.putWait(sql, "b");
      MachineTimeSql.deleteWaits(sql, told);
      expect(MachineTimeSql.selectWaits(sql, 20)).toEqual([
        { runnerId: "b", refused: 2 },
      ]);
    });
  });

  it("reads the operator's rates, and refuses ones it can't read", () => {
    expect(RATES["standard-4"]).toBe(400_000);
    // Left out: Cloudflare's price for the size, busy for the whole hour.
    expect(MachineTimeOps.ratesOf("")).toEqual({
      "standard-1": 74_016,
      "standard-2": 129_024,
      "standard-3": 220_032,
      "standard-4": 401_040,
    });
    for (const raw of [
      "{",
      "[]",
      '{"standard-9": 1}',
      '{"standard-1": "1"}',
      '{"standard-1": -1}',
    ])
      expect(() => MachineTimeOps.ratesOf(raw)).toThrow(/MACHINE_RATES/);
  });
});
