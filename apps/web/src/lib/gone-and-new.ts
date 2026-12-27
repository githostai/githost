// Which of a page's words are gone from a new version of it, and which are new (githost#1095). Somebody asked to merge
// their agent's work sees a good page and its agent's word that nothing was lost, and neither shows what isn't there any
// more. This says it from the two texts alone, wherever they come from. It reads what's written and not what's seen: a
// sentence that a style hides is still in the text, so whoever shows this never says that the page still has it. Pure.

/** How a text is read: a page's words are between its tags, Markdown's in paragraphs, and a list's in lines. */
export type TextKind = "html" | "markdown" | "lines";

/** What's gone and what's new, each in the order it stands, as a reader would see it written. */
export interface GoneAndNew {
  readonly gone: readonly string[];
  readonly fresh: readonly string[];
  /** Those of `gone` that stand somewhere else in it still: there twice and now once, one is gone from its place. */
  readonly still: readonly string[];
  /** How many different sentences the old version has: what `gone` is measured against. */
  readonly was: number;
}

/** What a path's file is read as, or undefined for one whose words aren't for people to read. */
export function textKind(path: string): TextKind | undefined {
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(md|markdown|mdown|mkdn|mkd)$/i.test(path)) return "markdown";
  return /\.(txt|csv|tsv)$/i.test(path) ? "lines" : undefined;
}

export function goneAndNew(
  before: string,
  after: string,
  kind: TextKind,
): GoneAndNew {
  const old = sentences(before, kind);
  const now = sentences(after, kind);
  const gone = [...old].filter(
    ([key, { times }]) => (now.get(key)?.times ?? 0) < times,
  );
  return {
    gone: gone.map(([, { words }]) => words),
    fresh: [...now].flatMap(([key, { words }]) =>
      old.has(key) ? [] : [words],
    ),
    still: gone.flatMap(([key, { words }]) => (now.has(key) ? [words] : [])),
    was: old.size,
  };
}

/**
 * Whether something besides its words was changed or taken away: a link's address, a picture, a script, a style, or what
 * hides or strikes out a sentence that's still in the file. `goneAndNew` sees none of it. A paragraph that's only added
 * is no such thing.
 */
export function besidesWords(
  before: string,
  after: string,
  kind: TextKind,
): boolean {
  const old = besides(before, kind);
  const now = besides(after, kind);
  const missing = (a: readonly string[], b: readonly string[]): boolean => {
    const left = counts(b);
    return [...counts(a)].some(([is, times]) => (left.get(is) ?? 0) < times);
  };
  return (
    missing(old.kept, now.kept) ||
    missing(old.same, now.same) ||
    missing(now.same, old.same)
  );
}

function counts(all: readonly string[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const one of all) out.set(one, (out.get(one) ?? 0) + 1);
  return out;
}

/** What's in a text besides its words: `kept` should all be in the next version too, and `same` be neither more nor less. */
interface Besides {
  readonly kept: string[];
  readonly same: string[];
}

function besides(text: string, kind: TextKind): Besides {
  const out: Besides = { kept: [], same: [] };
  if (kind === "html") ofHtml(text, out);
  if (kind === "markdown") {
    out.kept.push(...(text.match(/\]\([^)]*\)/g) ?? []));
    out.same.push(
      ...(text.match(/^\s*[-*+]\s+\[[xX]\]\s/gm) ?? []).map(() => "x"),
    );
  }
  return out;
}

/** What a page calls itself, likeliest first: its first heading, then its title. None where it's a list. */
export function titlesOf(text: string, kind: TextKind): readonly string[] {
  const found =
    kind === "html"
      ? [
          /<h1[\s>][^]*?<\/h1/i.exec(text)?.[0],
          /<title[\s>][^]*?<\/title/i.exec(text)?.[0],
        ].map((el) => el?.replace(/<title[^>]*>|<\/title/gi, "\n"))
      : kind === "markdown"
        ? [/^#\s.+$/m.exec(text)?.[0]]
        : [];
  return found.flatMap((el) => {
    const words = el === undefined ? "" : blocks(el, kind).join(" ");
    return words === "" ? [] : [words];
  });
}

/** Past this many pairs, they aren't likened to each other. */
const PAIRS = 40_000;

/** Of each sentence that's gone, how much of it one new sentence has, from 0 to 1. Undefined where they're too many. */
function likeness(
  gone: readonly string[],
  fresh: readonly string[],
): readonly number[] | undefined {
  if (gone.length * fresh.length > PAIRS) return undefined;
  const wordsOf = (s: string): Set<string> =>
    new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const now = fresh.map(wordsOf);
  return gone.map((s) => {
    const words = [...wordsOf(s)];
    // One word, such as a heading's "Questions?", is no rule: it goes after every sentence.
    if (words.length < 2) return 1;
    const shared = now.map((n) => words.filter((x) => n.has(x)).length);
    return Math.max(0, ...shared) / Math.max(1, words.length);
  });
}

/**
 * How surely something was lost and not only put another way, from 0 to 1, by the sentence least like anything new. For
 * the order that files are read in: a rule that went missing matters more than twenty prices that changed. Undefined
 * where nothing is gone.
 */
export function mostLost({
  gone,
  fresh,
}: Pick<GoneAndNew, "gone" | "fresh">): number | undefined {
  if (gone.length === 0) return undefined;
  const like = likeness(gone, fresh);
  return like === undefined ? 0.5 : 1 - Math.min(...like);
}

/**
 * `gone` with those least like anything new last, next to Merge: one that was only put another way shares most of its words with a new
 * sentence, and one that was lost shares few. It's a guess, so it only orders
 * them. Those alike in this stay in the order they stand.
 */
export function leastLikeLast(
  gone: readonly string[],
  fresh: readonly string[],
): readonly string[] {
  const like = likeness(gone, fresh);
  if (like === undefined) return gone;
  return gone
    .map((s, i) => ({ s, like: like[i] ?? 0 }))
    .toSorted((a, b) => b.like - a.like)
    .map((x) => x.s);
}

/**
 * Each different sentence of `text` and how many times it's there, by what tells it from another: not its case, its
 * quotes or its last full stop.
 */
function sentences(
  text: string,
  kind: TextKind,
): ReadonlyMap<string, { readonly words: string; times: number }> {
  const out = new Map<string, { readonly words: string; times: number }>();
  for (const block of blocks(text, kind))
    for (const words of kind === "lines" ? [block] : split(block)) {
      const key = words
        .normalize("NFKC")
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[.:;,\s]+$/, "")
        .toLowerCase();
      // Punctuation alone, such as a rule of dashes, says nothing that could be lost.
      if (!/[\p{L}\p{N}]/u.test(key)) continue;
      const before = out.get(key);
      if (before === undefined) out.set(key, { words, times: 1 });
      else before.times++;
    }
  return out;
}

