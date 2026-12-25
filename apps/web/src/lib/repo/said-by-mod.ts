// What a mod says, read for a page (githost#881): its lines, those that start "- " as a list, and what's in `backticks`.
// Nothing else is read, no link and no other Markdown, since a mod's words may quote what somebody pushed.

/** A piece of a line: words as they are, or what stood in backticks. */
export interface Piece {
  readonly code: boolean;
  readonly text: string;
}

/** One line, or the list that lines starting "- " make. */
export type Said =
  | { readonly line: readonly Piece[] }
  | { readonly list: readonly (readonly Piece[])[] };

/** A line's pieces. A backtick with no other after it on its line is only a backtick. */
function piecesOf(line: string): Piece[] {
  return line
    .split(/`([^`]+)`/)
    .map((text, i) => ({ code: i % 2 === 1, text }))
    .filter((p) => p.text !== "");
}

export function saidByMod(words: string): Said[] {
  const said: Said[] = [];
  let list: Piece[][] | undefined;
  for (const raw of words.split("\n")) {
    const line = raw.trimEnd();
    if (line === "") {
      list = undefined;
    } else if (line.startsWith("- ")) {
      if (list === undefined) {
        list = [];
        said.push({ list });
      }
      list.push(piecesOf(line.slice(2)));
    } else {
      list = undefined;
      said.push({ line: piecesOf(line) });
    }
  }
  return said;
}

/** The same on one line, where a page can't show more. */
export const saidOnOneLine = (words: string): string =>
  words.replace(/\s*\n+(?:- )?/g, " ").trim();
