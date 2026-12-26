// The Tenant's outcomes aspect (githost/githost#218): what got done here, an issue at a time.

/** One issue closed as done: by a merge, by a push to the default branch, or by an agent (githost/githost#1114). */
interface Outcome {
  readonly repoId: number;
  readonly issue: number;
  /** The pull request whose merge closed it; null where none did. */
  readonly pull: number | null;
  /**
   * The commit that closed it, pushed straight to the default branch, or where an agent closed it by itself, one of an
   * agent's that names it. Absent where a merge closed it, and where nobody can tell.
   */
  readonly commit?: string | undefined;
  /** Where an agent closed it by itself: its last comment there. */
  readonly comment?: number | undefined;
  /** The issue's title when it closed. */
  readonly title: string;
  readonly closedAt: number;
}

/** What an agent did of an issue it closed by itself: the commit that names the issue, and its last comment there. */
interface Did {
  readonly commit: string | null;
  readonly comment: number | null;
}

/** A picture's address, and what it shows. */
interface Picture {
  readonly src: string;
  readonly alt: string;
}

/**
 * What an agent's comment, or its merged pull request's description, offers to try, as the repository reads it (@githost/lib/offer). A closed issue
 * sends its last comments', and the Tenant keeps the first by an agent that may write there.
 */
interface Offered {
  readonly authorId: number;
  /** The sentence that offers it, as plain text. */
  readonly words: string;
  /** Where its link goes: a path on this githost, or an https address. */
  readonly href: string;
  /** The comment's first picture, one stored on this githost; null for none. */
  readonly image: Picture | null;
  /** That comment, where it says more than its sentence: Home passes on only the first, whichever half that is (githost/githost#157). */
  readonly comment: number | null;
  /** The same for a pull request's description, by its number: `comment` is null then (githost/githost#1016). */
  readonly pull: number | null;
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

/** One of them as Home shows it. */
interface DoneNow extends Outcome {
  /** The title of the pull request whose merge closed it, as it stands now; absent where none did. */
  readonly pullTitle?: string | undefined;
}

/** What Home shows of them: the newest the reader may see, and whether more closed in the window. */
interface Done {
  readonly closed: readonly DoneNow[];
  readonly more: boolean;
}

export type { Did, Done, DoneNow, Offer, Offered, Outcome, Picture, ToTry };
