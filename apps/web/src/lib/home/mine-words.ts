// What Home says of their own work to somebody with no agents (githost#388), with no reads (./mine.ts reads): whose
// move each of their open pull requests is, and whether anything waits for them.
import { approvedBut } from "../approved-words.ts";
import { ableTo } from "../cant-act.ts";
import { plural, pullPath } from "../format.ts";
import type { ReviewRow } from "../reviews/read.ts";

/** One of their open pull requests, as Home says it. */
export interface MyPull {
  readonly href: string;
  readonly title: string;
  readonly repo: string;
  readonly number: number;
  /** Whose move it is, in a few words. */
  readonly words: string;
  /** It's theirs to move. */
  readonly yours: boolean;
  readonly at: number;
}

/** "ada", "ada and bo", "ada and 2 others". */
const someOf = (logins: readonly string[]): string => {
  const [first, second, ...rest] = logins;
  if (first === undefined) return "";
  if (second === undefined) return first;
  return rest.length === 0
    ? `${first} and ${second}`
    : `${first} and ${plural(rest.length + 1, "other")}`;
};

/** Whose move the viewer's own open pull request is, said to them. */
export function moveOf(
  { entry, waitingOn }: Pick<ReviewRow, "entry" | "waitingOn">,
  me: string,
): { readonly words: string; readonly yours: boolean } {
  const p = entry.pull;
  if (p === null) return { words: "Open", yours: false };
  if (entry.queue !== null)
    return { words: "In the merge queue", yours: false };
  if (p.draft)
    return { words: "Your draft: not ready for review yet", yours: true };
  if (p.mergeable === "conflicting")
    return {
      words: `Conflicts with ${p.baseRef.replace(/^refs\/heads\//, "")}: yours to update`,
      yours: true,
    };
  const [failing] = p.failingRequired;
  if (waitingOn?.kind === "author")
    return {
      words:
        failing !== undefined
          ? `The required check ${failing} is failing`
          : p.reviewState === "changes_requested"
            ? "Changes requested: yours to answer"
            : "Waiting for you",
      yours: true,
    };
  if (waitingOn?.kind === "reviewers") {
    const able = ableTo(
      waitingOn.logins,
      waitingOn.cant ?? [],
      (l) => l,
      "review it",
    );
    const teams = waitingOn.teams ?? [];
    return {
      words:
        teams.length > 0
          ? `Waiting for ${someOf([...able.logins, ...teams])} to review`
          : (able.nobody ??
            (able.logins.length === 0
              ? "Waiting for a review"
              : `Waiting for ${someOf(able.logins)} to review`)),
      yours: false,
    };
  }
  if (waitingOn?.kind === "merger") {
    // One that didn't succeed is its author's to look at; one that hasn't finished is nobody's yet.
    const but = approvedBut(p.checks);
    if (but !== null) return { words: but, yours: p.checks === "failing" };
    if (waitingOn.logins.includes(me))
      return { words: "Ready for you to merge", yours: true };
    return {
      words:
        waitingOn.logins.length === 0
          ? "Ready to merge"
          : `Ready for ${someOf(waitingOn.logins)} to merge`,
      yours: false,
    };
  }
  return { words: "Open", yours: false };
}

/** Their pull requests as Home lists them: theirs to move first, then the newest change first. */
export function pullsOf(rows: readonly ReviewRow[], me: string): MyPull[] {
  return rows
    .map((r): MyPull => ({
      href: pullPath(r.repo, r.entry.number),
      title: r.entry.title,
      repo: r.repo,
      number: r.entry.number,
      ...moveOf(r, me),
      at: r.entry.updatedAt,
    }))
    .sort((a, b) =>
      a.yours === b.yours ? b.at - a.at : Number(b.yours) - Number(a.yours),
    );
}

/**
 * Home's opening line for them: whether anything waits for them, from what's ready and their own pull requests.
 * Null where that isn't known, since not everything was read.
 */
export function mineAnswer(i: {
  readonly ready: number;
  readonly readyUnread: boolean;
  readonly pulls: readonly Pick<MyPull, "yours">[];
  readonly morePulls: boolean;
  /** On how many issues and pull requests something is unread for them: only they can tell whether it asks for something. */
  readonly unread: number;
  /** What nobody has moved for an hour, in words (./still.ts stillWords); "" for nothing. */
  readonly still: string;
}): string | null {
  if (i.ready > 0 || i.pulls.some((p) => p.yours))
    return "Something's waiting for you.";
  if (i.readyUnread || i.morePulls) return null;
  // "Nothing's waiting" is what somebody puts their phone away on (githost#1197).
  return i.unread === 0
    ? i.still === ""
      ? "Nothing's waiting for you."
      : i.still
    : i.unread === 1
      ? "There's something you haven't read."
      : `There are ${String(i.unread)} things you haven't read.`;
}
