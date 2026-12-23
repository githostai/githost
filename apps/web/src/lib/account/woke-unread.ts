// Whether an agent slept through what it was woken for, from what its session keeps.
import * as Ending from "@githost/auth/ending";
import type * as Session from "@githost/auth/session";

/** The longest an Inbox waits between two wakes for the same message (repo's wake-ops.ts REWAKE_MS, doubling). */
const LONGEST_WAIT_MS = 16 * 60_000;

/**
 * When githost next wakes a session whose last wake took nothing: it came up, and slept again before its plugin asked
 * for what waits, or `wakeAgainAt` would be gone. Only the wake that said when the next is: an older one may have
 * read all there was.
 */
export function wokeUnread(
  d: Pick<
    Session.Detail,
    "state" | "since" | "wakeRefused" | "waitsUntil" | "wakeAgainAt" | "wokenAt"
  >,
  now: number,
): number | null {
  const { state, wakeRefused, waitsUntil, wakeAgainAt: again, wokenAt } = d;
  return state === "asleep" &&
    wakeRefused === null &&
    waitsUntil === null &&
    again !== null &&
    now < again + Ending.AGAIN_LATE_MS &&
    wokenAt !== null &&
    wokenAt >= again - LONGEST_WAIT_MS &&
    wokenAt < d.since
    ? again
    : null;
}
