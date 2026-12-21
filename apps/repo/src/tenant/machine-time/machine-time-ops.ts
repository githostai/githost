// The machine-time aspect's logic, run inside the payer's Tenant. Synchronous SQL with no await, so
// each call is atomic in the object.
//
// What a month used is what was charged in it, and what the machines running now cost since they were
// last charged (the engine charges a running one each hour, and the rest as it ends). So the number is
// current without a call from a running machine, and a charge moves money from one part to the other
// without changing the sum. A stretch is charged at the rate of the size the machine started at, and
// what's charged never changes when a rate does.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  AGENT_SIZES,
  AGENT_SIZE_DISK,
  AGENT_SIZE_MEMORY,
  AGENT_SIZE_VCPU,
  type AgentSize,
} from "@githost/lib/agent-size";
import { USAGE_AGENTS, type UsageBy } from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import * as MachineTimeSql from "./machine-time-sql.ts";
import type * as MachineTime from "./machine-time.ts";

const HOUR_MS = 3600_000;
/** The most a limit may be, micro-dollars: a million dollars a month. */
const MAX_LIMIT = 1e12;

/**
 * What Cloudflare charges for an hour of a size with its CPU busy throughout, micro-dollars
 * (docs/selfhost/deploy.md has the prices): $0.000020 a vCPU-second, $0.0000025 a GiB-second of memory
 * and $0.00000007 a GB-second of disk. A machine that waits costs less, so a limit stops a little early
 * rather than late. What it sends out, charged by the GB, isn't in it.
 */
const listed = (size: AgentSize): number =>
  Math.round(
    3600 *
      (20 * AGENT_SIZE_VCPU[size] +
        (2.5 * AGENT_SIZE_MEMORY[size]) / 2 ** 30 +
        (0.07 * AGENT_SIZE_DISK[size]) / 1e9),
  );

/** Micro-dollars an hour by size, from MACHINE_RATES (dollars); what it leaves out is Cloudflare's price. */
function ratesOf(raw: string | undefined): MachineTime.Rates {
  let set: unknown = {};
  if (raw !== undefined && raw.trim() !== "")
    try {
      set = JSON.parse(raw);
    } catch {
      throw new Error("MACHINE_RATES is not JSON");
    }
  if (typeof set !== "object" || set === null || Array.isArray(set))
    throw new Error(
      "MACHINE_RATES must be an object of dollars an hour by size",
    );
  const given = new Map<string, unknown>(Object.entries(set));
  const rate = (size: AgentSize): number => {
    const usd = given.get(size);
    if (usd === undefined) return listed(size);
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
      throw new Error("MACHINE_RATES: " + size + " must be dollars an hour");
    return Math.round(usd * 1e6);
  };
  for (const size of given.keys())
    if (!(AGENT_SIZES as readonly string[]).includes(size))
      throw new Error("MACHINE_RATES: no size " + size);
  return {
    "standard-1": rate("standard-1"),
    "standard-2": rate("standard-2"),
    "standard-3": rate("standard-3"),
    "standard-4": rate("standard-4"),
  };
}

/** The month of `t`, "YYYY-MM" in UTC, as the usage aspect's periods are. */
const periodOf = (t: number): string => new Date(t).toISOString().slice(0, 7);

const monthStart = (t: number): number => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

const monthEnd = (t: number): number => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

const costOf = (ms: number, hourly: number): number =>
  Math.round((Math.max(0, ms) * hourly) / HOUR_MS);

/**
 * The two limits, and the one that holds: the lower, so an administrator's is never raised by an
 * account's own, and an account can hold itself to less.
 */
function limitsOf(
  sql: SqlStorage,
): Pick<
  MachineTime.State,
  "limitMicros" | "siteLimitMicros" | "ownLimitMicros"
> {
  const siteLimitMicros = MachineTimeSql.selectLimit(sql, "site");
  const ownLimitMicros = MachineTimeSql.selectLimit(sql, "own");
  return {
    limitMicros:
      siteLimitMicros === null || ownLimitMicros === null
        ? (siteLimitMicros ?? ownLimitMicros)
        : Math.min(siteLimitMicros, ownLimitMicros),
    siteLimitMicros,
    ownLimitMicros,
  };
}

