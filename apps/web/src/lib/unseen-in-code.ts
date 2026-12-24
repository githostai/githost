// What a line of code holds that nobody sees (githost#903): marks that turn the reading order around, characters that
// take no room, spaces that aren't spaces. Each is drawn as its code where it stands (Hl.astro, content.css .un), so a
// diff reads the way it runs. The list of characters is @githost/lib/unseen's. A command somebody is about to allow
// marks them all; code is read all day, so here honest text keeps its own: an emoji's joiners, the marks Arabic and
// Hebrew are written with, French spacing. A page full of marks on honest text would teach people to pass over them.
import { codeOf, hidesAny, isUnseen } from "@githost/lib/unseen";

/** Characters side by side that don't show: line.slice(at, end), and what's drawn in their place. */
export interface Unseen {
  readonly at: number;
  readonly end: number;
  /** "\u202E"; "\u00A0 ×8" for one repeated; "\u200B and 199 more" for a long run; what hidden letters spell. */
  readonly code: string;
}

/** Most lines are these alone, and need no second look. */
const PLAIN = /^[\t\x20-\x7e]*$/;
/** Embeddings, overrides and isolates: what makes a line seem to say something else (CVE-2021-42574). */
const TURNS = /[\u202a-\u202e\u2066-\u2069]/;
/** An emoji whole, however it's joined: a keycap too, and the flags of England, Scotland and Wales. */
const EMOJI =
  /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}|\p{Extended_Pictographic}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?(?:\u200d\p{Extended_Pictographic}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?)*|[0-9#*]\ufe0f\u20e3/gu;
/** Formatting characters that do show: Arabic's signs around a number, and the like. */
const SHOWS =
  /[\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}]/u;
/** A letter of a script whose words are written with joiners and non-joiners, such as Persian or Hindi. */
const JOINS =
  /(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Common}\p{Script=Inherited}])[\p{L}\p{M}]/u;
const RIGHT_TO_LEFT =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const EAST_ASIAN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** A letter plain English doesn't have, or a French quotation mark. */
const ACCENTED = /(?![A-Za-z])\p{L}|[«»]/u;

