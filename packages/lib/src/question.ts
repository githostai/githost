// Which paragraph of what an agent wrote holds its question, for a line that quotes one: whoever asks often greets the
// person first, or leads up to it (githost/githost#976). Whether it asks at all is the agent's to say (`asks`). Pure.

/**
 * The last of `paragraphs` that ends in a question, else the last with one in it; undefined without a question mark.
 * One inside an address (`?page=2`) isn't one.
 */
export function questionIn(paragraphs: readonly string[]): string | undefined {
  return (
    paragraphs.findLast((p) => /\?["”')*_]*\s*$/.test(p)) ??
    paragraphs.findLast((p) => /\?["”')*_]*\s/.test(p))
  );
}

/**
 * What a message asks, for a row that quotes it: all of a short one; of a longer one the paragraph that ends in its
 * question, since a message often leads up to that; with no question mark, its first paragraph.
 */
export function askInMessage(text: string): string {
  const whole = text.trim();
  if (whole.length <= ASK_SHOWN) return whole;
  const parts = whole.split(/\n\s*\n/);
  return questionIn(parts) ?? parts[0] ?? whole;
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
