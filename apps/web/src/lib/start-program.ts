// Starting a program from one page (githost/program#191): what the form holds, the names it suggests, and the
// words the start writes: AGENTS.md, the issue and the lead's first message. Pure, so the page's own
// script suggests what the server would. The steps are lib/account/start-program.ts. What fills in a proposal
// is @githost/auth/proposal-defaults, which a connected chat proposes with too.
import { leadFor } from "@githost/auth/proposal-defaults";

export {
  AMOUNT,
  LEAD,
  leadFor,
  nameFrom,
  startProgramPath,
  startedPath,
} from "@githost/auth/proposal-defaults";
export {
  AGENTS_FILE,
  filesIn,
  LEAD_ROLE,
  ROLE_FILES,
  titleFrom,
  type RoleFile,
} from "@githost/auth/proposal-words";

/** The form's fields as they're typed. */
export interface Draft {
  readonly words: string;
  /** What Claude understood, where a chat wrote the proposal; "" for none. */
  readonly understood: string;
  /** A new repository, or one they have. */
  readonly kind: "new" | "have";
  readonly owner: string;
  readonly name: string;
  readonly visibility: "private" | "public";
  /** The one they have, `owner/name`. */
  readonly have: string;
  readonly lead: string;
  readonly amount: string;
  /** lib/where.ts's value; "" for not chosen. */
  readonly where: string;
}

/** Why a repository can't have this name, in words; null when it can. */
export const repoNameWrong = (name: string): string | null =>
  /^[A-Za-z0-9._-]{1,100}$/.test(name) && !/^\.{1,2}$/.test(name)
    ? null
    : "A repository's name is letters, digits, \u201c.\u201d, \u201c-\u201d and \u201c_\u201d only, at most 100.";

/** An agent's name, as auth takes it. */
const LEAD_NAME = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;

/** Why a lead can't have this name, in words; null when it can. */
export const leadNameWrong = (name: string): string | null =>
  LEAD_NAME.test(name)
    ? null
    : name === ""
      ? "Give the lead a name."
      : "The lead's name is letters, digits and single hyphens, at most 39.";

/** Another name for a lead whose own is taken: after its repository, as a second program's is, else numbered. */
export function anotherName(taken: string, repository: string): string {
  const after = leadFor(repository, true);
  return after === taken || leadNameWrong(after) !== null
    ? `${taken.slice(0, 37).replace(/-$/, "")}-2`
    : after;
}

/** Where the lead says the whole of what it understood, which it keeps true by editing it (githost#1000): its newest under that heading; -1 for none. */
export const wholeAt = (
  said: readonly { readonly byLead: boolean; readonly text: string }[],
): number =>
  said.findLastIndex(
    (r) => r.byLead && /^#{1,6}\s+What I understood\b/im.test(r.text),
  );

/** Which of what's been said is the lead's understanding: the whole of it, else its first words; -1 for none. */
export function understoodAt(
  said: readonly { readonly byLead: boolean; readonly text: string }[],
): number {
  const whole = wholeAt(said);
  return whole !== -1 ? whole : said.findIndex((r) => r.byLead);
}

/**
 * Which of what's been said the page shows, by place: all of it where that's at most `most`. Past that the lead's older
 * words go first, and what its person said goes last: a lead that writes what it understood anew does so because of
 * what they said, so that never hides it.
 */
export function shownOf(
  said: readonly { readonly byLead: boolean; readonly text: string }[],
  most: number,
): readonly number[] {
  const places = said.map((_, i) => i);
  const newestFirst = places.toReversed();
  const answer = said.findLastIndex((r) => !r.byLead);
  const asked = said.findLastIndex((r, i) => r.byLead && i < answer);
  const first = [
    said.length - 1,
    understoodAt(said),
    answer,
    asked,
    ...newestFirst.filter((i) => said[i]?.byLead === false),
    ...newestFirst,
  ].filter((i) => i !== -1);
  const kept = new Set([...new Set(first)].slice(0, most));
  return places.filter((i) => kept.has(i));
}

/** An answer to a lead that says it's done, as its person's comment says it. */
export const answerWords = (verdict: "done" | "not_yet", why: string): string =>
  `**${verdict === "done" ? "Done" : "Not yet"}:** ${why.trim()}`;

/** The most characters a next round's goal takes from what they said: a few lines where a list shows it. */
const NEXT = 240;

/**
 * What's next, said on a finished program's page, as its lead's goal: how it begins, on one line. The first sentence alone
 * may be only thanks. Cut at a word where it's long, as the issue has it whole.
 */
export function nextGoal(words: string): string {
  const line = words.trim().replace(/\s+/g, " ");
  if (line.length <= NEXT) return line;
  const cut = line.slice(0, NEXT);
  const space = cut.lastIndexOf(" ");
  return `${(space > NEXT / 2 ? cut.slice(0, space) : cut.slice(0, -1)).trimEnd()}\u2026`;
}

/** Whether Done closes the issue the program was started on: it's open, and so is nothing under it. */
export const doneCloses = (
  issue: { readonly open: boolean; readonly under: number } | null,
): boolean => issue !== null && issue.open && issue.under === 0;

/** Said beside a box whose words go on the issue, before they're sent: who can read them there. */
export const whoReads = (full: string, isPublic: boolean | null): string =>
  isPublic === true
    ? `What you write goes on your issue as a comment. ${full} is public, so anyone can read it there.`
    : `What you write goes on your issue as a comment, for everyone who can read ${full}.`;
