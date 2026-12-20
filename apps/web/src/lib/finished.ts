// What an agent finished, in its own words (repo's GET /issues/finished), for a row of a list: what it
// wrote as it closed the issue, as plain words cut to what the row shows, so no link in them is ever
// out of sight, with the commits it names linked. Pure, so it's tested without a browser.
import { statusWords } from "./status-html.ts";
import { commitPath } from "./format.ts";

/** A run of the words: plain, or a commit's, linked. */
export interface FinishedPart {
  readonly text: string;
  readonly href?: string;
}

/** `words` as one line of at most `max` characters, ending at a whole word. */
function oneLine(words: string, max: number): string {
  const line = statusWords(words).replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max + 1).replace(/\s*\S*$/, "");
  // One word longer than the row, such as an address: cut inside it.
  return `${(cut === "" ? line.slice(0, max) : cut).replace(/[\s.,:;·–—-]+$/, "")}…`;
}

/** The closing words of something finished in `repo`, in runs; none where nothing was said. */
export function finishedWords(
  item: {
    readonly words: string | null;
    readonly named: readonly { readonly as: string; readonly oid: string }[];
  },
  repo: string,
  max: number,
): FinishedPart[] {
  let left = oneLine(item.words ?? "", max);
  const parts: FinishedPart[] = [];
  // In the order the words name them: each is looked for after the one before.
  for (const { as, oid } of item.named) {
    const at = left.search(new RegExp(`(?<![\\w/.#-])${as}(?![\\w/-])`));
    if (at < 0) continue;
    if (at > 0) parts.push({ text: left.slice(0, at) });
    parts.push({ text: as.slice(0, 10), href: commitPath(repo, oid) });
    left = left.slice(at + as.length);
  }
  if (left !== "") parts.push({ text: left });
  return parts;
}
