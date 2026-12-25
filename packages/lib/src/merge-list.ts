// What whoever merges a pull request has to do themselves (githost#1057), kept in its description as a task list under
// a heading of its own, so a person can edit it and any program on GitHub's API reads it.

import { fenceAfter, shownLines, type TaskBox } from "./task-boxes.ts";

const HEADINGS = {
  before: "Before you merge",
  after: "After you merge",
} as const;

export type When = keyof typeof HEADINGS;
const WHENS: readonly When[] = ["before", "after"];

/** The most lines each list takes: past a few, nobody reads them before they merge. */
export const MAX_MERGE_LINES = 5;

/** The lines of each list; one left out isn't said. */
export type MergeLines = {
  readonly [W in When]?: readonly string[] | undefined;
};

/** Where a list stands: from its heading to past its last box. */
interface Section {
  readonly from: number;
  readonly to: number;
  readonly boxes: readonly TaskBox[];
}

// Each matches a line's start alone, and the rest is trimmed: a pattern that looks for the end across a long run of
// spaces takes time that grows with its cube, and anybody may write such a line.
const HEADING = /^ {0,3}#{1,6}[ \t](.*)$/;
const BOX = /^ {0,3}(?:[-*+]|\d{1,9}[.)]) \[([ xX])\][ \t](.*)$/;

/** A heading's words, without the #s that may close it; undefined where the line is none. */
function headingOf(line: string): string | undefined {
  const rest = HEADING.exec(line)?.[1]?.trim();
  if (rest === undefined) return undefined;
  let end = rest.length;
  while (rest.charAt(end - 1) === "#") end--;
  return rest.slice(0, end).trimEnd();
}

/** Each list in a description, by its heading at any level: the first with boxes under it. Fenced code is passed over,
 * and so is what an HTML comment hides, as a repository's template may have it. */
function sectionsOf(lines: readonly string[]): {
  readonly [W in When]?: Section;
} {
  const found: { [W in When]?: Section } = {};
  const shown = shownLines(lines);
  let open: { readonly when: When; readonly from: number } | undefined;
  for (const [i, l] of lines.entries()) {
    if (!shown.has(i)) continue;
    const heading = headingOf(l)?.toLowerCase();
    if (heading !== undefined) {
      const when = WHENS.find((w) => HEADINGS[w].toLowerCase() === heading);
      open =
        when === undefined || found[when] !== undefined
          ? undefined
          : { when, from: i };
      continue;
    }
    const box = open === undefined ? null : BOX.exec(l);
    const text = box?.[2]?.trim() ?? "";
    if (open === undefined || box === null || text === "") continue;
    const before = found[open.when];
    found[open.when] = {
      from: open.from,
      to: i + 1,
      boxes: [
        ...(before?.boxes ?? []),
        { text, done: box[1] !== " ", line: i },
      ],
    };
  }
  return found;
}

/** What a description says is to be done before the merge and after it. */
export function mergeListsOf(body: string): {
  readonly [W in When]: readonly TaskBox[];
} {
  const { before, after } = sectionsOf(body.split(/\r?\n/));
  return { before: before?.boxes ?? [], after: after?.boxes ?? [] };
}

export interface MergeAsks {
  /** The boxes shown, as many as an agent may write in one list. */
  readonly items: readonly TaskBox[];
  /** How many more the description holds. */
  readonly more: number;
  /** How many aren't ticked, shown or not. */
  readonly open: number;
}

/** Whose lists are shown on a repository anybody can open a pull request in: people it already trusts with something. */
const KNOWN: ReadonlySet<string> = new Set(["owner", "member", "collaborator"]);

/**
 * What whoever merges has to do themselves: before it, that list; after it, what was left of that one, then the other.
 * Undefined where nothing's asked, or it isn't for this reader: only whoever may write here merges.
 */
export function mergeAsks(
  body: string,
  at: {
    readonly merged: boolean;
    readonly writes: boolean;
    readonly isPublic: boolean;
    /** What its author is to the repository. */
    readonly relation: string;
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

/** What's still to be done after a merge: the first line that isn't ticked, and how many more there are. */
export interface MergeLeft {
  readonly first: TaskBox;
  readonly more: number;
}

/** That, by the same rule as the merged card's; undefined where nothing is, or it isn't for this reader. */
export function mergeLeft(
  body: string,
  at: Omit<Parameters<typeof mergeAsks>[1], "merged">,
): MergeLeft | undefined {
  const asks = mergeAsks(body, { ...at, merged: true });
  if (asks === undefined || asks.open === 0) return undefined;
  const { before, after } = mergeListsOf(body);
  const first = [...before, ...after].find((i) => !i.done);
  return first === undefined ? undefined : { first, more: asks.open - 1 };
}

/** One thing to do on one line: a line break would end the box, and a box of its own would be two. */
const plain = (line: string): string =>
  line
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:[-*+] )?(?:\[[ xX]\] )?/, "");

const written = (when: When, boxes: readonly Omit<TaskBox, "line">[]) => [
  `### ${HEADINGS[when]}`,
  "",
  ...boxes.map((b) => `- [${b.done ? "x" : " "}] ${b.text}`),
];

/** The fence a description leaves open, which would take in whatever is added after it; undefined where it leaves none. */
function openFence(lines: readonly string[]): string | undefined {
  let fence: string | undefined;
  for (const l of lines) fence = fenceAfter(fence, l);
  return fence;
}

/**
 * A pull request's description as an agent writes it: `body`, or as it was, with the lists given in `lines` in place of
 * those it had. A list it doesn't speak of stays as it was. Whether a line that was there is ticked is as it was, both
 * ways: the agent may have read it before somebody ticked it or took that back, and it's theirs to say.
 */
export function withMergeLists(
  was: string,
  body: string | undefined,
  given: MergeLines,
): string {
  const before = sectionsOf(was.split(/\r?\n/));
  let lines = (body ?? was).split(/\r?\n/);
  const added: string[][] = [];
  for (const when of WHENS) {
    const had = before[when]?.boxes ?? [];
    const done = new Map(had.map((b) => [b.text, b.done]));
    const has = sectionsOf(lines)[when];
    const texts =
      given[when]?.map(plain).filter((t) => t !== "") ??
      (has === undefined ? had.map((b) => b.text) : undefined);
    // Its own list, in its own words and order: only whether each is ticked is put right.
    if (texts === undefined) {
      const boxes = new Map(has?.boxes.map((b) => [b.line, b]));
      lines = lines.map((l, i) => {
        const b = boxes.get(i);
        const now = b === undefined ? undefined : done.get(b.text);
        return b === undefined || now === undefined || now === b.done
          ? l
          : l.replace(/\[[ xX]\]/, now ? "[x]" : "[ ]");
      });
      continue;
    }
    const section =
      texts.length === 0
        ? []
        : written(
            when,
            texts.map((text) => ({ text, done: done.get(text) === true })),
          );
    if (has !== undefined)
      lines = [...lines.slice(0, has.from), ...section, ...lines.slice(has.to)];
    else if (section.length > 0) added.push(section);
  }
  if (added.length === 0) return lines.join("\n");
  const fence = openFence(lines);
  const above = [...lines, ...(fence === undefined ? [] : [fence])];
  return [above.join("\n").trimEnd(), ...added.map((s) => s.join("\n"))]
    .filter((part) => part !== "")
    .join("\n\n");
}
