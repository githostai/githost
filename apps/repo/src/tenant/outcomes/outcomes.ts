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

/** A picture's address, and what it shows. */
interface Picture {
  readonly src: string;
  readonly alt: string;
}

/** What an agent's comment offers to try, as the repository reads it (@githost/lib/offer). */
interface Offered {
  readonly authorId: number;
  /** The sentence that offers it, as plain text. */
  readonly words: string;
  /** Where its link goes: a path on this githost, or an https address. */
  readonly href: string;
  /** The comment's first picture, one stored on this githost; null for none. */
  readonly image: Picture | null;
}

/**
 * An issue closed as done, and what its last comments offer to try, newest first and one an author:
 * the Tenant keeps the first by an agent that may write there (githost/githost#716).
 */
interface Offering {
  readonly repoId: number;
  readonly issue: number;
  readonly title: string;
  readonly openedBy: number;
  readonly closedAt: number;
  readonly offers: readonly Offered[];
}

/** What there is to try from one closed issue. */
interface Offer extends Offered {
  readonly repoId: number;
  readonly issue: number;
  readonly title: string;
  readonly openedBy: number;
  readonly closedAt: number;
}

/** What Home shows of what there is to try: the reader's own first, and whether there's more. */
interface ToTry {
  readonly offers: readonly Offer[];
  readonly more: boolean;
}

/** What Home shows of them: the newest the reader may see, and whether more closed in the window. */
interface Done {
  readonly closed: readonly Outcome[];
  readonly more: boolean;
}

export type { Done, Offer, Offered, Offering, Outcome, Picture, ToTry };
