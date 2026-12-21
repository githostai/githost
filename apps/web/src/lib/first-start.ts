// What an agent's start form says before its first start (githost#648): where it works, and any repository
// it was named for and can't work in, so nobody gives it work it can't reach.
import type { MayDo, MaySentence } from "./account/may-do.ts";
import { isNotGiven, MOST_NAMED, notGivenWords } from "./new-agent.ts";

/** A repository's name as an owner and a name can be written: no spaces, no punctuation a sentence needs. */
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export interface FirstStart {
  /** The agent, as a repository's Collaborators page is asked to add it. */
  readonly login: string;
  /** Straight after New agent. */
  readonly made: boolean;
  /** Where it works and what it can do there; null where nothing's known of it, or it can work in none of them. */
  readonly works: MaySentence | null;
  /** The repositories it was named for and has no access to, as `owner/name`. */
  readonly shutOut: readonly string[];
  /** The public ones it was named for with no role there: it reads them, opens issues and comments, as anyone can. */
  readonly takesPart: readonly string[];
  /** Whether it can open pull requests with changes of its own. */
  readonly opensPulls: boolean;
  /** What couldn't be named for it once it was made (an owner after the first ones), with why. */
  readonly notNamed: readonly { readonly name: string; readonly why: string }[];
  /** The model and effort chosen as it was made weren't kept. */
  readonly modelUnset: boolean;
  /** Where it's made a token, for running it outside githost. */
  readonly tokens: string;
}

/**
 * `has` is every repository it has a role in, by name, as its owner's account lists them; null where that
 * isn't all of them. A team's aren't there, and another owner's reach the list a moment after they're
 * given. So one is said to be shut out only when it isn't listed and either its own owner has it, whose
 * list is exact, or making the agent just said it wasn't given (`without`).
 * `part` is what making it said it only takes part in.
 */
export function firstStart(q: {
  readonly login: string;
  readonly may: MayDo;
  readonly made: string | null;
  readonly without: readonly string[];
  readonly part: readonly string[];
  /** Each `owner/name:key` that couldn't be named once it was made: a NotGiven key, whose words are written here. */
  readonly refused?: readonly string[] | undefined;
  readonly has: readonly string[] | null;
  /** Whose agent it is; null for an organization's, whose grant is all the access it needs. */
  readonly person: string | null;
  readonly tokens: string;
}): FirstStart {
  const lower = (s: string) => s.toLowerCase();
  const has = q.has === null ? null : new Set(q.has.map(lower));
  const said = new Set(q.without.map(lower));
  const own = q.person === null ? null : `${lower(q.person)}/`;
  const works = q.may?.works.says ?? null;
  // Only what its grant names is said: an address can name anything. The whole list, since an organization's agent's
  // sentence names none ("works everywhere it has a role").
  const named = q.may?.named ?? [];
  const shutOut =
    has === null
      ? []
      : named.filter(
          (r) =>
            !has.has(lower(r)) &&
            ((own !== null && lower(r).startsWith(own)) || said.has(lower(r))),
        );
  const joins = new Set(q.part.map(lower));
  const takesPart = named.filter(
    (r) =>
      joins.has(lower(r)) &&
      has?.has(lower(r)) !== true &&
      !shutOut.includes(r),
  );
  const left = (works?.repos ?? []).filter(
    (r) => !shutOut.includes(r) && !takesPart.includes(r),
  );
  // Every repository its sentence named is said below instead; one that names none ("everywhere it has a role") stays.
  const none =
    (works?.repos.length ?? 0) > 0 &&
    shutOut.length + takesPart.length > 0 &&
    left.length + (works?.more ?? 0) === 0;
  return {
    login: q.login,
    made: q.made !== null,
    works: works === null || none ? null : { ...works, repos: left },
    shutOut,
    takesPart,
    opensPulls: q.may?.opensPulls === true && !none,
    // Not filtered by the grant, as the lists above are: what couldn't be added is just what the grant doesn't name. So
    // an entry is said only when its name could be a repository's and its key is one of ours, and anything else from
    // the address is dropped: neither half can carry a sentence. No more than a form could name, however many it lists.
    notNamed: (q.refused ?? []).slice(0, MOST_NAMED).flatMap((r) => {
      const at = r.lastIndexOf(":");
      const name = r.slice(0, at);
      const key = r.slice(at + 1);
      const org = q.person === null ? (q.login.split("/")[0] ?? null) : null;
      return at > 0 && REPO_NAME.test(name) && isNotGiven(key)
        ? [{ name, why: notGivenWords(key, org) }]
        : [];
    }),
    modelUnset: q.made === "no-model",
    tokens: q.tokens,
  };
}
