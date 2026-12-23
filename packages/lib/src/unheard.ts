// How long an agent may run without taking what's sent to it before somebody has to act (githost#388). Most come back by
// themselves within minutes: a plugin that reconnects, a computer that wakes. One that hasn't by then needs a restart.
// The one place that says when, so Home, the list it opens and the agent's own card never disagree.

/** From what happened on githost.ai in the week before deploy 59 (githost#388). */
export const UNHEARD_LATE_MS = 20 * 60_000;

/** `recent`: it may come back by itself. `late`: it needs a restart. */
export type UnheardWhy = "recent" | "late";

/** Which of the two an agent is that nothing sent to has reached since `since`, ms. */
export const unheardWhy = (since: number, now: number): UnheardWhy =>
  now - since >= UNHEARD_LATE_MS ? "late" : "recent";
