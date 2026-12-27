// The default-checks aspect's contract: whether a repository's default branch passes its checks, as
// the Repo keeps it and its owner's Tenant copies it (repo/checks) for Home.

/** The check that turned the branch: a status's or an app's own page, or the workflow run it's a job of. */
interface Check {
  readonly name: string;
  readonly url: string | null;
  readonly run: number | null;
}

/** An open issue or pull request that names a commit or a run that failed since the branch turned, or says that the branch and the check are failing. */
interface On {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  /**
   * The agents it's assigned to, the first few by id. For the owner's Tenant alone, which says which of them the reader may
   * know of (asked-for-ops.ts withWorking); no reader is answered these. Absent where it's no agent's.
   */
  readonly assigned?: readonly number[] | undefined;
  /** Where it's an issue: the newest open pull request, by an owner, member or collaborator, that closes it when it merges, so the fix isn't in yet (githost#1130). */
  readonly fix?: number | undefined;
}

/** A check's last failure on the branch, and whether it has been tried since. */
interface Last {
  readonly commit: string;
  /** When it finished, where that's known. */
  readonly at: number | null;
  /** Its page and its run there, as Check has them. */
  readonly url: string | null;
  readonly run: number | null;
  /** The workflow it's a job of, whose runs say whether it has been tried since; null for any other check. */
  readonly workflow: number | null;
  /** That workflow's name where it can be started by hand, as the default branch has it. A reader is answered it only where they could start it. */
  readonly byHand: string | null;
  /**
   * `running`: it's running again, there or on a newer commit. `no`: there are newer commits, and it hasn't finished on
   * one, so it may be fixed already. Null: it failed on the newest commit.
   */
  readonly again: "running" | "no" | null;
}

/** The other checks that failed and haven't passed since: how many, and the names of the first few, the newest failure first. */
interface Others {
  readonly count: number;
  readonly names: readonly string[];
  /** Any of them is running again. */
  readonly running: boolean;
}

interface DefaultChecks {
  /** `none`: no commit the branch has pointed at has finished its checks. */
  readonly state: "passing" | "failing" | "none";
  /** When it became passing or failing, ms since the epoch; null for `none`. */
  readonly since: number | null;
  /** The commit that turned it; null for `none`. */
  readonly commit: string | null;
  /** The check that turned it, while it's failing. */
  readonly check: Check | null;
  /**
   * The last time the named check failed, while it's failing: it may be on an older commit than the newest, which passed
   * other checks and not had this one (githost#1147). Absent from a release before this.
   */
  readonly last?: Last | undefined;
  /** What else stands failed beside the named check. Absent where nothing does, and from a release before this. */
  readonly others?: Others | undefined;
  /**
   * The branch's newest commit, when it isn't the one this answer is from: its checks are running, or
   * it has none that finished (no checks, or cancelled ones).
   */
  readonly newer: "checking" | "unchecked" | null;
  /** Who's on it while it's failing: the newest still open. Null: nothing open names it. */
  readonly on: On | null;
}

export type { Check, DefaultChecks as Val, Last, On, Others };
