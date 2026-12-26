// A task list's boxes in a text's Markdown, and ticking one (githost#1078). The engine says after a conversation's HTML
// which line each box is on (crates/engine/src/markdown.rs, boxes), so a page can tick the one that was pressed.

/** One thing to do. `line`: which of the text's lines its box is on, from 0. */
export interface TaskBox {
  readonly text: string;
  readonly done: boolean;
  readonly line: number;
}

const MARK = /<!--githost:boxes ([\d,]+)-->/g;

/** The line each of the HTML's boxes is on, in order; undefined where it doesn't say, or was put together from several texts. */
export function boxLines(html: string): readonly number[] | undefined {
  const [one, two] = [...html.matchAll(MARK)];
  return one?.[1] === undefined || two !== undefined
    ? undefined
    : one[1].split(",").map(Number);
}

/** `html` without that. */
export const withoutBoxLines = (html: string): string => html.replace(MARK, "");

// The rest of the line is taken whole and trimmed after: a pattern that looks for its end across a long run of spaces
// takes time that grows with the run, and anybody may write such a line.
const TASK = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+\[([ \txX])\][ \t](.*)$/;

/** The box on one line of Markdown, in a list, a list's list or a quote; undefined where it has none, or says nothing. */
export function boxOn(
  line: string | undefined,
): Omit<TaskBox, "line"> | undefined {
  const [, mark, rest] = TASK.exec(line?.replace(/\r$/, "") ?? "") ?? [];
  const text = rest?.trim() ?? "";
  return mark === undefined || text === ""
    ? undefined
    : { text, done: mark.toLowerCase() === "x" };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The code fence that's open after `line`, `open` being the one before it: only a bare one as long closes it. */
export function fenceAfter(
  open: string | undefined,
  line: string,
): string | undefined {
  const [, mark, rest = ""] = FENCE.exec(line) ?? [];
  if (mark === undefined) return open;
  if (open === undefined) return mark;
  return mark.startsWith(open) && rest.trim() === "" ? undefined : open;
}

/** The lines, by number, that are neither fenced code nor in what an HTML comment hides, as a repository's template may have it. */
export function shownLines(lines: readonly string[]): ReadonlySet<number> {
  const shown = new Set<number>();
  let fence: string | undefined;
  let hidden = false;
  for (const [i, l] of lines.entries()) {
    const inCode = fence !== undefined;
    fence = fenceAfter(fence, l);
    if (inCode || fence !== undefined) continue;
    const wasHidden = hidden;
    const opens = l.lastIndexOf("<!--");
    const closes = l.lastIndexOf("-->");
    if (opens !== -1 || closes !== -1) hidden = opens > closes;
    if (!wasHidden) shown.add(i);
  }
  return shown;
}

/**
 * The text with the box that says `text` ticked, or not: the one on `line` where it still says so, else the only one that
 * does outside code and comments, since an edit above moves it. Undefined where none does any more, or several do and which was meant can't be told.
 */
export function withTick(
  body: string,
  box: { readonly line: number; readonly text: string },
  done: boolean,
): string | undefined {
  const lines = body.split("\n");
  const says = (i: number): boolean => boxOn(lines[i])?.text === box.text;
  const same = says(box.line)
    ? [box.line]
    : [...shownLines(lines)].filter((i) => says(i));
  const [at] = same;
  if (at === undefined || same.length > 1) return undefined;
  lines[at] = (lines[at] ?? "").replace(/\[[ \txX]\]/, done ? "[x]" : "[ ]");
  return lines.join("\n");
}

/** Whether `now` says what `was` did, but for which of its boxes are ticked. */
export function onlyTicked(was: string, now: string): boolean {
  // A form sends its lines with \r\n, and an agent without, often less the last blank one: neither is a word.
  const before = was.trimEnd().split(/\r?\n/);
  const after = now.trimEnd().split(/\r?\n/);
  return (
    before.length === after.length &&
    before.every((line, i) => {
      const then = after[i] ?? "";
      return (
        line === then ||
        (boxOn(line) !== undefined && bare(line) === bare(then))
      );
    })
  );
}
const bare = (line: string): string => line.replace(/\[[ xX]\]/, "[ ]");
