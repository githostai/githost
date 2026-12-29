// Which paragraph of what an agent wrote holds its question, for a line that quotes one: whoever asks often greets the
// person first, or leads up to it (githost/githost#976). Whether it waits for the answer is the agent's to say (`asks`). Pure.

/** A paragraph that ends in a question, whatever closes it. */
const ENDS_ASKING = /\?["”')*_]*\s*$/;

/**
 * A request for an answer that has no question mark: "Please check one date", "Tell me which is right" (githost#1160). Not
 * the courtesy that closes a report: "let me know if you need anything".
 */
const REQUESTS =
  /\bplease\b[^.!?\n]{0,40}\b(?:confirm|check|double-check|verify|tell|choose|pick|decide|answer|let me know)\b|\b(?:tell me|let me know)\s+(?:which|whether|what|when|where|who|how|if (?!you\b|there\b|any))/i;

/** Where the sentence that holds `at` begins in `text`: after a sentence's end, or a line's. */
export function sentenceAt(text: string, at: number): number {
  let begins = 0;
  for (const m of text.slice(0, at).matchAll(/[.!?:…]["”')*_]*\s+|\n+/g))
    begins = m.index + m[0].length;
  return begins;
}

/**
 * The last of `paragraphs` that ends in a question, else the last with one in it, else the last that asks without a
 * question mark; undefined where none does. A mark inside an address (`?page=2`) isn't one.
 */
export function questionIn(paragraphs: readonly string[]): string | undefined {
  return (
    paragraphs.findLast((p) => ENDS_ASKING.test(p)) ??
    paragraphs.findLast((p) => /\?["”')*_]*\s/.test(p)) ??
    paragraphs.findLast((p) => REQUESTS.test(p))
  );
}

/**
 * `paragraph` with every other of `paragraphs` that ends in a question, in their order, as one line that quotes them:
 * whoever reads one question answers one (githost/githost#1089). "…" stands where something between two was left out,
 * and at the end where they'd pass `max`, with only `paragraph` kept.
 */
export function withOtherQuestions(
  paragraphs: readonly string[],
  paragraph: string,
  max: number,
): string {
  const kept = paragraphs.flatMap((p, at) =>
    p === paragraph || ENDS_ASKING.test(p) ? [{ at, words: p.trim() }] : [],
  );
  if (kept.length < 2) return paragraph;
  const all = kept
    .map(({ at, words }, i) => {
      const before = kept[i - 1];
      return before === undefined
        ? words
        : (before.at === at - 1 ? " " : " … ") + words;
    })
    .join("");
  return all.length <= max ? all : `${paragraph.trim()} …`;
}

/**
 * What a message asks, for a row that quotes it: all of a short one; of a longer one the paragraph that ends in its
 * question, since a message often leads up to that; where none asks, its first paragraph.
 */
export function askInMessage(text: string): string {
  const whole = text.trim();
  if (whole.length <= ASK_SHOWN) return whole;
  const parts = whole.split(/\n\s*\n/);
  const asks = questionIn(parts);
  return asks === undefined
    ? (parts[0] ?? whole)
    : withOtherQuestions(parts, asks, ASK_SHOWN);
}

/** About how much of a question a row shows: the rest is where it was asked. */
export const ASK_SHOWN = 250;

/**
 * A question as a row shows it, on one line: whole where it fits in `max`; else up to the last sentence's
 * end before `max`, dropping only what follows it; and only where the first sentence is longer than that,
 * up to the last word boundary, with "…" (githost#681).
 */
export function askShown(words: string, max = ASK_SHOWN): string {
  const text = words.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  let end = -1;
  for (const m of head.matchAll(/[.?!][)"'\u201d\u2019]*(?=\s)/g))
    end = m.index + m[0].length;
  if (end > 0) return text.slice(0, end);
  const space = head.lastIndexOf(" ", max);
  return (
    (space > 0 ? text.slice(0, space) : text.slice(0, max)).replace(
      /[\s,;:\u2014-]+$/,
      "",
    ) + "…"
  );
}
