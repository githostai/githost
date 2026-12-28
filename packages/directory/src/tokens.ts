// The fact stores' tokenizer, in TypeScript: FTS5's `unicode61 remove_diacritics 2`, which the
// facts store's FTS5 table pins (migrations/facts/). Two uses need the same tokens FTS5 makes: the
// writer's per-row token counts (the stores' `fts_stats`), and search's root, which scores
// candidates with global BM25 from their text. The tables come from SQLite itself
// (scripts/tokens-table.ts), and test/tokens.test.ts holds them to it on every codepoint.

import { FOLD_RUNS, TOKEN_RANGES } from "./tokens-table.ts";

/** Whether codepoint `c` is inside a token (FTS5's categories L*, N* and Co, and diacritics). */
function isToken(c: number): boolean {
  let lo = 0;
  let hi = TOKEN_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = TOKEN_RANGES[mid];
    if (range === undefined) return false;
    if (c < range[0]) hi = mid - 1;
    else if (c > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** A token codepoint folded: lowercased, its diacritics removed; null where FTS5 drops it. */
function fold(c: number): number | null {
  if (c < 0x80) return c >= 0x41 && c <= 0x5a ? c + 32 : c;
  let lo = 0;
  let hi = FOLD_RUNS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const run = FOLD_RUNS[mid];
    if (run === undefined) return c;
    const [first, last, stride, delta] = run;
    if (c < first) hi = mid - 1;
    else if (c > last) lo = mid + 1;
    else if ((c - first) % stride !== 0) return c;
    else return delta === null ? null : c + delta;
  }
  return c;
}

/** An ASCII letter or digit, by its code: the only ASCII inside a token. */
const isAsciiToken = (c: number): boolean =>
  (c >= 0x61 && c <= 0x7a) ||
  (c >= 0x41 && c <= 0x5a) ||
  (c >= 0x30 && c <= 0x39);

/**
 * `text`'s tokens as a fact store's FTS5 index makes them, in order. A token whose codepoints all
 * fold away (a run of lone diacritics) is no token, as in FTS5. A run of ASCII is taken whole, since a
 * search weighs up to 100 long wiki pages (wiki-pages.ts weigh) and a codepoint at a time is slow.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let token = "";
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (i < text.length && isAsciiToken(text.charCodeAt(i))) i += 1;
    if (i > start) token += text.slice(start, i).toLowerCase();
    // What ends the run: the text's end, an ASCII separator, or a codepoint the tables decide.
    const c = text.codePointAt(i);
    if (c === undefined) break;
    i += c > 0xffff ? 2 : 1;
    if (c >= 0x80 && isToken(c)) {
      const f = fold(c);
      if (f !== null) token += String.fromCodePoint(f);
      continue;
    }
    if (token !== "") out.push(token);
    token = "";
  }
  if (token !== "") out.push(token);
  return out;
}

/** How many tokens `text` holds in a fact store's index; 0 for none. */
export function tokenCount(text: string | null | undefined): number {
  return text === null || text === undefined ? 0 : tokenize(text).length;
}

/** The least of their words two goals share, of all that either has, to be one job asked twice. */
const SAME = 0.8;

/** Whether two goals say nearly the same: somebody mended a word and asked again. */
export function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  const of = new Set(tokenize(a));
  const other = new Set(tokenize(b));
  const both = [...of].filter((w) => other.has(w)).length;
  return both > 0 && both >= SAME * (of.size + other.size - both);
}
