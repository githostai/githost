// The places aspect's contract: how much runs at once for
// one payer, jobs and agents' sessions counted apart. Nothing is refused for being over the number:
// it waits (a job is refused only at a limit for the month, `refused`), and asks again when it's told a place is free, or on its own a few minutes later.

import type * as MachineTime from "../machine-time/machine-time.ts";

/** What takes a place: a CI job, or an agent's session that's awake. Each kind has its own number. */
type PlaceKind = "job" | "session";

/**
 * A holder's whole truth, every time it asks: what it has running and what it wants to start. So one
 * call renews, gives back and takes, and an answer that was lost mends itself at the next ask.
 */
interface PlacesAsk {
  readonly kind: PlaceKind;
  /** Who asks, and is told when a place is free: a job's repository id, or a session's. */
  readonly holder: string;
  /** Running now. Each keeps its place, whatever the number is. */
  readonly holds: readonly string[];
  /** Ready to start, the first first. */
  readonly wants: readonly string[];
  /** A session's, whose holder is its runner: the cloud machine it runs on, whose time is counted. */
  readonly machine?: MachineTime.Machine | undefined;
}

interface PlacesAnswer {
  /** Which of `wants` may start: each has a place now. */
  readonly granted: readonly string[];
  /** How many of this kind may run at once for this payer. */
  readonly places: number;
  /** How many have a place now, every holder's together. */
  readonly taken: number;
  /** When the places just answered for run out unless they're renewed. */
  readonly until: number;
  /** A cloud machine's: when the payer's monthly limit is reached, ms, past or to come; null: not this month. */
  readonly limitedAt?: number | null | undefined;
  /** Jobs that wanted a place: why none may start this month, so none waits for one. */
  readonly refused?: MachineTime.Refused | undefined;
}

/** The operator's number for a kind; null goes back to the default. */
interface PlacesSet {
  readonly kind: PlaceKind;
  readonly places: number | null;
}

/** Both kinds' numbers and what's taken and waiting, for whoever may see the payer's usage. */
type PlacesState = {
  readonly [K in PlaceKind]: {
    readonly places: number;
    readonly taken: number;
    readonly waiting: number;
  };
};

export type {
  PlaceKind as Kind,
  PlacesAnswer as Answer,
  PlacesAsk as Ask,
  PlacesSet as Set,
  PlacesState as State,
};
