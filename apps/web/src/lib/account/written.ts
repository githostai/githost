// What an agent's own row (own-row.ts) says of a word from whoever it answers to: that's why it rests with its goal not done.
import type { Listing } from "@githost/repo/tenant";

type Row = Pick<Listing.Listed, "held" | "run">;

/** Whoever it answers to has written to it, and with its goal still open it needs nobody. */
export interface Written {
  /** When, where its row keeps that: null for a word that came once it had already stopped. */
  readonly at: number | null;
}

export function writtenOf(row: Row | null): Written | null {
  const held = row?.held ?? null;
  if (row === null || held === null || held.state === "says_done") return null;
  const at = held.answeredAt ?? null;
  // It's told 45 seconds later that a turn is over (auth's RESTING_TOLD_MS), and until then says no more of when it stopped
  // than of one that was written to. Taken for that, the page said Resting of one that needed a word (githost#1155).
  const { run } = row;
  const rests = run.state === "asleep" || run.resting !== null;
  return at !== null ||
    (rests && held.state === "idle" && held.idleSince === null)
    ? { at }
    : null;
}
