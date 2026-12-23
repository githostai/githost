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
import * as PlacesOps from "../src/tenant/places/places-ops.ts";
import * as PlacesSql from "../src/tenant/places/places-sql.ts";
import { MIGRATIONS } from "../src/tenant/tenant-domain.ts";

const T0 = Date.UTC(2026, 11, 15, 12);
const HOUR = 3600_000;
const PAYER = {
  login: "ann",
  organization: false,
  page: "https://githost.test/settings/billing",
};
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
      applyAspectMigrations(state.storage, MIGRATIONS);
      fn(state.storage.sql);
    },
  );
}

const used = (sql: SqlStorage, at: number) =>
  MachineTimeOps.state(sql, RATES, at).usedMicros;

describe("machine time", () => {
  it("counts what runs now, and a charge moves it without changing the sum", async () => {
    await withMachines((sql) => {
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.hold(sql, "b", LARGE, true, T0);
      expect(used(sql, T0 + HOUR)).toBe(500_000);
      const stretch = { runnerId: "a", ...SMALL, from: T0, to: T0 + HOUR };
      MachineTimeOps.charge(sql, { ...stretch, end: false }, RATES, T0 + HOUR);
      expect(used(sql, T0 + HOUR)).toBe(500_000);
      // A renewal starts nothing afresh.
      MachineTimeOps.hold(sql, "a", SMALL, false, T0 + 2 * HOUR);
      expect(used(sql, T0 + 2 * HOUR)).toBe(1_000_000);
      const last = { ...stretch, from: T0 + HOUR, to: T0 + 2 * HOUR };
      MachineTimeOps.charge(sql, { ...last, end: true }, RATES, T0 + 2 * HOUR);
      expect(used(sql, T0 + 2 * HOUR)).toBe(1_000_000);
      expect(used(sql, T0 + 3 * HOUR)).toBe(1_400_000);
    });
  });

  it("stops counting one whose place ran out, and charges it when its end is heard", async () => {
    await withMachines((sql) => {
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      PlacesOps.ask(
        sql,
        { kind: "session", holder: "a", holds: [], wants: ["a"] },
        T0,
      );
      expect(used(sql, T0 + 10 * 60_000)).toBe(16_667);
      // Its lease runs out with nobody heard from: the next call takes it, and its machine, out.
      const { gone, more } = PlacesOps.lapse(sql, "session", T0 + HOUR);
      expect({ gone, more }).toEqual({ gone: ["a"], more: false });
      MachineTimeOps.release(sql, gone, T0 + HOUR);
      expect(used(sql, T0 + HOUR)).toBe(0);
      MachineTimeOps.charge(
        sql,
        { runnerId: "a", ...SMALL, from: T0, to: T0 + HOUR, end: true },
        RATES,
        T0 + HOUR,
      );
      expect(used(sql, T0 + 2 * HOUR)).toBe(100_000);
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
        T0 + HOUR,
      );
      expect(used(sql, T0 + HOUR)).toBe(100_000);
    });
  });

  it("gives each month its own part of a stretch across its turn", async () => {
    await withMachines((sql) => {
      const turn = Date.UTC(2027, 0, 1);
      MachineTimeOps.hold(sql, "a", SMALL, true, turn - HOUR);
      // Before it's charged, the new month counts from its own start.
      expect(used(sql, turn + HOUR)).toBe(100_000);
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
        turn + 2 * HOUR,
      );
      expect(used(sql, turn - 1)).toBe(100_000);
      expect(used(sql, turn + 2 * HOUR)).toBe(200_000);
    });
  });

  it("refuses a start at the limit, and allows one when it's raised, lifted, or the month turns", async () => {
    await withMachines((sql) => {
      const start = (at: number) => () => {
        const refused = MachineTimeOps.refusal(sql, RATES, PAYER, "agent", at);
        if (refused !== null) throw refused;
      };
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(start(T0 + 100 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 1_000_000 }, T0);
      expect(start(T0 + 10 * HOUR - 60_000)).not.toThrow();
      expect(start(T0 + 10 * HOUR)).toThrow(
        /reached their limit for the month, \$1\.00, .* until January 1 \(UTC\)/,
      );
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 2_000_000 }, T0);
      expect(start(T0 + 10 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 0 }, T0);
      expect(start(T0)).toThrow(/\$0\.00/);
      MachineTimeOps.setLimit(sql, "site", { limitMicros: null }, T0);
      expect(start(T0 + 100 * HOUR)).not.toThrow();
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 1_000_000 }, T0);
      expect(start(Date.UTC(2027, 0, 1, 1))).not.toThrow();
    });
  });

  it("says when the limit will be reached, since when once it is, and forgets when it's raised", async () => {
    await withMachines((sql) => {
      const at = (now: number) => MachineTimeOps.limitedAt(sql, RATES, now);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(at(T0)).toBeNull();
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 1_000_000 }, T0);
      expect(at(T0)).toBe(T0 + 10 * HOUR);
      expect(at(T0 + HOUR)).toBe(T0 + 10 * HOUR);
      // Another starts: sooner. $0.80 is left at $0.50 an hour.
      MachineTimeOps.hold(sql, "b", LARGE, true, T0 + 2 * HOUR);
      expect(at(T0 + 2 * HOUR)).toBe(T0 + 3.6 * HOUR);
      // Seen reached: from then on that's when it was.
      expect(at(T0 + 4 * HOUR)).toBe(T0 + 4 * HOUR);
      expect(at(T0 + 5 * HOUR)).toBe(T0 + 4 * HOUR);
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 100_000_000 }, T0);
      expect(at(T0 + 5 * HOUR)).toBe(T0 + 5 * HOUR + 196.6 * HOUR);
      // Not this month.
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 900_000_000 }, T0);
      expect(at(T0 + 5 * HOUR)).toBeNull();
    });
  });

  it("tells once at 80% and once at each limit, naming who used the most", async () => {
    await withMachines((sql) => {
      const due = (now: number) => MachineTimeOps.noticeDue(sql, RATES, now);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.hold(sql, "b", LARGE, true, T0);
      expect(due(T0 + 9 * HOUR)).toBeNull();
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 5_000_000 }, T0);
      expect(due(T0 + 7 * HOUR)).toBeNull();
      expect(due(T0 + 8 * HOUR)).toEqual({
        period: "2026-12",
        level: 80,
        used: 4_000_000,
        included: 5_000_000,
        // Who used the most is as charged, and neither has been yet.
        agents: [],
      });
      expect(due(T0 + 9 * HOUR)).toBeNull();
      expect(due(T0 + 10 * HOUR)).toMatchObject({ level: 100 });
      // Set to what it is: nothing new to hear.
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 5_000_000 }, T0);
      expect(due(T0 + 10 * HOUR)).toBeNull();
      // Raised: told again as they come near it, and at it.
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 10_000_000 }, T0);
      expect(due(T0 + 11 * HOUR)).toBeNull();
      expect(due(T0 + 16 * HOUR)).toMatchObject({ level: 80 });
      expect(due(T0 + 20 * HOUR)).toMatchObject({ level: 100 });
    });
  });

  it("holds to the lower of the site's limit and the account's own, and says whose it is", async () => {
    await withMachines((sql) => {
      const site = (limitMicros: number | null) =>
        MachineTimeOps.setLimit(sql, "site", { limitMicros }, T0);
      const own = (limitMicros: number | null) =>
        MachineTimeOps.setLimit(sql, "own", { limitMicros }, T0);
      const limits = () => {
        const s = MachineTimeOps.state(sql, RATES, T0);
        return [s.siteLimitMicros, s.ownLimitMicros, s.limitMicros];
      };
      const said = () =>
        MachineTimeOps.refusal(sql, RATES, PAYER, "agent", T0 + 20 * HOUR)
          ?.message;
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      own(1_000_000);
      expect(limits()).toEqual([null, 1_000_000, 1_000_000]);
      expect(said()).toMatch(
        /cloud machines have reached their limit for the month, \$1\.00, which the account set itself, .* or until it's raised in the account's settings/,
      );
      site(2_000_000);
      expect(limits()).toEqual([2_000_000, 1_000_000, 1_000_000]);
      expect(said()).toMatch(/\$1\.00, which the account set itself/);
      // Its own raised past the site's: the site's holds, as it does when they're the same.
      for (const micros of [9_000_000, 2_000_000]) {
        own(micros);
        expect(limits()).toEqual([2_000_000, micros, 2_000_000]);
        expect(said()).toMatch(
          /\$2\.00, so .* until whoever runs this githost raises it/,
        );
      }
      own(null);
      expect(limits()).toEqual([2_000_000, null, 2_000_000]);
      site(null);
      expect(limits()).toEqual([null, null, null]);
      expect(said()).toBeUndefined();
    });
  });

  it("tells again only when what holds changes", async () => {
    await withMachines((sql) => {
      const due = () => MachineTimeOps.noticeDue(sql, RATES, T0 + 9 * HOUR);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 1_000_000 }, T0);
      expect(due()).toMatchObject({ level: 80, included: 1_000_000 });
      // The site's, above it: nothing new holds.
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 5_000_000 }, T0);
      expect(due()).toBeNull();
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 1_100_000 }, T0);
      expect(due()).toMatchObject({ level: 80, included: 1_100_000 });
    });
  });

  it("lists who used the most as charged, a person's own codespace by its name", async () => {
    await withMachines((sql) => {
      const space = { codespace: "harbor-3-x7", size: "standard-4" } as const;
      const most = (at: number) => {
        const m = MachineTimeOps.most(sql, RATES, at);
        return { most: m.most, more: m.more };
      };
      expect(most(T0)).toEqual({ most: [], more: false });
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      MachineTimeOps.hold(sql, "c", space, true, T0);
      MachineTimeOps.charge(
        sql,
        { runnerId: "c", ...space, from: T0, to: T0 + HOUR, end: false },
        RATES,
        T0 + HOUR,
      );
      const charged = {
        most: [{ codespace: "harbor-3-x7", micros: 400_000 }],
        more: false,
      };
      // The month counts what runs since its last charge; the list joins it when it's charged.
      expect(most(T0 + 2 * HOUR)).toEqual(charged);
      expect(used(sql, T0 + 2 * HOUR)).toBe(1_000_000);
      // What was charged stays, once its machine and its name are gone.
      MachineTimeOps.release(sql, ["c"], T0 + 2 * HOUR);
      expect(most(T0 + 2 * HOUR)).toEqual(charged);
      // Told of by its name too.
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 500_000 }, T0);
      expect(MachineTimeOps.noticeDue(sql, RATES, T0 + 2 * HOUR)).toMatchObject(
        {
          level: 100,
          agents: [{ codespace: "harbor-3-x7", micros: 400_000 }],
        },
      );
    });
  });

  it("counts a workflow's jobs in the month and its limit, lists each workflow, and tells a refused job who can raise it (#919)", async () => {
    await withMachines((sql) => {
      const job = (
        path: string,
        size: "standard-1" | "standard-4",
        ms: number,
      ) =>
        MachineTimeOps.chargeJob(
          sql,
          "2026-12",
          { repoId: 5, path, name: path + "!", size, ms },
          RATES,
        );
      job("push.yml", "standard-4", 2 * HOUR);
      job("push.yml", "standard-1", HOUR);
      job("gate.yml", "standard-1", HOUR);
      MachineTimeOps.hold(sql, "a", SMALL, true, T0);
      expect(used(sql, T0 + HOUR)).toBe(1_100_000);
      const { most } = MachineTimeOps.most(sql, RATES, T0 + HOUR);
      const row = { repoId: 5, repo: null };
      expect(most).toEqual([
        {
          ...row,
          path: "push.yml",
          name: "push.yml!",
          jobs: 2,
          ms: 3 * HOUR,
          micros: 900_000,
        },
        {
          ...row,
          path: "gate.yml",
          name: "gate.yml!",
          jobs: 1,
          ms: HOUR,
          micros: 100_000,
        },
      ]);
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 1_000_000 }, T0);
      expect(MachineTimeOps.noticeDue(sql, RATES, T0)).toMatchObject({
        level: 100,
        agents: [
          { workflow: "push.yml", repo: null, micros: 900_000 },
          { workflow: "gate.yml", repo: null, micros: 100_000 },
        ],
      });
      // Anybody who reads the repository reads the check: it has no amount in it.
      const said = (payer: typeof PAYER) =>
        MachineTimeOps.refusal(sql, RATES, payer, "job", T0)?.message ?? "";
      expect(said(PAYER)).toMatch(
        /until January 1 \(UTC\), or until ann raises it/,
      );
      expect(said({ ...PAYER, organization: true })).toMatch(
        /until an owner of ann raises it/,
      );
      MachineTimeOps.setLimit(sql, "site", { limitMicros: 1 }, T0);
      expect(said(PAYER)).toMatch(/until whoever runs this githost raises it/);
      // $0 is still $0 next month: only raising it starts anything.
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 0 }, T0);
      expect(said(PAYER)).toMatch(/starts on one until ann raises it/);
      expect(said(PAYER)).not.toContain("$");
      // Nor does an agent or a codespace, and nobody is given a day (#974).
      const agent = MachineTimeOps.refusal(sql, RATES, PAYER, "agent", T0);
      expect(agent?.message).toMatch(
        /starts on one until it's raised in the account's settings\./,
      );
      expect(agent?.planLimit?.until).toBeNull();
      MachineTimeOps.setLimit(sql, "own", { limitMicros: 1 }, T0);
      expect(
        MachineTimeOps.refusal(sql, RATES, PAYER, "agent", T0)?.planLimit
          ?.until,
      ).toBe(Date.UTC(2027, 0, 1));
    });
  });

  it("reads no more for who used the most however many used some", async () => {
    await withMachines((sql) => {
      for (let i = 0; i < 150; i++)
        MachineTimeSql.addSpent(
          sql,
          "2026-12",
          { agentId: 1000 + i, size: "standard-1" },
          10_000 + i,
        );
      const m = MachineTimeOps.most(sql, RATES, T0 + HOUR);
      expect(m.most).toHaveLength(MachineTimeOps.MAX_MOST);
      expect(m.more).toBe(true);
      expect(m.most[0]).toEqual({ agentId: 1149, micros: 10_149 });
      const reads = sql.exec(
        "SELECT agent_id FROM machine_spend WHERE period = '2026-12' ORDER BY micros DESC LIMIT 3",
      );
      reads.toArray();
      expect(reads.rowsRead).toBe(3);
    });
  });

  it("reads what runs now in a row a size, however many run", async () => {
    await withMachines((sql) => {
      for (let i = 0; i < 60; i++)
        MachineTimeOps.hold(
          sql,
          "r" + String(i),
          i % 2 === 0 ? SMALL : LARGE,
          true,
          T0,
        );
      // 30 at $0.10 an hour and 30 at $0.40.
      expect(used(sql, T0 + HOUR)).toBe(15_000_000);
      expect(MachineTimeOps.state(sql, RATES, T0 + HOUR).running).toBe(60);
      const reads = sql.exec("SELECT size FROM machine_running");
      reads.toArray();
      expect(reads.rowsRead).toBe(2);
      // Taken out one by one, they add up to nothing again.
      MachineTimeOps.release(
        sql,
        Array.from({ length: 60 }, (_, i) => "r" + String(i)),
        T0 + HOUR,
      );
      expect(used(sql, T0 + HOUR)).toBe(0);
      expect(MachineTimeOps.state(sql, RATES, T0 + HOUR).running).toBe(0);
    });
  });

  it("keeps what runs right across the month's turn, before and after the totals change", async () => {
    await withMachines((sql) => {
      const turn = Date.UTC(2027, 0, 1);
      MachineTimeOps.hold(sql, "a", SMALL, true, turn - HOUR);
      // Another starts in the new month, so the totals are written in it.
      MachineTimeOps.hold(sql, "b", SMALL, true, turn + HOUR / 2);
      expect(used(sql, turn + HOUR)).toBe(150_000);
      // a is charged across the turn: each month gets its part, and the new month's sum stays.
      MachineTimeOps.charge(
        sql,
        {
          runnerId: "a",
          ...SMALL,
          from: turn - HOUR,
          to: turn + HOUR,
          end: false,
        },
        RATES,
        turn + HOUR,
      );
      expect(used(sql, turn + HOUR)).toBe(150_000);
      expect(used(sql, turn + 2 * HOUR)).toBe(350_000);
    });
  });

  it("builds what runs now from the machines whose places hold, on a Tenant from before it, and takes out the rest", async () => {
    next += 1;
    const stub = env.RepoDomain.getByName(
      "machine-time-" + String(next),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const before = MachineTimeSql.migrations.filter((m) => m.version < 4);
        applyAspectMigrations(state.storage, [
          ...PlacesSql.migrations,
          ...before,
        ]);
        const { sql } = state.storage;
        const now = Date.now();
        // A session's place is named for its runner, the string its machine is kept under.
        for (const [runnerId, until] of [
          ["held", now + 600_000],
          ["ran-out", now - 1],
        ] as const)
          sql.exec(
            "INSERT INTO places (kind, holder, name, until) VALUES ('session', ?, ?, ?)",
            runnerId,
            runnerId,
            until,
          );
        for (const runnerId of ["held", "ran-out", "no-place"])
          sql.exec(
            "INSERT INTO machines (runner_id, agent_id, size, charged_to) VALUES (?, 7, 'standard-1', ?)",
            runnerId,
            now - 60_000,
          );
        applyAspectMigrations(state.storage, [
          ...PlacesSql.migrations,
          ...MachineTimeSql.migrations,
        ]);
        expect(
          sql.exec("SELECT runner_id AS id FROM machines").toArray(),
        ).toEqual([{ id: "held" }]);
        const start = Date.UTC(
          new Date(now).getUTCFullYear(),
          new Date(now).getUTCMonth(),
          1,
        );
        expect(
          sql
            .exec(
              "SELECT size, machines, charged_sum AS chargedSum FROM machine_running",
            )
            .toArray(),
        ).toEqual([
          {
            size: "standard-1",
            machines: 1,
            chargedSum: Math.max(now - 60_000, start),
          },
        ]);
      },
    );
  });

  it("tells people again who heard of the limit before it held workflows, and settles it if it's raised first (#919)", async () => {
    next += 1;
    const stub = env.RepoDomain.getByName(
      "machine-time-" + String(next),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        applyAspectMigrations(
          state.storage,
          MIGRATIONS.filter(
            (m) => m.aspect !== "machine-time" || m.version < 6,
          ),
        );
        // Told in December that it's used up, and in November of nothing.
        sql.exec(
          "INSERT INTO machine_months (period, micros, noticed) VALUES ('2026-11', 5, 0), ('2026-12', 1000000, 100)",
        );
        sql.exec(
          "INSERT INTO machine_own_limit (k, micros) VALUES (1, 1000000)",
        );
        applyAspectMigrations(state.storage, MIGRATIONS);
        expect(MachineTimeOps.noticeDue(sql, RATES, T0)).toMatchObject({
          period: "2026-12",
          level: 100,
        });
        expect(MachineTimeOps.noticeDue(sql, RATES, T0)).toBeNull();
        sql.exec("UPDATE machine_months SET noticed = 1 WHERE noticed = 100");
        // What they were told before still stands to be settled.
        expect(MachineTimeSql.clearNoticed(sql, "2026-12")).toBe(true);
        expect(MachineTimeSql.clearNoticed(sql, "2026-11")).toBe(false);
      },
    );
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
