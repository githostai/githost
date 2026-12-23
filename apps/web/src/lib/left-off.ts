/**
 * What's new in a conversation since its reader left off, in words, and where the line goes that says so
 * (components/collab/LeftOff.astro).
 */

/** What repo counted for the reader (Issues.Fresh, and a pull request's comments on lines). */
export interface News {
  readonly comments: number;
  readonly reviews: number;
  /** Comments on lines that are in no review: they're in their threads, wherever those are. */
  readonly lines: number;
}

/** The most repo counts of each (Issues.FRESH_MOST). */
const MOST = 500;

const many = (n: number, one: string): string =>
  `${String(n)}${n >= MOST ? "+" : ""} ${one}${n === 1 ? "" : "s"}`;

/** "12 new comments and 2 reviews"; undefined when neither. What's on lines is said apart. */
export function newsWords({
  comments,
  reviews,
}: Pick<News, "comments" | "reviews">): string | undefined {
  if (comments === 0)
    return reviews === 0 ? undefined : many(reviews, "new review");
  const said = many(comments, "new comment");
  return reviews === 0 ? said : `${said} and ${many(reviews, "review")}`;
}

/** "3 new comments on lines", "1 new comment on a line"; undefined for none. */
export const linesWords = ({
  lines,
}: Pick<News, "lines">): string | undefined =>
  lines === 0
    ? undefined
    : `${many(lines, "new comment")} on ${lines === 1 ? "a line" : "lines"}`;

/** One row as the page lists it: something drawn, or a count of what isn't. */
type Row = { readonly it: { readonly at: number } } | { readonly more: object };

/**
 * The index of the first row at or after `firstAt`, above which the line goes; undefined where that part of the
 * conversation isn't drawn (an earlier slice was asked for), when the row after it would be the wrong one.
 */
export function lineBefore(
  rows: readonly Row[],
  firstAt: number,
): number | undefined {
  const i = rows.findIndex((r) => "it" in r && r.it.at >= firstAt);
  if (i === -1) return undefined;
  const above = rows[i - 1];
  // What's folded away just above it may hold the first new one: then the line would be too low. Only where
  // the slice was read from the first new entry is it certain, and there that entry is at `firstAt` itself.
  const row = rows[i];
  if (
    above !== undefined &&
    "more" in above &&
    row !== undefined &&
    "it" in row &&
    row.it.at !== firstAt
  )
    return undefined;
  return i;
}
