// What an agent used besides model calls, said under its spend (githost#456): "Machine up 9 hours, 42 CI
// minutes". Somebody who sets a careful budget would otherwise never see that its machine was up all night.
import type * as Budget from "@githost/auth/budget";

/** The line's words. A part that's null was none, and isn't said. */
export interface TimeUsed {
  readonly machine: string | null;
  readonly ci: string | null;
  /** Machines of agents below it are in those hours, so they're looked for in its team, not its own sessions. */
  readonly several: boolean;
  /** Some of it is of agents below it, which spend from its budget: its own machine may never have been up. */
  readonly below: boolean;
  /** When counting began, where the spend beside it goes back further; null: it covers the same. */
  readonly since: number | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const count = (n: number, one: string): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;

/** "40 minutes", "9 hours", or "31 machine hours": to the minute under two hours, as an hour and a half isn't two. */
const lasted = (ms: number, of = ""): string =>
  ms < 2 * HOUR
    ? count(Math.round(ms / MINUTE), `${of}minute`)
    : count(Math.round(ms / HOUR), `${of}hour`);

/** Null where there's nothing to say: none used, or its home couldn't tell, which the page never calls none. */
export function timeUsedOf(time: Budget.Time | undefined): TimeUsed | null {
  if (time === undefined) return null;
  // Under half a minute rounds to none.
  const machine = time.machineMs >= MINUTE / 2;
  // A plan counts each job up to a whole minute, so this divides evenly.
  const minutes = Math.ceil(time.ciSeconds / 60);
  if (!machine && minutes === 0) return null;
  // Added up over several machines, the hours can be more than have gone by, so they're machine hours, not a time.
  const several = time.machineMs - time.own.machineMs >= MINUTE / 2;
  return {
    machine: machine
      ? several
        ? lasted(time.machineMs, "machine ")
        : `machine up ${lasted(time.machineMs)}`
      : null,
    ci: minutes === 0 ? null : count(minutes, "CI minute"),
    several,
    below: several || time.ciSeconds > time.own.ciSeconds,
    since: time.since,
  };
}
