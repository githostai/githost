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

const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const BOX = /^ {0,3}(?:[-*+]|\d{1,9}[.)]) \[([ xX])\][ \t]+(.*\S)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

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
    const mark = FENCE.exec(l)?.[1];
    if (fence !== undefined) {
      if (mark?.startsWith(fence) === true) fence = undefined;
      continue;
    }
    if (mark !== undefined) {
      fence = mark;
      continue;
    }
    const wasHidden = hidden;
    const opens = l.lastIndexOf("<!--");
    const closes = l.lastIndexOf("-->");
    if (opens !== -1 || closes !== -1) hidden = opens > closes;
    if (wasHidden) continue;
    const heading = HEADING.exec(l)?.[1]?.toLowerCase();
    if (heading !== undefined) {
      const when = WHENS.find((w) => HEADINGS[w].toLowerCase() === heading);
      open =
        when === undefined || found[when] !== undefined
          ? undefined
          : { when, from: i };
      continue;
    }
    const box = open === undefined ? null : BOX.exec(l);
    if (open === undefined || box === null) continue;
    const before = found[open.when];
    found[open.when] = {
      from: open.from,
      to: i + 1,
      boxes: [
        ...(before?.boxes ?? []),
        { text: box[2] ?? "", done: box[1] !== " ", line: i },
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

/**
 * A pull request's description as an agent writes it: `body`, or as it was, with the lists given in `lines` in place of
 * those it had. A list it doesn't speak of stays as it was, and what somebody ticked stays ticked where its words are the
 * same, since the agent may never have read either.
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
    const ticked = new Set(had.filter((b) => b.done).map((b) => b.text));
    const has = sectionsOf(lines)[when];
    const texts =
      given[when]?.map(plain).filter((t) => t !== "") ??
      (has === undefined ? had.map((b) => b.text) : undefined);
    // Its own list, in its own words: only what was ticked is put back.
    if (texts === undefined) {
      const boxes = new Map(has?.boxes.map((b) => [b.line, b]));
      lines = lines.map((l, i) => {
        const b = boxes.get(i);
        return b !== undefined && !b.done && ticked.has(b.text)
          ? l.replace("[ ]", "[x]")
          : l;
      });
      continue;
    }
    const section =
      texts.length === 0
        ? []
        : written(
            when,
            texts.map((text) => ({ text, done: ticked.has(text) })),
          );
    if (has !== undefined)
      lines = [...lines.slice(0, has.from), ...section, ...lines.slice(has.to)];
    else if (section.length > 0) added.push(section);
  }
  const above = lines.join("\n");
  if (added.length === 0) return above;
  return [above.trimEnd(), ...added.map((s) => s.join("\n"))]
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
