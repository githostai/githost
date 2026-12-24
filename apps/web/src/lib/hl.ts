import type { Tokens } from "./diff.ts";
import { unseenIn } from "./unseen-in-code.ts";

/** Stretches [from, to) of a line's text, in order and apart (lib/diff-marks.ts). */
export type Marks = readonly (readonly [number, number])[];

/** Text with characters in it that don't show, cut around them; each with its code, or none where it goes on from the part before. */
export interface Hiding {
  readonly around: readonly (
    | string
    | { readonly unseen: string; readonly code: string | undefined }
  )[];
}

/** A piece of a line in one color: its text cut where it may break (a break after each but the last). */
export interface Piece {
  /** The token's class, when content.css colors it. */
  readonly cls: string | undefined;
  readonly parts: readonly (string | Hiding)[];
  /** It ended on a break: one more after the piece, outside its color. */
  readonly tail: boolean;
}

/** Pieces side by side that are all marked as changed, or all not. */
export interface Run {
  readonly marked: boolean;
  readonly pieces: readonly Piece[];
}

/** An unbroken run this long offers a break after its punctuation. Shorter ones fit a phone's line. */
const LONG = 28;
// The token kinds content.css colors: a span for any other kind (punctuation, plain names) would be
// weight with no look, and on a long diff those spans were most of the page.
const STYLED = new Set([
  "t-a",
  "t-c",
  "t-d",
  "t-f",
  "t-g",
  "t-h",
  "t-i",
  "t-k",
  "t-n",
  "t-s",
  "t-t",
]);

/**
 * A line of code as Hl.astro draws it: its tokens (or, with none, its text as one), cut where a mark
 * starts or ends, so that a mark covers exactly its stretch whatever the colors under it are.
 */
export function runsOf(
  tokens: Tokens | null | undefined,
  text: string,
  marks: Marks | undefined,
): Run[] {
  const toks: Tokens = tokens ?? [["", text]];
  const line = toks.map(([, t]) => t).join("");
  // The length of the unbroken run each character of the line is in.
  const runAt = new Array<number>(line.length).fill(0);
  for (const m of line.matchAll(/\S+/g))
    runAt.fill(m[0].length, m.index, m.index + m[0].length);

  const unseen = unseenIn(line);
  /** The line's text from..to, whole where all of it shows. */
  const part = (from: number, to: number): string | Hiding => {
    const hidden = unseen.filter((u) => u.at < to && u.end > from);
    if (hidden.length === 0) return line.slice(from, to);
    const around: Hiding["around"][number][] = [];
    let at = from;
    for (const u of hidden) {
      const [start, end] = [Math.max(u.at, from), Math.min(u.end, to)];
      if (start > at) around.push(line.slice(at, start));
      around.push({
        unseen: line.slice(start, end),
        code: start === u.at ? u.code : undefined,
      });
      at = end;
    }
    if (to > at) around.push(line.slice(at, to));
    return { around };
  };

  const piece = (cls: string, from: number, to: number): Piece => {
    const parts: (string | Hiding)[] = [];
    let start = from;
    // Up to the piece's last character: a separator that is a piece of its own breaks after it too.
    // Never inside a string: its punctuation is its content (split(",") broke as split(", / ")).
    if (cls !== "t-s")
      for (let i = from; i < to; i++) {
        const next = line[i + 1];
        if (
          ".,([{/=".includes(line[i] ?? " ") &&
          next !== undefined &&
          next !== " " &&
          (runAt[i] ?? 0) >= LONG
        ) {
          parts.push(part(start, i + 1));
          start = i + 1;
        }
      }
    const tail = parts.length > 0 && start === to;
    if (!tail) parts.push(part(start, to));
    return { cls: STYLED.has(cls) ? cls : undefined, parts, tail };
  };

  const runs: { marked: boolean; pieces: Piece[] }[] = [];
  let at = 0;
  let k = 0;
  for (const [cls, t] of toks) {
    const end = at + t.length;
    while (at < end) {
      while (marks?.[k] !== undefined && marks[k]![1] <= at) k++;
      const mark = marks?.[k];
      const marked = mark !== undefined && mark[0] <= at;
      const to = Math.min(
        end,
        mark === undefined ? end : marked ? mark[1] : mark[0],
      );
      const last = runs.at(-1);
      if (last?.marked === marked) last.pieces.push(piece(cls, at, to));
      else runs.push({ marked, pieces: [piece(cls, at, to)] });
      at = to;
    }
  }
  return runs;
}
