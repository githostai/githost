// Which of a page's gone sentences are still there with a few words changed, and which words those are (githost#1103).
// "Children under 12 need an adult" and "need no adult" stand in two lists, and nobody in a hurry compares them; one
// sentence with its changed words marked shows it. githost knows which words changed and not what that means, so this
// never says that a change is small in what it does. Pure.

/** Words of a sentence in a row that are in both versions, only in the old one, or only in the new one. */
export interface Run {
  readonly is: "same" | "gone" | "came";
  readonly text: string;
}

export interface ChangedWords {
  /** Sentences in both versions with some words changed. Those where a number or a word such as "no" changed are last. */
  readonly changed: readonly (readonly Run[])[];
  /** How many of `changed`, at its end, had such a number or word change. */
  readonly telling: number;
  /** How many more differ only in punctuation, capitals or spaces. */
  readonly alike: number;
  /** What's gone and new with nothing like it on the other side, in the order given. */
  readonly gone: readonly string[];
  readonly fresh: readonly string[];
}

/** One word as it's compared, and the text from it up to the next: "rent, " is "rent". */
export interface Word {
  readonly key: string;
  readonly text: string;
}

/**
 * A number with its sign, currency, decimals and percent; a word with its apostrophes and hyphens; or a sign such as a
 * tick or a cross. "1.50" isn't "150", and 5 isn't -5. Numbers joined by a dash, as in a telephone number, are one.
 */
const WORDS =
  /[-−]?[$€£¥]?\d+(?:,\d{3})*(?:[.:]\d+)*(?:[-–]\d+(?:[.:]\d+)*)*%?(?!\p{L})|[\p{L}\p{N}\p{M}]+(?:['’-][\p{L}\p{N}\p{M}]+)*|\p{Extended_Pictographic}/gu;

export function wordsOf(sentence: string): readonly Word[] {
  const found = [...sentence.matchAll(WORDS)];
  return found.map((m, i) => ({
    key: m[0]
      .normalize("NFKC")
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/−/g, "-"),
    // What stands before the first word, such as a quotation mark, goes with it.
    text: sentence.slice(
      i === 0 ? 0 : m.index,
      found[i + 1]?.index ?? sentence.length,
    ),
  }));
}

/**
 * The most work a page is worth: every old word against every new one. That's 2,000 changed words against 2,000, and
 * what's past it stays two lists, since whoever changed the page would otherwise decide how long this takes.
 */
const WORK = 4_000_000;
/** How much of two sentences must be the same words in the same order to be one sentence, of 1. */
const LIKE = 0.65;

const NUMBER = /\d/;
/** Words that turn a sentence round, or bound it, by being there or not. */
const TURNS = new Set(
  "no not never none nobody nothing neither nor cannot without unless except only must".split(
    " ",
  ),
);
const tells = (key: string): boolean =>
  NUMBER.test(key) || TURNS.has(key) || key.endsWith("n't");

/** The words that both have in order, as places in each: their longest common subsequence. */
function shared(
  a: readonly Word[],
  b: readonly Word[],
): readonly (readonly [number, number])[] {
  const best = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  const at = (i: number, j: number): number => best[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    const row = best[i];
    if (row === undefined) continue;
    for (let j = b.length - 1; j >= 0; j--)
      row[j] =
        a[i]?.key === b[j]?.key
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  }
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;)
    if (a[i]?.key === b[j]?.key) out.push([i++, j++]);
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  return out;
}

/** Whether they differ only in numbers, with a word in common: a price list's row. */
const onlyNumbers = (a: readonly Word[], b: readonly Word[]): boolean =>
  a.length === b.length &&
  a.some((w) => !NUMBER.test(w.key)) &&
  a.every((w, i) => {
    const key = b[i]?.key ?? "";
    return w.key === key || (NUMBER.test(w.key) && NUMBER.test(key));
  });

const startsAlike = (a: readonly Word[], b: readonly Word[]): number => {
  const at = a.findIndex((w, i) => w.key !== b[i]?.key);
  return at < 0 ? a.length : at;
};

/** The two as one sentence. What went stands before what came in its place. */
function runs(a: readonly Word[], b: readonly Word[]): readonly Run[] {
  const out: { is: Run["is"]; text: string }[] = [];
  const add = (is: Run["is"], words: readonly Word[]): void => {
    if (words.length === 0) return;
    const text = words.map((w) => w.text).join("");
    const last = out.at(-1);
    if (last?.is === is) last.text += text;
    else {
      if (last !== undefined && !/\s$/.test(last.text)) last.text += " ";
      out.push({ is, text });
    }
  };
  let i = 0;
  let j = 0;
  for (const [x, y] of [...shared(a, b), [a.length, b.length] as const]) {
    add("gone", a.slice(i, x));
    add("came", b.slice(j, y));
    add("same", b.slice(y, y + 1));
    i = x + 1;
    j = y + 1;
  }
  return out;
}

export function changedWords(
  gone: readonly string[],
  fresh: readonly string[],
): ChangedWords {
  const old = gone.map(wordsOf);
  const now = fresh.map(wordsOf);
  const many = (all: readonly (readonly Word[])[]): number =>
    all.reduce((n, words) => n + words.length, 0);
  if (many(old) * many(now) > WORK)
    return { changed: [], telling: 0, alike: 0, gone, fresh };
  const pairs = old
    .flatMap((a, i) =>
      now.flatMap((b, j) => {
        // The most they could have in common, before the slower look at their order.
        if (2 * Math.min(a.length, b.length) < LIKE * (a.length + b.length))
          return [];
        const like = (2 * shared(a, b).length) / (a.length + b.length);
        return like >= LIKE || onlyNumbers(a, b)
          ? [{ i, j, like, start: startsAlike(a, b) }]
          : [];
      }),
    )
    // The likest first; of a list's rows, all as like as each other, the one that starts the same: "boat 1".
    .toSorted((p, q) => {
      if (q.like !== p.like) return q.like - p.like;
      if (q.start !== p.start) return q.start - p.start;
      return Math.abs(p.i - p.j) - Math.abs(q.i - q.j);
    });
  const byOld = new Map<number, number>();
  const taken = new Set<number>();
  for (const { i, j } of pairs)
    if (!byOld.has(i) && !taken.has(j)) {
      byOld.set(i, j);
      taken.add(j);
    }
  const changed: { readonly runs: readonly Run[]; readonly last: boolean }[] =
    [];
  let alike = 0;
  // In the order the page has them now.
  for (const [i, j] of [...byOld].toSorted((p, q) => p[1] - q[1])) {
    const a = old[i] ?? [];
    const b = now[j] ?? [];
    const both = shared(a, b);
    if (both.length === a.length && both.length === b.length) {
      alike++;
      continue;
    }
    const kept = [
      new Set(both.map((p) => p[0])),
      new Set(both.map((p) => p[1])),
    ];
    const turned = [a, b].some((words, side) =>
      words.some((w, at) => kept[side]?.has(at) === false && tells(w.key)),
    );
    changed.push({ runs: runs(a, b), last: turned });
  }
  return {
    changed: [
      ...changed.filter((c) => !c.last),
      ...changed.filter((c) => c.last),
    ].map((c) => c.runs),
    telling: changed.filter((c) => c.last).length,
    alike,
    gone: gone.filter((_, i) => !byOld.has(i)),
    fresh: fresh.filter((_, j) => !taken.has(j)),
  };
}
