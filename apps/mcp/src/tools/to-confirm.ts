// What a pull request's description asks somebody to confirm, spotted in its own words. A small agent writes "please confirm
// the 19% on gift cards" in the middle of a long description and lists nothing to do before the merge, so whoever presses
// Merge has seldom read it (githost#1110). Like the day to come beside it (coming-day.ts), it's only what makes a question
// worth asking: a guess that asks for nothing is missed, and a harmless one is asked about for nothing.

/** The most of a text that's looked through: a hint isn't worth more of a Worker's time. */
const MAX_LOOKED = 10_000;
/** The most of a sentence that's given back. */
const MAX_SAID = 240;

/** What isn't the writer's own request: code, what they quote, and where a link goes. */
const NOT_THEIRS =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|\]\([^)\s]*\)|https?:\/\/\S+/gu;

const ASKS =
  /\bplease (?:\w+ )?(?:confirm|double-check|verify|check(?! out\b))\b|\bthings? (?:for you )?to (?:confirm|check|verify) before\b/iu;
/** Or it begins with the verb: "Check the phone number before you merge". What the writer or CI checks first asks nobody. */
const BEGINS = /^\W*(?:confirm|double-check|verify|check)\b/iu;
const BEFORE =
  /\bbefore (?:merging|you merge|(?:it|this)(?:'s| is) merged|the merge)\b/iu;
const asks = (sentence: string): boolean =>
  ASKS.test(sentence) || (BEGINS.test(sentence) && BEFORE.test(sentence));

/** A line over a list that asks the same of each: "Choices to check:", "Judgment calls, for review:". */
const HEADS =
  /^(?!.*\b(?:how|steps)\b)[^.!?]{0,60}\b(?:to (?:confirm|check)|for (?:your )?review)\b[^.!?]{0,20}$/iu;

const MARKS = /^[\s>]*(?:[-*+] |\d+[.)] |#{1,6} )?(?:\[[ xX]\] )?/u;

/** A line without its bullet or heading marks, and without bold. */
const bare = (line: string): string =>
  line.replace(MARKS, "").replaceAll("**", "").trim();

const cut = (said: string): string =>
  said.length <= MAX_SAID
    ? said
    : said.slice(0, MAX_SAID).replace(/\s+\S*$/u, "") + "…";

/** The first sentence in which a text asks for something to be confirmed or checked, as written; undefined for none. */
export function toConfirm(text: string): string | undefined {
  const own = text.slice(0, MAX_LOOKED);
  // Blanked, not removed, so that a place in one is the same place in the other.
  const theirs = own.replaceAll(NOT_THEIRS, (s) =>
    s.replaceAll(/[^\n]/gu, " "),
  );
  const lines = own.split("\n");
  let at = 0;
  for (const [i, line] of lines.entries()) {
    const looked = theirs.slice(at, at + line.length);
    at += line.length + 1;
    if (HEADS.test(bare(looked))) {
      const first = lines.slice(i + 1).find((l) => l.trim() !== "");
      if (first !== undefined && /^\s*(?:[-*+]|\d+[.)]) /u.test(first))
        return cut(bare(line).replace(/:$/u, "") + ": " + bare(first));
    }
    // A sentence ends where the next begins with a capital, so "incl. 19%" is inside one.
    let from = 0;
    for (const end of [...looked.matchAll(/[.!?]\s+(?=[^\sa-z\d])|$/gu)]) {
      const to = end.index + end[0].length;
      if (asks(looked.slice(from, to))) return cut(bare(line.slice(from, to)));
      from = to;
    }
  }
  return undefined;
}
