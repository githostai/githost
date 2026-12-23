// A name as it is, with nothing hidden: control characters and the ones that reorder text (right-to-left
// overrides, isolates and marks) written as their code, "\u202E", so `evil\u202Egpj.exe` can't pass
// as `evilexe.jpg`. For names githost didn't choose, such as a file an agent changed.

import { codeOf, isUnseen } from "@githost/lib/unseen";

/** C0 and C1 controls, DEL, and every bidi control: marks, embeddings, overrides and isolates. */
const hidden = (c: number): boolean =>
  c <= 0x1f ||
  (c >= 0x7f && c <= 0x9f) ||
  c === 0x061c ||
  c === 0x200e ||
  c === 0x200f ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069);

/** Text, or a hidden character written as its code. */
type NamePart = { readonly text: string } | { readonly code: string };

/** `name` as parts, each hidden character its own. */
const visibleParts = (name: string): NamePart[] => partsOf(name, hidden);

/** The same for text somebody is about to allow, such as a command: more is hidden there than in a name (@githost/lib/unseen). */
const visibleTextParts = (text: string): NamePart[] => partsOf(text, isUnseen);

function partsOf(name: string, hides: (c: number) => boolean): NamePart[] {
  const parts: NamePart[] = [];
  let text = "";
  for (const ch of name) {
    const c = ch.codePointAt(0) ?? 0;
    if (!hides(c)) {
      text += ch;
      continue;
    }
    if (text !== "") parts.push({ text });
    text = "";
    parts.push({ code: codeOf(c) });
  }
  if (text !== "") parts.push({ text });
  return parts;
}

/** `name` as one string, for a title or a script. */
const visibleName = (name: string): string =>
  visibleParts(name)
    .map((p) => ("text" in p ? p.text : p.code))
    .join("");

export { visibleName, visibleParts, visibleTextParts };
export type { NamePart };
