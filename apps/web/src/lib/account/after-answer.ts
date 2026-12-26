// What comes of an answer to an agent, for whoever gave it, until its next turn begins (githost#1089): whether there's
// anything for them to do. Its record says that they've written since it asked and that it isn't in a turn, never that it
// has read that. Nor does it know at once that a computer has gone: that takes minutes (repo's link-actor.ts GRACE_MS), so
// until then it's said as something that may be so. An agent on a machine of githost's has no computer to be off: githost
// starts that machine itself. Pure.

/** How long a wake nothing has taken still reads as under way. A real agent begins within seconds. */
export const WAKING_MS = 2 * 60_000;

/** `offline`: it waits for its computer. `soon`: what they wrote starts it. `late`: it should have begun by now. */
export type Next = "offline" | "soon" | "late";

export const nextOf = (at: number, offline: boolean, now: number): Next =>
  offline ? "offline" : now - at < WAKING_MS ? "soon" : "late";

/** What follows "You wrote back, and lead …". `computer`: what a sentence calls it. `onGithost`: it runs on githost's own machine. */
export const nextWords = (
  next: Next,
  computer: string,
  onGithost: boolean,
): string =>
  next === "offline"
    ? `goes on once ${computer} is back`
    : next === "soon"
      ? `goes on by itself${onGithost ? "" : ", unless its computer is off"}`
      : "hasn't gone on yet";

/** Its computer, for the sentence above: by name only to whoever is told it. */
export const computerCalled = (name: string | null): string =>
  name === null ? "its computer" : `its computer, ${name},`;
