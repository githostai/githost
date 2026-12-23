// The comments pinned to the top of a conversation, as components/collab/Pinned.astro lists them: what was decided, for
// whoever comes back to it.
import { type IssueComment, ms } from "./collab.ts";
import { gist } from "./feedrows.ts";

/** The most of a pinned comment said before it's opened. */
const FIRST = 180;

/** The most said of a later one, on the row of the one it links to. */
const LATER = 140;

/** What a row is worked out from; the page gives whole comments. */
type Told = Pick<IssueComment, "id" | "body" | "created_at">;

export interface PinnedRow<C extends Told = IssueComment> {
  readonly c: C;
  readonly at: number | null;
  /** Its opening words, or undefined where the whole comment is short enough to show as it is. */
  readonly first: string | undefined;
  /** Where it is in the conversation: on this page, or on the page that draws it. */
  readonly href: string;
  /** The last pinned after it that links to it, and its words there: what this one says may have changed. */
  readonly later: { readonly c: C; readonly says: string } | undefined;
  /**
   * On the last of them, how many comments came after it. Somebody who has read what was decided reads on to see that
   * it still holds: this says how much that is, and 0 that there's nothing.
   */
  readonly since: number;
}

/** Whether `body` is a line or two: it shows whole, with nothing to press. */
const short = (body: string): boolean =>
  body.length <= FIRST &&
  !/\n\s*\n|^\s*(?:```|\||[-*+]\s|\d+[.)]\s)/m.test(body);

/**
 * A longer one's opening words, with its lists run on after them: "Here's what we'll do." says nothing until its list
 * does, and gist stops at a list that isn't led into by a colon.
 */
const opening = (body: string): string =>
  gist(
    body.replace(
      /(\S)([*_`]*)\s*\n\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/g,
      (_, end: string, marks: string) =>
        end + marks + (/[.!?:;,]/.test(end) ? " " : "; "),
    ),
    FIRST,
  );

/** Whether `body` links to the conversation's comment `id`. */
const linksTo = (body: string, id: number): boolean =>
  new RegExp(`#issuecomment-${String(id)}(?!\\d)`).test(body);

/**
 * What `body` says where it links to the comment `id`: the paragraph with the link, from its start. Where the link
 * comes too late in it to be reached, it starts a sentence before the link's own, since "This changes what I said" is
 * often the sentence after the one that says what changed.
 */
export function saysOf(body: string, id: number): string {
  const part = body.split(/\n\s*\n/).find((p) => linksTo(p, id)) ?? body;
  // An item of a list is a piece without its mark: gist stops at a list, and the link may be in one.
  const pieces = part
    .split(/(?<=[.!?])\s+|\n(?=\s*(?:[-*+]|\d+[.)])\s)/)
    .map((p) => p.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
  const at = pieces.findIndex((p) => linksTo(p, id));
  const reached = gist(pieces.slice(0, at + 1).join(" "), Infinity);
  const from = reached.length <= LATER ? 0 : Math.max(0, at - 1);
  return gist(pieces.slice(from).join(" "), LATER);
}

/**
 * The rows, oldest first, as the repository answers them. `held` is the comments this page draws in the
 * conversation; `placed` is the page that opens at a timeline cursor.
 */
export function pinnedRows<P, C extends Told>(
  pinned: readonly {
    readonly comment: P;
    readonly before: string;
    readonly after: number;
  }[],
  comment: (c: P) => C,
  held: ReadonlySet<number>,
  placed: (cursor: string) => string,
): PinnedRow<C>[] {
  const all = pinned.map((p) => ({
    c: comment(p.comment),
    before: p.before,
    after: p.after,
  }));
  return all.map(({ c, before, after }, i) => {
    const later = all.slice(i + 1).findLast((l) => linksTo(l.c.body, c.id))?.c;
    return {
      c,
      at: c.created_at === null ? null : ms(c.created_at),
      first: short(c.body) ? undefined : opening(c.body),
      href:
        (held.has(c.id) ? "" : placed(before)) +
        `#issuecomment-${String(c.id)}`,
      later:
        later === undefined
          ? undefined
          : { c: later, says: saysOf(later.body, c.id) },
      since: i === all.length - 1 ? after : 0,
    };
  });
}

/**
 * `html` without its elements' ids. The same comment may be on the page twice, and only its own place keeps the
 * anchors its text makes. It steps over whole attributes, so one whose value holds " id=" stays as it is.
 */
export const withoutIds = (html: string | undefined): string | undefined =>
  html?.replace(
    /(<[a-z][^\s>]*(?:\s+[\w:-]+(?:="[^"]*")?)*?)\s+id="[^"]*"/g,
    "$1",
  );
