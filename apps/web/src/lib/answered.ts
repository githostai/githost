import {
  ms,
  type IssueComment,
  type PullReview,
  type ReviewComment,
} from "./collab.ts";

/** How a pull request came back to somebody who asked for changes. */
export interface Answered {
  /** Its author's first words since, by their anchor on the conversation; undefined where the page holds none. */
  reply: string | undefined;
  /** Its head isn't the commit they reviewed. */
  pushed: boolean;
}

/** What the conversation's page holds, each oldest first. */
interface Held {
  reviews: readonly PullReview[];
  comments: readonly Pick<IssueComment, "id" | "user" | "created_at">[];
  lines: readonly Pick<ReviewComment, "id" | "user" | "created_at">[];
}

/**
 * How the changes `me` asked for on `author`'s pull request were answered, where it waits for them again; undefined
 * where they asked for none, or have reviewed it another way since. It's back with them once its author says
 * something, whether or not anything changed (docs/api/pulls.md, `waiting_on`), so the page says which, and leads to
 * what they said (githost#157).
 */
export function answeredTo(
  me: string | undefined,
  author: string,
  head: string,
  { reviews, comments, lines }: Held,
): Answered | undefined {
  const last = reviews.findLast(
    (r) => r.user.login === me && r.state !== "COMMENTED",
  );
  if (last?.state !== "CHANGES_REQUESTED") return undefined;
  const asked = ms(last.submitted_at);
  const words = [
    ...comments.map((c) => ({
      by: c.user.login,
      at: c.created_at,
      anchor: `issuecomment-${String(c.id)}`,
    })),
    // A review without words of its own is only what its line comments came in.
    ...reviews
      .filter((r) => (r.body ?? "").trim() !== "")
      .map((r) => ({
        by: r.user.login,
        at: r.submitted_at,
        anchor: `pullrequestreview-${String(r.id)}`,
      })),
    ...lines.map((c) => ({
      by: c.user.login,
      at: c.created_at,
      anchor: `discussion_r${String(c.id)}`,
    })),
  ].flatMap((w) =>
    w.by === author && w.at !== null && ms(w.at) >= asked
      ? [{ at: ms(w.at), anchor: w.anchor }]
      : [],
  );
  return {
    reply: words.toSorted((a, b) => a.at - b.at)[0]?.anchor,
    pushed: last.commit_id !== head,
  };
}
