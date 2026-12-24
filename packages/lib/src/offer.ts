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
  /** The comment says more than that sentence: what it took to get there, or what doesn't work any more (githost/githost#157). */
  readonly more: boolean;
}

/** The most of a sentence that's shown, and of what a picture shows. */
const WORDS_MAX = 200;
/** The most of a paragraph that's read for its first sentence. */
const PARAGRAPH_MAX = 2_000;

/** The most of a picture's description that's read. */
const ALT_MAX = 1_000;
/** The longest address an offer has, as it's kept: a longer one offers nothing. */
const ADDRESS_MAX = 2_048;
/** What's between a picture's parentheses, trimmed: its address first. */
const ADDRESS = /^<?([^\s()<>]+)/;
/** A Markdown link (its text, its address), or an address on its own. */
const LINK =
  /\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?([^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s[^)]*)?\)|<?(https:\/\/[^\s<>()]*[^\s<>().,:;!?'"*])>?/g;
const HEADING = /^#{1,6}\s/;
/** What may stand before the sentence: a list's mark, bold, and whom it's written to. */
const BEFORE = /^(?:[-*+]\s+|\*\*|__|@[\w/.-]+[,:]?\s+)+/;
const SENTENCE_END = /[.!?]["'”’)\]]*(?=\s|$)/;
const OFFERS = /^you can(?!['’]t)\b/i;
const ABOUT_IT = new RegExp(`^${REPO_PATH}/(?:issues|pull|commit|images)/`);
const STORED_HERE = new RegExp(`^${REPO_PATH}/images/`);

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
  // This githost's own pages open however it's served: one on somebody's own network may have no https.
  const ours = href.startsWith(`${new URL(origin).origin}/`);
  if (!ours && !/^(?:https:\/\/|\/(?![/\\]))/.test(href)) return null;
  if (!URL.canParse(href, origin)) return null;
  const url = new URL(href, origin);
  if (url.username !== "" || url.password !== "") return null;
  // Measured as it's kept: a character outside ASCII is written as several.
  if (url.href.length > ADDRESS_MAX) return null;
  if (url.origin !== new URL(origin).origin) return url.href;
  // "/.//elsewhere.example" is a path of ours whose words, on their own, are another site's address.
  return url.pathname.startsWith("//")
    ? null
    : url.pathname + url.search + url.hash;
}

/** A Markdown picture: where it is in its text, what it shows and its address. */
interface Picture {
  readonly from: number;
  readonly to: number;
  readonly alt: string;
  readonly href: string;
}

/**
 * The pictures in `text`, in order. A step at a time and never back over what it has read, so its time
 * grows with the text's length and nothing else: this runs in a repository's own write, on words anybody
 * may have sent.
 */
function* picturesIn(text: string): Generator<Picture> {
  // The next ")" from where it last looked: asked for again only once it's behind.
  let end = -1;
  let from = text.indexOf("![");
  while (from !== -1) {
    const close = text.indexOf("]", from + 2);
    if (close === -1) return;
    let next = close + 1;
    if (text[next] === "(") {
      if (end < next) end = text.indexOf(")", next);
      if (end === -1) return;
      const inside =
        end - next > ADDRESS_MAX ? "" : text.slice(next + 1, end).trim();
      const href = ADDRESS.exec(inside)?.[1];
      if (href !== undefined) {
        next = end + 1;
        yield {
          from,
          to: next,
          alt: text.slice(from + 2, Math.min(close, from + 2 + ALT_MAX)),
          href,
        };
      }
    }
    from = text.indexOf("![", next);
  }
}

/** `text` with its pictures left out. */
function withoutPictures(text: string): string {
  let kept = "";
  let at = 0;
  for (const p of picturesIn(text)) {
    kept += text.slice(at, p.from);
    at = p.to;
  }
  return kept + text.slice(at);
}

/** Its paragraphs with words, each on one line, without a heading or a picture. */
function* paragraphsIn(markdown: string): Generator<string> {
  for (const block of markdown.replaceAll("\r\n", "\n").split(/\n[ \t]*\n/)) {
    const lines = block.trim().split("\n");
    const first = lines.findIndex((l) => !HEADING.test(l));
    if (first === -1) continue;
    const words = withoutPictures(
      lines.slice(first).join(" ").slice(0, PARAGRAPH_MAX),
    ).trim();
    if (words !== "") yield words;
  }
}

/** The first picture stored on this githost. */
function imageIn(markdown: string, origin: string): Offer["image"] {
  for (const { alt, href } of picturesIn(markdown)) {
    const src = addressOf(href, origin);
    if (src !== null && STORED_HERE.test(src))
      return { src, alt: cut(plain(alt).trim(), WORDS_MAX) };
  }
  return null;
}

/** What `markdown`, a comment on this githost at `origin`, offers its reader to try; null for nothing. */
function offerOf(markdown: string, origin: string): Offer | null {
  const [first = "", second] = paragraphsIn(markdown);
  const paragraph = first.replace(BEFORE, "");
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
    const sentence = words.slice(0, end).replace(/\s+/g, " ").trim();
    return {
      words: cut(sentence, WORDS_MAX),
      href,
      image: imageIn(markdown, origin),
      more:
        second !== undefined ||
        /\w/.test(words.slice(end)) ||
        sentence.length > WORDS_MAX,
    };
  }
  return null;
}

export type { Offer };
export { ADDRESS_MAX, offerOf };