const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });
const split = (block: string): string[] =>
  [...SENTENCES.segment(block)].map((s) => s.segment.trim());

const flat = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The runs of words that a reader sees apart: a paragraph, a list's item, a heading, a table's row. */
function blocks(text: string, kind: TextKind): string[] {
  const apart =
    kind === "html"
      ? ofHtml(text)
      : kind === "markdown"
        ? ofMarkdown(text)
        : text.split("\n");
  return apart.map(flat).filter((b) => b !== "");
}

/** What holds no words of the page's own. */
const UNREAD = new Set("script style template head svg".split(" "));
/** The elements that stay in a line of words. Any other one ends it. */
const INLINE = new Set(
  "a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup time tt u var wbr".split(
    " ",
  ),
);

/** Elements that turn or fold the words inside them, and attributes that hide or restyle them. */
const TURNING = new Set("del s strike details dialog noscript".split(" "));
const HIDING = /\bhidden\b|\binert\b|\bstyle\s*=/i;

/** A cell ends with a mark, so that a row reads as one: "Marigold · $49.50". */
const CELL = "\u0001";

/** In one pass, each letter looked at once, so that no page can make it slow. What isn't words goes to `aside`. */
function ofHtml(html: string, aside?: Besides): string[] {
  const lower = html.toLowerCase();
  let words = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    words += space(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      at = past(html.indexOf("-->", open + 4), 3, html.length);
      continue;
    }
    const name = /^<\/?([a-z][\w-]*)/.exec(lower.slice(open, open + 40))?.[1];
    if (name === undefined && !/^<[!?]/.test(html.slice(open, open + 2))) {
      words += "<";
      at = open + 1;
      continue;
    }
    const closes = html[open + 1] === "/";
    at = tagEnd(html, open + 1);
    if (name === undefined) continue;
    if (UNREAD.has(name) && !closes) {
      const end = lower.indexOf(`</${name}`, at);
      at = end < 0 ? html.length : tagEnd(html, end + 1);
      aside?.same.push(flat(html.slice(open, at)));
      continue;
    }
    if (aside !== undefined && !closes) {
      const tag = flat(html.slice(open, at));
      if (TURNING.has(name) || HIDING.test(tag)) aside.same.push(tag);
      else if (/\s[^\s/>]/.test(tag)) aside.kept.push(tag);
    }
    if (name === "td" || name === "th") words += closes ? CELL : "";
    else if (!INLINE.has(name)) words += "\n";
  }
  words += space(html.slice(at));
  return words.split("\n").map((b) => cells(unescaped(b), CELL));
}

const space = (s: string): string => s.replace(/\s+/g, " ");
const past = (found: number, by: number, end: number): number =>
  found < 0 ? end : found + by;

/** Just past the tag that `from` is in: its first > outside quotes, or the end of a page that never closes it. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i] ?? "";
    if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === ">") return i + 1;
    else if ((c === '"' || c === "'") && html[i - 1] === "=") quote = c;
  }
  return html.length;
}

const cells = (row: string, by: string): string =>
  row
    .split(by)
    .map(flat)
    .filter((c) => c !== "")
    .join(" · ");

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  middot: "·",
  times: "×",
  deg: "°",
  euro: "€",
  pound: "£",
  copy: "©",
};

const unescaped = (s: string): string =>
  s.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi,
    (as, dec?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED[name] ?? as;
      const code =
        dec === undefined ? parseInt(hex ?? "", 16) : parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : as;
    },
  );

/** A line that starts something of its own: a heading, a list's item, a quotation, a table's row. */
const STARTS = /^\s*(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|\|)/;

function ofMarkdown(text: string): string[] {
  const out: string[] = [];
  let open = false;
  let code = false;
  for (const line of text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      code = !code;
      open = false;
    } else if (code) out.push(line);
    else if (line.trim() === "") open = false;
    else {
      const words = plain(line);
      if (open && !STARTS.test(line)) out.push(`${out.pop() ?? ""} ${words}`);
      else out.push(words);
      open = !/^\s*(?:#{1,6}\s|\|)/.test(line);
    }
  }
  return out;
}

/** A line of Markdown without its marks: a link by its words. */
const plain = (line: string): string => {
  const words = line
    .replace(/^\s*(?:>\s?)*(?:#{1,6}\s+|[-*+]\s+|\d{1,9}[.)]\s+)?/, "")
    .replace(/^\[[ xX]\]\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?=[^\w*]|$)/g, "$1$2");
  return line.trimStart().startsWith("|") ? cells(words, "|") : words;
};
