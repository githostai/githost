// What an agent finished, in its own words (repo's GET /issues/finished), for a row of a list: what it
// wrote as it closed the issue, as plain words cut to what the row shows, so no link in them is ever
// out of sight, with the commits it names linked: whether one is still here is for its own page to say. Pure, so it's tested without a browser.
import { statusWords } from "./status-html.ts";
import { commitPath } from "./format.ts";

/** A run of the words: plain, or a commit's, linked. */
export interface FinishedPart {
  readonly text: string;
  readonly href?: string;
}

/** A commit id as words name one: 7 to 40 hex digits, a digit and a letter among them, not inside a word or a path. */
const COMMIT =
  /(?<![\w/.#-])(?=[a-f]*\d)(?=\d*[a-f])([0-9a-f]{7,40})(?![\w/-]|\.\w)/;

/** A sentence's end: its stop, any closing quote or bracket, then a space. */
const SENTENCE_END = /[.!?]["'”’)\]]*(?=\s)/g;
/** The shortest a whole sentence may be and still stand for the rest: shorter, a cut word reads better. */
const SENTENCE_MIN = 24;

/**
 * `words` as one line of at most `max` characters: whole sentences where one fits, since a sentence and a half
 * reads as a thought broken off; else ending at a whole word.
 */
function oneLine(words: string, max: number): string {
  const line = statusWords(words).replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const whole = [...line.matchAll(SENTENCE_END)]
    .map((m) => m.index + m[0].length)
    .filter((end) => end <= max && end >= SENTENCE_MIN)
    .at(-1);
  if (whole !== undefined) return line.slice(0, whole);
  const cut = line.slice(0, max + 1).replace(/\s*\S*$/, "");
  // One word longer than the row, such as an address: cut inside it.
  return `${(cut === "" ? line.slice(0, max) : cut).replace(/[\s.,:;·–—-]+$/, "")}…`;
}

/** The closing words of something finished in `repo`, in runs; none where nothing was said. */
export function finishedWords(
  words: string | null,
  repo: string,
  max: number,
): FinishedPart[] {
  // Split on a group, so every second piece is a commit's id.
  return oneLine(words ?? "", max)
    .split(COMMIT)
    .flatMap((text, i) =>
      i % 2 === 1
        ? [{ text: text.slice(0, 10), href: commitPath(repo, text) }]
        : text === ""
          ? []
          : [{ text }],
    );
}