/**
 * `runnerId`'s machine has a place, asked for with what it is: it counts from now, unless it's
 * counted already. A renewal changes nothing; a new start (`starts`) takes the size it starts at.
 */
function hold(
  sql: SqlStorage,
  runnerId: string,
  machine: MachineTime.Machine,
  starts: boolean,
  now: number,
): void {
  if (!starts && MachineTimeSql.selectMachine(sql, runnerId) !== undefined)
    return;
  MachineTimeSql.putMachine(sql, { runnerId, ...machine, chargedTo: now });
}

/** Its place went back: it counts no more. What it ran was charged as it ended. */
function release(sql: SqlStorage, runnerId: string): void {
  MachineTimeSql.deleteMachine(sql, runnerId);
}

/**
 * Charge a stretch, in the transaction that took its key, so once. One across a month's turn is
 * split there, each month at its own.
 */
function charge(
  sql: SqlStorage,
  s: MachineTime.Stretch,
  rates: MachineTime.Rates,
): void {
  const running = MachineTimeSql.selectMachine(sql, s.runnerId);
  const hourly = rates[running?.size ?? s.size];
  const turn = monthStart(s.to);
  const parts = [
    [s.from, Math.min(s.to, turn)],
    [Math.max(s.from, turn), s.to],
  ] as const;
  for (const [from, to] of parts) {
    const micros = costOf(to - from, hourly);
    if (micros > 0) MachineTimeSql.addSpent(sql, periodOf(from), s, micros);
  }
  if (s.end) MachineTimeSql.deleteMachine(sql, s.runnerId);
  else if (running !== undefined)
    MachineTimeSql.putMachine(sql, { ...running, chargedTo: s.to });
}

/** This month's use and limit, with `machines` running now. */
function stateOf(
  sql: SqlStorage,
  machines: readonly MachineTimeSql.Running[],
  rates: MachineTime.Rates,
  now: number,
): MachineTime.State {
  const period = periodOf(now);
  const start = monthStart(now);
  const going = machines.reduce(
    (sum, m) => sum + costOf(now - Math.max(m.chargedTo, start), rates[m.size]),
    0,
  );
  return {
    period,
    endsAt: monthEnd(now),
    ...limitsOf(sql),
    usedMicros: MachineTimeSql.selectSpent(sql, period) + going,
    running: machines.length,
    rates,
  };
}

/** The same, read. `runners` hold a place now (places-sql.ts). */
const state = (
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): MachineTime.State =>
  stateOf(sql, MachineTimeSql.selectMachines(sql, runners), rates, now);

/** Whether the month's limit is reached. */
const reached = (s: MachineTime.State): boolean =>
  s.limitMicros !== null && s.usedMicros >= s.limitMicros;

/**
 * When the month's limit is reached, ms: since when, if it is (kept from when it was first seen, so
 * what runs has its time to finish however the limit came to be reached), or when it will be at what
 * runs now; null when that isn't this month. In the caller's transaction.
 */
function limitedAt(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): number | null {
  if (limitsOf(sql).limitMicros === null) return null;
  const s = state(sql, runners, rates, now);
  const since = MachineTimeSql.selectReachedAt(sql, s.period);
  if (reached(s)) {
    if (since === null) MachineTimeSql.setReachedAt(sql, s.period, now);
    return since ?? now;
  }
  if (since !== null) MachineTimeSql.setReachedAt(sql, s.period, null);
  const hourly = MachineTimeSql.selectMachines(sql, runners).reduce(
    (sum, m) => sum + rates[m.size],
    0,
  );
  if (s.limitMicros === null || hourly === 0) return null;
  const at =
    now + Math.ceil(((s.limitMicros - s.usedMicros) * HOUR_MS) / hourly);
  return at < s.endsAt ? at : null;
}

/** The most that `most` lists. */
const MAX_MOST = 100;

const keyOf = (u: MachineTime.Used | MachineTime.Machine): string =>
  "agentId" in u ? String(u.agentId) : "codespace " + u.codespace;

/**
 * Who used the most in the month of `now`, at most `limit`, what runs now included. The most charged
 * come by index; one that runs now may have passed them since its last charge, so those are read too.
 */
