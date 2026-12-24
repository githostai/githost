// What a repository's keys object tells whoever has the repository: how many keys are saved in it (migrations/keys 0022
// keys_count_out, reach 0042 repo_keys). Their own Keys page names the repositories that keep keys of their own from
// that, in the one call it makes, where asking each repository would be a call for every one they have (githost#902).
//
// Triggers mark a change, and what's sent is the count as it's sent, so it can be said twice and catches up by itself.
// Sent from the object's one alarm (keys-alarm.ts), one call an alarm.
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as KeysAlarm from "./keys-alarm.ts";
import * as KeysSql from "./keys-sql.ts";

const RETRY_BASE_MS = 2_000;
/**
 * A Tenant still 404 after this many tries (about a day) is taken as gone, as the log's copies take it (keys-audit.ts).
 * Before that it isn't taken as told: for a few minutes after a deploy, a Tenant on the version before hasn't the route.
 */
const GIVE_UP_ATTEMPTS = 34;
/** Where the tries that have failed in a row are counted. */
const FAILED = "count-failed";

/** After a request: an alarm, when whoever has the repository is still to hear. */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  if (KeysSql.countUnsaid(storage.sql)) await KeysAlarm.soon(storage, FAILED);
}

/**
 * The alarm: say how many keys there are now, if that's still to be said. A purge doesn't wait for this, since the
 * row at the home goes with the repository, so it can empty the object while the word is on its way. `there` says
 * whether the object still has its tables: once it hasn't, nothing more is written in it.
 */
async function sendCount(
  env: Env,
  storage: DurableObjectStorage,
  repoId: number,
  there: () => boolean,
): Promise<void> {
  const { kv, sql } = storage;
  const out = KeysSql.selectCountOut(sql);
  if (out === undefined) return;
  try {
    await TenantClient.countRepoKeys(
      {
        TenantDomain: env.TenantDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "authorize", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      { tenantId: out.tenantId },
      { repoId, keys: out.keys },
    );
  } catch (error) {
    if (!there()) return;
    const failed = kv.get<number>(FAILED) ?? 0;
    const gone =
      error instanceof HttpError &&
      error.status === 404 &&
      failed >= GIVE_UP_ATTEMPTS;
    console.error(
      failureLine(
        `keys count r${String(repoId)}: t${String(out.tenantId)} ` +
          (gone ? "is gone; it isn't told" : "didn't hear"),
        error,
      ),
    );
    if (!gone) {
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
  if (!there()) return;
  storage.transactionSync(() => {
    KeysSql.ackCountOut(sql, out.marks);
    kv.delete(FAILED);
  });
  // A key saved or removed, or the repository moved, while that was on its way.
  if (KeysSql.countUnsaid(sql)) await KeysAlarm.by(storage, Date.now());
}

/** Whether its last try failed. */
const failing = (storage: DurableObjectStorage): boolean =>
  storage.kv.get<number>(FAILED) !== undefined;

export { ensureSending, failing, sendCount };
