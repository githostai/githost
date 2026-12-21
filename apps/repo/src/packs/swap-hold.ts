// The hold a removal's last step takes (reclaim-ops.ts). A rewrite swaps in only when no root moved
// since the engine was given them, and on a repository that's pushed to all day one always has: the
// swap is refused, the rewrite collected again, and a secret someone is taking out stays stored. So
// after HOLD_AFTER refusals, while a person waits, writes that move a root wait here for one swap.
//
// - They wait, inside the object, with no call made and nothing retried; none is refused for it.
//   All wait on one promise, so they go on in the order they came.
// - HOLD_MS at most, whatever happens, then no hold for twice as long as that one was (HOLD_REST), so
//   writes go freely two thirds of the time at least. A collect walks only what moved since the one
//   before it, so one that didn't make it in time leaves the next less to do.
// - Kept in memory, not stored: an object that stops takes its hold with it, and the requests that
//   waited, so none can outlast it. The next start of the collect takes another.
// - It gives way to who may read the repository (giveWay): a repository made private, transferred or
//   deleted tells the rest of githost so from the queue, which a hold keeps waiting.
// - It's for progress, never for safety: a root that moves all the same (a write already past the
//   door) refuses the swap as ever.
import type { SqlStorage } from "@cloudflare/workers-types";

/** Swaps a moved root refuses before the next is tried under a hold: the rewrite's own, and one collect's. */
const HOLD_AFTER = 2;

/** The longest a write waits for a swap. */
const HOLD_MS = 30_000;

/** No hold begins for this many times the length of the last one: what waited, and what comes, goes through. */
const HOLD_REST = 2;

/** No hold begins for this long after a change of who may read the repository: the queue tells it first. */
const GIVE_WAY_MS = 60_000;

interface Hold {
  readonly since: number;
  readonly until: number;
  readonly over: Promise<void>;
  readonly end: () => void;
}

interface Held {
  hold: Hold | undefined;
  /** When the next may begin. */
  restUntil: number;
}

const heldBy = new WeakMap<SqlStorage, Held>();

const of = (sql: SqlStorage): Held => {
  const held = heldBy.get(sql) ?? { hold: undefined, restUntil: 0 };
  heldBy.set(sql, held);
  return held;
};

/** When the hold under way ends at the latest, or undefined: none is, or its time has passed. */
function until(sql: SqlStorage, now: number): number | undefined {
  const { hold } = of(sql);
  if (hold === undefined) return undefined;
  if (now < hold.until) return hold.until;
  end(sql, hold.until);
  return undefined;
}

/** Begin a hold, unless one is under way or the last ended too recently. → whether one is under way. */
function begin(sql: SqlStorage, now: number): boolean {
  if (until(sql, now) !== undefined) return true;
  const held = of(sql);
  if (now < held.restUntil) return false;
  const { promise, resolve } = Promise.withResolvers<void>();
  held.hold = {
    since: now,
    until: now + HOLD_MS,
    over: promise,
    end: resolve,
  };
  return true;
}

/** End the hold under way, if one is: what waits goes on. */
function end(sql: SqlStorage, now: number): void {
  const held = of(sql);
  const { hold } = held;
  if (hold === undefined) return;
  held.hold = undefined;
  held.restUntil = now + HOLD_REST * (now - hold.since);
  hold.end();
}

/**
 * Who may read the repository changed, or it was transferred or deleted: the hold under way ends, and none begins for
 * GIVE_WAY_MS, so what the queue has to tell of it goes at once. In that change's transaction.
 */
function giveWay(sql: SqlStorage, now: number): void {
  end(sql, now);
  const held = of(sql);
  held.restUntil = Math.max(held.restUntil, now + GIVE_WAY_MS);
}

/** Wait out the hold under way, if one is: once, so HOLD_MS at most. */
async function pass(sql: SqlStorage): Promise<void> {
  const now = Date.now();
  const left = until(sql, now);
  const { hold } = of(sql);
  if (left === undefined || hold === undefined) return;
  // Each wait brings its own clock: the hold ends on time though the alarm that began it is gone.
  void scheduler.wait(left - now).then(() => {
    if (of(sql).hold === hold) end(sql, Date.now());
  });
  await hold.over;
}

export {
  GIVE_WAY_MS,
  HOLD_AFTER,
  HOLD_MS,
  HOLD_REST,
  begin,
  end,
  giveWay,
  pass,
  until,
};
