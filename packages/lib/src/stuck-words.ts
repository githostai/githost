// What it may mean to people that a step is stuck (queue.ts IF_STUCK), in the words an administrator reads
// it with on Home, on the page of what's stuck and in their notifications (githost/githost#854).
import { IF_STUCK, type IfStuck } from "./queue.ts";

/** What's said beyond the page: a list that's out of date isn't worth anybody's Home. */
export type StuckTold = Exclude<IfStuck, "tidying">;

export const STUCK_SAYS: Readonly<Record<StuckTold, string>> = {
  access:
    "Access that somebody ended, such as a leaked token's, may still work.",
  running:
    "An agent that was stopped may still be running, or one started again may still be stopped.",
  stored: "Something that was deleted may still be stored.",
  waiting: "An agent or a check that should have gone on may still be waiting.",
  money: "What somebody used or paid for may be counted wrong.",
  untold: "Somebody may not have been told something meant for them.",
  unfinished: "A change to a repository may be only partly done.",
};

/** The order they matter in, worst first. */
export const STUCK_TOLD: readonly StuckTold[] = IF_STUCK.filter(
  (means) => means !== "tidying",
);

/** The worst of `means`, as the directory holds them; null when none is worth telling. */
export function worstStuck(means: readonly string[]): StuckTold | null {
  return STUCK_TOLD.find((one) => means.includes(one)) ?? null;
}
