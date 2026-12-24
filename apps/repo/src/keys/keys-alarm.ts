// A keys object's one alarm, which four things are sent from: the audit log's copies (keys-audit.ts), what agents'
// homes hear of their keys (keys-homes.ts), how an ask ended (keys-asks-tell.ts), and how many keys are saved in a
// repository (keys-count.ts). Each keeps what it has left to
// send in its own table and counts its own failures, and each goes a page at every alarm, so there's no order between
// them for a queue to keep. What they share is when the alarm goes off, so each only ever brings it forward: one that
// waits an hour to try again holds up nothing the others have.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { alarmAt } from "@githost/lib/alarm-at";

/** The longest any of the four waits between its tries. */
const RETRY_CAP_MS = 3_600_000;

/** An alarm no later than `at`. */
async function by(storage: DurableObjectStorage, at: number): Promise<void> {
  const set = await storage.getAlarm();
  if (set === null || set > at) await storage.setAlarm(alarmAt(at, Date.now()));
}

/**
 * An alarm now, for a sender with something waiting; `failed`, where its tries that have failed in a row are counted.
 * While it waits to try again, one that's set stands: every request would bring it forward otherwise.
 */
async function soon(
  storage: DurableObjectStorage,
  failed: string,
): Promise<void> {
  if (
    storage.kv.get<number>(failed) === undefined ||
    (await storage.getAlarm()) === null
  )
    await by(storage, Date.now());
}

export { RETRY_CAP_MS, by, soon };
