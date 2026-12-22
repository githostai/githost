// What was sent from one box, once (githost#787). A comment box, a review or a new issue carries an id
// made with it. Sent again with that id, as after an answer that never came, nothing is made: the answer is
// what the first one made. Its author can ask what the id made. When that's nothing, the id is withdrawn as
// they're told, so a first send still on its way is refused and "it wasn't posted" stays true.

/**
 * What a box made: an issue, a comment on its conversation, a review, a comment on a line, or a draft of one
 * in its author's pending review. A draft stays one here when the review is submitted, with the same id.
 */
type SentKind = "issue" | "comment" | "review" | "line-comment" | "draft";

/** What a send made. */
interface Made {
  readonly kind: SentKind;
  /** The issue or pull request it's on, or is. */
  readonly number: number;
  /** The comment's or the review's id; an issue's is its number. */
  readonly made: number;
  readonly at: number;
}

/** `POST /sends/:id/settle`: what the caller's send made, or null for nothing, now and for good. */
interface Settled {
  readonly sent: Made | null;
}

/** A send that may carry its box's id. */
interface Carries {
  readonly sentId?: string | undefined;
}

/** What a send answers: what it made, or what an earlier one from the same box did. */
type Answered<T> = T & {
  /** There when nothing was made now. `same`: this send's words are the ones sent then. */
  readonly sentBefore?: { readonly same: boolean };
};

export type { Answered, Carries, Made, SentKind, Settled };
