// Pages where the same sentence changed and only its numbers did, as one list: each page, what the number was and what
// it is now (githost#1108). New prices on every page of a site are ordinary to ask for, and the wrong one among twenty is
// found by running an eye down the two columns, as somebody would do anyway. Everything that differs from page to page is
// in the list, and nothing in it is called odd: githost doesn't know which price is right. Pure.
import {
  type ChangedWords,
  type Run,
  type Word,
  wordsOf,
} from "./changed-words.ts";

/** A page as it goes in: its path, what it calls itself, likeliest first, and what changed in its words. */
export interface NumbersPage {
  readonly path: string;
  readonly titles: readonly string[];
  readonly words: ChangedWords;
}

/** What one or more pages have in the sentence. */
export interface NumbersRow {
  readonly pages: readonly { readonly path: string; readonly name: string }[];
  /** Words of the sentence that aren't on every page, unless the page's name has them. A number that stayed isn't told. */
  readonly also: string;
  readonly was: string;
  readonly now: string;
  /** How far the price moved, as "+$5" or "−$67": on every row of a sentence or on none. */
  readonly by?: string | undefined;
}

export interface NumbersAlike {
  /** How many pages it speaks for. */
  readonly pages: number;
  /** Each sentence as the first row's page has it, unless it's a number alone, and its rows: what the fewest pages have is last. */
  readonly sentences: readonly {
    readonly such: readonly Run[] | undefined;
    readonly rows: readonly NumbersRow[];
    /** By how much they moved, where it's one amount but for a page or a few: "19 went up by $5, Plover up by $15." */
    readonly inAll?: string | undefined;
  }[];
  /** Sentences that are new, and the same, on each of them. */
  readonly fresh: readonly string[];
}

/** More changed sentences than this on a page, and it's no list to run down. */
const SENTENCES = 2;
/** How much of the sentence has to be the same on two pages, of 1. */
const SHARED = 0.5;
const NAME = 60;

/** A stretch of a changed sentence: words that stayed, or numbers and what came in their place. */
type Part =
  | { readonly same: readonly Word[] }
  | { readonly was: readonly Word[]; readonly now: readonly Word[] };
type Sentence = readonly Part[];

const numbers = (words: readonly Word[]): boolean =>
  words.length > 0 && words.every((w) => /\d/.test(w.key));

/** A changed sentence's parts, or undefined where something other than its numbers changed. */
function partsOf(runs: ChangedWords["changed"][number]): Sentence | undefined {
  const out: Part[] = [];
  let was: readonly Word[] | undefined;
  for (const r of runs) {
    const words = wordsOf(r.text);
    if (r.is === "gone") {
      if (was !== undefined || !numbers(words)) return undefined;
      was = words;
    } else if (r.is === "came") {
      if (was === undefined || !numbers(words)) return undefined;
      out.push({ was, now: words });
      was = undefined;
    } else {
      if (was !== undefined) return undefined;
      out.push({ same: words });
    }
  }
  return was === undefined ? out : undefined;
}

/** How many words all of them start with, and how many they end with after those. */
function ends(all: readonly (readonly Word[])[]): readonly [number, number] {
  const [first = [], ...others] = all;
  const least = Math.min(...all.map((w) => w.length));
  let start = 0;
  while (
    start < least &&
    others.every((w) => w[start]?.key === first[start]?.key)
  )
    start++;
  let end = 0;
  while (
    end < least - start &&
    others.every((w) => w.at(-1 - end)?.key === first.at(-1 - end)?.key)
  )
    end++;
  return [start, end];
}

const same = (p: Part | undefined): readonly Word[] =>
  p !== undefined && "same" in p ? p.same : [];

/** Whether two pages' sentences are one, but for a name and the numbers. */
function alike(a: readonly Sentence[], b: readonly Sentence[]): boolean {
  return (
    a.length === b.length &&
    a.every((s, i) => {
      const t = b[i] ?? [];
      if (
        s.length !== t.length ||
        s.some((p, k) => "same" in p !== "same" in (t[k] ?? {}))
      )
        return false;
      const shared = s
        .map((p, k) => ends([same(p), same(t[k])]))
        .reduce((n, [start, end]) => n + start + end, 0);
      const most = Math.max(
        ...[s, t].map((x) => x.reduce((n, p) => n + same(p).length, 0)),
      );
      return shared >= most * SHARED;
    })
  );
}

