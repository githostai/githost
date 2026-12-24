// What's stuck in an object that has an alarm of its own and no queue (a Project's, a keys object's, an agent's
// container's), told to the directory as a queue tells what's stuck in it (queue-ops.ts drain, githost/githost#854). Each thing such an
// alarm sends keeps what it has left and counts its own failures, so after an alarm it says whether it's failing;
// when it began to is kept here. While nothing fails this writes nothing and calls nothing.
import { failureLine } from "./failure-line.ts";
import type { SyncKvStorage } from "@cloudflare/workers-types";
import type * as Queue from "./queue.ts";
import {
  STUCK_AFTER_MS,
  STUCK_COUNTS_MS,
  STUCK_TELL_MS,
  type QueueStuck,
} from "./stuck-step.ts";

/** One thing the alarm does that must not be lost. */
interface Step {
  /** Its name, as a queue's message has one: `<aspect>/<action>`. */
  readonly type: string;
  /** What it may mean to people while it's stuck. */
  readonly means: Queue.IfStuck;
  /** Whether its last try failed. Undefined when it wasn't tried this time, and nothing kept says: it's as it was. */
  readonly failing: boolean | undefined;
}

/** What's kept while something fails, or the directory may still say so; no row otherwise. */
interface Kept {
  /** When each step that's failing first did. */
  readonly since: Readonly<Record<string, number>>;
  /** What the directory was last told is stuck, and when; undefined when nothing is said there. */
  readonly told?: { readonly what: string; readonly at: number } | undefined;
}

const KEPT = "alarm-stuck";

/**
 * After an alarm: tell the directory what's been failing here for half an hour, when that changed and at least every
 * STUCK_TELL_MS that it's tried, and that none of it is any more. `retryMs` is the longest any of `steps` waits
 * between its tries, so what's told counts until the next. At most one `tell`, with all of it. Never throws: a
 * telling that failed is made by the next try, or stops counting.
 */
async function sayStuck(
  kv: SyncKvStorage,
  params: {
    /** The object, for the log. */
    readonly entity: string;
    readonly steps: readonly Step[];
    readonly retryMs: number;
    readonly now: number;
    readonly tell: (stuck: readonly QueueStuck[]) => Promise<void>;
  },
): Promise<void> {
  const { entity, steps, retryMs, now } = params;
  const was = kv.get<Kept>(KEPT);
  const failing = steps.filter(
    (s) => s.failing ?? was?.since[s.type] !== undefined,
  );
  if (was === undefined && failing.length === 0) return;
  const since = Object.fromEntries(
    failing.map(({ type }) => [type, was?.since[type] ?? now]),
  );
  const keep = (told: Kept["told"]): void => {
    if (failing.length === 0 && told === undefined) kv.delete(KEPT);
    else kv.put(KEPT, { since, told } satisfies Kept);
  };
  const until = now + Math.max(retryMs, STUCK_TELL_MS) + STUCK_COUNTS_MS;
  const stuck = failing.flatMap(({ type, means }) => {
    const at = since[type] ?? now;
    return at > now - STUCK_AFTER_MS ? [] : [{ type, means, since: at, until }];
  });
  const what = stuck.map((s) => s.type).join(" ");
  const told = was?.told;
  if (
    (told?.what ?? "") === what &&
    (told === undefined || now - told.at < STUCK_TELL_MS)
  )
    return keep(told);
  for (const s of stuck)
    console.error(
      `STUCK ${entity}: ${s.type} has failed for ${String(Math.round((now - s.since) / 60_000))} minutes (kept, and tried again)`,
    );
  try {
    await params.tell(stuck);
    keep(what === "" ? undefined : { what, at: now });
  } catch (error) {
    console.error(failureLine(`${entity}: what's stuck wasn't told`, error));
    keep(told);
  }
}

export type { Step };
export { sayStuck };
