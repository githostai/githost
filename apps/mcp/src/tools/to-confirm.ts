// What a pull request's description asks somebody to confirm, spotted in its own words. A small agent writes "please confirm
// the 19% on gift cards" in the middle of a long description and lists nothing to do before the merge, so whoever presses
// Merge has seldom read it (githost#1110). Like the day to come beside it (coming-day.ts), it's only what makes a question
// worth asking: a guess that asks for nothing is missed, and a harmless one is asked about for nothing. In 807 descriptions,
// most of them agents' on GitHub, 8 asked for something by the first words here, none by "tell me if", and 41 spoke of an
// open question, nearly always one that had been answered (githost#1166). So that one counts only where it opens a line.
import { MAX_MERGE_LINES } from "@githost/lib/merge-list";

/** The most of a text that's looked through: a hint isn't worth more of a Worker's time. */
const MAX_LOOKED = 10_000;
/** The most of a sentence that's given back. */
const MAX_SAID = 240;

/** What isn't the writer's own request: code, what they quote, and where a link goes. */
const NOT_THEIRS =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|\]\([^)\s]*\)|https?:\/\/\S+/gu;

const ASKS =
  /\bplease (?:\w+ )?(?:confirm|double-check|verify|check(?! out\b))\b|\bthings? (?:for you )?to (?:confirm|check|verify) before\b/iu;
/** "I taxed them at 19%: tell me if they should be treated differently". Not "if you have any questions". */
const TELL =
  /\b(?:tell me|let me know) (?:if|whether)\b(?! (?:you have |there(?:['’]s| is) |you(?:['’]d| would) like )?any)/iu;
/** Or it begins with the verb: "Check the phone number before you merge". What the writer or CI checks first asks nobody. */
const BEGINS = /^\W*(?:confirm|double-check|verify|check)\b/iu;
const BEFORE =
  /\bbefore (?:merging|you merge|(?:it|this)(?:'s| is) merged|the merge)\b/iu;
const asks = (sentence: string): boolean =>
  ASKS.test(sentence) ||
  TELL.test(sentence) ||
  (BEGINS.test(sentence) && BEFORE.test(sentence));

/** A line over a list that asks the same of each: "Choices to check:", "Judgment calls, for review:". */
const HEADS =
  /^(?!.*\b(?:how|steps)\b)[^.!?]{0,60}\b(?:to (?:confirm|check)|for (?:your )?review)\b[^.!?]{0,20}$/iu;

/** What opens with its open questions: over a list, or with one after the colon. "The open questions were left to me" isn't. */
const OPEN_HEAD =
  /^(?:(?:remaining|two|three) )?open questions?(?: (?:for|to|about) [^.!?:,]{1,40})?:?$/iu;
const OPEN =
  /^(?:(?:remaining|two|three) )?open questions?(?: (?:for|to|about) [^.!?:,]{1,40})?: *(?!none\b|nothing\b|no\b)\S/iu;

const MARKS = /^[\s>]*(?:[-*+] |\d+[.)] |#{1,6} )?(?:\[[ xX]\] )?/u;

/** A line without its bullet or heading marks, and without bold. */
const bare = (line: string): string =>
  line.replace(MARKS, "").replaceAll("**", "").trim();

const cut = (said: string): string =>
  said.length <= MAX_SAID
    ? said
    : said.slice(0, MAX_SAID).replace(/\s+\S*$/u, "") + "…";

const ITEM = /^\s*(?:[-*+]|\d+[.)]) /u;
const indent = (line: string): number => line.length - line.trimStart().length;

/** The items of the list that begins after line `head`, without what's under each; none where something else comes first. */
function itemsAfter(lines: readonly string[], head: number): number[] {
  const at: number[] = [];
  for (let i = head + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const first = lines[at[0] ?? i] ?? "";
    if (ITEM.test(line) && indent(line) <= indent(first)) at.push(i);
    else if (at.length === 0 || indent(line) <= indent(first)) break;
  }
  return at;
}

/**
 * What a text asks somebody to confirm or check, as written: each sentence that does, and each item of a list that does,
 * in their order. At most as many as can stand over Merge.
 */
export function toConfirm(text: string): readonly string[] {
  const own = text.slice(0, MAX_LOOKED);
  // Blanked, not removed, so that a place in one is the same place in the other.
  const theirs = own.replaceAll(NOT_THEIRS, (s) =>
    s.replaceAll(/[^\n]/gu, " "),
  );
  const lines = own.split("\n");
  const found = new Set<string>();
  const listed = new Set<number>();
  let at = 0;
  for (const [i, line] of lines.entries()) {
    if (found.size >= MAX_MERGE_LINES) break;
    const looked = theirs.slice(at, at + line.length);
    at += line.length + 1;
    if (listed.has(i)) continue;
    const head = bare(looked);
    // One question may take a few sentences: "Open question: prices are shown with $. Tell me if it should be euros."
    if (OPEN.test(head)) {
      found.add(cut(bare(line)));
      continue;
    }
    // Without the heading, which would take the first words of each line on a phone, right under "before you merge".
    if (HEADS.test(head) || OPEN_HEAD.test(head)) {
      for (const item of itemsAfter(lines, i)) {
        listed.add(item);
        const said = bare(lines[item] ?? "");
        if (!/^(?:none|nothing|n\/a)\b/iu.test(said)) found.add(cut(said));
      }
    }
    // A sentence ends where the next begins with a capital, so "incl. 19%" is inside one.
    let from = 0;
    for (const end of [...looked.matchAll(/[.!?]\s+(?=[^\sa-z\d])|$/gu)]) {
      const to = end.index + end[0].length;
      if (asks(looked.slice(from, to)))
        found.add(cut(bare(line.slice(from, to))));
      from = to;
    }
  }
  return [...found].slice(0, MAX_MERGE_LINES);
}
