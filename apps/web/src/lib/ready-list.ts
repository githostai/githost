// Ready for you's rule, for Notifications as it lists what's ready from its threads and the review index
// (isReady also the site administrator's every agent). Home narrows it by one filter, "asked by name"
// (githost#386): what someone meant for the reader, from the Inbox's own ready asks (lib/home/ready.ts).
// So an agent's pull request nobody asked them about, and one they approved that waits to be merged,
// are on Notifications alone, and only from the review index: the Inbox's asks don't carry either.

import type { Listed } from "./reviews/read";

/**
 * What a line ready for you is. Notifications knows them all, from the Inbox's reasons (threadKind);
 * readyFor makes review and merge from the review index.
 * - incident: one cause stopped many agents.
 * - failure: an agent you answer for stopped, ran out of budget, can't sign in, or handed you its work
 *   as it was retired (the account's own notices).
 * - build: a build of yours failed.
 * - review, merge, mention, assign: a pull request or issue, as it asks you.
 * - ask: anything else asked of you by name (a key, an invitation, a goal handed to you, next on a board).
 */
export type ReadyKind =
  | "incident"
  | "failure"
  | "build"
  | "review"
  | "merge"
  | "mention"
  | "assign"
  | "ask";

/** Something gone wrong, which Home says in a part of its own, and Notifications puts first. */
export const wrong = (kind: ReadyKind): boolean =>
  kind === "incident" || kind === "failure" || kind === "build";

/**
 * Where a line comes, by one rule for every page: what's gone wrong (an incident first), then what
 * asks you by name, then what your agents wait on you for. Within each, the longest waiting first.
 */
export function readyTier(kind: ReadyKind, askedByName: boolean): number {
  if (kind === "incident") return 0;
  if (wrong(kind)) return 1;
  return askedByName ||
    kind === "mention" ||
    kind === "assign" ||
    kind === "ask"
    ? 2
    : 3;
}

/** Order two lines: tier (readyTier), then the longest waiting first. */
export const readyOrder = (
  a: { readonly tier: number; readonly since: number },
  b: { readonly tier: number; readonly since: number },
): number => (a.tier === b.tier ? a.since - b.since : a.tier - b.tier);

/**
 * An Inbox thread's kind, from its reason and subject: what Notifications lists as ready for you.
 * The account's own notices (an AccountNotice, or reason `account`, with no repository) are failures,
 * an Incident above them.
 */
export function threadKind(t: {
  readonly reason: string;
  readonly subject: { readonly type: string };
  readonly repository: unknown;
}): ReadyKind {
  if (t.subject.type === "Incident") return "incident";
  // The account's own notices, whatever their reason (a budget spent comes as reason "budget").
  if (
    t.repository === null &&
    (t.subject.type === "AccountNotice" || t.reason === "account")
  )
    return "failure";
  switch (t.reason) {
    case "ci_activity":
      return "build";
    case "review_requested":
      return "review";
    case "mention":
    case "team_mention":
      return "mention";
    case "assign":
      return "assign";
    default:
      return "ask";
  }
}

/**
 * Whether a thread still asks anything where its repository is archived. An archived repository is
 * read-only to everyone, so a review, a mention, an assignment, a run or a failed build there waits on
 * no one; the review index leaves its pull requests and issues out for the same reason. An invitation
 * or a key can still be answered: those are settings, which archiving leaves open.
 */
export const asksWhenArchived = (subject: { readonly type: string }): boolean =>
  subject.type === "RepositoryInvitation" || subject.type === "KeyAsk";

/**
 * Whether an agent is yours to answer for: its owner is you or one of your organizations. One
 * predicate for every page, so "yours" means the same everywhere.
 */
export const isYours = (
  owner: string | undefined,
  owners: ReadonlySet<string>,
): boolean => owner !== undefined && owners.has(owner.toLowerCase());

/** Ready for this viewer's review: theirs to review, nothing in the way, and no verdict on it yet. */
export function isReady(e: Listed, viewer: number | null): boolean {
  const { pull } = e;
  return (
    pull !== null &&
    viewer !== null &&
    e.authorId !== viewer &&
    (e.role === "write" || e.role === "maintain" || e.role === "admin") &&
    !pull.draft &&
    pull.mergeable !== "conflicting" &&
    pull.failingRequired.length === 0 &&
    pull.waitingOn.kind !== "author" &&
    // Their own approval doesn't take it off: one that waits on a merger is theirs to merge after it.
    (pull.waitingOn.kind === "merger" ||
      pull.myVerdict === null ||
      !pull.myVerdict.current)
  );
}

/**
 * Ready for the viewer, and as which act, by one rule for every page (Home, /agents): it passes
 * isReady (nothing in the way: no draft, no conflict, no failing required check, its author isn't
 * the one to move, no verdict of theirs on it as it is), and it's theirs to take up: its waiting-on
 * names them, or its author is an agent they answer for (agents often request nobody, and the
 * person they answer to is who they wait on). Not every pull request they could review: someone who
 * reads every repository would get every scratch trial. Merge where it waits on a merger; else review.
 */
export function readyFor(
  e: Listed,
  viewer: number | null,
  answersFor: ReadonlySet<number>,
): "review" | "merge" | null {
  if (viewer === null || e.pull === null || !isReady(e, viewer)) return null;
  const w = e.pull.waitingOn;
  if (!w.accounts.includes(viewer) && !answersFor.has(e.authorId)) return null;
  return w.kind === "merger" ? "merge" : "review";
}
