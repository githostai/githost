// The machine-time aspect's logic, run inside the payer's Tenant. Synchronous SQL with no await, so
// each call is atomic in the object.
//
// What a month used is what was charged in it, and what the machines running now cost since they were
// last charged (the engine charges a running one each hour, and the rest as it ends). So the number is
// current without a call from a running machine, and a charge moves money from one part to the other
// without changing the sum. A workflow's job is charged once, as it ends, and isn't in it until then. What runs now is read from its totals by size (machine_running), a few
// rows however many run; a machine leaves them when it ends or when its place goes (places-ops.ts). A stretch is charged at the rate of the size the machine started at, and
// what's charged never changes when a rate does.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  isAgentSize,
  AGENT_SIZES,
  AGENT_SIZE_DISK,
  AGENT_SIZE_MEMORY,
  AGENT_SIZE_VCPU,
  type AgentSize,
} from "@githost/lib/agent-size";
import { USAGE_AGENTS, type UsageBy } from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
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
  MachineTimeSql.putMachine(
    sql,
    { runnerId, ...machine, chargedTo: now },
    monthStart(now),
  );
}

/** These runners' places went, given back or run out: their machines count no more. */
function release(
  sql: SqlStorage,
  runnerIds: readonly string[],
  now: number,
): void {
  for (const runnerId of runnerIds)
    MachineTimeSql.deleteMachine(sql, runnerId, monthStart(now));
}

/**
 * Charge a stretch, in the transaction that took its key, so once. One across a month's turn is
 * split there, each month at its own.
 */
function charge(
  sql: SqlStorage,
  s: MachineTime.Stretch,
  rates: MachineTime.Rates,
  now: number,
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
  if (s.end) MachineTimeSql.deleteMachine(sql, s.runnerId, monthStart(now));
  else if (running !== undefined)
    MachineTimeSql.putMachine(
      sql,
      // Never past now, so a row written this month holds no time after it (machine-time-sql.ts).
      { ...running, chargedTo: Math.min(s.to, now) },
      monthStart(now),
    );
}

/** Charge a workflow's finished job to the month it's told in, in the transaction that took its key, so once. */
function chargeJob(
  sql: SqlStorage,
  period: string,
  job: MachineTime.Job,
  rates: MachineTime.Rates,
): void {
  MachineTimeSql.addJob(sql, period, job, costOf(job.ms, rates[job.size]));
}

/** What runs now by size, with each rate: what it costs an hour, and since it was last charged. */
function runningOf(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  now: number,
): {
  readonly machines: number;
  readonly hourly: number;
  readonly going: number;
} {
  let machines = 0;
  let hourly = 0;
  let going = 0;
  for (const r of MachineTimeSql.selectRunning(sql, monthStart(now))) {
    if (!isAgentSize(r.size) || r.machines === 0) continue;
    machines += r.machines;
    hourly += r.machines * rates[r.size];
    going += costOf(r.machines * now - r.chargedSum, rates[r.size]);
  }
  return { machines, hourly, going };
}

