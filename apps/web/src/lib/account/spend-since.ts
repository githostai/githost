// What an agent has spent since its work last showed, said under its spend only where spending has
// outrun the work for a while (githost#399): "$120 since its last push, 9 hours ago". Most of the time
// an agent's spend and its pushes keep pace, and the line says nothing, so it never turns into noise.
//
// From what the page reads already: its last push from its activity, and what it spent in each five
// minutes of the last day from its budget (auth's GET /budget `slots`, the pace's own figures).
import type * as Budget from "@githost/auth/budget";

/** It has spent at least this much since the work last showed, in micro-dollars… */
export const OUTRAN_SPENT = 25_000_000;
/** …and that was at least this long ago. */
export const OUTRAN_AFTER = 3 * 3_600_000;
/** How far back the slots go: a day. */
const DAY = 24 * 3_600_000;
/** A slot's length: one that began just before the moment counts, as it holds some of what went since. */
const SLOT = 300_000;

/** When its work last showed. */
export type WorkSeen =
  /** It pushed then. */
  | { readonly kind: "push"; readonly at: number }
  /** It has never pushed: it started then. */
  | { readonly kind: "start"; readonly at: number }
  /** It hasn't pushed since at least then: its activity the page read goes back that far, and no further. */
  | { readonly kind: "older"; readonly at: number };

/** Spending that has outrun its work, as the line under its spend says it. */
export interface Outran {
  /** Micro-dollars. */
  readonly spent: number;
  /** Since the work last showed, or, when that was more than a day ago, in the last day. */
  readonly over: "since" | "day";
  readonly seen: WorkSeen;
}

/**
 * When its work last showed, from its activity, newest first or not: its newest push; with none, its
 * start where the read holds all of its activity (`complete`); otherwise its oldest event the read holds.
 */
export function workSeen(
  events: readonly { readonly kind: string; readonly at: number }[],
  complete: boolean,
  startedAt: number,
): WorkSeen | null {
  let push: number | null = null;
  let oldest: number | null = null;
  for (const e of events) {
    if (e.kind === "refs.pushed" && (push === null || e.at > push)) push = e.at;
    if (oldest === null || e.at < oldest) oldest = e.at;
  }
  if (push !== null) return { kind: "push", at: push };
  if (complete) return { kind: "start", at: startedAt };
  return oldest === null ? null : { kind: "older", at: oldest };
}

/**
 * What it spent since its work last showed, where that's enough to say: null while spend and work keep
 * pace (less than OUTRAN_SPENT, or less than OUTRAN_AFTER ago). `slots` are its own budget's.
 */
export function outranOf(
  slots: readonly Budget.Slot[],
  seen: WorkSeen | null,
  now: number,
): Outran | null {
  if (seen === null || now - seen.at < OUTRAN_AFTER) return null;
  const over = now - seen.at > DAY ? "day" : "since";
  let spent = 0;
  for (const [at, microUsd] of slots)
    if (over === "day" || at + SLOT > seen.at) spent += microUsd;
  return spent < OUTRAN_SPENT ? null : { spent, over, seen };
}
