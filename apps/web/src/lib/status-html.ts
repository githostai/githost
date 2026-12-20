// A status as a comment reads: its Markdown drawn, with the issues, pull requests and people it names
// linked (lib/status-refs.ts). The page draws it itself, with no subrequest, since a page can hold a
// status for each of a hundred agents. Nothing in a status becomes markup of its own: raw HTML is
// shown as written, a link goes only where safeHref allows, and an image is a link to it, so reading
// a status never makes the reader's browser call elsewhere. A heading is a strong line, not a heading:
// a page of statuses has its own outline.
import { Marked, type Token, type Tokens } from "marked";
import { escape, safeHref } from "@githost/lib/project-markdown";
import { leadEnd } from "./status-lead.ts";
import {
  bareRepo,
  linkedParts,
  shortRef,
  type AgentHref,
  type RefsNow,
} from "./status-refs.ts";

/** A line break in a status is one, as in a comment. */
const marked = new Marked({ gfm: true, breaks: true, async: false });

export interface StatusOptions {
  /** The repository of the issue it's indexed by, when the viewer reads it. */
  readonly home?: string | null | undefined;
  /** What the page's references point to (lib/status-links.ts): one with nothing to see stays words. */
  readonly links?: RefsNow | undefined;
  /** Where an agent it names leads; its page, unless said. */
  readonly agentHref?: AgentHref | undefined;
  /** The repository the page belongs to, `owner/name`: its own references are `#12` alone. */
  readonly within?: string | undefined;
}

/** Draws plain words: escaped, and linked where they name something. */
type Words = (text: string) => string;

const isToken = <T extends Token["type"]>(
  t: Token,
  type: T,
): t is Extract<Token, { type: T }> => t.type === type;

const inner = (t: Token): Token[] => ("tokens" in t ? t.tokens : []);

