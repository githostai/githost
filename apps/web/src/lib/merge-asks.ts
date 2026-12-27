// What whoever merges a pull request has to do themselves, from the lists in its description (githost#1057): before it,
// beside the button; after it, on the merged card, with whatever was left from before. Which lines those are, and for
// whom, is @githost/lib/merge-list's mergeAsks, so Home says the same (githost#1084).
import type { MergeAsks } from "@githost/lib/merge-list";
import type { TaskBox } from "@githost/lib/task-boxes";
import type { WentOut } from "./went-out.ts";

const COUNTS = ["", "one thing", "two things", "three things", "four things"];

/** The merge box's line while it could merge and something is still asked. `who` is undefined where the reader wrote it. */
export function asksFirst(open: number, who: string | undefined): string {
  const things = COUNTS[open] ?? `${String(open)} things`;
  return who === undefined
    ? `You left yourself ${things} to do first.`
    : `${who} asks ${things} of you first.`;
}

/**
 * Whether the change went live after its author last wrote the list: a box may ask for just that, and an agent asked to put
 * it online had done so while the card still asked its person to (githost#1136). An edit by its author since then has the
 * list as it stands now; a tick by anybody else says nothing of the other boxes.
 */
export const listedBeforeLive = (
  places: readonly Pick<WentOut, "now" | "at">[],
  edited: { readonly at: number; readonly byAuthor: boolean } | undefined,
): boolean => {
  const live = places.find((p) => p.now === "live");
  return (
    live !== undefined && !(edited?.byAuthor === true && edited.at > live.at)
  );
};

/** Over the boxes: whose words they are, and when they're to be done. */
export function asksHeading(
  asks: MergeAsks,
  merged: boolean,
  who: string | undefined,
  /** listedBeforeLive. */
  beforeLive = false,
): string {
  if (!merged)
    return who === undefined
      ? "Before you merge:"
      : `${who} asks you to, before you merge:`;
  if (asks.open === 0)
    return who === undefined
      ? "All done:"
      : `You've done all that ${who} asked:`;
  if (beforeLive)
    return `${who ?? "You"} listed this before the change went live:`;
  return who === undefined
    ? "Still yours to do:"
    : `Still yours to do, says ${who}:`;
}

/** The form a box's button sends, by where the box is (components/collab/TickForm.astro). */
export const TICK_FORM = { body: "tick-body", merge: "tick" } as const;

/** What a box's button sends: whether to tick it, which line it was on, and what it said. */
export const tickValue = (item: TaskBox): string =>
  `${item.done ? "off" : "on"}:${String(item.line)}:${item.text}`;

/** What tickValue wrote; undefined for anything else. */
export function tickOf(
  value: string,
): { line: number; text: string; done: boolean } | undefined {
  const m = /^(on|off):(\d{1,6}):([^\n]+)$/.exec(value);
  return m === null
    ? undefined
    : { done: m[1] === "on", line: Number(m[2]), text: m[3] ?? "" };
}
