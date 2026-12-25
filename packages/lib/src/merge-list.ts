// What whoever merges a pull request has to do themselves (githost#1057), kept in its description as a task list under
// a heading of its own, so a person can edit it and any program on GitHub's API reads it.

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

/** One thing to do. `line`: which of the description's lines its box is on, from 0. */
export interface MergeBox {
  readonly text: string;
  readonly done: boolean;
  readonly line: number;
}

/** Where a list stands: from its heading to past its last box. */
interface Section {
  readonly from: number;
  readonly to: number;
  readonly boxes: readonly MergeBox[];
}

// Each matches a line's start alone, and the rest is trimmed: a pattern that looks for the end across a long run of
// spaces takes time that grows with its cube, and anybody may write such a line.
const HEADING = /^ {0,3}#{1,6}[ \t](.*)$/;
const BOX = /^ {0,3}(?:[-*+]|\d{1,9}[.)]) \[([ xX])\][ \t](.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** A heading's words, without the #s that may close it; undefined where the line is none. */
function headingOf(line: string): string | undefined {
  const rest = HEADING.exec(line)?.[1]?.trim();
  if (rest === undefined) return undefined;
  let end = rest.length;
  while (rest.charAt(end - 1) === "#") end--;
  return rest.slice(0, end).trimEnd();
}

/** The code fence that's open after `line`, `open` being the one before it: only a bare one as long closes it. */
function fenceAfter(
  open: string | undefined,
  line: string,
): string | undefined {
  const [, mark, rest = ""] = FENCE.exec(line) ?? [];
  if (mark === undefined) return open;
  if (open === undefined) return mark;
  return mark.startsWith(open) && rest.trim() === "" ? undefined : open;
}

/** Each list in a description, by its heading at any level: the first with boxes under it. Fenced code is passed over,
 * and so is what an HTML comment hides, as a repository's template may have it. */
function sectionsOf(lines: readonly string[]): {
  readonly [W in When]?: Section;
} {
  const found: { [W in When]?: Section } = {};
  let fence: string | undefined;
  let hidden = false;
  let open: { readonly when: When; readonly from: number } | undefined;
  for (const [i, l] of lines.entries()) {
    const inCode = fence !== undefined;
    fence = fenceAfter(fence, l);
    if (inCode || fence !== undefined) continue;
    const wasHidden = hidden;
    const opens = l.lastIndexOf("<!--");
    const closes = l.lastIndexOf("-->");
    if (opens !== -1 || closes !== -1) hidden = opens > closes;
    if (wasHidden) continue;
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
  readonly [W in When]: readonly MergeBox[];
} {
  const { before, after } = sectionsOf(body.split(/\r?\n/));
  return { before: before?.boxes ?? [], after: after?.boxes ?? [] };
}

/** One thing to do on one line: a line break would end the box, and a box of its own would be two. */
const plain = (line: string): string =>
  line
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:[-*+] )?(?:\[[ xX]\] )?/, "");

const written = (when: When, boxes: readonly Omit<MergeBox, "line">[]) => [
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

/**
 * The description with the box that says `text` ticked, or not (githost#1057): the one on `line` where it still says so,
 * else the first that does, since an edit above moves it. Undefined where no box of either list says that any more.
 */
export function withTick(
  body: string,
  box: { readonly line: number; readonly text: string },
  done: boolean,
): string | undefined {
  const { before, after } = mergeListsOf(body);
  const same = [...before, ...after].filter((i) => i.text === box.text);
  const found = same.find((i) => i.line === box.line) ?? same[0];
  if (found === undefined) return undefined;
  const lines = body.split("\n");
  lines[found.line] = (lines[found.line] ?? "").replace(
    /\[[ xX]\]/,
    done ? "[x]" : "[ ]",
  );
  return lines.join("\n");
}
