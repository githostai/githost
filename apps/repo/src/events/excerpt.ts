// A body's excerpt, as a Repo event's payload carries it to the Tenant's feed (Activity shows a
// comment's or review's opening words): never the whole body, which would make the payload pass
// MAX_FEED_PAYLOAD and arrive as {truncated: true} whole.

import {
  ASK_SHOWN,
  questionIn,
  sentenceAt,
  withOtherQuestions,
} from "@githost/lib/question";

/** Characters an excerpt keeps at most. */
const EXCERPT_CHARS = 280;

type Excerpt = {
  readonly text: string;
  /** The body went on past `text`. */
  readonly truncated: boolean;
};

/** The first EXCERPT_CHARS characters of `body` (by code point, so none is split), trimmed. */
function excerptOf(body: string): Excerpt {
  const points = Array.from(body.trim());
  return points.length > EXCERPT_CHARS
    ? { text: points.slice(0, EXCERPT_CHARS).join(""), truncated: true }
    : { text: points.join(""), truncated: false };
}

/** Characters of a comment that reach an agent it's addressed to: room for nearly all of them whole (githost#1160). */
const WHOLE_CHARS = 4_000;

/** `body` as an agent it's addressed to gets it: whole to WHOLE_CHARS. */
function wholeOf(body: string): Excerpt {
  const points = Array.from(body.trim());
  return points.length > WHOLE_CHARS
    ? { text: points.slice(0, WHOLE_CHARS).join(""), truncated: true }
    : { text: points.join(""), truncated: false };
}

/** Passages a notification keeps at most: a comment naming more people than this is rare. */
const PASSAGES = 3;

/**
 * The paragraphs of `body` that @mention someone, each cut as an excerpt is, at most PASSAGES: a
 * notification quotes the one naming its reader (githost#96). Paragraphs are split at blank lines;
 * a mention inside a code block counts too, as GitHub doesn't notify for it but a reader sees it.
 * Where the paragraph naming somebody asks nothing and another does, they're quoted that one, after their name and "…"
 * (githost#976), and with it any other question, where they fit (githost#1089): whether or not its author marked the
 * comment as asking, which `gh` has no way to (githost#1160). `asks`: it was, so where none reads as a question it's the
 * last one, as who reports and then asks does it at the end. A paragraph too long to quote whole is quoted for each it names
 * from the sentence that does: one that thanked a helper first was cut just before it asked a person to merge (githost#1197).
 */
function passagesOf(body: string, asks: boolean): string[] {
  const paragraphs = paragraphsOf(body.trim());
  const question =
    questionIn(paragraphs) ?? (asks ? paragraphs.at(-1) : undefined);
  return namingIn(body.trim())
    .flatMap((p) => {
      if (question === undefined) return cutsOf(p);
      if (p.trim() === question.trim() || questionIn([p]) !== undefined)
        return cutOf(withOtherQuestions(paragraphs, p, ASK_SHOWN));
      const names = `${namesIn(p).join(" ")} … `;
      return cutOf(
        names +
          withOtherQuestions(
            paragraphs,
            question,
            ASK_SHOWN - names.length,
          ).trim(),
      );
    })
    .slice(0, PASSAGES);
}

const paragraphsOf = (body: string): string[] => body.split(/\n\s*\n/);

/** How many paragraphs `body` has. */
const countParagraphs = (body: string): number =>
  body.trim() === "" ? 0 : paragraphsOf(body.trim()).length;

const namingIn = (body: string): string[] =>
  paragraphsOf(body)
    .filter((p) => namesIn(p).length > 0)
    .slice(0, PASSAGES);

/**
 * A long paragraph, from the sentence that names each it names: the last first, since whoever looks for their name takes the
 * first with it, and the paragraph's own first such sentence always.
 */
function cutsOf(paragraph: string): string[] {
  if (!excerptOf(paragraph).truncated) return [paragraph];
  const [first = 0, ...later] = new Set(
    mentionsIn(paragraph).map((m) => sentenceAt(paragraph, m.at)),
  );
  return [...later.toReversed().slice(0, PASSAGES - 1), first].map((at) =>
    cutOf(paragraph.slice(at)),
  );
}

const mentionsIn = (
  paragraph: string,
): readonly { readonly name: string; readonly at: number }[] =>
  [...paragraph.matchAll(/(?<=^|[^\w`])@[A-Za-z0-9][\w/-]*/g)].map((m) => ({
    name: m[0],
    at: m.index,
  }));

/** Everyone a paragraph @mentions, as written: `@mara`, `@mara/scout`. */
const namesIn = (paragraph: string): string[] =>
  mentionsIn(paragraph).map((m) => m.name);

const cutOf = (paragraph: string): string => {
  const cut = excerptOf(paragraph);
  return cut.truncated ? cut.text + "…" : cut.text;
};

/** An excerpt off the wire, cut to what one keeps; null when it isn't one. */
function excerptIn(v: unknown): Excerpt | null {
  if (typeof v !== "object" || v === null) return null;
  const text: unknown = Reflect.get(v, "text");
  const truncated: unknown = Reflect.get(v, "truncated");
  if (typeof text !== "string" || typeof truncated !== "boolean") return null;
  const cut = excerptOf(text);
  return { text: cut.text, truncated: truncated || cut.truncated };
}

/**
 * The events a feed row keeps an excerpt on: one for each comment or review, so its words are one
 * row to change. The text is the partial indexes' own (feed and views migrations), as SQLite asks.
 */
const POSTED_SQL =
  "kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted')";

export type { Excerpt };
export {
  EXCERPT_CHARS,
  PASSAGES,
  POSTED_SQL,
  WHOLE_CHARS,
  countParagraphs,
  excerptIn,
  excerptOf,
  passagesOf,
  wholeOf,
};
