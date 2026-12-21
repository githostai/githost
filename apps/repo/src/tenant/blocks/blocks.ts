// Blocking a person from an account or organization (githost/githost#363), as GitHub's /user/blocks and
// /orgs/{org}/blocks. The Tenant of whoever blocks keeps the list (migrations/blocks/), and ReachOps.role reads it,
// so every write to their repositories hears of it in the call it already makes.

/** One block, as the list and its routes answer it. */
type Val = {
  readonly accountId: number;
  readonly blockedAt: number;
  /** Who blocked them: the person, or an owner of the organization. */
  readonly byId: number;
};

/** The most blocks one account or organization keeps, so the list and its page are read in one piece. */
const MAX_BLOCKS = 1000;

export type { Val };
export { MAX_BLOCKS };
