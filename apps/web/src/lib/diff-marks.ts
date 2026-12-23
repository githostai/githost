// What changed within a changed line (githost/githost#309): which removed line became which added one,
// and which words of the two differ. Worked out as the page draws the lines, from the lines alone, so the
// marks come with the text. Most of it is knowing when to say nothing: two lines that share little are a
// line gone and a line come, and marks all over them would answer no question a reader has.
//
// A block (removed lines, then added ones) is read twice. First line by line: each removed line pairs with
// the added line it became, never crossing. Then what the pairs left over is compared across the line
// breaks, so words that only moved to the next line, in a call split over several or a paragraph wrapped
// again, aren't marked as changed.
import type { DiffLine } from "./diff.ts";
import type { Marks } from "./hl.ts";

/** What was edited in a parsed patch, by its lines' indexes. */
export interface Edits {
  /** The stretches of a line's text that changed; a line with nothing to mark isn't there. */
  readonly marks: ReadonlyMap<number, Marks>;
  /** The added line each removed one became, in order and never crossing. */
  readonly became: ReadonlyMap<number, number>;
}

/** The longest line compared, in characters: past it a line is data, such as a minified file. */
const LONGEST = 10_000;
/** The most pairs of lines one block compares. Past it the block was rewritten, and only line for line is tried. */
const PAIRS = 2_500;
/** The most comparisons of two words one file's marks may take. Past it, nothing more is marked. */
const WORK = 2_000_000;
/** What two lines keep in common between two changes and still reads as part of them: "(", "', ". */
const SCRAP = 2;
/** The least that counts as having moved across a line break, in characters: less is there by chance. */
const MOVED = 6;

/** The least of a line's words that must have stayed around a single change, in characters. */
const WORDS = 4;

/** One side of a block, its lines' words one after another. */
interface Side {
  readonly lines: readonly string[];
  /** Each word as a number, the same for the same word on either side. */
  readonly ids: readonly number[];
  /** What each word counts for: its length, and nothing for spaces. */
  readonly weighs: readonly number[];
  /** Whether each is a name or a number, not spaces or punctuation. */
  readonly names: readonly boolean[];
  /** Where each word starts and ends in its line. */
  readonly at: readonly (readonly [number, number])[];
  /** Each line's first word, and then the count of them all. */
  readonly from: readonly number[];
  /** What each line weighs. */
  readonly weight: readonly number[];
  /** The word on the other side each word is the same as; -1 for one that changed. */
  readonly kept: Int32Array;
}

