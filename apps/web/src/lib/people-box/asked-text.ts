// The part of what an agent was asked for that shows why it was found (githost#1122). Pure.

/** As much of it as a phone's two lines surely show, after "Asked for: ". */
const IN_SIGHT = 50;
/** What stands before the word where the start is left out, at most: enough to read it in its sentence. */
const BEFORE = 24;

/**
 * `words` from its start where a word that begins with what's `typed` is in sight there; else from a little before that
 * word, after "…". A goal found by another form of the word has none that begins so, and is read from its start.
 */
export function fromTyped(words: string, typed: string): string {
  const parts = typed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const each = [...words.matchAll(/[\p{L}\p{N}]+/gu)];
  const hit = each.find(([word]) =>
    parts.some((part) => word.toLowerCase().startsWith(part)),
  );
  if (hit === undefined || hit.index + hit[0].length <= IN_SIGHT) return words;
  const from = each.find((word) => word.index >= hit.index - BEFORE) ?? hit;
  return `…${words.slice(from.index)}`;
}
