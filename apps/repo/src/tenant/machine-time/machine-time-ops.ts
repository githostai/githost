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
import { USAGE_AGENTS, type UsageAgent } from "@githost/lib/inbound";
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
    if (micros > 0)
      MachineTimeSql.addSpent(sql, periodOf(from), s.agentId, micros);
  }
  if (s.end) MachineTimeSql.deleteMachine(sql, s.runnerId);
  else if (running !== undefined)
    MachineTimeSql.putMachine(sql, { ...running, chargedTo: s.to });
}

/** This month's use and limit. `runners` hold a place now (places-sql.ts). */
function state(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): MachineTime.State {
  const period = periodOf(now);
  const start = monthStart(now);
  const machines = MachineTimeSql.selectMachines(sql, runners);
  const going = machines.reduce(
    (sum, m) => sum + costOf(now - Math.max(m.chargedTo, start), rates[m.size]),
    0,
  );
  return {
    period,
    endsAt: monthEnd(now),
    limitMicros: MachineTimeSql.selectLimit(sql),
    usedMicros: MachineTimeSql.selectSpent(sql, period) + going,
    running: machines.length,
    rates,
  };
}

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
  if (MachineTimeSql.selectLimit(sql) === null) return null;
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

/** What its people are told, once a limit a level each month: how much was used, and by which agents most. */
interface Notice {
  readonly period: string;
  readonly level: 80 | 100;
  readonly used: number;
  readonly included: number;
  readonly agents: readonly UsageAgent[];
}

/**
 * The notice due now, if the month's use is past 80% or 100% of its limit and that wasn't told. In the
 * caller's transaction, which queues it. A row for each agent that ran this month is read only then.
 */
function noticeDue(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): Notice | null {
  const limit = MachineTimeSql.selectLimit(sql);
  // At $0 nothing runs, and there's nothing to come near.
  if (limit === null || limit === 0) return null;
  const { period, usedMicros } = state(sql, runners, rates, now);
  const level =
    usedMicros >= limit ? 100 : usedMicros >= limit * 0.8 ? 80 : null;
  if (level === null || !MachineTimeSql.raiseNoticed(sql, period, level))
    return null;
  const byAgent = new Map(
    MachineTimeSql.selectSpend(sql, period).map((a) => [a.id, a.micros]),
  );
  for (const m of MachineTimeSql.selectMachines(sql, runners))
    byAgent.set(
      m.agentId,
      (byAgent.get(m.agentId) ?? 0) +
        costOf(now - Math.max(m.chargedTo, monthStart(now)), rates[m.size]),
    );
  return {
    period,
    level,
    used: usedMicros,
    included: limit,
    agents: [...byAgent]
      .map(([id, micros]) => ({ id, micros }))
      .toSorted((a, b) => b.micros - a.micros)
      .slice(0, USAGE_AGENTS),
  };
}

const dollars = (micros: number): string => "$" + (micros / 1e6).toFixed(2);

/** Once the month's limit is reached nothing new starts on a cloud machine: the 403 that says so. */
function refusal(
  sql: SqlStorage,
  runners: readonly string[],
  rates: MachineTime.Rates,
  now: number,
): HttpError | null {
  if (MachineTimeSql.selectLimit(sql) === null) return null;
  const s = state(sql, runners, rates, now);
  const { limitMicros, endsAt } = s;
  if (limitMicros === null || !reached(s)) return null;
  return new HttpError({
    status: 403,
    type: "machine-limit",
    message:
      "this account's cloud machines have reached their limit for the month, " +
      dollars(limitMicros) +
      ", so no agent or codespace starts on one until " +
      new Date(endsAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
      }) +
      " (UTC), or until whoever runs this githost raises it. Agents on your own computer aren't counted",
  });
}

/** Set the most a month may cost. A new limit is heard of anew, at 80% of it and at it. */
function setLimit(
  sql: SqlStorage,
  set: MachineTime.LimitSet,
  now: number,
): void {
  if (set.limitMicros === MachineTimeSql.selectLimit(sql)) return;
  MachineTimeSql.putLimit(sql, set.limitMicros);
  MachineTimeSql.clearNoticed(sql, periodOf(now));
}

export {
  MAX_LIMIT,
  charge,
  hold,
  limitedAt,
  noticeDue,
  ratesOf,
  reached,
  refusal,
  release,
  setLimit,
  state,
};
