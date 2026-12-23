// What an agent offers somebody to try, from the comment it finished an issue with (githost/githost#716). An agent
// says so on purpose, as "Closes #12" does: the comment's first sentence starts "You can" and links to the thing. So
// "You can ignore the second warning" offers nothing, and whoever writes one has to find where the thing is first.
// A link to an issue, a pull request, a commit or a picture here is about the thing, and isn't it. Pure.
import { REPO_PATH } from "./image-sign.ts";

interface Offer {
  /** The sentence, as plain words. */
  readonly words: string;
  /** Where the thing is: a path on this githost, or a whole https address. */
  readonly href: string;
  /** The comment's first picture that's stored here, by its path; null for none. */
  readonly image: { readonly src: string; readonly alt: string } | null;
}

/** The most of a sentence that's shown, and of what a picture shows. */
const WORDS_MAX = 200;
/** The most of a paragraph that's read for its first sentence. */
const PARAGRAPH_MAX = 2_000;

const IMAGE = /!\[([^\]]*)\]\(\s*<?([^\s()<>]+)>?[^)]*\)/g;
/** A Markdown link (its text, its address), or an address on its own. */
const LINK =
  /\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s[^)]*)?\)|<?(https:\/\/[^\s<>()]*[^\s<>().,:;!?'"*])>?/g;
const HEADING = /^#{1,6}\s/;
/** What may stand before the sentence: a list's mark, bold, and whom it's written to. */
const BEFORE = /^(?:[-*+]\s+|\*\*|__|@[\w/.-]+[,:]?\s+)+/;
const SENTENCE_END = /[.!?]["'”’)\]]*(?=\s|$)/;
const OFFERS = /^you can(?!['’]t)\b/i;
const ABOUT_IT = new RegExp(`^${REPO_PATH}/(?:issues|pull|commit|images)/`);

/** Words without their Markdown. */
const plain = (text: string): string =>
  text
    .replace(/<[^<>]*>/g, "")
    .replace(/\*\*|__|`|(?<!\w)[*_](?=\S)|(?<=\S)[*_](?!\w)/g, "")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");

/** At most `max` characters, ending at a whole word. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const short = text.slice(0, max);
  const at = short.lastIndexOf(" ");
  return `${(at > 0 ? short.slice(0, at) : short.slice(0, -1)).replace(/[\s.,:;]+$/, "")}…`;
}

/** An address as it's kept: a path where it's on this githost (`origin`), else whole; null for one nobody should be sent to. */
function addressOf(href: string, origin: string): string | null {
  if (!/^(?:https:\/\/|\/(?![/\\]))/.test(href) || !URL.canParse(href, origin))
    return null;
  const url = new URL(href, origin);
  if (url.username !== "" || url.password !== "") return null;
  if (url.origin !== new URL(origin).origin) return url.href;
  // "/.//elsewhere.example" is a path of ours whose words, on their own, are another site's address.
  return url.pathname.startsWith("//")
    ? null
    : url.pathname + url.search + url.hash;
}

/** The first paragraph that isn't a heading or only a picture, on one line. */
function firstWords(markdown: string): string {
  for (const block of markdown.replaceAll("\r\n", "\n").split(/\n[ \t]*\n/)) {
    const lines = block.trim().split("\n");
    while (lines[0] !== undefined && HEADING.test(lines[0])) lines.shift();
    const words = lines
      .join(" ")
      .slice(0, PARAGRAPH_MAX)
      .replace(IMAGE, "")
      .trim();
    if (words !== "") return words.replace(BEFORE, "");
  }
  return "";
}

/** The first picture stored on this githost. */
function imageIn(markdown: string, origin: string): Offer["image"] {
  for (const [, alt = "", href = ""] of markdown.matchAll(IMAGE)) {
    const src = addressOf(href, origin);
    if (src !== null && new RegExp(`^${REPO_PATH}/images/`).test(src))
      return { src, alt: cut(plain(alt).trim(), WORDS_MAX) };
  }
  return null;
}

/** What `markdown`, a comment on this githost at `origin`, offers its reader to try; null for nothing. */
function offerOf(markdown: string, origin: string): Offer | null {
  const paragraph = firstWords(markdown);
  if (!OFFERS.test(paragraph.replace(/^\[/, ""))) return null;
  // The words as they're shown, and where in them each link starts: a stop inside an address ends no sentence.
  let words = "";
  let from = 0;
  const links: { readonly at: number; readonly href: string }[] = [];
  for (const link of paragraph.matchAll(LINK)) {
    words += plain(paragraph.slice(from, link.index));
    const [whole, text, named, bare] = link;
    links.push({ at: words.length, href: named ?? bare ?? "" });
    words += plain(text ?? bare ?? "");
    from = link.index + whole.length;
  }
  words += plain(paragraph.slice(from));
  const stop = SENTENCE_END.exec(words);
  const end = stop === null ? words.length : stop.index + stop[0].length;
  for (const link of links) {
    if (link.at >= end) break;
    const href = addressOf(link.href, origin);
    if (href === null || (href.startsWith("/") && ABOUT_IT.test(href)))
      continue;
    return {
      words: cut(words.slice(0, end).replace(/\s+/g, " ").trim(), WORDS_MAX),
      href,
      image: imageIn(markdown, origin),
    };
  }
  return null;
}

export type { Offer };
export { offerOf };
