// A keys object's audit log (saved keys, and a level's secrets), copied to the Tenant each entry was
// written for (AuditSql.selectOut), so it outlives a purge: a page for one Tenant each time the object's alarm goes off, as Repo's own copier sends (audit/
// audit-actor.ts). keys-alarm.ts says what else goes from that alarm.
//
// They're more than a record: the Tenant starts the agents asleep for want of a Claude secret by the entries for
// one saved, or given to an agent (tenant/claude-saved, githost#744). Leaving such an entry out, or changing what it
// says, would leave them asleep.
//
// Bounded: one call to a Tenant an alarm, and a page of at most AuditSql.MAX_COPIES.
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as KeysAlarm from "./keys-alarm.ts";

const RETRY_BASE_MS = 2_000;
/** A Tenant still 404 after this many tries (about a day) is taken as gone, as Repo's copier takes it. */
const GIVE_UP_ATTEMPTS = 34;

/** Where the tries that have failed in a row are counted: no row of these tables says it. */
const FAILED = "audit-failed";

/**
 * What the Tenant files these copies under: `k7` for a repository's, apart from its own log (`r7`), and `s5` for
 * an account's secrets, apart from its Account's (`a5`). An organization's Actions secrets are `o5`.
 */
const originOf = (name: string): string =>
  name.replace(/^r/, "k").replace(/^a/, "s");

/** Whether its last try failed. */
const failing = (storage: DurableObjectStorage): boolean =>
  storage.kv.get<number>(FAILED) !== undefined;

/** After a write: an alarm, when a copy is waiting. */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  if (!AuditSql.drained(storage.sql)) await KeysAlarm.soon(storage, FAILED);
}

/** The alarm: send the oldest page, and set the next alarm while copies are waiting. */
async function sendCopies(
  env: Env,
  storage: DurableObjectStorage,
  name: string,
): Promise<void> {
  const { kv, sql } = storage;
  const copies = AuditSql.selectOut(sql, AuditSql.MAX_COPIES);
  const last = copies.at(-1);
  if (last === undefined) return;
  const { home } = last;
  const origin = originOf(name);
  try {
    await TenantClient.audit(
      {
        TenantDomain: env.TenantDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "audit", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      { tenantId: home },
      {
        origin,
        copies: copies.map(({ seq, entry, names, key, reason }) => ({
          seq,
          entry,
          names,
          key,
          reason,
        })),
      },
    );
  } catch (error) {
    const failed = kv.get<number>(FAILED) ?? 0;
    const gone =
      error instanceof HttpError &&
      error.status === 404 &&
      failed >= GIVE_UP_ATTEMPTS;
    console.error(
      failureLine(
        `keys audit ${origin}: t${String(home)} ` +
          (gone ? "is gone; its copies are dropped" : "didn't take its copies"),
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
  storage.transactionSync(() => {
    AuditSql.ackOut(sql, home, last.seq);
    kv.delete(FAILED);
  });
  if (!AuditSql.drained(sql)) await KeysAlarm.by(storage, Date.now());
}

export { ensureSending, failing, sendCopies };
