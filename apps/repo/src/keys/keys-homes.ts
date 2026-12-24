// What a keys object tells each agent's home of the keys it was given: their names, and when each is gone
// (migrations/keys 0017 keys_homes_out, reach 0038 agent_key_names). A page reads it there to say which key of one name
// an agent uses, and it has one given just now set in the machine of an agent at work (key-given-actor.ts). The rows are marked by triggers as a use changes, and what's sent is how the use stands as it's sent,
// so it can be said twice and catches up by itself.
//
// Sent from the object's one alarm (keys-alarm.ts): one home an alarm, a page of at
// most MAX_WORDS.
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as KeysAlarm from "./keys-alarm.ts";
import * as KeysSql from "./keys-sql.ts";

const MAX_WORDS = 100;
const RETRY_BASE_MS = 2_000;
/** Where the tries that have failed in a row are counted. */
const FAILED = "homes-failed";

/** After a request: an alarm, when a home is waiting to hear. */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  if (!KeysSql.homesHeard(storage.sql)) await KeysAlarm.soon(storage, FAILED);
}

/** The alarm: tell the first home that's waiting, and set the next while any is. */
async function sendWords(
  env: Env,
  storage: DurableObjectStorage,
  scope: string,
): Promise<void> {
  const { kv, sql } = storage;
  const words = KeysSql.selectHomesOut(sql, MAX_WORDS);
  const [first] = words;
  if (first === undefined) return;
  try {
    await TenantClient.nameAgentKeys(
      {
        TenantDomain: env.TenantDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "authorize", for: first.agentId },
          rid: crypto.randomUUID(),
        }),
      },
      { tenantId: first.ownerId },
      {
        scope,
        keys: words.map(({ agentId, number, name, until, asked }) => ({
          agentId,
          number,
          name,
          until,
          asked: asked === 1,
        })),
      },
    );
  } catch (error) {
    // A home that's gone has no pages to be wrong on.
    if (!(error instanceof HttpError && error.status === 404)) {
      const failed = kv.get<number>(FAILED) ?? 0;
      console.error(
        failureLine(
          `keys homes ${scope}: t${String(first.ownerId)} didn't hear`,
          error,
        ),
      );
      kv.put(FAILED, failed + 1);
      await KeysAlarm.by(
        storage,
        Date.now() +
          Math.min(
            KeysAlarm.RETRY_CAP_MS,
            RETRY_BASE_MS * 2 ** Math.min(failed, 20),
          ),
      );
      return;
    }
  }
  storage.transactionSync(() => {
    KeysSql.ackHomesOut(sql, words);
    kv.delete(FAILED);
  });
  if (!KeysSql.homesHeard(sql)) await KeysAlarm.by(storage, Date.now());
}

/** Whether its last try failed. */
const failing = (storage: DurableObjectStorage): boolean =>
  storage.kv.get<number>(FAILED) !== undefined;

export { ensureSending, failing, sendWords };
