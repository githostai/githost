// A review is kept on the commit its page showed. Where somebody has pushed since, it isn't about what's there now,
// and whoever gave it has to be told so: the answer to the press, and the review form after it.

/** What was pushed after the commit a review is on, in words: "2 pushes since"; undefined where it's on the newest. */
export function pushedSince(
  review: { readonly commit: string | null; readonly revision: number | null },
  pull: { readonly head: string; readonly revision: number },
): string | undefined {
  if (review.commit === null || review.commit === pull.head) return undefined;
  const n = review.revision === null ? 0 : pull.revision - review.revision;
  return n === 1
    ? "1 push since"
    : n > 1
      ? `${String(n)} pushes since`
      : "it's been pushed to since";
}

/** The answer to a review's press, `done`, with which commit it's on where that isn't the newest. */
export function reviewSaid(
  done: string,
  verdict: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  earlier: { readonly at: string; readonly since: string } | undefined,
): string {
  if (earlier === undefined) return done;
  return verdict === "APPROVE"
    ? `Approved, but at an earlier commit, ${earlier.at}: ${earlier.since}. What's been pushed isn't part of it.`
    : `${done} It's on an earlier commit, ${earlier.at}: ${earlier.since}.`;
}
