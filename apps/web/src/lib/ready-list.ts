// Ready for you's rule, for Notifications as it lists what's ready from its threads and the review index
// (isReady also the site administrator's every agent). Home narrows it by one filter, "asked by name"
// (githost#386): what someone meant for the reader, from the Inbox's own ready asks (lib/home/ready.ts).
// So an agent's pull request nobody asked them about, and one they approved that waits to be merged,
// are on Notifications alone, and only from the review index: the Inbox's asks don't carry either.

import type { Listed } from "./reviews/read";

/** A line of Ready for you, as its order needs it. */
interface Line {
  /** One cause on githost itself stopped many agents: above everything else. */
  readonly incident: boolean;
  /** When it was asked, in ms. */
  readonly since: number;
}

/**
 * Order two lines: an incident first, then the newest, whatever it is (githost#793). A new line is somebody held
 * up now, whom its reader can still help quickly; at the top of a long list, the oldest would be what they've
 * passed over before. Each line says how long it's waited.
 */
export const readyOrder = (a: Line, b: Line): number =>
  a.incident === b.incident ? b.since - a.since : a.incident ? -1 : 1;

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
