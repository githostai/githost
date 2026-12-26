// The words somebody types for a job they remember, as FTS5 takes them. Pure.
import { tokenize } from "@githost/directory/tokens";

/** The most words one search looks for. */
const MAX_WORDS = 8;

/** Words nearly every goal has: they say nothing of which one is meant, so they're looked for only alone. */
const COMMON = new Set(
  "a an and are as at be by did do does for from had has have how i in into is it its me my of on one or our out so than that the their them then there these they this to was we were what when where which who whose will with you your".split(
    " ",
  ),
);

/** The words to look for in what was typed, each once: `the hall's page` is hall and page. None for no word at all. */
function wordsOf(typed: string): readonly string[] {
  const all = [...new Set(tokenize(typed))];
  const telling = all.filter((w) => !COMMON.has(w) && w.length > 1);
  return (telling.length === 0 ? all : telling).slice(0, MAX_WORDS);
}

/** A word as the index finds it: by its start, once it's long enough to say something. */
const termOf = (word: string): string =>
  '"' + word + '"' + (word.length > 2 ? "*" : "");

/** An account as the index's word for it, in its own column. */
const chainWord = (accountId: number): string => "c" + String(accountId);

/** Which goals: those the agents have now, or those from before. */
type Which = "now" | "was";

const whichWord = (which: Which): string => "x" + which;

/** The goals of `which` with every one of `words`, or with `any` of them; under `above` alone, where that's said. */
const matchOf = (
  words: readonly string[],
  any: boolean,
  which: Which,
  above: number | undefined,
): string =>
  "{who} : (" +
  whichWord(which) +
  (above === undefined ? "" : " AND " + chainWord(above)) +
  ") AND {asked} : (" +
  words.map(termOf).join(any ? " OR " : " AND ") +
  ")";

/** The least of their words two goals share, of all that either has, to be one job asked twice. */
const SAME = 0.8;

/** Whether two goals say nearly the same: somebody mended a word and asked again. */
function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  const of = new Set(tokenize(a));
  const other = new Set(tokenize(b));
  const both = [...of].filter((w) => other.has(w)).length;
  return both > 0 && both >= SAME * (of.size + other.size - both);
}

export { chainWord, matchOf, nearlySame, whichWord, wordsOf };
export type { Which };