/** Prose keeps its entities (`&amp;`), as Markdown does: each is only a character. */
const prose = (text: string): string =>
  escape(text).replace(
    /&amp;(#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]*);/gi,
    "&$1;",
  );

/** A link out, or on this site from its root. A status has no folder of its own, so a relative one stays words. */
const anchor = (href: string, html: string): string => {
  const to = /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(href)
    ? safeHref(href)
    : undefined;
  return to === undefined
    ? html
    : `<a href="${escape(to)}" rel="nofollow noopener noreferrer">${html}</a>`;
};

function inline(tokens: readonly Token[], words: Words): string {
  return tokens
    .map((t): string => {
      if (isToken(t, "codespan")) return `<code>${escape(t.text)}</code>`;
      if (isToken(t, "br")) return "<br>";
      if (isToken(t, "strong"))
        return `<strong>${inline(inner(t), words)}</strong>`;
      if (isToken(t, "em")) return `<em>${inline(inner(t), words)}</em>`;
      if (isToken(t, "del")) return `<del>${inline(inner(t), words)}</del>`;
      // A link's own words hold no second link.
      if (isToken(t, "link")) return anchor(t.href, inline(inner(t), prose));
      if (isToken(t, "image")) {
        const { href, text } = t;
        return anchor(href, escape(text === "" ? "Image" : text));
      }
      if (isToken(t, "checkbox")) return t.checked ? "☑ " : "☐ ";
      // An escaped character is itself, never the start of a reference.
      if (isToken(t, "escape")) return escape(t.text);
      if (inner(t).length > 0) return inline(inner(t), words);
      return words("text" in t ? String(t.text) : t.raw);
    })
    .join("");
}

function row(
  cells: readonly Tokens.TableCell[],
  tag: "th" | "td",
  words: Words,
) {
  return `<tr>${cells.map((c) => `<${tag}${c.align === null ? "" : ` align="${c.align}"`}>${inline(c.tokens, words)}</${tag}>`).join(" ")}</tr>`;
}

function blocks(tokens: readonly Token[], words: Words): string {
  return tokens
    .map((t): string => {
      if (isToken(t, "space") || isToken(t, "def")) return "";
      if (isToken(t, "hr")) return "<hr>";
      if (isToken(t, "heading"))
        return `<p><strong>${inline(inner(t), words)}</strong></p>`;
      if (isToken(t, "paragraph")) return `<p>${inline(inner(t), words)}</p>`;
      if (isToken(t, "code"))
        return `<pre tabindex="0"><code>${escape(t.text)}</code></pre>`;
      if (isToken(t, "blockquote"))
        return `<blockquote>${blocks(inner(t), words)}</blockquote>`;
      if (isToken(t, "list")) {
        const list = t;
        const tag = list.ordered ? "ol" : "ul";
        const start =
          list.ordered && list.start !== "" && list.start !== 1
            ? ` start="${String(list.start)}"`
            : "";
        return `<${tag}${start}>${list.items.map((i) => `<li>${blocks(i.tokens, words).replace(/\n<(ul|ol)/g, "<$1")}</li>`).join("\n")}</${tag}>`;
      }
      if (isToken(t, "table")) {
        const table = t;
        return `<table tabindex="0"><thead>${row(table.header, "th", words)}</thead>\n<tbody>${table.rows.map((r) => row(r, "td", words)).join("\n")}</tbody></table>`;
      }
      if (isToken(t, "html"))
        return `<p>${words(t.text.trim()).replaceAll("\n", "<br>")}</p>`;
      // What's left is a list item's own line: its words, with no paragraph around them.
      return inline([t], words);
    })
    .filter((h) => h !== "")
    .join("\n");
}

/** The characters a reader sees of `tokens`; `mask` hides a stop inside code from what looks for one. */
const seen = (tokens: readonly Token[], mask = false): string =>
  tokens
    .map((t): string => {
      if (isToken(t, "br")) return "\n";
      if (isToken(t, "codespan"))
        return mask ? "x".repeat(t.text.length) : t.text;
      if (isToken(t, "checkbox")) return t.checked ? "☑ " : "☐ ";
      if (inner(t).length > 0) return seen(inner(t), mask);
      return "text" in t ? String(t.text) : t.raw;
    })
    .join("");

/** `tokens` in two at the character `at`: only plain words are cut, and what stays strong is strong in both. */
function cut(tokens: readonly Token[], at: number): [Token[], Token[]] {
  const before: Token[] = [];
  const after: Token[] = [];
  let left = at;
  for (const t of tokens) {
    const size = seen([t]).length;
    if (left <= 0) after.push(t);
    else if (size <= left) before.push(t);
    else if (isToken(t, "text") && inner(t).length === 0) {
      before.push({ ...t, text: t.text.slice(0, left) });
      after.push({ ...t, text: t.text.slice(left) });
    } else if (isToken(t, "strong") || isToken(t, "em") || isToken(t, "del")) {
      const [a, b] = cut(inner(t), left);
      before.push({ ...t, tokens: a });
      after.push({ ...t, tokens: b });
    } else before.push(t);
    left -= size;
  }
  return [before, after];
}

const wordsOf = (
  text: string,
  { home = null, links, agentHref, within }: StatusOptions,
): Words => {
  const bare = bareRepo(text, home);
  return (run) =>
    linkedParts(run, bare, links, agentHref)
      .map((p) =>
        p.href === undefined
          ? prose(p.text)
          : `<a href="${escape(p.href)}">${escape(shortRef(p.text, within))}</a>`,
      )
      .join("");
};

/**
 * A line that opens more than 32 quotes and lists, one in another. Nobody writes that to be read, and
 * marked spends half a second on a status of it before it runs out of stack.
 */
const TOO_DEEP = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))){33}/m;

/**
 * `draw`, or `asTyped` for a text too deep to draw: one text must never take a page of them down, so
 * one that gets past TOO_DEEP and still runs out of stack is shown as typed too.
 */
function orElse<T>(text: string, draw: () => T, asTyped: () => T): T {
  if (TOO_DEEP.test(text)) return asTyped();
  try {
    return draw();
  } catch {
    return asTyped();
  }
}

/** A text as it was typed, what it names still linked. */
const typed = (text: string, words: Words): string =>
  `<p>${words(text.trim()).replaceAll("\n", "<br>")}</p>`;