/** A name whole, "isn't" too, each other mark by itself, a run of spaces as one. */
const WORD = /[\p{L}\p{M}\p{N}_$]+(?:['’]\p{L}+)*|\s+|[^]/gu;
const NAME = /[\p{L}\p{N}]/u;
const isSpace = (text: string): boolean => text.trim() === "";

function sideOf(lines: readonly string[], known: Map<string, number>): Side {
  const ids: number[] = [];
  const weighs: number[] = [];
  const names: boolean[] = [];
  const at: [number, number][] = [];
  const from = [0];
  const weight: number[] = [];
  for (const line of lines) {
    let sum = 0;
    if (line.length <= LONGEST)
      for (const { 0: word, index } of line.matchAll(WORD)) {
        let id = known.get(word);
        if (id === undefined) known.set(word, (id = known.size));
        const weighed = isSpace(word) ? 0 : word.length;
        ids.push(id);
        weighs.push(weighed);
        names.push(NAME.test(word));
        at.push([index, index + word.length]);
        sum += weighed;
      }
    from.push(ids.length);
    weight.push(sum);
  }
  const kept = new Int32Array(ids.length).fill(-1);
  return { lines, ids, weighs, names, at, from, weight, kept };
}

/** Comparisons still to be made, for one file. */
interface Left {
  work: number;
}

type Same = readonly [number, number];

/** Which of `a`'s words from..to are also `b`'s, in order: the heaviest common run. Null past the work left. */
function common(
  a: Side,
  [a0, a1]: Same,
  b: Side,
  [b0, b1]: Same,
  left: Left,
): readonly Same[] | null {
  let head = 0;
  while (
    a0 + head < a1 &&
    b0 + head < b1 &&
    a.ids[a0 + head] === b.ids[b0 + head]
  )
    head++;
  let tail = 0;
  while (
    tail < Math.min(a1 - a0, b1 - b0) - head &&
    a.ids[a1 - 1 - tail] === b.ids[b1 - 1 - tail]
  )
    tail++;
  const [x, y] = [a0 + head, b0 + head];
  const [n, m] = [a1 - tail - x, b1 - tail - y];
  if (n * m > left.work) return null;
  left.work -= n * m;
  const out: Same[] = [];
  for (let k = 0; k < head; k++) out.push([a0 + k, b0 + k]);
  if (n > 0 && m > 0) {
    // In hundredths, a space counting for one: of two equal answers, the one that keeps it wins.
    const w = m + 1;
    const best = new Int32Array((n + 1) * w);
    const theirs = Int32Array.from({ length: m }, (_, j) => b.ids[y + j] ?? -1);
    const worth = (i: number) => (a.weighs[x + i] ?? 0) * 100 + 1;
    for (let i = n - 1; i >= 0; i--) {
      const id = a.ids[x + i] ?? -2;
      const gain = worth(i);
      const row = i * w;
      for (let j = m - 1; j >= 0; j--) {
        const down = best[row + w + j] ?? 0;
        const right = best[row + j + 1] ?? 0;
        let most = down > right ? down : right;
        if (theirs[j] === id) {
          const both = (best[row + w + j + 1] ?? 0) + gain;
          if (both > most) most = both;
        }
        best[row + j] = most;
      }
    }
    let [i, j] = [0, 0];
    while (i < n && j < m) {
      const here = best[i * w + j] ?? 0;
      if (
        a.ids[x + i] === b.ids[y + j] &&
        here === (best[(i + 1) * w + j + 1] ?? 0) + worth(i)
      )
        out.push([x + i++, y + j++]);
      else if (here === (best[(i + 1) * w + j] ?? 0)) i++;
      else j++;
    }
  }
  for (let k = tail; k > 0; k--) out.push([a1 - k, b1 - k]);
  return out;
}

/** Whether nothing but spaces stands between words `from` and `to` of `side`. */
function apart(side: Side, from: number, to: number): boolean {
  for (let k = from; k < to; k++) if (side.weighs[k] !== 0) return false;
  return true;
}

/** `same` in runs, a run going on while only spaces differ, and what each weighs. */
function runsOf(
  a: Side,
  b: Side,
  same: readonly Same[],
): readonly { readonly run: readonly Same[]; readonly weight: number }[] {
  const out: { run: Same[]; weight: number }[] = [];
  for (const [i, j] of same) {
    const last = out.at(-1);
    const before = last?.run.at(-1);
    const weight = a.weighs[i] ?? 0;
    if (
      last !== undefined &&
      before !== undefined &&
      apart(a, before[0] + 1, i) &&
      apart(b, before[1] + 1, j)
    ) {
      last.run.push([i, j]);
      last.weight += weight;
    } else out.push({ run: [[i, j]], weight });
  }
  return out;
}

/** A line read as edited into another: how alike they are, and the words they share. */
interface Edit {
  readonly alike: number;
  readonly same: readonly Same[];
}

/** The changed stretches of one line of `side`, those only spaces apart read as one. */
function stretches(
  side: Side,
  line: number,
  same: (word: number) => boolean,
): [number, number][] {
  const text = side.lines[line] ?? "";
  const out: [number, number][] = [];
  for (let k = side.from[line] ?? 0; k < (side.from[line + 1] ?? 0); k++) {
    const word = side.at[k];
    if (word === undefined || same(k)) continue;
    const last = out.at(-1);
    if (last !== undefined && isSpace(text.slice(last[1], word[0])))
      last[1] = word[1];
    else out.push([word[0], word[1]]);
  }
  return out;
}

/**
 * Whether lines weighing `x` and `y` that share `shared` may be one edited: half of the two is the same, or
 * one is the other with something added.
 */
const likely = (shared: number, x: number, y: number): boolean =>
  2 * shared >= 0.55 * (x + y) || shared >= 0.8 * Math.min(x, y);

/** What the words among `same` weigh, without the punctuation. */
const said = (a: Side, same: readonly Same[]): number =>
  same.reduce(
    (sum, [k]) => (a.names[k] === true ? sum + (a.weighs[k] ?? 0) : sum),
    0,
  );

/**
 * Line `i` of `a` read as edited into line `j` of `b`, or null when it's clearer to say one went and the
 * other came. Marks are noise when they're many and little is left between them, so the more there are, the
 * more must be the same. Where they're `alone`, with no other line it could be, less will do, and a single change is
 * clear however much of the line it is, as long as some word outside it stayed: "const key =" is still there.
 */
function editOf(
  a: Side,
  i: number,
  b: Side,
  j: number,
  alone: boolean,
  left: Left,
): Edit | null {
  const line = (s: Side, k: number): Same => [
    s.from[k] ?? 0,
    s.from[k + 1] ?? 0,
  ];
  const [of, to] = [line(a, i), line(b, j)];
  const found = common(a, of, b, to, left);
  if (found === null) return null;
  // A scrap kept between two changes is part of them: "[a](b)" to "[c](d)" is one, not two about a "](".
  const runs = runsOf(a, b, found);
  const same = runs
    .filter(({ run, weight }) => {
      const [first, last] = [run[0], run.at(-1)];
      return (
        weight > SCRAP ||
        first === undefined ||
        last === undefined ||
        (apart(a, of[0], first[0]) && apart(b, to[0], first[1])) ||
        (apart(a, last[0] + 1, of[1]) && apart(b, last[1] + 1, to[1]))
      );
    })
    .flatMap(({ run }) => run);
  const shared = same.reduce((sum, [k]) => sum + (a.weighs[k] ?? 0), 0);
  const [x, y] = [a.weight[i] ?? 0, b.weight[j] ?? 0];
  if (shared <= SCRAP || (!alone && !likely(shared, x, y))) return null;
  const alike = (2 * shared) / (x + y);
  const [mine, theirs] = [
    new Set(same.map(([k]) => k)),
    new Set(same.map(([, k]) => k)),
  ];
  const pieces = Math.max(
    stretches(a, i, (k) => mine.has(k) || a.weighs[k] === 0).length,
    stretches(b, j, (k) => theirs.has(k) || b.weighs[k] === 0).length,
  );
  const clear =
    pieces <= 2
      ? likely(shared, x, y) ||
        (alone && (alike >= 0.4 || (pieces === 1 && said(a, same) >= WORDS)))
      : alike >= Math.min(0.8, 0.5 + 0.03 * pieces);
  if (!clear) return null;
  // Drawn, a sign with a space on both sides stands by itself: in "a = b" to "c = d" the "=" stayed.
  const signs = runs
    .filter(({ run, weight }) => {
      const spaced = [run[0], run.at(-1)].every(
        (k) => k !== undefined && a.weighs[k[0]] === 0,
      );
      return weight > 0 && weight <= SCRAP && spaced && said(a, run) === 0;
    })
    .flatMap(({ run }) => run);
  return { alike, same: [...same, ...signs] };
}

type Pair = readonly [number, number, Edit];

/** Which removed lines became which added ones, in order and never crossing: the pairs most alike together. */
function clearPairs(a: Side, b: Side, left: Left): readonly Pair[] {
  const [n, m] = [a.lines.length, b.lines.length];
  const edit = (i: number, j: number) => editOf(a, i, b, j, false, left);
  if (n * m > PAIRS)
    return Array.from({ length: Math.min(n, m) }, (_, i) => i).flatMap(
      (i): Pair[] => {
        const e = edit(i, i);
        return e === null ? [] : [[i, i, e]];
      },
    );
  const w = m + 1;
  const edits = new Map<number, Edit>();
  const best = new Float64Array((n + 1) * w);
  const of = (i: number, j: number) => best[i * w + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    const counts = new Map<number, number>();
    for (let k = a.from[i] ?? 0; k < (a.from[i + 1] ?? 0); k++) {
      const id = a.ids[k] ?? -1;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (let j = m - 1; j >= 0; j--) {
      // The most they can share, whatever their words' order: most pairs stop here.
      const used = new Map<number, number>();
      let most = 0;
      for (let k = b.from[j] ?? 0; k < (b.from[j + 1] ?? 0); k++) {
        const id = b.ids[k] ?? -1;
        const seen = used.get(id) ?? 0;
        if (seen >= (counts.get(id) ?? 0)) continue;
        used.set(id, seen + 1);
        most += b.weighs[k] ?? 0;
      }
      const e =
        most > SCRAP && likely(most, a.weight[i] ?? 0, b.weight[j] ?? 0)
          ? edit(i, j)
          : null;
      if (e !== null) edits.set(i * w + j, e);
      best[i * w + j] = Math.max(
        of(i + 1, j),
        of(i, j + 1),
        e === null ? 0 : e.alike + of(i + 1, j + 1),
      );
    }
  }
  const out: Pair[] = [];
  let [i, j] = [0, 0];
  while (i < n && j < m) {
    const e = edits.get(i * w + j);
    if (e !== undefined && of(i, j) === e.alike + of(i + 1, j + 1))
      out.push([i++, j++, e]);
    else if (of(i, j) === of(i + 1, j)) i++;
    else j++;
  }
  return out;
}

/** The clear pairs, and between them each removed line that has only one added line it could have become. */
function pairsOf(a: Side, b: Side, left: Left): readonly Pair[] {
  const out: Pair[] = [];
  let [i, j] = [0, 0];
  const end = [a.lines.length, b.lines.length, undefined] as const;
  for (const [x, y, edit] of [...clearPairs(a, b, left), end]) {
    if (x - i === 1 && y - j === 1) {
      const e = editOf(a, i, b, j, true, left);
      if (e !== null) out.push([i, j, e]);
    }
    if (edit !== undefined) out.push([x, y, edit]);
    [i, j] = [x + 1, y + 1];
  }
  return out;
}

/** Keep the words that only moved across a line break, between those the pairs keep. Whether any did. */
function unwrap(a: Side, b: Side, left: Left): boolean {
  let any = false;
  let [i, j] = [0, 0];
  for (let k = 0; k <= a.ids.length; k++) {
    const to = k === a.ids.length ? b.ids.length : (a.kept[k] ?? -1);
    if (to === -1) continue;
    // Next to words the pairs keep, on both sides, even a short word is the same one.
    const beside = (run: readonly Same[]): boolean => {
      const [first, last] = [run[0], run.at(-1)];
      return (
        first !== undefined &&
        last !== undefined &&
        ((i > 0 && apart(a, i, first[0]) && apart(b, j, first[1])) ||
          (k < a.ids.length &&
            apart(a, last[0] + 1, k) &&
            apart(b, last[1] + 1, to)))
      );
    };
    if (k > i && to > j)
      for (const { run, weight } of runsOf(
        a,
        b,
        common(a, [i, k], b, [j, to], left) ?? [],
      ))
        if (weight >= MOVED || beside(run)) {
          any = true;
          for (const [x, y] of run) {
            a.kept[x] = y;
            b.kept[y] = x;
          }
        }
    [i, j] = [k + 1, to + 1];
  }
  return any;
}

/** How a pair's lines start. */
interface Start {
  /** The indentation both have, in characters. */
  readonly both: number;
  /** Whether they start with the same word: only then was one of them re-indented. */
  readonly alike: boolean;
}

function startOf(a: Side, i: number, b: Side, j: number): Start {
  const [x, y] = [a.lines[i] ?? "", b.lines[j] ?? ""];
  let both = 0;
  while (both < x.length && x[both] === y[both] && isSpace(x[both] ?? ""))
    both++;
  const first = (s: Side, line: number) => {
    const from = s.from[line] ?? 0;
    return s.weighs[from] === 0 ? from + 1 : from;
  };
  return { both, alike: a.kept[first(a, i)] === first(b, j) };
}

/**
 * How much of the spaces at word `k` of `side` stands in `other` too, between the same two words: a table's
 * columns lined up again change how many there are, and only those added or taken away changed.
 */
function sameSpaces(side: Side, k: number, other: Side): number {
  const [before, after] = [side.kept[k - 1] ?? -1, side.kept[k + 1] ?? -1];
  if (before === -1 || after !== before + 2) return 0;
  const textAt = (s: Side, word: number): string => {
    const line = s.from.findLastIndex((from) => from <= word);
    return (s.lines[line] ?? "").slice(...(s.at[word] ?? [0, 0]));
  };
  const [mine, theirs] = [textAt(side, k), textAt(other, before + 1)];
  let both = 0;
  while (both < mine.length && mine[both] === theirs[both]) both++;
  return isSpace(theirs) ? both : 0;
}

/**
 * The marks of one line. Of spaces, only those added or taken away are marked. `start` is
 * undefined for a line that's no pair's: it's marked only where most of it came from other lines.
 */
function marksIn(
  side: Side,
  line: number,
  other: Side,
  start: Start | undefined,
  spaces: "all" | "indent" | "none",
): Marks {
  const [from, to] = [side.from[line] ?? 0, side.from[line + 1] ?? 0];
  if (start === undefined) {
    let kept = 0;
    for (let k = from; k < to; k++)
      if (side.kept[k] !== -1) kept += side.weighs[k] ?? 0;
    if (kept < 0.5 * (side.weight[line] ?? 0)) return [];
  }
  const same = (k: number): boolean => {
    if (side.kept[k] !== -1) return true;
    if (side.weighs[k] !== 0) return false;
    return k === from
      ? spaces === "none" || start?.alike !== true
      : spaces !== "all";
  };
  const both = start?.both ?? 0;
  const text = side.lines[line] ?? "";
  return stretches(side, line, same).flatMap(
    ([at, end]): [number, number][] => {
      // The space beside a changed word came or went with it, and says nothing by itself.
      const changed = text.slice(at, end);
      if (!isSpace(changed))
        return [
          [
            at + changed.length - changed.trimStart().length,
            at + changed.trimEnd().length,
          ],
        ];
      let word = from;
      while (word < to - 1 && (side.at[word]?.[0] ?? at) < at) word++;
      const stay = word === from ? both : at + sameSpaces(side, word, other);
      return end > stay ? [[Math.max(at, stay), end]] : [];
    },
  );
}

/** A parsed patch's edits. `spaces` false, for a diff with whitespace hidden, never marks a space alone. */
export function editsOf(
  lines: readonly DiffLine[],
  { spaces }: { readonly spaces: boolean },
): Edits {
  const marks = new Map<number, Marks>();
  const became = new Map<number, number>();
  const left: Left = { work: WORK };
  let dels: number[] = [];
  let adds: number[] = [];
  const flush = () => {
    if (dels.length > 0 && adds.length > 0) {
      const known = new Map<string, number>();
      const textOf = (i: number) => lines[i]?.text ?? "";
      const a = sideOf(dels.map(textOf), known);
      const b = sideOf(adds.map(textOf), known);
      const ofA = new Map<number, Start>();
      const ofB = new Map<number, Start>();
      for (const [i, j, { same }] of pairsOf(a, b, left)) {
        for (const [x, y] of same) {
          a.kept[x] = y;
          b.kept[y] = x;
        }
        const start = startOf(a, i, b, j);
        ofA.set(i, start);
        ofB.set(j, start);
        became.set(dels[i] ?? 0, adds[j] ?? 0);
      }
      const wrapped =
        (dels.length > 1 || adds.length > 1) && unwrap(a, b, left);
      // Where lines were wrapped again, a space is often only where a line used to break.
      const which = !spaces ? "none" : wrapped ? "indent" : "all";
      const put = (
        side: Side,
        other: Side,
        at: readonly number[],
        of: ReadonlyMap<number, Start>,
      ) =>
        at.forEach((line, i) => {
          const found = marksIn(side, i, other, of.get(i), which);
          if (found.length > 0) marks.set(line, found);
        });
      put(a, b, dels, ofA);
      put(b, a, adds, ofB);
    }
    dels = [];
    adds = [];
  };
  lines.forEach((l, i) => {
    if (l.t === "del") {
      if (adds.length > 0) flush();
      dels.push(i);
    } else if (l.t === "add") adds.push(i);
    // "\ No newline at end of file" may stand between the two.
    else if (l.t !== "meta") flush();
  });
  flush();
  return { marks, became };
}

/** `editsOf`'s marks alone, for lines that aren't shown side by side. */
export const marksOf = (
  lines: readonly DiffLine[],
  hidden: { readonly spaces: boolean },
): ReadonlyMap<number, Marks> => editsOf(lines, hidden).marks;
