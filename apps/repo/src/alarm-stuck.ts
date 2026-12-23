// What's stuck in an object that has an alarm of its own and no queue (a Project's, a keys object's), told to the
// directory as a queue tells what's stuck in it (lib queue-ops.ts drain, githost/githost#854). Each thing such an
// alarm sends keeps what it has left and counts its own failures, so after an alarm it says whether it's failing;
// when it began to is kept here. While nothing fails this writes nothing and calls nothing.
import type {
  D1Database,
  DurableObjectStorage,
} from "@cloudflare/workers-types";
import { tellStuck, type StuckObject } from "@githost/directory/stuck";
import type * as Queue from "@githost/lib/queue";
import {
  STUCK_AFTER_MS,
  STUCK_COUNTS_MS,
  STUCK_TELL_MS,
} from "@githost/lib/queue-ops";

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
 * between its tries, so what's told counts until the next. At most one subrequest (TELL_STUCK_COST). Never throws: a
 * telling that failed is made by the next try, or stops counting.
 */
async function sayStuck(
  storage: DurableObjectStorage,
  directory: D1Database,
  from: Omit<StuckObject, "object">,
  object: string,
  steps: readonly Step[],
  retryMs: number,
  now: number,
): Promise<void> {
  const { kv } = storage;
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
  const who = from.kind + " " + String(from.number);
  for (const s of stuck)
    console.error(
      `STUCK ${who}: ${s.type} has failed for ${String(Math.round((now - s.since) / 60_000))} minutes (kept, and tried again)`,
    );
  try {
    await tellStuck(directory, { ...from, object }, stuck, now);
    keep(what === "" ? undefined : { what, at: now });
  } catch (error) {
    console.error(`${who}: what's stuck wasn't told`, error);
    keep(told);
  }
}

export type { Step };
export { sayStuck };
