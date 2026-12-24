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
  /** "\u202E"; "\u00A0 ×8" for one repeated; "\u{E0041} and 199 more" for a long run. */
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

/** What `line` holds that nobody sees, in order. */
export function unseenIn(line: string): readonly Unseen[] {
  if (PLAIN.test(line) || !hidesAny(line)) return [];
  const emoji = new Set<number>();
  for (const { 0: whole, index } of line.matchAll(EMOJI))
    for (let i = index; i < index + whole.length; i++) emoji.add(i);
  const found: { at: number; end: number; ch: string }[] = [];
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
  const out: Unseen[] = [];
  for (let i = 0; i < found.length;) {
    let to = i + 1;
    while (found[to] !== undefined && found[to]?.at === found[to - 1]?.end)
      to++;
    out.push(...marksOf(found.slice(i, to)));
    i = to;
  }
  return out;
}

/** The marks for characters side by side. */
function marksOf(
  run: readonly { readonly at: number; readonly end: number; ch: string }[],
): Unseen[] {
  const [first, last] = [run[0], run.at(-1)];
  if (first === undefined || last === undefined) return [];
  const code = (ch: string) => codeOf(ch.codePointAt(0) ?? 0);
  const one = (words: string) => [{ at: first.at, end: last.end, code: words }];
  if (run.length > 1 && run.every(({ ch }) => ch === first.ch))
    return one(`${code(first.ch)} ×${String(run.length)}`);
  if (run.length > APART)
    return one(`${code(first.ch)} and ${String(run.length - 1)} more`);
  return run.map(({ at, end, ch }) => ({ at, end, code: code(ch) }));
}

/** Whether `line` holds marks that turn the reading order around. */
export const turnsAround = (line: string): boolean => TURNS.test(line);

/** The characters themselves as HTML: the parser would read a bare carriage return as a line's end. */
export const unseenHtml = (text: string): string =>
  text.replaceAll("\r", "&#13;");

/**
 * A line's HTML from the highlighter (its text escaped, in spans) with what `line` hides marked as Hl.astro marks it.
 * The HTML as it is where nothing is hidden, or where it doesn't spell the line.
 */
export function markedHtml(html: string, line: string): string {
  const unseen = unseenIn(line);
  if (unseen.length === 0) return html;
  let out = "";
  let at = 0;
  let k = 0;
  // A tag, a character written as an entity, or a character.
  for (const [piece] of html.matchAll(/<[^>]*>|&[a-z0-9#]+;|[^]/giu)) {
    if (piece.startsWith("<")) {
      // A mark never holds a tag: one that goes on past it is begun again, with nothing more to say.
      const open = unseen[k];
      const inside = open !== undefined && open.at < at;
      out += inside ? `</i>${piece}<i class="un">` : piece;
      continue;
    }
    const mark = unseen[k];
    if (mark?.at === at) out += `<i class="un" data-un="${mark.code}">`;
    out += unseenHtml(piece);
    at += piece.startsWith("&") && piece.length > 1 ? 1 : piece.length;
    if (mark !== undefined && at >= mark.end) {
      out += "</i>";
      k++;
    }
  }
  return at === line.length ? out : html;
}
