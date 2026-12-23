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

/**
 * What GET /deletion answers: the mark, or null for an organization that stands, and whether the asker
 * may restore it (an owner signed in themselves; false while it stands).
 */
interface DeletionView {
  readonly deletion: DeletionMark | null;
  readonly mayRestore: boolean;
}

/**
 * A walk over the organization's agents: stopping and revoking them for a delete, giving them back for a
 * restore, or, before a delete, only stopping those with a session open, so their work is pushed.
 */
type DeletionWalkKind = "stop" | "restore" | "pause";

interface DeletionWalk {
  readonly kind: DeletionWalkKind;
  /** The last agent id it's done. */
  readonly after: number;
  /** When its act began, which names it. */
  readonly at: number;
}

/** What `PUT /org-deleted` answers at an agent: whether this revoked it (false: it was already). */
interface DeletionAgentAnswer {
  readonly revoked: boolean;
}

/** PUT /org-removed at an agent: the deletion that's over, and its own machine at githost, if it ever had one. */
interface DeletionAgentRemoved {
  readonly at: number;
  readonly machine: string | null;
}

/** Whether the agent is gone, or has something still to do before it is. */
interface DeletionAgentRemovedAnswer {
  readonly answer: "going" | "gone";
}

/** What a deleted organization held that's removed for good on its own, once nobody can restore it (deletion-end.ts). */
type RemovalPart =
  | "repositories"
  | "projects"
  | "agents"
  | "computers"
  | "keys"
  | "tenant"
  | "name";

/** How far a part is. */
interface RemovalProgress {
  /** The last one of its list told, this time through. */
  readonly after: number;
  /** How many times through its list so far. */
  readonly rounds: number;
  readonly startedAt: number;
  /** When nothing of it was left; null: it goes on. */
  readonly doneAt: number | null;
}

export type {
  RemovalPart,
  RemovalProgress,
  DeletionAgentAnswer as AgentAnswer,
  DeletionAgentRemoved as AgentRemoved,
  DeletionAgentRemovedAnswer as AgentRemovedAnswer,
  DeletionMark as Mark,
  DeletionView as View,
  DeletionWalk as Walk,
  DeletionWalkKind as WalkKind,
};