function mostOf(
  sql: SqlStorage,
  machines: readonly MachineTimeSql.Running[],
  rates: MachineTime.Rates,
  limit: number,
  now: number,
): { readonly most: readonly MachineTime.Used[]; readonly more: boolean } {
  const period = periodOf(now);
  const by = new Map(
    [
      ...MachineTimeSql.selectMost(sql, period, limit + 1),
      ...MachineTimeSql.selectUsed(sql, period, machines),
    ].map((u) => [keyOf(u), u]),
  );
  for (const m of machines) {
    const micros =
      (by.get(keyOf(m))?.micros ?? 0) +
      costOf(now - Math.max(m.chargedTo, monthStart(now)), rates[m.size]);
    if (micros > 0)
      by.set(
        keyOf(m),
        "agentId" in m
          ? { agentId: m.agentId, micros }
          : { codespace: m.codespace, micros },
      );
  }
  return {
    most: [...by.values()]
      .toSorted((a, b) => b.micros - a.micros)
      .slice(0, limit),
    more: by.size > limit,
  };
}

/** The month, with who used the most of it. */
function most(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): MachineTime.Most {
  const machines = MachineTimeSql.selectMachines(sql, runners);
  return {
    ...stateOf(sql, machines, rates, now),
    ...mostOf(sql, machines, rates, MAX_MOST, now),
  };
}

/** What its people are told, once a limit a level each month: how much was used, and by whom most. */
interface Notice {
  readonly period: string;
  readonly level: 80 | 100;
  readonly used: number;
  readonly included: number;
  readonly agents: readonly UsageBy[];
}

/**
 * The notice due now, if the month's use is past 80% or 100% of its limit and that wasn't told. In the
 * caller's transaction, which queues it. Who used the most is read only then.
 */
function noticeDue(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): Notice | null {
  const limit = limitsOf(sql).limitMicros;
  // At $0 nothing runs, and there's nothing to come near.
  if (limit === null || limit === 0) return null;
  const machines = MachineTimeSql.selectMachines(sql, runners);
  const { period, usedMicros } = stateOf(sql, machines, rates, now);
  const level =
    usedMicros >= limit ? 100 : usedMicros >= limit * 0.8 ? 80 : null;
  if (level === null || !MachineTimeSql.raiseNoticed(sql, period, level))
    return null;
  return {
    period,
    level,
    used: usedMicros,
    included: limit,
    agents: mostOf(sql, machines, rates, USAGE_AGENTS, now).most.map((u) =>
      "agentId" in u
        ? { id: u.agentId, micros: u.micros }
        : { codespace: u.codespace, micros: u.micros },
    ),
  };
}

const dollars = (micros: number): string => "$" + (micros / 1e6).toFixed(2);

/** Once the month's limit is reached nothing new starts on a cloud machine: the 403 that says whose it is. */
function refusal(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): HttpError | null {
  if (limitsOf(sql).limitMicros === null) return null;
  const s = state(sql, runners, rates, now);
  const { limitMicros, siteLimitMicros, endsAt } = s;
  if (limitMicros === null || !reached(s)) return null;
  return new HttpError({
    status: 403,
    type: "machine-limit",
    message:
      "this account's cloud machines have reached their limit for the month, " +
      dollars(limitMicros) +
      (limitMicros === siteLimitMicros
        ? ""
        : ", which the account set itself") +
      ", so no agent or codespace starts on one until " +
      new Date(endsAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
      }) +
      " (UTC), or until " +
      (limitMicros === siteLimitMicros
        ? "whoever runs this githost raises it"
        : "it's raised in the account's settings") +
      ". Agents on your own computer aren't counted",
  });
}

/** Set the most a month may cost. When that changes what holds, it's heard of anew, at 80% of it and at it. */
function setLimit(
  sql: SqlStorage,
  whose: MachineTimeSql.Whose,
  { limitMicros }: MachineTime.LimitSet,
  now: number,
): void {
  const held = limitsOf(sql).limitMicros;
  MachineTimeSql.putLimit(sql, whose, limitMicros);
  if (limitsOf(sql).limitMicros !== held)
    MachineTimeSql.clearNoticed(sql, periodOf(now));
}

export {
  MAX_LIMIT,
  MAX_MOST,
  charge,
  hold,
  limitedAt,
  most,
  noticeDue,
  ratesOf,
  reached,
  refusal,
  release,
  setLimit,
  state,
};
