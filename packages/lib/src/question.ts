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
