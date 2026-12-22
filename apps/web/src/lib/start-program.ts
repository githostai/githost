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

/** Which of what's been said is the lead's understanding: its newest under that heading, else its first words; -1 for none. */
export function understoodAt(
  said: readonly { readonly byLead: boolean; readonly text: string }[],
): number {
  const newest = said.findLastIndex(
    (r) => r.byLead && /^#{1,6}\s+What I understood\b/im.test(r.text),
  );
  return newest !== -1 ? newest : said.findIndex((r) => r.byLead);
}
