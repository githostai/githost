// The machine-time aspect's queued work: telling the runners whose agents wait on the month's limit
// that it's lifted, because it was raised or the month turned. A page at a time, each taken off the
// list once it has heard, so however many wait no run makes more than PAGE calls. And taking out the
// machines whose places ran out, where more ran out together than one call takes (places-ops.ts LAPSE).
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type { UsageNoticeMessage } from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as RunnerQueueClient from "../../runner-queue/runner-queue-client.ts";
import * as PlanConfig from "@githost/lib/plan-config";
import * as PlacesOps from "../places/places-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as UsageActor from "../usage/usage-actor.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import * as MachineTimeOps from "./machine-time-ops.ts";
import * as MachineTimeSql from "./machine-time-sql.ts";
import type * as MachineTime from "./machine-time.ts";

interface MachinesLiftedMessage {
  readonly type: "machines/lifted";
}

interface MachinesLapsedMessage {
  readonly type: "machines/lapsed";
}

type MachineTimeMessage = MachinesLiftedMessage | MachinesLapsedMessage;

/** Runners told in one run: what the Tenant's alarm may call (routes.ts ALARM_BUDGETS), or it never runs. */
const PAGE = 4;

const machineTimePolicies: Queue.Policies<MachineTimeMessage> = {
  "machines/lifted": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Agents stopped at the month's limit go on by themselves when it's lifted, and nothing else starts them. Queued because the month turns with nobody asking, and raising a limit shouldn't wait for every agent to hear.",
    cost: PAGE,
    // A page of those that wait, taken off the list, the month's totals, and LAPSE places that ran
    // out with their machines.
    rows: { read: 165, written: 90 },
  },
  "machines/lapsed": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Until they're taken out, machines whose places ran out count as running, and past LAPSE of them can make an admit refuse at the limit. Each ask for a place and each read of the month takes out LAPSE first; this takes out the rest when nobody asks. Queued so one call never takes out more than LAPSE.",
    cost: 0,
    // LAPSE places, each with its machine and its size's totals.
    rows: { read: 80, written: 80 },
  },
};

/**
 * Take out the machines whose session places went: `gone`, and, where `more` ran out than one call
 * takes, the rest from the queue. In the caller's transaction, before what runs now is read.
 */
