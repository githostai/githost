// A status as a backup carries it (githost/githost#190): the row whole, with each account and
// repository it names by name, so another instance can tell who and what they are.

/** A repository a status names: its id where the backup was taken, and its name there, null once it's gone. */
interface NamedRepo {
  readonly repoId: number;
  readonly name: string | null;
}

/** One status. An account is its login (an agent's `owner/name`), null where the directory had none. */
interface SavedStatus {
  readonly id: number;
  readonly at: number;
  readonly by: string | null;
  readonly creator: string | null;
  readonly session: string | null;
  readonly text: string;
  readonly issue: {
    readonly repository: NamedRepo;
    /** The repository's name as the status has it. */
    readonly repo: string;
    readonly number: number | null;
    readonly path: string | null;
  } | null;
  /** The other repositories given a copy. */
  readonly copies: readonly NamedRepo[];
  readonly removed: { readonly by: string | null; readonly at: number } | null;
  readonly emoji: string | null;
  readonly expiresAt: number | null;
  readonly limited: boolean;
  readonly clearedAt: number | null;
  readonly scope:
    | { readonly kind: "public" }
    | { readonly kind: "org"; readonly org: string | null }
    | null;
}

/** A page of an owner's statuses, oldest first: `next` is the last one's id, null on the last page. */
interface SavedPage {
  readonly statuses: readonly SavedStatus[];
  readonly next: number | null;
}

/** The most a restore takes at once: each names at most five repositories, and the directory looks up 100. */
const RESTORE_PAGE = 20;

/** A page of a backup's statuses put back: how many, and what they named that isn't here (#475). */
interface Restored {
  readonly restored: number;
  readonly unfound: {
    /** Statuses whose speaker is no account here, or not this owner or one of its agents: the ghost's now. */
    readonly speakers: number;
    /** Repositories named by a name nobody here has: no repository here, as one not restored. */
    readonly repositories: number;
  };
}

export type { NamedRepo, Restored, SavedPage, SavedStatus };
export { RESTORE_PAGE };
