// The Tenant's outcomes aspect (githost/githost#218): what a merge got done here, an issue at a time.

/** One issue a merge closed: the repository, the issue and the pull request whose merge closed it. */
interface Outcome {
  readonly repoId: number;
  readonly issue: number;
  readonly pull: number;
  /** The issue's title when it closed. */
  readonly title: string;
  readonly closedAt: number;
}

/** What Home shows of them: the newest the reader may see, and whether more closed in the window. */
interface Done {
  readonly closed: readonly Outcome[];
  readonly more: boolean;
}

export type { Done, Outcome };
