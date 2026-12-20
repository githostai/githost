// The deletion aspect's types (githost/githost#362): an organization an owner deleted, restorable for
// RESTORE_WINDOW_MS. The mark is this Account's, and the directory and the organization's Tenant
// keep copies of it: the directory so its login and repositories resolve to nothing, the Tenant so
// what reaches it by id (its members, teams, CI) finds it gone too.

/** The mark while it stands. */
interface DeletionMark {
  readonly at: number;
  /** The owner who deleted it, and their login then. */
  readonly byId: number;
  readonly byLogin: string;
  /** When the purge takes it, past which nothing restores it. */
  readonly until: number;
}

/** What GET /deletion answers: the mark, or null for an organization that stands. */
interface DeletionView {
  readonly deletion: DeletionMark | null;
}

export type { DeletionMark as Mark, DeletionView as View };
