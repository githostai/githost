// What an agent asked, as its row on Home shows it: whole, with its paragraphs, so that nobody reads a report where the
// question should be (githost#1160). A long one is cut, and says how much is left. Pure.
import { askShown, questionIn } from "@githost/lib/question";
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
