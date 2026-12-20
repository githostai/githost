// How far back Home looks (githost#157): since the visit before this one, or, in one press, today or the
// last seven days, since a glance at 8 moves what the page says at 9. Only what happened is told from
// there: what's wrong, what's ready and what's left to spend are as of now, however far back it looks.
import { dayStart } from "@githost/rest/home";

/** How far `?since=` asks to look; null: since the last visit. */
export type Back = "today" | "week" | null;

export const backOf = (asked: string | null): Back =>
  asked === "today" || asked === "week" ? asked : null;

/**
 * When Home tells from, in ms: the start of the reader's day, or of the one six days before it, or
 * their visit before this one. Undefined where that's their first: then it's simply where things stand.
 */
export function sinceWhen(
  back: Back,
  seen: number | undefined,
  zone: string | undefined,
  now: number,
): number | undefined {
  if (back === null) return seen;
  return dayStart(zone ?? "UTC", now, back === "today" ? 0 : 6);
}
