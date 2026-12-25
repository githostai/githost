// What whoever merges a pull request has to do themselves, from the lists in its description (githost#1057): before it,
// beside the button; after it, on the merged card, with whatever was left from before.
import { MAX_MERGE_LINES, mergeListsOf } from "@githost/lib/merge-list";
import type { TaskBox } from "@githost/lib/task-boxes";
import type * as Issues from "@githost/repo/issues";

export interface MergeAsks {
  /** The boxes shown, as many as an agent may write in one list. */
  readonly items: readonly TaskBox[];
  /** How many more the description holds. */
  readonly more: number;
  /** How many aren't ticked, shown or not. */
  readonly open: number;
}

/** Whose lists are shown on a repository anybody can open a pull request in: people it already trusts with something. */
const KNOWN: ReadonlySet<Issues.AuthorRelation> = new Set([
  "owner",
  "member",
  "collaborator",
]);

/** Undefined where nothing's asked, or it isn't for this reader: only whoever may write here merges. */
export function mergeAsks(
  body: string,
  at: {
    readonly merged: boolean;
    readonly writes: boolean;
    readonly isPublic: boolean;
    readonly relation: Issues.AuthorRelation;
  },
): MergeAsks | undefined {
  if (!at.writes || (at.isPublic && !KNOWN.has(at.relation))) return undefined;
  const { before, after } = mergeListsOf(body);
  const all = at.merged ? [...before.filter((i) => !i.done), ...after] : before;
  if (all.length === 0) return undefined;
  const items = all.slice(0, MAX_MERGE_LINES);
  return {
    items,
    more: all.length - items.length,
    open: all.filter((i) => !i.done).length,
  };
}

const COUNTS = ["", "one thing", "two things", "three things", "four things"];

/** The merge box's line while it could merge and something is still asked. `who` is undefined where the reader wrote it. */
export function asksFirst(open: number, who: string | undefined): string {
  const things = COUNTS[open] ?? `${String(open)} things`;
  return who === undefined
    ? `You left yourself ${things} to do first.`
    : `${who} asks ${things} of you first.`;
}

/** Over the boxes: whose words they are, and when they're to be done. */
export function asksHeading(
  asks: MergeAsks,
  merged: boolean,
  who: string | undefined,
): string {
  if (!merged)
    return who === undefined
      ? "Before you merge:"
      : `${who} asks you to, before you merge:`;
  if (asks.open === 0)
    return who === undefined
      ? "All done:"
      : `You've done all that ${who} asked:`;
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
