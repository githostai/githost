// What an agent asked, as its row on Home shows it: whole, with its paragraphs, so that nobody reads a report where the
// question should be (githost#1160). A long one is cut, and says how much is left. Pure.
import {
  askShown,
  questionIn,
  withOtherQuestions,
} from "@githost/lib/question";
import { statusWords } from "../status-html.ts";

/** All that was written where it was asked. */
export interface Whole {
  readonly text: string;
  /** How many paragraphs it had, where `text` may be only its beginning. */
  readonly paragraphs: number;
}

/** About as many characters as a row shows: past it, one question would push the next agent off a phone. */
const SHOWN = 1_000;

export interface QuestionShown {
  /** In plain words, where it's a few sentences: a row sets them in quotation marks. */
  readonly line: string | undefined;
  /** As it was written, in Markdown, where it has paragraphs or a list: an answer may be "the second one". */
  readonly text: string;
  /** How many more paragraphs there are where it was asked. */
  readonly left: number;
}

const lineOf = (words: string, left: number): QuestionShown => ({
  line: words,
  text: words,
  left,
});

/**
 * All of `whole` where it fits. Else its beginning, as long as the question is in that; and where it isn't, `quote`
 * alone, which has it. With no `whole`, nobody can say what's left.
 */
export function questionShown(
  quote: string,
  whole: Whole | undefined,
): QuestionShown {
  const short = askShown(statusWords(quote));
  if (whole === undefined) return lineOf(short, 0);
  const parts = whole.text
    .trim()
    .split(/\n\s*\n/)
    .filter((p) => p.trim() !== "");
  const total = Math.max(whole.paragraphs, parts.length);
  const kept: string[] = [];
  let room = SHOWN;
  for (const p of parts) {
    if (p.length > room) break;
    kept.push(p);
    room -= p.length;
  }
  const question = questionIn(parts);
  if (kept.length === 0 || (question !== undefined && !kept.includes(question)))
    return lineOf(short, total - 1);
  const [first = "", ...rest] = kept;
  const left = total - kept.length;
  return rest.length === 0 && !first.trim().includes("\n")
    ? lineOf(statusWords(first), left)
    : { line: undefined, text: kept.join("\n\n"), left };
}

/** About as many characters of the paragraph that asks as one line gives it, on the asker's own page. */
const LINE = 600;

/** A question on one line, and how many paragraphs of what it was asked in that line leaves out. */
export interface QuestionLine {
  readonly words: string;
  readonly left: number;
}

/**
 * The question alone, in plain words, for a line with no room for a report. `quote` is kept short, and one that was cut
 * may have lost the very sentence that asks ("Tell me which date is right"), so its paragraph is taken from `whole`.
 */
export function questionLine(
  quote: string,
  whole: Whole | undefined,
): QuestionLine {
  const short = askShown(statusWords(quote));
  if (whole === undefined) return { words: short, left: 0 };
  const parts = whole.text
    .trim()
    .split(/\n\s*\n/)
    .filter((p) => p.trim() !== "");
  const cut = quote.endsWith("…") || short.length < plainOf(quote).length;
  const begins = lettersOf(quote).slice(0, BEGINS);
  const at = cut ? parts.find((p) => lettersOf(p).includes(begins)) : undefined;
  const words =
    at === undefined
      ? short
      : askShown(statusWords(withOtherQuestions(parts, at, LINE)), LINE);
  const has = lettersOf(words);
  const shown = parts.filter((p) =>
    has.includes(lettersOf(p.replace(NAMED_FIRST, "")).slice(0, BEGINS)),
  ).length;
  const total = Math.max(whole.paragraphs, parts.length);
  return { words, left: total - Math.max(1, shown) };
}

/** How much of a quote tells its paragraph from the others. */
const BEGINS = 80;

/** Whoever a paragraph names before anything else: a quote leaves that out. */
const NAMED_FIRST = /^\s*@[\w/-]+/;

const plainOf = (text: string): string =>
  statusWords(text).replace(/\s+/g, " ").trim();

/** Its words alone: a cut may leave half of a mark, and a name taken off the front changes what's capitalized. */
const lettersOf = (text: string): string =>
  plainOf(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
