// The part of an agent's comment that asks, with what there is to choose from, for the box that answers it
// (githost#1089). A plan opens with what its agent understood and asks at its end, so its first words are never the
// question. Pure.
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
 * Of a comment's rendered `html`, the block that holds its question (lib's questionIn, as Home finds it), with the list
 * or table right after it and the one just before it, and the line or heading that leads into that. A short comment is all of it.
 * Undefined where nothing asks: no words are better than the wrong ones.
 */
export function askedPart(html: string): string | undefined {
  const blocks = pieces(noIds(html.replaceAll(SUGGESTION_MARK, "")));
  const whole = blocks.map((b) => b.html).join("\n");
  const words = blocks.map((b) => (b.tag === "pre" ? "" : wordsOf(b.html)));
  const all = wordsOf(whole);
  if (all === "") return undefined;
  if (all.length <= ASK_SHOWN) return whole;
  const asks = questionIn(words);
  if (asks === undefined) return undefined;
  const at = words.lastIndexOf(asks);
  const tag = (i: number): string => blocks[i]?.tag ?? "";
  let from = at;
  for (let i = at; i >= Math.max(0, at - BACK); i--) {
    if (i !== at && HEADING.test(tag(i))) break;
    if (!CHOICES.has(tag(i))) continue;
    from = tag(i - 1) === "p" || HEADING.test(tag(i - 1)) ? i - 1 : i;
    break;
  }
  const to = CHOICES.has(tag(at + 1)) ? at + 1 : at;
  return blocks
    .slice(from, to + 1)
    .map((b) => b.html)
    .join("\n");
}
