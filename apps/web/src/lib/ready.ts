/**
 * Ready for you, in the same words wherever it's said: /agents' list and Notifications' first
 * section name the same things with the same verb and offer the same button, so a person who reads
 * one has read the other. Each verb follows its sender's name and comes before the item's title
 * ("builder-7 requested your review on Fix sign-in #12"); each button says what pressing it does.
 */

/** What can be ready for you from someone, by what they did. */
export type ReadyKind =
  | "review"
  | "merge"
  | "mention"
  | "answer"
  | "team_mention"
  | "assign"
  | "approval";

/** The verb after the sender's name, before the item's title. */
export const READY_WORDS: Readonly<Record<ReadyKind, string>> = {
  review: "requested your review on",
  merge: "has this ready to merge:",
  mention: "mentioned you on",
  // An agent that said it can't go on without them, so a question isn't taken for a mention in passing (githost#793).
  answer: "needs your answer on",
  team_mention: "mentioned your team on",
  assign: "assigned you to",
  approval: "has a run waiting for your approval on",
};

/**
 * The button: Review opens the changes; the rest open the item. With no `kind`, it's for a line that
 * asks something with no sender's verb of its own (a key, a failed build).
 */
export function readyAct(
  kind: ReadyKind | undefined,
  number: number | string | null,
): string {
  if (kind === "review") return "Review";
  return number === null ? "Open" : `Open #${String(number)}`;
}

/**
 * A notification's reason as what's ready for you from its sender; undefined for one that isn't
 * something a sender asked of you (a failure, a message, a build), which says itself otherwise.
 */
export function readyKindOf(reason: string): ReadyKind | undefined {
  switch (reason) {
    case "review_requested":
      return "review";
    case "mention":
      return "mention";
    case "team_mention":
      return "team_mention";
    case "assign":
      return "assign";
    case "approval_requested":
      return "approval";
    default:
      return undefined;
  }
}

/** The reason that first asked each thing, by what still stands (the Inbox's `asks`). */
const ASKED_BY: Readonly<Record<string, string>> = {
  review: "review_requested",
  mention: "mention",
  assigned: "assign",
  approval: "approval_requested",
  key: "key_ask",
  transcripts: "transcript_ask",
  permission: "permission_ask",
  invitation: "invitation",
  build: "ci_activity",
};

/**
 * What still stands, in words that name nobody, for a thread whose newest news is something else: the person
 * who last wrote there isn't the one who asked.
 */
const STANDS: Readonly<Record<string, string>> = {
  review: "Your review is asked for",
  changes: "Changes are asked of you",
  approved: "Approved, and yours to merge",
  approval: "Waits for your approval",
  mention: "You were asked here",
};

/**
 * Whether its actor waits on the reader's answer there. Whatever happens where they're assigned comes as `assign`, so
 * its reason doesn't say a question was asked, or by whom (githost#793).
 */
export const actorWaits = (t: {
  readonly asks: string | null;
  readonly answer_awaited: boolean;
}): boolean => t.asks === "mention" && t.answer_awaited;

/**
 * What a thread still asks, where its own reason no longer says so (a review asked for, then a comment);
 * undefined where the reason says it, or nothing is asked.
 */
export function standing(t: {
  readonly reason: string;
  readonly asks: string | null;
  readonly answer_awaited: boolean;
}): string | undefined {
  if (t.asks === null || ASKED_BY[t.asks] === t.reason) return undefined;
  // Its actor is who asked, so the line names them.
  if (actorWaits(t)) return undefined;
  // Your team, mentioned, is a mention, and its reason says whose.
  if (t.asks === "mention" && t.reason === "team_mention") return undefined;
  return STANDS[t.asks];
}

/**
 * Whether a thread's place is Ready for you (its `tier`). Whatever happens where they're assigned comes as `assign`,
 * so an agent hears it soon: to a person it's news, unless the assignment still asks something of them
 * (githost#793).
 */
export const forYou = (t: {
  readonly tier: string;
  readonly reason: string;
  readonly asks: string | null;
}): boolean =>
  t.tier === "ready_for_you" && !(t.reason === "assign" && t.asks === null);

/**
 * Whether a thread belongs under Ready for you: unread, or somebody still waits on its reader though they've
 * read it (githost#793). An assignment or a mention that asks nothing is information once it's read.
 */
export const stillReady = (t: {
  readonly unread: boolean;
  readonly asks: string | null;
}): boolean => t.unread || t.asks !== null;

/**
 * Words said to their reader, without the reader's own name at the start ("@ada, which gauge?" is "Which gauge?" to ada):
 * only where a comma, a colon or a dash follows it, since "@ada is right" is about them.
 */
export function unaddressed(text: string, reader: string | undefined): string {
  if (reader === undefined) return text;
  const name = `@${reader}`;
  if (!text.toLowerCase().startsWith(name.toLowerCase())) return text;
  const sep = /^\s*(?:[,:]|[-–—](?=\s))\s*/.exec(text.slice(name.length));
  if (sep === null) return text;
  const words = text.slice(name.length + sep[0].length);
  return words === "" ? text : words.charAt(0).toUpperCase() + words.slice(1);
}