function released(
  context: Tenant.Context,
  gone: readonly string[],
  more: boolean,
  now: number,
): void {
  MachineTimeOps.release(context.sql, gone, now);
  if (more)
    QueueSql.ensure<MachineTimeMessage>(
      context.sql,
      { type: "machines/lapsed" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** Places that ran out go, and their machines with them. In the caller's transaction. */
function lapse(context: Tenant.Context, now: number): void {
  const { gone, more } = PlacesOps.lapse(context.sql, "session", now);
  released(context, gone, more, now);
}

/**
 * Its people hear that the month is near its limit, or at it, once each (noticeDue). Where neither is so and
 * they were `told` of a limit that no longer holds, that's settled. `refused`: a workflow's run just was.
 * In the caller's transaction.
 */
function queueNotice(
  sql: SqlStorage,
  rates: MachineTime.Rates,
  now: number,
  told = false,
  refused = false,
): void {
  const due =
    MachineTimeOps.noticeDue(sql, rates, now, refused) ??
    (told ? easedOf(MachineTimeOps.state(sql, rates, now)) : null);
  if (due === null) return;
  QueueSql.enqueue<UsageActor.Message>(
    sql,
    { type: "usage/notice", metric: "machine", ...due, plan: "", at: now },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** What settles what was said of a limit that changed: the month's use, and the limit it has now. */
const easedOf = (
  s: MachineTime.State,
): Pick<UsageNoticeMessage, "period" | "level" | "used" | "included"> => ({
  period: s.period,
  level: 0,
  used: s.usedMicros,
  included: s.limitMicros,
});

/** Look again at `at`: sooner than one that waits already, or with it. In the caller's transaction. */
function queueLifted(context: Tenant.Kept, at: number): void {
  QueueSql.ensure<MachineTimeMessage>(
    context.sql,
    { type: "machines/lifted" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * Why none of the payer's cloud machines may start now: the month's limit on what they cost, or its plan's
 * minutes; null when one may. In the caller's transaction, once what ran out is taken out (lapse).
 */
function refusal(
  context: Tenant.Context,
  now: number,
  starts: MachineTimeOps.Starts = "agent",
): HttpError | null {
  const { env, sql } = context;
  const payer = UsageOps.payerOf(context);
  return (
    MachineTimeOps.refusal(
      sql,
      MachineTimeOps.ratesOf(env.MACHINE_RATES),
      {
        login: payer.login,
        organization: payer.organization,
        page: PlanConfig.planUrl({
          login: payer.login,
          organization: payer.organization,
          origin: env.PUBLIC_ORIGIN,
        }),
      },
      starts,
      now,
    ) ??
    (starts === "job"
      ? UsageOps.ciMinutesRefusal(sql, now)
      : UsageOps.machineMinutesRefusal(sql, now))
  );
}

/** The same as a value, for a page that says it before anybody presses start. In the caller's transaction. */
function refusedNow(
  context: Tenant.Context,
  now: number,
  starts: MachineTimeOps.Starts = "agent",
): MachineTime.Refused | null {
  const refused = refusal(context, now, starts);
  if (refused?.planLimit === undefined) return null;
  const { planLimit, message } = refused;
  const until = planLimit.until ?? MachineTimeOps.monthEnd(now);
  return { message, limit: { ...planLimit, until } };
}

/** As refusal(), for a run that would start, or a job that would. In the caller's transaction. */
function admitJobs(context: Tenant.Context, now: number): HttpError | null {
  lapse(context, now);
  return refusal(context, now, "job");
}

/** As refusal(), for `runnerId`'s start: refused, it waits, and is told when the limit lifts. */
function admit(
  context: Tenant.Context,
  runnerId: string,
  now: number,
): HttpError | null {
  lapse(context, now);
  const refused = refusal(context, now);
  if (refused !== null) {
    MachineTimeSql.putWait(context.sql, runnerId);
    queueLifted(context, MachineTimeOps.monthEnd(now));
  }
  return refused;
}

/** The payer's limits may have changed: what waits at one hears it now. Nearly always nothing does (1 R). */
function limitsMoved(context: Tenant.Kept, now: number): void {
  if (MachineTimeSql.selectWaits(context.sql, 1).length > 0)
    queueLifted(context, now);
}

/** Bring the payer's limits up to its plan, its login and PLANS; those a change may let go on hear it now. */
function followPlan(context: Tenant.Kept, now: number): void {
  const before = UsageOps.limitsOf(context.sql);
  if (!UsageOps.followPlan(context.sql, UsageOps.payerOf(context))) return;
  UsageActor.enqueueEased(context.sql, before, now);
  limitsMoved(context, now);
}

/** Apply Account's `account/plan`; those it may let go on hear it now. */
function assignPlan(
  context: Tenant.Kept,
  assigned: string | null,
  now: number,
): void {
  const before = UsageOps.limitsOf(context.sql);
  UsageOps.assignPlan(context.sql, UsageOps.payerOf(context), assigned);
  UsageActor.enqueueEased(context.sql, before, now);
  limitsMoved(context, now);
}

async function receiveMachineTimeMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: MachineTimeMessage,
): Promise<void> {
  const { context } = access;
  const { env, sql, storage } = context;
  const now = Date.now();
  if (message.type === "machines/lapsed") {
    storage.transactionSync(() => lapse(context, now));
    return;
  }
  const waiting = MachineTimeSql.selectWaits(sql, PAGE);
  if (waiting.length === 0) return;
  // Lowered again, or still short of what was used, or past the other of the two: they wait for the month.
  const held = storage.transactionSync(() => {
    lapse(context, now);
    if (refusal(context, now) === null) return false;
    queueLifted(context, MachineTimeOps.monthEnd(now));
    return true;
  });
  if (held) return;
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "places", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const told = await Promise.allSettled(
    waiting.map(({ runnerId }) =>
      RunnerQueueClient.limitLifted(
        { RunnerQueueDomain: env.RunnerQueueDomain, token },
        { runnerId },
      ),
    ),
  );
  // One that's gone waits for nothing.
  const heard = waiting.filter((_, i) => {
    const t = told[i];
    return (
      t?.status === "fulfilled" ||
      (t?.reason instanceof HttpError && t.reason.status === 404)
    );
  });
  storage.transactionSync(() => {
    MachineTimeSql.deleteWaits(sql, heard);
    if (waiting.length === PAGE) queueLifted(context, now);
  });
  if (heard.length < waiting.length)
    throw new Error(
      "machines/lifted: " +
        String(waiting.length - heard.length) +
        " runners didn't hear",
    );
}

export type { MachineTimeMessage as Message };
export {
  PAGE,
  admit,
  admitJobs,
  assignPlan,
  followPlan,
  lapse,
  machineTimePolicies as policies,
  queueLifted,
  queueNotice,
  refusedNow,
  released,
  receiveMachineTimeMessage as receive,
};
