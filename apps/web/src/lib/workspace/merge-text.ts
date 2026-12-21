// Two people in one file (program#489). Somebody else wrote a file you have open: `mergeText` takes what you both
// started from, what you have now and what's in the file now, and says how to bring their change into yours. It never
// drops a line of either. Where you changed different lines, theirs go in around yours. Where you both changed the
// same lines differently, yours stay and theirs come back as a clash, for the page to show and the person to settle.
//
// It works on whole lines, as git's merge does, so half of one person's line never joins half of the other's. The
// changes it answers are smaller than lines, so an editor applying them keeps its cursor and selection where they were.
import { diff, presentableDiff } from "@codemirror/merge";

/** One replacement in the text you have now: `[from, to)` becomes `insert`. */
export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/** Lines you both changed, differently. Yours are in the text already, at `[from, to)` once `changes` are applied. */
export interface Clash {
  readonly from: number;
  readonly to: number;
  readonly mine: string;
  readonly theirs: string;
  /** What those lines were before either changed them. */
  readonly was: string;
}

export interface Merged {
  /** What to change in yours, in order, by its positions now. */
  readonly changes: readonly TextChange[];
  readonly clashes: readonly Clash[];
}

/** Lines that one side changed: `[fromA, toA)` of what you both started from is that side's `[from, to)`. */
interface Hunk {
  readonly fromA: number;
  readonly toA: number;
  readonly from: number;
  readonly to: number;
  /** What it put there has no newline at its end, so nothing can follow it without joining its line. */
  readonly open: boolean;
}

// Past this many edits apart, two texts are taken as changed throughout, so a rewritten file can't hold the page up.
const DIFF = { scanLimit: 2000, timeout: 200 };

/** A text's lines, each with its newline, and where each starts (and the end, last). */
function linesOf(text: string): {
  lines: readonly string[];
  at: readonly number[];
} {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const at = [0];
  for (const l of lines) at.push((at.at(-1) ?? 0) + l.length);
  return { lines, at };
}

/** What changed from `a` to `b`, by whole lines: each line stands as one character, and those are compared. */
function hunks(a: string, b: string): readonly Hunk[] {
  const x = linesOf(a);
  const y = linesOf(b);
  const names = new Map<string, number>();
  const spell = (lines: readonly string[]): string =>
    lines
      .map((l) => {
        const n = names.get(l) ?? names.size;
        names.set(l, n);
        return String.fromCharCode(n);
      })
      .join("");
  const [p, q] = [spell(x.lines), spell(y.lines)];
  // More different lines than there are characters: all of it is one change.
  const found =
    names.size > 0xffff
      ? [{ fromA: 0, toA: p.length, fromB: 0, toB: q.length }]
      : diff(p, q, DIFF);
  return found.map((c) => {
    const from = y.at[c.fromB] ?? 0;
    const to = y.at[c.toB] ?? b.length;
    return {
      fromA: x.at[c.fromA] ?? 0,
      toA: x.at[c.toA] ?? a.length,
      from,
      to,
      open: to > from && b[to - 1] !== "\n",
    };
  });
}

/** Whether two changes meet. Lines side by side don't; two insertions at one place do, since either could go first. */
function meet(x: Hunk, y: Hunk): boolean {
  if (x.fromA === x.toA && y.fromA === y.toA && x.fromA === y.fromA)
    return true;
  if ((x.open && x.toA === y.fromA) || (y.open && y.toA === x.fromA))
    return true;
  // Lines put in the middle of the other's change meet it, though they take none of its lines themselves.
  return x.fromA < y.toA && y.fromA < x.toA;
}

export function mergeText(base: string, mine: string, theirs: string): Merged {
  if (theirs === base || theirs === mine) return { changes: [], clashes: [] };
  const ours = hunks(base, mine);
  const others = hunks(base, theirs);

  /** Where a place outside all of your changes is in your text now. */
  const inMine = (at: number): number => {
    let shift = 0;
    for (const h of ours) if (h.toA <= at) shift = h.to - h.toA;
    return at + shift;
  };

  const changes: TextChange[] = [];
  const clashes: Omit<Clash, "mine">[] = [];
  let i = 0;
  while (i < others.length) {
    const first = others[i];
    if (first === undefined) break;
    // Everything that meets, gathered from both sides until it stops growing: one of yours can span two of theirs.
    let last = i;
    let met = ours.filter((h) => meet(h, first));
    for (;;) {
      const next = others[last + 1];
      if (next === undefined || !met.some((h) => meet(h, next))) break;
      last += 1;
      met = ours.filter((h) =>
        others.slice(i, last + 1).some((o) => meet(h, o)),
      );
    }
    const end = others[last] ?? first;
    i = last + 1;

    if (met.length === 0) {
      const at = inMine(first.fromA);
      const put = theirs.slice(first.from, first.to);
      for (const c of presentableDiff(
        base.slice(first.fromA, first.toA),
        put,
        DIFF,
      ))
        changes.push({
          from: at + c.fromA,
          to: at + c.toA,
          insert: put.slice(c.fromB, c.toB),
        });
      continue;
    }

    const m0 = met[0];
    const m1 = met.at(-1);
    if (m0 === undefined || m1 === undefined) continue;
    // The same stretch of the start, as each side has it: their lines and yours, with what neither touched between.
    const fromA = Math.min(m0.fromA, first.fromA);
    const toA = Math.max(m1.toA, end.toA);
    const from = m0.from - (m0.fromA - fromA);
    const to = m1.to + (toA - m1.toA);
    const theirPart = theirs.slice(
      first.from - (first.fromA - fromA),
      end.to + (toA - end.toA),
    );
    if (theirPart !== mine.slice(from, to))
      clashes.push({
        from,
        to,
        theirs: theirPart,
        was: base.slice(fromA, toA),
      });
  }

  const shifted = (at: number): number =>
    changes.reduce(
      (n, c) => (c.to <= at ? n + c.insert.length - (c.to - c.from) : n),
      at,
    );
  return {
    changes,
    clashes: clashes.map((c) => ({
      from: shifted(c.from),
      to: shifted(c.from) + (c.to - c.from),
      mine: mine.slice(c.from, c.to),
      theirs: c.theirs,
      was: c.was,
    })),
  };
}

/** `text` with `changes` made: what an editor holds after applying them. */
export function applyChanges(
  text: string,
  changes: readonly TextChange[],
): string {
  let out = "";
  let at = 0;
  for (const c of changes) {
    out += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  return out + text.slice(at);
}
