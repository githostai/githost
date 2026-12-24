import type { PullReview } from "./collab.ts";

/** How an author answered the changes somebody asked for: in words alone, or with commits pushed since. */
export type Answered = "words" | "commits";

/**
 * How the changes `me` asked for were answered, on a pull request that waits for them again; undefined where they
 * asked for none, or have reviewed it another way since. It's back with them once its author says something, whether
 * or not anything changed (docs/api/pulls.md, `waiting_on`), so the page says which (githost#157).
 */
export function answeredTo(
  me: string | undefined,
  head: string,
  reviews: readonly PullReview[],
): Answered | undefined {
  const last = reviews.findLast(
    (r) => r.user.login === me && r.state !== "COMMENTED",
  );
  return last?.state !== "CHANGES_REQUESTED"
    ? undefined
    : last.commit_id === head
      ? "words"
      : "commits";
}