/** This month's use and limit, what runs now included. */
function state(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  now: number,
): MachineTime.State {
  const period = periodOf(now);
  const { machines, going } = runningOf(sql, rates, now);
  return {
    period,
    endsAt: monthEnd(now),
    ...limitsOf(sql),
    usedMicros: MachineTimeSql.selectSpent(sql, period) + going,
    running: machines,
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
  rates: MachineTime.Rates,
  now: number,
): number | null {
  if (limitsOf(sql).limitMicros === null) return null;
  const s = state(sql, rates, now);
  const since = MachineTimeSql.selectReachedAt(sql, s.period);
  if (reached(s)) {
    if (since === null) MachineTimeSql.setReachedAt(sql, s.period, now);
    return since ?? now;
  }
  if (since !== null) MachineTimeSql.setReachedAt(sql, s.period, null);
  const { hourly } = runningOf(sql, rates, now);
  if (s.limitMicros === null || hourly === 0) return null;
  const at =
    now + Math.ceil(((s.limitMicros - s.usedMicros) * HOUR_MS) / hourly);
  return at < s.endsAt ? at : null;
}

/** The most that `most` lists. */
const MAX_MOST = 100;

/**
 * Who used the most in the month of `now`, at most `limit`, by index, as last charged: what runs now
 * joins it when it's charged, within the hour.
 */
function mostOf(
  sql: SqlStorage,
  limit: number,
  now: number,
): { readonly most: readonly MachineTime.Used[]; readonly more: boolean } {
  const all = MachineTimeSql.selectMost(sql, periodOf(now), limit + 1)
    .filter((u) => u.micros > 0)
    .toSorted((a, b) => b.micros - a.micros);
  return {
    most: all.slice(0, limit).map((u) =>
      "path" in u
        ? {
            ...u,
            repo: DirectorySql.selectRepo(sql, u.repoId)?.name ?? null,
          }
        : u,
    ),
    more: all.length > limit,
  };
}

/** The month, with who used the most of it. */
function most(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  now: number,
): MachineTime.Most {
  return { ...state(sql, rates, now), ...mostOf(sql, MAX_MOST, now) };
}

/** What one workflow used in the month of `now`, each job as it ended; null when it used none. */
const workflow = (
  sql: SqlStorage,
  repoId: number,
  path: string,
  now: number,
): MachineTime.WorkflowUse | null =>
  MachineTimeSql.selectWorkflow(sql, periodOf(now), repoId, path);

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
 * caller's transaction, which queues it. Who used the most is read only then. A limit of $0 is due only
 * once a workflow's run was `refused` at it: whoever set it may not expect their checks to fail.
 */
function noticeDue(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  now: number,
  refused = false,
): Notice | null {
  const limit = limitsOf(sql).limitMicros;
  // At $0 nothing runs, and there's nothing to come near.
  if (limit === null || (limit === 0 && !refused)) return null;
  const { period, usedMicros } = state(sql, rates, now);
  const level =
    usedMicros >= limit ? 100 : usedMicros >= limit * 0.8 ? 80 : null;
  if (level === null || !MachineTimeSql.raiseNoticed(sql, period, level))
    return null;
  return {
    period,
    level,
    used: usedMicros,
    included: limit,
    agents: mostOf(sql, USAGE_AGENTS, now).most.map((u) => {
      const { micros } = u;
      if ("agentId" in u) return { id: u.agentId, micros };
      if ("codespace" in u) return { codespace: u.codespace, micros };
      return { workflow: u.path, repo: u.repo, micros };
    }),
  };
}

const dollars = (micros: number): string => "$" + (micros / 1e6).toFixed(2);

/** Whose machines they are, and where an account's own limit is raised. */
interface Payer {
  readonly login: string;
  readonly organization: boolean;
  readonly page: string;
}

/** What would start on the machine: an agent or a codespace, or a workflow's job. */
type Starts = "agent" | "job";

/**
 * What a refused job says. Anybody who can read the repository reads it, so it names no amount; and
 * whoever pushed may not be who can raise the limit, so it names who is.
 */
const jobRefused = (
  payer: Payer,
  {
    site,
    until,
  }: { readonly site: boolean; readonly until: string | undefined },
): string =>
  payer.login +
  "'s cloud machines have reached their limit for the month, so no workflow job starts on one until " +
  (until === undefined ? "" : until + " (UTC), or until ") +
  (site
    ? "whoever runs this githost"
    : payer.organization
      ? "an owner of " + payer.login
      : payer.login) +
  " raises it. Re-run this then. Jobs on a computer of your own (runs-on: self-hosted) still run.";

/** Once the month's limit is reached nothing new starts on a cloud machine: the 403 that says whose it is. */
function refusal(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  payer: Payer,
  starts: Starts,
  now: number,
): HttpError | null {
  if (limitsOf(sql).limitMicros === null) return null;
  const s = state(sql, rates, now);
  const { limitMicros, siteLimitMicros, endsAt } = s;
  if (limitMicros === null || !reached(s)) return null;
  const site = limitMicros === siteLimitMicros;
  // $0 stays reached as the month turns.
  const lifts = limitMicros === 0 ? null : endsAt;
  const until =
    lifts === null
      ? undefined
      : new Date(lifts).toLocaleDateString("en-US", {
          timeZone: "UTC",
          month: "long",
          day: "numeric",
        });
  return new HttpError({
    status: 403,
    type: "over-limit",
    message:
      starts === "job"
        ? jobRefused(payer, { site, until })
        : "this account's cloud machines have reached their limit for the month, " +
          dollars(limitMicros) +
          (site ? "" : ", which the account set itself") +
          ", so no agent or codespace starts on one until " +
          (until === undefined ? "" : until + " (UTC), or until ") +
          (site
            ? "whoever runs this githost raises it"
            : "it's raised in the account's settings") +
          ". Agents on your own computer aren't counted",
    planLimit: {
      code: "machine_time_limit",
      account: payer.login,
      plan: null,
      setBy: site ? "site" : "account",
      used: s.usedMicros / 1e6,
      included: limitMicros / 1e6,
      refusedAt: limitMicros / 1e6,
      until: lifts,
      page: site ? null : payer.page,
    },
  });
}

/**
 * Set the most a month may cost. When that changes what holds, it's heard of anew, at 80% of it and at it.
 * Answers whether its people had been told of the one that held, which isn't true now.
 */
function setLimit(
  sql: SqlStorage,
  whose: MachineTimeSql.Whose,
  { limitMicros }: MachineTime.LimitSet,
  now: number,
): boolean {
  const held = limitsOf(sql).limitMicros;
  MachineTimeSql.putLimit(sql, whose, limitMicros);
  return (
    limitsOf(sql).limitMicros !== held &&
    MachineTimeSql.clearNoticed(sql, periodOf(now))
  );
}

export type { Starts };
export {
  MAX_LIMIT,
  MAX_MOST,
  charge,
  chargeJob,
  hold,
  limitedAt,
  monthEnd,
  most,
  noticeDue,
  ratesOf,
  refusal,
  release,
  setLimit,
  state,
  workflow,
};
