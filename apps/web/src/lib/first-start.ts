// What an agent's start form says before its first start (githost#648): where it works, and any repository
// it was named for and can't work in, so nobody gives it work it can't reach.
import {
  ADDED_TO,
  everyWords,
  NO_REPO,
  said,
  writes,
  type MaySentence,
  type RolesRead,
} from "./account/may-do.ts";
import { isNotGiven, MOST_NAMED, notGivenWords } from "./new-agent.ts";

/** A repository's name as an owner and a name can be written: no spaces, no punctuation a sentence needs. */
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export interface FirstStart {
  /** The agent, as a repository's Collaborators page is asked to add it. */
  readonly login: string;
  /** Straight after New agent. */
  readonly made: boolean;
  /** Where it works; null where that can't be said yet. */
  readonly works: MaySentence | null;
  /** It has no repository to work in, and none it was named for: the form leads to adding one. */
  readonly nowhere: boolean;
  /** The repositories it was named for and has no role in, as `owner/name`. */
  readonly shutOut: readonly string[];
  /** Whether it can open pull requests with changes of its own. */
  readonly opensPulls: boolean;
  /** What couldn't be named for it once it was made (an owner after the first ones), with why. */
  readonly notNamed: readonly { readonly name: string; readonly why: string }[];
  /** The model and effort chosen as it was made weren't kept. */
  readonly modelUnset: boolean;
  /** Where it's made a token, for running it outside githost. */
  readonly tokens: string;
}

/** Where it works, said only as far as its roles show it. */
function worksIn(
  roles: RolesRead,
  owner: string,
  made: boolean,
): MaySentence | null {
  if (roles.every !== null) return said(everyWords(roles.every, owner));
  // Others it has a role in aren't in this list, so one list isn't said to be all of them.
  if (roles.more) return said(ADDED_TO);
  const own = roles.rows.filter((r) => writes(r.role)).map((r) => r.name);
  if (own.length > 0) return said("Writes in", own);
  if (roles.rows.length > 0)
    return said(
      "Only reads or triages in",
      roles.rows.map((r) => r.name),
    );
  // Another owner's repository joins its list a moment after it's given, so just made it isn't said to have none.
  return made ? null : said(NO_REPO);
}

/**
 * The one repository an agent writes in, where that's its own person's: a codespace made for it opens on that one. Null
 * with several, with a role on every repository, or where it's another owner's, who may not allow codespaces on it.
 */
export function onlyOwn(roles: RolesRead | null, owner: string): string | null {
  if (roles === null || roles.every !== null || roles.more) return null;
  const [one, ...others] = roles.rows.filter((r) => writes(r.role));
  return one !== undefined &&
    others.length === 0 &&
    one.name.toLowerCase().startsWith(`${owner.toLowerCase()}/`)
    ? one.name
    : null;
}

/**
 * `roles` is what its home lists it has a role in; null where that isn't shown. Another owner's reach the list a moment
 * after they're given, so one is said to be shut out only when making the agent just said it wasn't given (`without`)
 * and it still isn't listed.
 */
export function firstStart(q: {
  readonly login: string;
  readonly roles: RolesRead | null;
  readonly made: string | null;
  /** It was made with no repository named, so its having none is no matter of moments. */
  readonly nowhere?: boolean | undefined;
  readonly without: readonly string[];
  /** Each `owner/name:key` that couldn't be named once it was made: a NotGiven key, whose words are written here. */
  readonly refused?: readonly string[] | undefined;
  /** Whose agent it is; null for an organization's, which is given only the organization's own repositories. */
  readonly person: string | null;
  readonly tokens: string;
}): FirstStart {
  const { roles } = q;
  const owner = q.login.split("/")[0] ?? "";
  const has = new Set(roles?.rows.map((r) => r.name.toLowerCase()));
  // An address can name anything, so a name is said only when it could be a repository's, and no more than a form
  // could name. With more roles than are listed here, it isn't known to lack one.
  const shutOut =
    roles === null || roles.more
      ? []
      : q.without
          .slice(0, MOST_NAMED)
          .filter((r) => REPO_NAME.test(r) && !has.has(r.toLowerCase()));
  return {
    login: q.login,
    made: q.made !== null,
    works:
      roles === null
        ? null
        : worksIn(roles, owner, q.made !== null && q.nowhere !== true),
    nowhere:
      roles !== null &&
      roles.every === null &&
      !roles.more &&
      roles.rows.length === 0 &&
      shutOut.length === 0 &&
      (q.made === null || q.nowhere === true),
    shutOut,
    opensPulls:
      roles !== null &&
      ((roles.every !== null && writes(roles.every)) ||
        roles.rows.some((r) => writes(r.role))),
    // The same of these: only a name and one of our own keys, so neither half can carry a sentence.
    notNamed: (q.refused ?? []).slice(0, MOST_NAMED).flatMap((r) => {
      const at = r.lastIndexOf(":");
      const name = r.slice(0, at);
      const key = r.slice(at + 1);
      const org = q.person === null ? owner : null;
      return at > 0 && REPO_NAME.test(name) && isNotGiven(key)
        ? [{ name, why: notGivenWords(key, org) }]
        : [];
    }),
    modelUnset: q.made === "no-model",
    tokens: q.tokens,
  };
}
