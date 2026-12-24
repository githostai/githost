// How a comment begins, where the feed keeps only its first characters (repo's events/excerpt.ts) with an ellipsis.

/** A link cut before its end: its words stay, and what's left of its address goes. */
const HALF_LINK = /\[([^\]]*)\]\([^)]*$/;

/** `text` up to its last whole word, and no half of a link, so that it draws as Markdown (githost#1055). */
export function opening(text: string): string {
  if (!text.endsWith("…")) return text;
  const kept = text.slice(0, -1);
  return `${HALF_LINK.test(kept) ? kept.replace(HALF_LINK, "$1") : kept.replace(/(?<=\S)\s+\S*$/, "")}…`;
}
