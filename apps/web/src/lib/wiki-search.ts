// A wiki's pages found by what's in them (program#442): the repository search's Wiki kind, read from
// the wiki's own index (apps/repo wiki-index-ops.ts), where a word matches in any of its forms.
import type * as Wiki from "@githost/repo/wiki";
import type * as Reads from "@githost/repo/reads";
import { wikiPath } from "./wiki.ts";

/** A piece of a passage, and whether the search matched it. */
export type Piece = readonly [text: string, hit: boolean];

export interface WikiHit {
  readonly name: string;
  readonly title: string;
  /** The folder its file is in; undefined at the top. */
  readonly folder: string | undefined;
  readonly passages: readonly (readonly Piece[])[];
  /** Across wikis: the repository whose wiki it is (`owner/name`), and the page's address. */
  readonly repo?: string | undefined;
  readonly href?: string | undefined;
}

export interface WikiResults {
  readonly total_count: number;
  readonly incomplete_results: boolean;
  readonly unindexed?: readonly string[];
  /** Across wikis: some the reader may read weren't searched. */
  readonly missed?: boolean | undefined;
  readonly items: readonly WikiHit[];
}

/** What a code search asks that a wiki's doesn't: qualifiers (`repo:`, `path:`) and /regexes/. */
const NOT_WORDS = /^(?:-?[a-z_]+:\S+|\/(?:[^/\\]|\\.)+\/)$/i;

/** The words of `q` the wiki's index looks for, and what of `q` was left out; null with no words left. */
export function pagesQuery(
  q: string,
  term: RegExp,
): { readonly q: string | null; readonly ignored: readonly string[] } {
  const terms = q.match(term) ?? [];
  const ignored = terms.filter((t) => NOT_WORDS.test(t));
  const words = terms.filter((t) => !NOT_WORDS.test(t)).join(" ");
  return { q: words === "" ? null : words, ignored };
}

/** How much of a line is shown: a paragraph is often one line. */
const LONGEST = 240;
const LISTED = 3;
/** What a line of Markdown opens with, before its words. */
const MARKER = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/;

/** A row of a table: its cells, after the first bar and before the last, which a passage cut short leaves out. */
const ROW = /^(\s*\|\s*)(.*?)\s*(?:\|\s*)?$/;

type Span = readonly [from: number, to: number];

/** Markdown written around words: code, a [[link]] with its label, a [link](address) or image, strong, emphasis. */
const MARKUP =
  /`(?<code>[^`]+)`|\[\[(?:[^\]|]*\|)?(?<page>[^\]|]+)\]\]|!?\[(?<link>[^[\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)|\*\*(?=[^\s*])(?<strong>[^*]+)\*\*|(?<![\w*])\*(?=[^\s*])(?<em>[^*]+)\*(?![\w*])/dg;

/** Where in `text` the markup is, the words inside it left out. Code's words are its own. */
function markup(text: string, at = 0): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(MARKUP)) {
    const [from, to] = m.indices?.[0] ?? [0, 0];
    // A match is of one kind, and the other kinds' groups are undefined.
    const kinds: Readonly<Record<string, Span | undefined>> =
      m.indices?.groups ?? {};
    const inner = Object.values(kinds).find((span) => span !== undefined);
    if (inner === undefined) continue;
    const [start, end] = inner;
    out.push([at + from, at + start]);
    if (kinds["code"] === undefined)
      out.push(...markup(text.slice(start, end), at + start));
    out.push([at + end, at + to]);
  }
  return out;
}

/**
 * Strong or code marks with no partner in `text`: what's left where a passage was cut between a mark
 * and the one that closes it ("**Dead 5 minutes …").
 */
function strays(text: string): Span[] {
  const whole = [...text.matchAll(MARKUP)].map(
    (m): Span => m.indices?.[0] ?? [0, 0],
  );
  const out: Span[] = [];
  for (const m of text.matchAll(/\*\*|`/dg)) {
    const [from, to] = m.indices?.[0] ?? [0, 0];
    if (!whole.some(([s, e]) => from >= s && from < e)) out.push([from, to]);
  }
  return out;
}

/**
 * A line without its markup, and its matches where they are then. A match that's only in the markup
 * (a link's address) is still shown: the line is left as it was written.
 */
function asWords(
  line: string,
  matches: readonly Span[],
): { readonly line: string; readonly matches: readonly Span[] } {
  const all = [...markup(line), ...strays(line)].toSorted(
    (a, b) => a[0] - b[0],
  );
  const meets = (a: Span, b: Span) => a[0] < b[1] && b[0] < a[1];
  const read = matches.some((m) => !all.some((c) => meets(m, c)));
  const cuts = read ? all : [];
  const moved = (i: number) =>
    i - cuts.reduce((n, [s, e]) => n + Math.max(0, Math.min(i, e) - s), 0);
  let words = "";
  let at = 0;
  for (const [s, e] of cuts) {
    words += line.slice(at, s);
    at = e;
  }
  return {
    line: words + line.slice(at),
    matches: matches.map(([s, e]) => [moved(s), moved(e)] as const),
  };
}