const between = (
  words: readonly Word[],
  [start, end]: readonly [number, number],
): readonly Word[] => words.slice(start, words.length - end);

/** Words without what stands around them: "Lark · " is "Lark". */
const bare = (words: readonly Word[]): string =>
  words
    .map((w) => w.text)
    .join("")
    .replace(/^[^\p{L}\p{N}$€£¥-]+|[^\p{L}\p{N}%]+$/gu, "");

/** What each page is called: the first of its titles that tells them all apart, without what they share, else its file. */
function namesOf(pages: readonly NumbersPage[]): readonly string[] {
  const most = Math.max(...pages.map((p) => p.titles.length));
  for (let i = 0; i < most; i++) {
    const titles = pages.map((p) => wordsOf(p.titles[i] ?? ""));
    const shared = ends(titles);
    const names = titles.map((t) => bare(between(t, shared)));
    if (
      names.every((n) => n !== "" && n.length <= NAME) &&
      new Set(names).size === names.length
    )
      return names;
  }
  const files = pages.map((p) => p.path.split("/").at(-1) ?? p.path);
  return new Set(files).size === files.length
    ? files
    : pages.map((p) => p.path);
}

/** A price's sign and its cents. No other number: a year or a telephone number has no difference worth saying. */
function priceOf(text: string): readonly [string, number] | undefined {
  const m = /^([$€£¥])(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.(\d\d))?$/.exec(text);
  const [, sign, whole, cents] = m ?? [];
  return sign === undefined || whole === undefined
    ? undefined
    : [sign, Number(whole.replaceAll(",", "")) * 100 + Number(cents ?? "0")];
}

/** So few pages that moved by another amount are named; with more, the list says it better than a sentence. */
const ODD = 3;

/** How all of them moved, in a sentence. It counts, and doesn't say which is right. */
function inAllOf(
  rows: readonly { readonly by: number; readonly pages: NumbersRow["pages"] }[],
  went: (by: number) => string,
): string | undefined {
  const names = new Map<number, string[]>();
  for (const { by, pages } of rows)
    names.set(by, [...(names.get(by) ?? []), ...pages.map((p) => p.name)]);
  const [most, ...odd] = [...names].toSorted(
    (a, b) => b[1].length - a[1].length,
  );
  if (most === undefined) return undefined;
  const [by, { length }] = most;
  if (odd.length === 0)
    return `All ${length.toLocaleString("en-US")} went ${went(by)}.`;
  const named = odd.reduce((n, [, pages]) => n + pages.length, 0);
  if (named > ODD || named * 2 > length) return undefined;
  return `${length.toLocaleString("en-US")} went ${went(by)}, ${odd.map(([other, pages]) => `${pages.join(" and ")} ${went(other)}`).join(", ")}.`;
}

/** The rows with how far each price moved, or as they were where any of them isn't one price in the same money. */
function moved(rows: readonly NumbersRow[]): {
  readonly rows: readonly NumbersRow[];
  readonly inAll?: string | undefined;
} {
  const all = rows.map((r) => {
    const [was, now] = [priceOf(r.was), priceOf(r.now)];
    return was === undefined || now === undefined || was[0] !== now[0]
      ? undefined
      : { sign: was[0], by: now[1] - was[1] };
  });
  const [first] = all;
  if (first === undefined || all.some((m) => m?.sign !== first.sign))
    return { rows };
  const amount = (cents: number): string =>
    first.sign +
    (Math.abs(cents) / 100).toLocaleString("en-US", {
      minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    });
  return {
    rows: rows.map((r, i) => {
      const by = all[i]?.by ?? 0;
      return { ...r, by: `${by < 0 ? "−" : "+"}${amount(by)}` };
    }),
    inAll: inAllOf(
      rows.map((r, i) => ({ by: all[i]?.by ?? 0, pages: r.pages })),
      (by) => `${by < 0 ? "down" : "up"} by ${amount(by)}`,
    ),
  };
}

