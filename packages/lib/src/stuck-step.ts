// When a step that keeps failing is stuck, and how it's told: what a queue (queue-ops.ts) and an alarm with no queue
// (alarm-stuck.ts) both go by.
import type * as Queue from "./queue.ts";

/**
 * How long a step may have been failing before whoever runs the instance is told: half an hour, which a
 * deploy or an object that's briefly out of reach is over in.
 */
const STUCK_AFTER_MS = 30 * 60_000;

/** While the same steps are stuck, the directory is told again this often. */
const STUCK_TELL_MS = 30 * 60_000;

/**
 * What's told counts until this long after the object would next tell it: an object that's gone, or a
 * telling that was lost, leaves nothing said for good.
 */
const STUCK_COUNTS_MS = 60 * 60_000;

/** One kind of step that's stuck in an object, as the directory keeps it. */
interface QueueStuck {
  readonly type: string;
  readonly means: Queue.IfStuck;
  /** When it first failed. */
  readonly since: number;
  /** Until when this counts, unless the object says so again. */
  readonly until: number;
}

export type { QueueStuck };
export { STUCK_AFTER_MS, STUCK_COUNTS_MS, STUCK_TELL_MS };
