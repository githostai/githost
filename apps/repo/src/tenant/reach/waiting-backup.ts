// What a backup keeps of access that isn't a role yet, and the restore puts back: the invitations
// nobody has answered, and which agents made a repository (githost/githost#197).
import type * as Reach from "./reach.ts";

/** An invitation as it stands: to the organization, or to the repository it was read for. */
interface Waiting {
  readonly inviteeId: number;
  readonly role: Reach.Role | Reach.MemberRole;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A page of them, oldest first; `next` the last one's number, or null at the end. */
interface WaitingPage {
  readonly invitations: readonly Waiting[];
  readonly next: number | null;
}

/** What a restore puts back at once: at most MAX_PAGE of one target's, `repoId` null for the organization's. */
interface WaitingPut {
  readonly repoId: number | null;
  readonly invitations: readonly Waiting[];
}

/** How many of them came back; the rest had lapsed, or weren't needed any more. */
interface WaitingRestored {
  readonly restored: number;
}

/** The agents that made a repository, all of them: a maker and at most those above it. */
interface Makers {
  readonly agentIds: readonly number[];
}

/** The most invitations on a page, and in one restore's request. */
const MAX_PAGE = 100;

export type { Makers, Waiting, WaitingPage, WaitingPut, WaitingRestored };
export { MAX_PAGE };