/** A matching line, read as words, around its first match. */
export function passage(
  written: string,
  matches: readonly { readonly indices: readonly [number, number] }[],
): Piece[] {
  const read = asWords(
    written,
    matches.map((m) => m.indices).toSorted((a, b) => a[0] - b[0]),
  );
  const spans = read.matches;
  const [, bar, cells] = ROW.exec(read.line) ?? [];
  // A dot for each bar between cells takes the bar's place, so every match is still where it was.
  const line =
    bar === undefined || cells === undefined
      ? read.line
      : bar + cells.replace(/(?<!\\)\|/g, "·");
  const opening = bar?.length ?? MARKER.exec(line)?.[0].length ?? 0;
  const first = spans[0]?.[0] ?? 0;
  let from = Math.min(opening, first);
  let to = line.trimEnd().length;
  if (to - from > LONGEST) {
    if (first - from > LONGEST / 3) {
      const near = first - Math.floor(LONGEST / 3);
      const space = line.indexOf(" ", near);
      from = space === -1 || space >= first ? near : space + 1;
    }
    if (to - from > LONGEST) {
      const space = line.lastIndexOf(" ", from + LONGEST);
      to = space <= first ? from + LONGEST : space;
    }
  }
  const out: Piece[] = [];
  const opens = line.slice(0, from);
  if (opens.length > opening) out.push(["… ", false]);
  let at = from;
  for (const [s, e] of spans) {
    const start = Math.max(s, at);
    const end = Math.min(e, to);
    if (end <= start) continue;
    if (start > at) out.push([line.slice(at, start), false]);
    out.push([line.slice(start, end), true]);
    at = end;
  }
  if (at < to) out.push([line.slice(at, to), false]);
  if (to < line.trimEnd().length) out.push([" …", false]);
  return out;
}

/** A page's lines as passages: each read as words, "… " where the line goes on. */
function passages(
  lines: readonly {
    readonly text: string;
    readonly ranges: readonly Wiki.Range[];
    readonly before: boolean;
    readonly after: boolean;
  }[],
): (readonly Piece[])[] {
  return lines.slice(0, LISTED).map((l) => {
    const words = passage(
      l.text,
      l.ranges.map((indices) => ({ indices })),
    );
    return [
      ...(l.before && words[0]?.[0].startsWith("… ") !== true
        ? [["… ", false] as const]
        : []),
      ...words,
      ...(l.after && words.at(-1)?.[0].endsWith(" …") !== true
        ? [[" …", false] as const]
        : []),
    ];
  });
}

/** The folder of a file's path; undefined at the top. */
const folderOf = (path: string): string | undefined => {
  const at = path.lastIndexOf("/");
  return at === -1 ? undefined : path.slice(0, at);
};

/** The wiki's index's answer as the pages it found: the wiki's, while it's read the first time, among those not ready. */
export function pagesFound(found: Wiki.Found, wiki: string): WikiResults {
  return {
    total_count: found.total,
    incomplete_results: found.state === "behind" || found.truncated,
    ...(found.state === "new" ? { unindexed: [wiki] } : {}),
    items: found.pages.map((p) => ({
      name: p.name,
      title: p.title,
      folder: folderOf(p.path),
      passages: passages(p.lines),
    })),
  };
}

/** The search across wikis as the rows the page lists, each with its repository and address. */
export function wikisFound(answer: Reads.WikisAnswer): WikiResults {
  return {
    total_count: answer.pages.length,
    incomplete_results: false,
    missed:
      (answer.omitted ?? 0) > 0 ||
      answer.incomplete === true ||
      (answer.withheld ?? []).length > 0,
    items: answer.pages.map((p) => {
      const repo = `${p.ownerLogin}/${p.repoName}`;
      return {
        name: p.name,
        title: p.title,
        folder: folderOf(p.path),
        passages: passages(p.lines),
        repo,
        href: wikiPath(repo, p.name),
      };
    }),
  };
}

/** A `repo:owner/name` in a search across wikis: that wiki's own search, with the rest of the words. */
export function wikiNamed(
  q: string,
): { readonly repo: string; readonly q: string } | null {
  const m = /(?:^|\s)repo:([\w.-]+\/[\w.-]+)(?=\s|$)/i.exec(q);
  if (m === null) return null;
  const repo = (m[1] ?? "").replace(/\.wiki$/i, "");
  return {
    repo,
    q: (q.slice(0, m.index) + " " + q.slice(m.index + m[0].length))
      .replace(/\s+/g, " ")
      .trim(),
  };
}

/** What each kind of qualifier narrows, said as why a search across wikis leaves it out. */
const WHY: readonly (readonly [RegExp, string])[] = [
  [/^-?label$/, "wiki pages have no labels"],
  [
    /^(is|state|draft|merged|review|status|base|milestone|assignee|author|involves|mentions|commenter|review-requested|parent-issue|has|no|type|comments|closed)$/,
    "wiki pages aren't issues or pull requests",
  ],
  [/^(created|updated|pushed)$/, "wiki pages aren't searched by date"],
  [
    /^(language|size|topic|archived|stars|forks|fork|template|visibility)$/,
    "wiki pages aren't repositories",
  ],
  [/^sort$/, "the best matches come first"],
  [/^repo$/, "a search names one wiki, as repo:owner/name"],
  [/^(in|user|org)$/, "a search narrows by each of those once"],
];

/** Why a search across wikis leaves out `token`, a qualifier it was given. */
export function whyLeftOut(token: string): string {
  const key = (/^(-?[a-z-]+):/i.exec(token)?.[1] ?? "").toLowerCase();
  return (
    WHY.find(([of]) => of.test(key))?.[1] ?? "wiki search has no such qualifier"
  );
}

/** `ignored`'s qualifiers gathered by reason, in order: each reason once, with the tokens it leaves out. */
export function leftOutWhy(
  ignored: readonly string[],
): readonly { readonly tokens: readonly string[]; readonly why: string }[] {
  const by = new Map<string, string[]>();
  for (const t of ignored) {
    const why = whyLeftOut(t);
    by.set(why, [...(by.get(why) ?? []), t]);
  }
  return [...by].map(([why, tokens]) => ({ tokens, why }));
}
