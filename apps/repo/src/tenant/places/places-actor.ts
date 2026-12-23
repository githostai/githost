// The places aspect's queued work: telling a repository that waits that a place is free. Queued in
// the transaction that found one, since the Tenant answers whoever asked first and tells others after.
// And taking out CI jobs' places that ran out, where more ran out together than an ask takes (LAPSE).
// Sessions' go with their machines (machine-time-actor.ts machines/lapsed).
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiClient from "../../ci/ci-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Tenant from "../tenant.ts";
import * as PlacesOps from "./places-ops.ts";

/** Repository `repoId` may ask for places again. */
interface PlacesFreeMessage {
  readonly type: "places/free";
  readonly repoId: number;
}

/** CI jobs' places that ran out, past what an ask takes out. */
interface PlacesLapsedMessage {
  readonly type: "places/lapsed";
}

type PlacesMessage = PlacesFreeMessage | PlacesLapsedMessage;

const placesPolicies: Queue.Policies<PlacesMessage> = {
  "places/free": {
    kind: "may-be-dropped",
    why: "It only saves waiting: a repository with jobs that wait asks again by itself every few minutes. Queued because the answer to whoever asked shouldn't wait for it.",
    cost: 1,
    // The message alone: the repository's answer is its own.
    rows: { read: 10, written: 2 },
  },
  "places/lapsed": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A place that ran out counts as held until it's taken out, so past LAPSE of them can keep a repository's jobs waiting for places nobody holds. Each ask takes out LAPSE first; this takes out the rest when nobody asks. Queued so one call never takes out more than LAPSE.",
    cost: 0,
    // LAPSE places and their count, and the next of these queued.
    rows: { read: 20, written: 25 },
  },
};

/** More CI jobs' places ran out than an ask took out: the rest go from the queue. */
function queueLapsed(sql: Tenant.Context["sql"]): void {
  QueueSql.ensure<PlacesMessage>(
    sql,
    { type: "places/lapsed" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

async function receivePlacesMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: PlacesMessage,
): Promise<void> {
  const { env, sql, storage } = access.context;
  if (message.type === "places/lapsed") {
    storage.transactionSync(() => {
      if (PlacesOps.lapse(sql, "job", Date.now()).more) queueLapsed(sql);
    });
    return;
  }
  try {
    await CiClient.placesFree(
      {
        RepoDomain: env.RepoDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "places", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      message.repoId,
    );
  } catch (error) {
    // A repository that's gone waits for nothing: its wait lapses.
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
}

export type { PlacesMessage as Message };
export {
  placesPolicies as policies,
  queueLapsed,
  receivePlacesMessage as receive,
};
