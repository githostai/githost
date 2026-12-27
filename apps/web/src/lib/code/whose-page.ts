// What the line above a running page says of whose it is (components/RunningPage.astro, githost/githost#773). It's all
// that tells a stranger's page from githost's own, so it claims only what githost recorded.
import type { Commit } from "../api";

/** Who pushed a change, as githost recorded it, never the name a commit gives, which anybody can type. */
const pusher = (c: Commit | undefined): string | null =>
  c?.provenance?.pushed_by?.login ?? c?.pushedBy?.agent ?? null;

/** Whether the default branch holds a version, by githost's own record: brought there by a pull request, or by itself. */
export type Landed = boolean | { readonly pull: number };

/** What the line says: `first`, then `then` under it. `own`: a page wholly the reader's agents', which says no more. */
export interface Line {
  readonly own: boolean;
  readonly first: string;
  readonly then: string;
}

const NOT_OURS = "Not a githost page";
/** The most of a name a commit gives. Anybody can type it, so it never fills the line, and it's quoted there. */
const NAME_MAX = 40;
/** What could close the quotation, and go on as if githost said the rest. */
const QUOTES = /["“”„‟«»″‶〝〞〟❝❞＂]/gu;
const nameSaid = (name: string): string => {
  const plain = name.replace(/\p{C}/gu, "").replace(QUOTES, "").trim();
  return plain.length > NAME_MAX ? `${plain.slice(0, NAME_MAX - 1)}…` : plain;
};

/** The newest change was pushed by `me`: the line then asks what they're called (`called`). */
export const pushedByMe = (
  changes: readonly Commit[],
  me: string | null,
): boolean =>
  me !== null &&
  pusher(changes[0]) === me &&
  (changes[0]?.came?.kind === "own" || changes[0]?.came?.kind === "pushed");

/**
 * What's said of a file from its newest `changes`. githost knows who pushed each, and not who wrote it: somebody can
 * push a branch they fetched and never read. So:
 *
 * - "From your agent" stands alone only where every change was read (`all`), and each is an agent of the reader's
 *   own work (`came` "own"). Not "Made by": a file's history doesn't follow a rename, so the agent may have copied it.
 * - What the reader pushed says "Put here by you" ("pushed" is a word for people who know git), with "Not a githost page" under it. Never "Made by you": that would
 *   go by the commit's email, which anybody can type. Where the commit names somebody else, it says whom.
 * - What anybody else put in a repository the reader works in says who first, and "Not a githost page" under it: two people
 *   took it for a warning, on a page they had written themselves (githost#1142). A merged pull request's does only where it
 *   was the reader's or their agent's: anybody may open one, under a login they chose, and it would head the line.
 * - Everything else says "Not a githost page" first, then who pushed it and where. A commit githost made from others',
 *   such as a merged pull request, says whose pull request that was, and never whoever pressed the button.
 */
export function lineOf(i: {
  readonly repo: string;
  readonly version: string;
  readonly changes: readonly Commit[];
  /** Those are all its changes. */
  readonly all: boolean;
  readonly landed: Landed;
  /** The reader may change the repository: its pages are theirs and their colleagues'. */
  readonly works?: boolean | undefined;
  /** The signed-in reader's login. */
  readonly me: string | null;
  /** What the reader is called: their login, and the name on their profile. */
  readonly called: readonly string[];
  /** Another account's name, as the page shows it. */
  readonly shown: (login: string) => string;
  /** Each account by its whole login, the reader's own agents too: for the menu, where nothing is cut. */
  readonly whole?: boolean | undefined;
}): Line {
  const { repo, changes, all, me } = i;
  const whole = i.whole === true;
  // An agent's login looks like a repository's name, so it's said to be one.
  const shown = (login: string): string =>
    (login.includes("/") ? "the agent " : "") +
    (whole ? login : i.shown(login));
  const { from, place } = standing(repo, i.version, i.landed, whole);
  const newest = changes[0];
  const login = pusher(newest);
  const agentOf = (by: string | null): string | null =>
    me !== null && by?.startsWith(`${me}/`) === true
      ? by.slice(me.length + 1)
      : null;
  const agent = agentOf(login);
  const same = all && changes.every((c) => pusher(c) === login);
  const pushed = same ? "Put here by" : "Last put here by";

  const mine = (agent: string): string =>
    whole ? `${me ?? ""}/${agent}` : agent;
  const makers = [...new Set(changes.map((c) => agentOf(pusher(c))))];
  const agents = makers.filter((m) => m !== null);
  if (
    from === null &&
    all &&
    agents.length > 0 &&
    agents.length === makers.length &&
    changes.every((c) => c.came?.kind === "own")
  )
    return {
      own: true,
      first:
        agents.length === 1
          ? `From your agent ${agents.map(mine).join("")}`
          : agents.length === 2 || whole
            ? `From your agents ${agents.map(mine).join(" and ")}`
            : `From ${String(agents.length)} of your agents`,
      then: place.replace(/^in /, ""),
    };

  const named = nameSaid(newest?.author.name ?? "");
  const claim = (known: readonly string[]): string =>
    named === "" ||
    known.some((k) => nameSaid(k).toLowerCase() === named.toLowerCase())
      ? ""
      : ` The commit names “${named}”.`;
  if (from === null && me !== null && pushedByMe(changes, me))
    return {
      own: false,
      first: `${pushed} you`,
      then: `${NOT_OURS}, ${place}.${claim([me, ...i.called])}`,
    };

  let by: string | null = null;
  let says = "";
  /** Whoever `by` names could write here, or is the reader's own. */
  let known = false;
  if (newest?.came?.kind === "made") {
    const { pull } = newest.came;
    known =
      pull !== null &&
      me !== null &&
      (pull.by === me || agentOf(pull.by) !== null);
    if (pull !== null)
      by = `From pull request #${String(pull.number)}${pull.by === null ? "" : ` by ${pull.by === me ? "you" : shown(pull.by)}`}`;
  } else if (login !== null && newest?.came !== undefined) {
    known = true;
    by = `${pushed} ${login === me ? "you" : agent !== null ? `your agent ${mine(agent)}` : shown(login)}`;
    if (agent !== null) says = claim([login, agent]);
  }
  if (from === null && by !== null && known && i.works === true)
    return {
      own: false,
      first: by,
      then: `${NOT_OURS}, ${place}.${says}`,
    };
  return {
    own: false,
    first: NOT_OURS,
    then:
      from !== null
        ? `${from}, ${place}.${by === null || newest?.came?.kind === "made" ? "" : ` ${by}.${says}`}`
        : `${by ?? "A page"}, ${place}.${says}`.replace("A page, ", "A page "),
  };
}

/**
 * Where a version of a page stands: `version` is the branch or tag's full name where the repository lists it, else
 * what the link named. A pull request's head and a bare commit open at the repository's address and may be anybody's,
 * a fork's included, so neither is said to be in it. But where githost recorded that the default branch got that commit
 * (`landed`), it is: somebody who came from their agent's finished work read "maybe not part of" their own repository,
 * and doubted the page (githost#1142). A merged pull request's says that it's merged, the word it lacked before, and not
 * which commit it is, which holds where it was squashed too (githost#1130).
 */
export function standing(
  repo: string,
  version: string,
  landed: Landed,
  whole = false,
): { readonly from: string | null; readonly place: string } {
  const pull = /^refs\/pull\/(\d+)\//.exec(version)?.[1];
  if (pull !== undefined)
    return {
      // Somebody comes here from a link that says the work is done, so it says the rest: nobody else has it yet (githost#1097).
      from: `With pull request #${pull}'s changes`,
      // On a phone the name alone pushed who put it here off the line, so only the menu's whole one has it.
      place: whole ? `not in ${repo} until merged` : "not merged yet",
    };
  if (/^[0-9a-f]{4,64}$/i.test(version)) {
    if (typeof landed === "object")
      return {
        from: null,
        place: `in ${repo}, merged with pull request #${String(landed.pull)}`,
      };
    if (landed)
      return {
        from: null,
        place: `in ${repo}, as of commit ${version.slice(0, 7)}`,
      };
    return {
      from: `From commit ${version.slice(0, 7)}`,
      place: `maybe not part of ${repo}`,
    };
  }
  // Any other full name opens too, whatever work is kept under it. A short one only finds a branch or a tag.
  if (/^refs\/(?!heads\/|tags\/)/.test(version))
    return { from: `From ${version}`, place: `maybe not part of ${repo}` };
  return { from: null, place: `in ${repo}` };
}