/** Whether `ch`, between `before` and `after`, is there as `line`'s own language writes it. */
function honest(
  ch: string,
  before: string,
  after: string,
  line: string,
): boolean {
  switch (ch) {
    case "\r":
      // A Windows line end.
      return after === "";
    case "\u200c":
    case "\u200d":
      return JOINS.test(before);
    case "\u061c":
    case "\u200e":
    case "\u200f":
      return !/[\u061c\u200e\u200f]/.test(before) && RIGHT_TO_LEFT.test(line);
    case "\u3000":
      return EAST_ASIAN.test(line);
    case "\u00a0":
    case "\u202f":
      return (
        (/[:;?!»%€]/.test(after) ||
          before === "«" ||
          (/\d/.test(before) && /\d/.test(after))) &&
        ACCENTED.test(line)
      );
    case "\u2800":
      return /[\u2801-\u28ff]/.test(before + after);
    default:
      return (
        SHOWS.test(ch) ||
        (/[\u180b-\u180f]/.test(ch) && /\p{Script=Mongolian}/u.test(before)) ||
        (/[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u.test(ch) &&
          /\p{Script=Han}/u.test(before))
      );
  }
}

/** A run of more different ones than this is one mark. */
const APART = 3;

/** Letters nobody sees, each a copy of a plain one (Unicode's tags): what they spell is in what an agent reads. */
const spelled = (ch: string): string => {
  const c = ch.codePointAt(0) ?? 0;
  return c >= 0xe0020 && c <= 0xe007e ? String.fromCodePoint(c - 0xe0000) : "";
};
/** The most of a hidden sentence that's drawn. */
const SPELLED = 200;

interface Found {
  readonly at: number;
  readonly end: number;
  readonly ch: string;
}

/** Each character of `line` that nobody sees and that its language doesn't account for. */
function foundIn(line: string): readonly Found[] {
  if (PLAIN.test(line) || !hidesAny(line)) return [];
  const emoji = new Set<number>();
  for (const { 0: whole, index } of line.matchAll(EMOJI))
    for (let i = index; i < index + whole.length; i++) emoji.add(i);
  const found: Found[] = [];
  let before = "";
  let at = 0;
  for (const ch of line) {
    const end = at + ch.length;
    if (isUnseen(ch.codePointAt(0) ?? 0) && !emoji.has(at)) {
      const after = String.fromCodePoint(line.codePointAt(end) ?? 0);
      if (!honest(ch, before, end === line.length ? "" : after, line))
        found.push({ at, end, ch });
    }
    before = ch;
    at = end;
  }
  return found;
}

/**
 * What no honest prose holds (none of 2,600 public issues and comments had one, githost#1006): hidden letters, marks
 * that turn the reading order around, and many of the others in a row, which can spell something too.
 */
const TELLS =
  /[\u{e0020}-\u{e007e}\u202a-\u202e\u2066-\u2069]|(?:[\u200b\u200c\u2060\ufeff]|\u200d|[\ufe00-\ufe0f]|[\u{e0100}-\u{e01ef}]){4}/u;

/** What `line` holds that nobody sees, in order. In prose, only what tells: a no-break space there is typography. */
export function unseenIn(line: string, prose = false): readonly Unseen[] {
  if (prose && !TELLS.test(line)) return [];
  const found = foundIn(line);
  const out: Unseen[] = [];
  for (let i = 0; i < found.length;) {
    let to = i + 1;
    while (found[to] !== undefined && found[to]?.at === found[to - 1]?.end)
      to++;
    const run = found.slice(i, to);
    if (!prose || TELLS.test(run.map(({ ch }) => ch).join("")))
      out.push(...marksOf(run));
    i = to;
  }
  return out;
}

/** The marks for characters side by side. */
function marksOf(run: readonly Found[]): Unseen[] {
  const [first, last] = [run[0], run.at(-1)];
  if (first === undefined || last === undefined) return [];
  const code = (ch: string) => codeOf(ch.codePointAt(0) ?? 0);
  const one = (words: string) => [{ at: first.at, end: last.end, code: words }];
  const says = run.map(({ ch }) => spelled(ch)).join("");
  if (says.length > 1)
    return one(
      `hidden: “${says.slice(0, SPELLED)}${says.length > SPELLED ? "…" : ""}”`,
    );
  if (run.length > 1 && run.every(({ ch }) => ch === first.ch))
    return one(`${code(first.ch)} ×${String(run.length)}`);
  if (run.length > APART)
    return one(`${code(first.ch)} and ${String(run.length - 1)} more`);
  return run.map(({ at, end, ch }) => ({ at, end, code: code(ch) }));
}

/** What a character is, for somebody who doesn't know its code: the first that matches. */
const NAMES: readonly (readonly [RegExp, string])[] = [
  [/[\u202a\u202b\u202d\u202e\u2066-\u2068]/, "turns the reading order around"],
  [/[\u202c\u2069]/, "ends a turn of the reading order"],
  [/[\u061c\u200e\u200f]/, "sets which way the text beside it reads"],
  [/[\u{e0020}-\u{e007e}]/u, "letters that only software can read"],
  [/[\u00a0\u202f]/, "a no-break space, which code doesn't treat as a space"],
  [/[\u200b\u2060\ufeff]/, "a space with no width"],
  [/[\u200c\u200d]/, "joins or parts the letters beside it"],
  [/\u00ad/, "a hyphen that shows only where a line ends"],
  [
    /[\u180b-\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u,
    "changes how the character before it looks",
  ],
  [/\p{Zs}/u, "a space of another width"],
  [/[\u115f\u1160\u2800\u3164\uffa0]/, "a blank that isn't a space"],
  [/\p{Cc}/u, "a control character"],
];

/** Each kind of character that `lines` hide, with the codes of those there: the names of what's drawn. */
export function kindsIn(
  lines: readonly string[],
): readonly { readonly name: string; readonly codes: readonly string[] }[] {
  const kinds = new Map<string, Set<string>>();
  for (const line of lines)
    for (const { ch } of foundIn(line)) {
      const name =
        NAMES.find(([of]) => of.test(ch))?.[1] ??
        "a character that doesn't show";
      const codes = kinds.get(name) ?? new Set();
      // Its mark says what they spell, so that's how it's found.
      kinds.set(
        name,
        codes.add(
          spelled(ch) === "" ? codeOf(ch.codePointAt(0) ?? 0) : "hidden",
        ),
      );
    }
  return [...kinds].map(([name, codes]) => ({ name, codes: [...codes] }));
}

/** Whether `line` holds marks that turn the reading order around. */
export const turnsAround = (line: string): boolean => TURNS.test(line);

/** The characters themselves as HTML: the parser would read a bare carriage return as a line's end. */
export const unseenHtml = (text: string): string =>
  text.replaceAll("\r", "&#13;");

/** A tag, a character written as an entity, or a character. */
const PIECES = /<[^>]*>|&[a-z0-9#]+;|[^]/giu;

/** Rendered Markdown, its tags whole (crates/engine/src/markdown.rs), with what tells marked where it stands. */
export function markedProse(html: string): string {
  if (!TELLS.test(html)) return html;
  const text = html.replace(PIECES, (piece) =>
    piece.length === 1 || !/^[<&]/.test(piece)
      ? piece
      : piece.startsWith("<")
        ? ""
        : " ",
  );
  return markedHtml(html, text, unseenIn(text, true));
}

/** What hidden letters spell may be a quote or a tag. */
const attribute = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");

/**
 * A line's HTML from the highlighter (its text escaped, in spans) with what `line` hides marked as Hl.astro marks it.
 * The HTML as it is where nothing is hidden, or where it doesn't spell the line.
 */
export function markedHtml(
  html: string,
  line: string,
  unseen: readonly Unseen[] = unseenIn(line),
): string {
  if (unseen.length === 0) return html;
  let out = "";
  let at = 0;
  let k = 0;
  for (const [piece] of html.matchAll(PIECES)) {
    if (piece.startsWith("<")) {
      // A mark never holds a tag: one that goes on past it is begun again, with nothing more to say.
      const open = unseen[k];
      const inside = open !== undefined && open.at < at;
      out += inside ? `</i>${piece}<i class="un">` : piece;
      continue;
    }
    const mark = unseen[k];
    if (mark?.at === at)
      out += `<i class="un" data-un="${attribute(mark.code)}">`;
    out += unseenHtml(piece);
    at += piece.startsWith("&") && piece.length > 1 ? 1 : piece.length;
    if (mark !== undefined && at >= mark.end) {
      out += "</i>";
      k++;
    }
  }
  return at === line.length ? out : html;
}
