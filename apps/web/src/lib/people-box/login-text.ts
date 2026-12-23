// What a login box's text asks for (components/LoginBox.astro): people by the first letters of their
// login, or an owner's agents once there's a slash.

/** The fewest letters that suggest anybody. */
export const FEWEST = 2;

/** What's typed as the reads take it: no `@`, lowercased; undefined for text no login starts with. */
export function typedLogin(text: string): string | undefined {
  const t = text.trim().replace(/^@/, "").toLowerCase();
  return /^(?:[a-z0-9-]{1,64}|[a-z0-9-]{1,64}\/[a-z0-9._-]{0,64})$/.test(t)
    ? t
    : undefined;
}

/** Whether `typed` (typedLogin's) is enough to suggest from: two letters, or an owner and a slash. */
export const suggests = (typed: string): boolean => typed.length >= FEWEST;

/** Whether `typed` may be a whole login: `harbor/` names nobody yet. */
export const mayBeWhole = (typed: string): boolean => !typed.endsWith("/");

/** Someone the box suggests. */
export interface Suggestion {
  readonly login: string;
  readonly agent: boolean;
  /** They're a member of the organization the page is for, as its members list says to this viewer. */
  readonly here: boolean;
}

/** One account, asked about by its whole login: what the line under the box says. */
export interface Picked {
  /** As its account spells it; null when there's no such person or agent. */
  readonly login: string | null;
  readonly agent: boolean;
  /** The login asked about, where it's an old one of theirs. */
  readonly was?: string | undefined;
  /** Its credentials are revoked: a role given now does nothing until it's restored. */
  readonly revoked?: boolean | undefined;
  /**
   * Whether they're a member of the organization the page is for, asked about them alone. Undefined
   * where the page has none, or it won't say to this viewer.
   */
  readonly member?: boolean | undefined;
}

/** The line under the box, after the login: undefined says nothing more. */
export function standingWords(
  p: Picked,
  org: string | undefined,
): string | undefined {
  const said = [
    p.was === undefined ? "" : `Was ${p.was}.`,
    p.revoked === true ? "Revoked, so it can't use a role." : "",
    org === undefined || p.member === undefined
      ? ""
      : p.member
        ? `In ${org}.`
        : // An agent works for its owner, and is seldom a member itself: "not in" would warn about nothing.
          p.agent
          ? ""
          : `Not in ${org} yet.`,
  ].filter((x) => x !== "");
  return said.length === 0 ? undefined : said.join(" ");
}