/** A status as HTML, whole. */
export function statusHtml(text: string, o: StatusOptions = {}): string {
  const words = wordsOf(text, o);
  return orElse(
    text,
    () => blocks(marked.lexer(text), words),
    () => typed(text, words),
  );
}

/** A status in two: its point (lib/status-lead.ts), to set strong, and the rest. */
export interface StatusInTwo {
  /** One run of inline HTML; empty for none. */
  readonly lead: string;
  readonly rest: string;
  /** The point as plain words. */
  readonly leadWords: string;
  /** The rest as plain words, for how long it is. */
  readonly restWords: string;
}

export function statusInTwo(text: string, o: StatusOptions = {}): StatusInTwo {
  const words = wordsOf(text, o);
  return orElse(
    text,
    () => inTwo(text, words),
    () => ({
      lead: "",
      rest: typed(text, words),
      leadWords: "",
      restWords: text.trim(),
    }),
  );
}

function inTwo(text: string, words: Words): StatusInTwo {
  const all = marked.lexer(text).filter((t) => t.type !== "space");
  const first = all[0];
  const opens =
    first !== undefined &&
    (isToken(first, "paragraph") || isToken(first, "heading"));
  const end = opens ? leadEnd(seen(inner(first), true)) : 0;
  if (!opens || end === 0)
    return {
      lead: "",
      rest: blocks(all, words),
      leadWords: "",
      restWords: plain(all),
    };
  const [lead, after] = cut(inner(first), end);
  // The rest begins at its first word, not at the space or the line break before it.
  while (after[0] !== undefined && seen([after[0]]).trim() === "")
    after.shift();
  const rest: Token[] = [
    ...(after.length === 0
      ? []
      : [{ type: "paragraph", raw: "", text: "", tokens: after } as Token]),
    ...all.slice(1),
  ];
  return {
    lead: inline(lead, words),
    rest: blocks(rest, words),
    leadWords: seen(lead),
    restWords: plain(rest),
  };
}

/**
 * About what a folded status shows of its rest: three lines beside its name, four on a phone. It's the
 * least of the two, so nothing counts as shown that isn't.
 */
const FOLDED = 200;

/** The words a folded status shows, to the last whole one. */
export const foldedWords = ({ leadWords, restWords }: StatusInTwo): string =>
  `${leadWords}\n${restWords.length <= FOLDED ? restWords : restWords.slice(0, FOLDED + 1).replace(/\S*$/, "")}`;

/** Between the items of a list in one line: held to the word before it, so no line begins with it. */
const DOT = "\u00a0·\n";

const isItems = (t: Token): boolean =>
  t.type === "list" || t.type === "table" || t.type === "code";

/** The words of `tokens`, each block on its own line; `inItem`, they're a list item's. */
function plain(tokens: readonly Token[], inItem = false): string {
  let said = "";
  let last: Token | undefined;
  for (const t of tokens) {
    const words = plainBlock(t);
    if (words === "") continue;
    const apart =
      last !== undefined && (isItems(last) || (inItem && isItems(t)));
    said += (last === undefined ? "" : apart ? DOT : "\n") + words;
    last = t;
  }
  return said;
}

function plainBlock(t: Token): string {
  if (isToken(t, "space") || isToken(t, "def") || isToken(t, "hr")) return "";
  if (isToken(t, "list"))
    return t.items
      .map((i) => plain(i.tokens, true))
      .filter((w) => w !== "")
      .join(DOT);
  if (isToken(t, "blockquote")) return plain(inner(t));
  if (isToken(t, "table"))
    return [t.header, ...t.rows]
      .map((cells) => cells.map((c) => seen(c.tokens)).join(" "))
      .join(DOT);
  return seen([t]);
}

/**
 * A status's words alone, for a row that's one line or a quote: no marks, each block on a line of its
 * own, which a row that doesn't keep line breaks runs together, and a dot between a list's items and a
 * table's rows, so they still read apart there. content.css (status-run) puts the dots in the same places.
 */
export const statusWords = (text: string): string =>
  orElse(
    text,
    () => plain(marked.lexer(text)),
    () => text.trim(),
  );