/** The list these make, or undefined where all of them have the very same numbers: that's one change on many pages. */
function listOf(
  all: readonly {
    readonly page: NumbersPage;
    readonly sentences: readonly Sentence[];
  }[],
): NumbersAlike | undefined {
  const first = all[0];
  if (first === undefined || all.length < 2) return undefined;
  const names = namesOf(all.map((a) => a.page));
  const sentences = first.sentences.map((s, i) => {
    const each = all.map((a) => a.sentences[i] ?? []);
    const shared = s.map((_, k) => ends(each.map((t) => same(t[k]))));
    const rows = new Map<string, NumbersRow>();
    each.forEach((t, at) => {
      const name = names[at] ?? "";
      const differs = t
        .map((p, k) => bare(between(same(p), shared[k] ?? [0, 0])))
        .filter(
          (w) =>
            w !== "" &&
            !numbers(wordsOf(w)) &&
            !name.toLowerCase().includes(w.toLowerCase()),
        )
        .join(", ");
      const value = (of: "was" | "now"): string =>
        t
          .flatMap((p) =>
            "same" in p ? [] : [p[of].map((w) => bare([w])).join(" ")],
          )
          .join(", ");
      const row = { also: differs, was: value("was"), now: value("now") };
      const key = JSON.stringify(row);
      const page = { path: all[at]?.page.path ?? "", name };
      rows.set(key, {
        ...row,
        pages: [...(rows.get(key)?.pages ?? []), page],
      });
    });
    const inOrder = [...rows.values()].toSorted(
      (a, b) => b.pages.length - a.pages.length,
    );
    const shown = all.find((a) => a.page.path === inOrder[0]?.pages[0]?.path);
    return {
      such: s.some((p) => "same" in p)
        ? shown?.page.words.changed[i]
        : undefined,
      ...moved(inOrder),
    };
  });
  return sentences.every((s) => s.rows.length === 1)
    ? undefined
    : {
        pages: all.length,
        sentences,
        fresh: loneNumber(first.page.words) ? [] : first.page.words.fresh,
      };
}

/** Whether all that changed is a number that stands alone, such as a price in its own paragraph: two words, neither like the other. */
const loneNumber = ({ gone, changed, fresh }: ChangedWords): boolean =>
  changed.length === 0 &&
  gone.length === 1 &&
  fresh.length === 1 &&
  [...gone, ...fresh].every((x) => numbers(wordsOf(x)));

/** The lists that `pages` make, and the paths of the pages in them: any other keeps what it had. */
export function numbersAlike(pages: readonly NumbersPage[]): {
  readonly lists: readonly NumbersAlike[];
  readonly listed: ReadonlySet<string>;
} {
  const groups: {
    readonly page: NumbersPage;
    readonly sentences: readonly Sentence[];
  }[][] = [];
  for (const page of pages) {
    const { gone, changed, fresh, alike: also } = page.words;
    const lone = loneNumber(page.words);
    if (!lone && (gone.length > 0 || changed.length === 0)) continue;
    if (also > 0 || changed.length > SENTENCES) continue;
    const sentences = lone
      ? [[{ was: wordsOf(gone[0] ?? ""), now: wordsOf(fresh[0] ?? "") }]]
      : changed.flatMap((runs) => {
          const parts = partsOf(runs);
          return parts === undefined ? [] : [parts];
        });
    if (sentences.length < Math.max(1, changed.length)) continue;
    const news = JSON.stringify(lone ? [] : fresh);
    const group = groups.find(
      ([g]) =>
        g !== undefined &&
        JSON.stringify(loneNumber(g.page.words) ? [] : g.page.words.fresh) ===
          news &&
        alike(g.sentences, sentences),
    );
    if (group === undefined) groups.push([{ page, sentences }]);
    else group.push({ page, sentences });
  }
  const lists: NumbersAlike[] = [];
  const listed = new Set<string>();
  for (const g of groups) {
    const list = listOf(g);
    if (list === undefined) continue;
    lists.push(list);
    for (const { page } of g) listed.add(page.path);
  }
  return { lists, listed };
}
