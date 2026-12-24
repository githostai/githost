// What a command or a file's new words can hold that nobody sees, written as its code, "\u202E", for whoever is
// about to allow them (githost/githost#841).

/**
 * Controls and formatting, characters that take no room, spaces a shell doesn't split at, and the blank braille
 * cell. Tabs and line ends show as themselves. Wider than a file name's: whoever allows a command acts on it, so an
 * emoji with a code beside it is the side to err on.
 */
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\u{2800}]|(?! )\p{Zs}|\p{Default_Ignorable_Code_Point}/u;

/** Whether the character `c` is one nobody sees. */
const isUnseen = (c: number): boolean =>
  c !== 0x09 && c !== 0x0a && UNSEEN.test(String.fromCodePoint(c));

/** Whether `text` holds one: a single look at the whole, for a page that asks of every line. */
const hidesAny = (text: string): boolean =>
  UNSEEN.test(text.replaceAll(/[\t\n]/g, ""));

const codeOf = (c: number): string => {
  const hex = c.toString(16).toUpperCase();
  return c > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
};

/** `text` with each character nobody sees as its code. */
const withCodes = (text: string): string =>
  Array.from(text, (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return isUnseen(c) ? codeOf(c) : ch;
  }).join("");

export { codeOf, hidesAny, isUnseen, withCodes };
