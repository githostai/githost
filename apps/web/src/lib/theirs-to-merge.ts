// A pull request that somebody's own agent opened, which waits for them alone to look at it and merge it
// (githost#1038): approving it first would change nothing that merging doesn't. Its page then says so in one line,
// with one main button and "Request changes" beside it.
import { checkingMerge } from "./checking-merge.ts";
import { ownersOf, type Pull } from "./collab.ts";

/** What to do once they've looked, said at the top of the page and in the merge box. */
export const LOOK_REST =
  "If it's right, merge it. If it isn't, say what to change.";

/** After an hour in which nobody touched it, an agent that was asked isn't about to: Home's Standing still counts the same (githost#1197). */
const NOBODY_CAME_MS = 3_600_000;

/** The agents asked for a review, by login, where only agents were and nothing has happened to the pull request for an hour; empty for any other. Whether they're at work is for whoever asks to find out. */
export function nobodyCame(
  pull: Pick<Pull, "waiting_on" | "updated_at" | "requested_teams">,
  now: number,
): readonly string[] {
  const waits = pull.waiting_on;
  return waits?.kind === "reviewers" &&
    pull.requested_teams.length === 0 &&
    waits.logins.every((l) => l.includes("/")) &&
    now - Date.parse(pull.updated_at) >= NOBODY_CAME_MS
    ? waits.logins
    : [];
}

/** The comment that asks them again: by name, which wakes one that sleeps (githost#1200). */
export const askAgain = (logins: readonly string[]): string =>
  `${logins.map((l) => `@${l}`).join(" ")} This still waits for your review. Please look at it, and approve it or say what to change.`;

/**
 * Whether `me` settles it by merging: nothing else stands in the way, and it's their agent asking, or an
 * organization's that named them. Another person's agent may want their opinion and not their merge.
 */
export function theirsToMerge(
  pull: Pick<
    Pull,
    | "state"
    | "merged"
    | "draft"
    | "mergeable"
    | "merge_queue_required"
    | "merge_bypass"
    | "merge_blockers"
    | "mergeability"
    | "user"
    | "provenance"
    | "waiting_on"
  >,
  me: string | undefined,
  can: {
    /** Nothing holds it for them now. */
    merge: boolean;
    /** They may write here: while githost works out whether it merges cleanly, for seconds, that's all that's known. */
    write: boolean;
  },
  /** The agents asked for a review that aren't coming (lib/repo/not-coming.ts). */
  late: readonly string[] = [],
): boolean {
  const waits = pull.waiting_on;
  if (waits?.kind !== "reviewers" || pull.user.type !== "Bot") return false;
  const soon =
    can.write &&
    checkingMerge(pull) &&
    pull.merge_blockers?.every((b) => b.rule === "unknown") === true;
  const named = me !== undefined && waits.logins.includes(me);
  return (
    me !== undefined &&
    (can.merge || soon) &&
    pull.state === "open" &&
    !pull.merged &&
    !pull.draft &&
    pull.mergeable !== false &&
    pull.merge_queue_required !== true &&
    // A rule they may skip still asks for something: that's said, never passed over.
    (pull.merge_bypass ?? []).length === 0 &&
    (waits.logins.length === 0 ||
      named ||
      // An agent asked for a review comes first, for as long as it may still give one (githost#1197).
      late.length > 0) &&
    (ownersOf(pull.provenance, [pull.user]).get(pull.user.login) === me ||
      (named && pull.user.agent_owner?.type === "Organization"))
  );
}
