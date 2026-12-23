// Says when an object's storage was slow to confirm a write (githost#771). Until a write is confirmed, Cloudflare
// holds every answer and every outgoing call of that object, reads that wrote nothing included. So the whole
// object seems to stand still, though nothing of ours waits and nothing fails, and only this line says why.
import type {
  DurableObjectId,
  DurableObjectStorage,
} from "@cloudflare/workers-types";

/** Longer than this and somebody noticed: a write is confirmed in milliseconds. */
const SLOW_MS = 2_000;

interface Writes {
  readonly id: Pick<DurableObjectId, "name" | "toString">;
  readonly storage: Pick<DurableObjectStorage, "sync">;
}

/** The objects whose last writes are being waited for: one wait at a time each. */
const waiting = new WeakSet<Writes["storage"]>();

/**
 * Log it when the writes made so far take more than SLOW_MS to be confirmed. Called as a request or an alarm ends.
 * `sync()` only waits for them: it starts no write, reads no row, and lets everything else go on. Nobody should
 * await this but a test: an object goes on with what it has begun after its answer.
 */
async function noteSlowWrites(
  what: string,
  { id, storage }: Writes,
  now: () => number = Date.now,
): Promise<void> {
  if (waiting.has(storage)) return;
  waiting.add(storage);
  const from = now();
  let how = "took";
  try {
    await storage.sync();
  } catch {
    // The object is reset then, and whoever was waiting is told so where they wait.
    how = "failed after";
  } finally {
    waiting.delete(storage);
  }
  const ms = now() - from;
  if (ms > SLOW_MS || how !== "took")
    console.warn(
      `${what} ${id.name ?? id.toString()}: its storage ${how} ${(ms / 1_000).toFixed(1)} s to confirm a write, and every answer it had waited for that`,
    );
}

export { SLOW_MS, noteSlowWrites };
