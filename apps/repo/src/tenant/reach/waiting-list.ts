// The access to a repository that isn't a role yet: the invitations nobody has answered, and which agents
// made it. In a person's export of their repository, so what they keep says who was on the way in.
import type * as Reach from "./reach.ts";

/** An invitation to the repository as it stands. */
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

/** The agents that made a repository. */
interface Makers {
  readonly agentIds: readonly number[];
}

/** The most invitations on a page. */
const MAX_PAGE = 100;

export type { Makers, Waiting, WaitingPage };
export { MAX_PAGE };
