// The part of an agent's comment that asks, for the box that answers it (githost#1089): from its first question to its
// end. A plan opens with what its agent understood, and asks after that, so its first words are never the question. All
// of the rest is shown, since a comment may ask more than once, with its choices before or after. Pure.
import { ASK_SHOWN, questionIn } from "@githost/lib/question";
import { SUGGESTION_MARK } from "./markdown.ts";
import { pieces } from "./prose-diff.ts";

const CHOICES: ReadonlySet<string> = new Set(["ol", "ul", "table"]);

/** How far before the question its choices may be: "I'd take the first. Which do you want?" may come between. */
const BACK = 2;

const HEADING = /^h[1-6]$/;

/** Without the addresses its headings and notes have where the comment itself stands: an id is on a page once. */
const noIds = (html: string): string =>
  html.replace(/<[^>]*>/g, (tag) => tag.replace(/\sid="[^"]*"/g, ""));

const wordsOf = (html: string): string =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Of a comment's rendered `html`, what follows from the first block that ends in a question (else the one lib's
 * questionIn finds), with the choices just before it and the line or heading that leads into those. A short comment is
 * all of it. Undefined where nothing asks: no words are better than the wrong ones.
 */
export function askedPart(html: string): string | undefined {
  const blocks = pieces(noIds(html.replaceAll(SUGGESTION_MARK, "")));
  const words = blocks.map((b) => (b.tag === "pre" ? "" : wordsOf(b.html)));
  const from = (i: number): string =>
    blocks
      .slice(i)
      .map((b) => b.html)
      .join("\n");
  const all = wordsOf(from(0));
  if (all === "") return undefined;
  if (all.length <= ASK_SHOWN) return from(0);
  const ends = words.findIndex((w) => /\?["”')]*$/.test(w));
  const at = ends >= 0 ? ends : words.indexOf(questionIn(words) ?? all);
  if (at < 0) return undefined;
  const tag = (i: number): string => blocks[i]?.tag ?? "";
  const leads = (i: number): number =>
    tag(i - 1) === "p" || HEADING.test(tag(i - 1)) ? i - 1 : i;
  if (CHOICES.has(tag(at))) return from(leads(at));
  for (let i = at - 1; i >= Math.max(0, at - BACK); i--) {
    if (HEADING.test(tag(i))) break;
    if (CHOICES.has(tag(i))) return from(leads(i));
  }
  return from(at);
}
