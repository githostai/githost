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

/** `at`'s text is one the scan can't read with certainty: a command inside a command, a group, a heredoc, `$'…'`, or more than a name in `${…}`. */
const UNSURE = /(?:\$\(|\$'|\$\{(?!\w+\})|[`()]|<<|;;)/y;

/**
 * Where each further step of a shell command begins, as places in its text: at `&&` and `||`, and after `;` and `&`.
 * Quoted and commented text joins nothing. From the first thing it can't read with certainty on, it gives none, so
 * the rest is shown as it was written. It says where a step begins, and never what one does.
 */
function stepsAt(command: string): number[] {
  const at: number[] = [];
  /** The step after a mark that ends here begins at its first word, if one is on this line. */
  const after = (end: number): void => {
    const next = /^[ \t]*(?=[^\s#])/.exec(command.slice(end));
    if (next !== null) at.push(end + next[0].length);
  };
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "`" || command.startsWith("$(", i)) return at;
      if (ch === '"') quote = null;
      continue;
    }
    UNSURE.lastIndex = i;
    if (UNSURE.test(command)) return at;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && /^$|\s|[;&|]/.test(command[i - 1] ?? "")) {
      const end = command.indexOf("\n", i);
      if (end === -1) return at;
      i = end;
    } else if (command.startsWith("&&", i) || command.startsWith("||", i)) {
      // At the start of a line of its own already, or with nothing before it, there's nothing to part.
      const line = command.lastIndexOf("\n", i) + 1;
      if (command.slice(line, i).trim() !== "") at.push(i);
      i++;
    } else if (ch === ";") after(i + 1);
    // Not `2>&1`, `&>file` or `|&`, which join nothing.
    else if (
      ch === "&" &&
      !/[<>|]/.test(command[i - 1] ?? "") &&
      command[i + 1] !== ">"
    )
      after(i + 1);
  }
  return at;
}

/** A command's own lines, each as its steps: what's joined to what was before it on that line comes after the first. */
function shownSteps(command: string): Piece[][][] {
  const at = stepsAt(command);
  let from = 0;
  return command.split("\n").map((line) => {
    const end = from + line.length;
    const cuts = [from, ...at.filter((x) => x > from && x < end), end];
    from = end + 1;
    return cuts
      .slice(1)
      .map((to, i) => shownLines(command.slice(cuts[i], to))[0] ?? []);
  });
}

export { shownLines, shownSteps, startsAt, stepsAt };
export type { Piece };
