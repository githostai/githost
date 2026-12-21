// The machine-time aspect's queued work: telling the runners whose agents wait on the month's limit
// that it's lifted, because it was raised or the month turned. A page at a time, each taken off the
// list once it has heard, so however many wait no run makes more than PAGE calls. And taking out the
// machines whose places ran out, where more ran out together than one call takes (places-ops.ts LAPSE).
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as RunnerQueueClient from "../../runner-queue/runner-queue-client.ts";
import * as PlacesOps from "../places/places-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as MachineTimeOps from "./machine-time-ops.ts";
import * as MachineTimeSql from "./machine-time-sql.ts";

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
    why: "Agents stopped at the month's limit go on by themselves when it's lifted, and nothing else starts them. Queued because the month turns with nobody asking, and raising a limit shouldn't wait for every agent to hear.",
    cost: PAGE,
    // A page of those that wait, taken off the list, the month's totals, and LAPSE places that ran
    // out with their machines.
    rows: { read: 160, written: 90 },
  },
  "machines/lapsed": {
    kind: "must-not-be-lost",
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

/** Look again at `at`: sooner than one that waits already, or with it. In the caller's transaction. */
function queueLifted(context: Tenant.Context, at: number): void {
  QueueSql.ensure<MachineTimeMessage>(
    context.sql,
    { type: "machines/lifted" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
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
  const state = storage.transactionSync(() => {
    lapse(context, now);
    return MachineTimeOps.state(
      sql,
      MachineTimeOps.ratesOf(env.MACHINE_RATES),
      now,
    );
  });
  // Lowered again, or still short of what was used: they wait for the month.
  if (MachineTimeOps.reached(state)) {
    storage.transactionSync(() => queueLifted(context, state.endsAt));
    return;
  }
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
  lapse,
  machineTimePolicies as policies,
  queueLifted,
  released,
  receiveMachineTimeMessage as receive,
};
