// The words somebody reads before they allow them, line by line and with nothing hidden (githost/githost#841). What
// they are is @githost/lib/asked-tool's.
import { visibleTextParts } from "../visible-name.ts";
import type { NamePart } from "../visible-name.ts";

/** Kept on one line where there's room, so a wrap never makes `--out` look like a command named `out`. */
type Piece =
  | { readonly together: readonly NamePart[] }
  | { readonly apart: readonly NamePart[] };

/** A text's own lines, each in pieces: a word that could break in its middle is `together`, the rest `apart`. */
function shownLines(text: string): Piece[][] {
  return text.split("\n").map((line) => {
    const pieces: Piece[] = [];
    let plain = "";
    for (const word of line.split(/([ \t]+)/)) {
      if (/^[\p{L}\p{N}\s]*$/u.test(word)) {
        plain += word;
        continue;
      }
      if (plain !== "") pieces.push({ apart: visibleTextParts(plain) });
      plain = "";
      pieces.push({ together: visibleTextParts(word) });
    }
    if (plain !== "") pieces.push({ apart: visibleTextParts(plain) });
    return pieces;
  });
}

/** How far a line starts from the edge, in characters, so what wraps goes further in than the line itself. */
function startsAt(line: readonly Piece[]): number {
  let at = 0;
  for (const piece of line)
    for (const p of "together" in piece ? piece.together : piece.apart)
      for (const ch of "text" in p ? p.text : p.code) {
        if (ch !== " " && ch !== "\t") return at;
        at += ch === "\t" ? 4 - (at % 4) : 1;
        if (at >= 16) return 16;
      }
  return at;
}

export { shownLines, startsAt };
export type { Piece };
