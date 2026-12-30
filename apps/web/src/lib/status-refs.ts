// What a status names (program#396): the issues, pull requests and people in its words are linked as a
// comment's are (its Markdown is lib/status-html.ts's). `owner/name#12` is that repository's issue or
// pull request (an issue's page sends a pull request's on to it), and `@login` or `@owner/agent` that
// account. `#12` alone is the repository the agent's goal is in.
// A status keeps that only as the repository of the issue it's indexed by, which is the first one its
// words name: so it's known when the first one named is itself a `#12` alone, and otherwise the `#12`
// stays words, since a link to the wrong repository is worse than none.
//
// What each one points to (its title, and whether it's open, closed or merged) is read for a whole
// page at once (lib/status-links.ts). One the viewer can't see and one that doesn't exist are both
// left as words, alike.
import type * as Reads from "@githost/repo/reads";
import type * as Said from "@githost/repo/said";
import { accountPath, issuePath } from "./format.ts";

/** An issue or a pull request, by the repository's `owner/name`. */
export interface StatusRef {
  readonly repo: string;
  readonly number: number;
}

/** A status: its words, and the issue it's indexed by, where the viewer reads its repository. */
export interface SaidStatus {
  readonly text: string;
  readonly issue: StatusRef | null;
}

/** What a reference points to now. */
export interface RefNow {
  /** The repository's `owner/name` now. */
  readonly repo: string;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
  /** When it was merged, or else closed; undefined while it's open, and where nothing says. */
  readonly closedAt?: number | undefined;
  /** An open issue the reader may close. */
  readonly mayClose?: true | undefined;
  /** With it, the reader's agents that have the issue as their goal, by login. */
  readonly goalOf?: readonly string[] | undefined;
  /** What landed for an issue, where the page asked. */
  readonly landed?: Reads.NamedLanded | undefined;
  /** Whether the reader merged this pull request, where the page asked. */
  readonly mergedByYou?: boolean | undefined;
  /** When the reader asked for changes on this open pull request, where the page asked and that's their review of it. */
  readonly changesByYou?: number | undefined;
  /** The reader may merge this open pull request, by their role there, where the page asked. */
  readonly mayMerge?: true | undefined;
  /** Whether this open and approved pull request can be merged now, where the page asked. */
  readonly mergeState?: Said.IssueNow["mergeState"];
  /** With it: the commit it's at, the branch it goes into, and when the reader last commented there. */
  readonly mergeOf?: Said.IssueNow["mergeOf"];
  /** What a merged pull request still leaves the reader to do, where the page asked. */
  readonly left?: Said.IssueNow["left"];
}

/**
 * What a page's references point to, by refKey: null where there's nothing the viewer can see, and
 * absent where it wasn't looked up, which links by name alone.
 */
export type RefsNow = ReadonlyMap<string, RefNow | null>;

/** A run of the words: plain, or linked. */
export interface StatusPart {
  readonly text: string;
  readonly href?: string;
}

/** An issue or pull request a status points to, for the rows beside or under its words. */
export interface StatusLink {
  readonly href: string;
  /** The repository's `owner/name`. */
  readonly repo: string;
  /** `#12`. */
  readonly short: string;
  /** Null where it wasn't looked up. */
  readonly now: RefNow | null;
}

/** Where an agent the words mention leads; undefined leaves its name as words. */
export type AgentHref = (login: string) => string | undefined;

export const refKey = (r: StatusRef): string =>
  `${r.repo.toLowerCase()}#${String(r.number)}`;

const refHref = (r: StatusRef): string => issuePath(r.repo, r.number);

/**
 * A reference or a mention, not inside a word, a path, a URL or an HTML entity: `owner/name#12`, `#12`,
 * or `@login`, as the repository's status.ts namedIn reads the first one.
 */
const REF =
  /(?<![\w./#&@:-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)#([1-9]\d{0,9})(?![\w#])|#([1-9]\d{0,9})(?![\w#])|@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]{1,100})?)(?![\w/]))/g;

/** The one issue or pull request that words are, and nothing else, as a goal set from an issue is; null for any other words. */
export function onlyRef(text: string): StatusRef | null {
  const [, repo, number] = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text.trim()) ?? [];
  return repo === undefined || number === undefined
    ? null
    : { repo, number: Number(number) };
}

/**
 * What a goal is for, in words: where it's only an issue's name, which says nothing to whoever set it, that issue's
 * title, if the reader may see it.
 */
export function goalWords(sentence: string, links: RefsNow): string {
  const ref = onlyRef(sentence);
  return (ref === null ? null : links.get(refKey(ref))?.title) ?? sentence;
}

/** The issue that Done on a goal can close too, where the goal is that one issue and nothing more (githost#1142). */
export interface Closing {
  /** `owner/name#12`. */
  readonly issue: string;
  /** What a reader knows it by: they may have written it, and never seen its number. */
  readonly title: string;
  /** The reader's other agents that have it as their goal, by login: closed, it's closed under them. */
  readonly alsoOf: readonly string[];
}

/** The issue a goal is and nothing more: its words are only an issue's name, or it has none of its own beside `issue`. */
export const issueOnly = (goal: {
  readonly sentence: string;
  readonly issue?: StatusRef | undefined;
}): StatusRef | undefined =>
  goal.sentence.trim() === ""
    ? goal.issue
    : (onlyRef(goal.sentence) ?? undefined);

/**
 * What Done on agent `login`'s goal can close: the goal is only an issue's name, or was set on `issue` with no words of
 * its own, that issue is open, and the reader may close it. A goal in other words may be one part of its issue. `links`
 * were read with that issue as one to close (readStatusLinks's `closing`).
 */
export function closingOf(
  goal: { readonly sentence: string; readonly issue?: StatusRef | undefined },
  links: RefsNow,
  login: string,
): Closing | undefined {
  const ref = issueOnly(goal);
  if (ref === undefined) return undefined;
  const now = links.get(refKey(ref));
  if (now?.mayClose !== true) return undefined;
  return {
    issue: `${now.repo}#${String(ref.number)}`,
    title: now.title,
    alsoOf: (now.goalOf ?? []).filter(
      (l) => l.toLowerCase() !== login.toLowerCase(),
    ),
  };
}

/**
 * The repository a `#12` alone is in, null when it isn't known. The first one named is what the status
 * is indexed by: only when that's itself a `#12` alone is it `home`.
 */
export const bareRepo = (text: string, home: string | null): string | null =>
  [...text.matchAll(REF)].find((m) => m[4] === undefined)?.[3] === undefined
    ? null
    : home;

/** Each reference and mention in the words, in order, with where it is; `ref` null for a `#12` whose repository (`bareIn`) isn't known. */
function found(
  text: string,
  bareIn: string | null,
): {
  readonly at: number;
  readonly whole: string;
  readonly ref: StatusRef | null;
  readonly login?: string;
}[] {
  return [...text.matchAll(REF)].map((m) => {
    const [whole, repo, number, bare, login] = m;
    const at = m.index;
    if (login !== undefined) return { at, whole, ref: null, login };
    if (repo !== undefined && number !== undefined)
      return { at, whole, ref: { repo, number: Number(number) } };
    return {
      at,
      whole,
      ref:
        bare === undefined || bareIn === null
          ? null
          : { repo: bareIn, number: Number(bare) },
    };
  });
}

/**
 * What a status points to: each one its words name, once, then the issue it's indexed by when they
 * don't. With `inView`, the part of the words a folded status shows, only those named there.
 */
export function statusRefs(
  { text, issue }: SaidStatus,
  inView?: string,
): StatusRef[] {
  const refs = new Map<string, StatusRef>();
  const bareIn = bareRepo(text, issue?.repo ?? null);
  for (const { ref } of found(inView ?? text, bareIn))
    if (ref !== null && !refs.has(refKey(ref))) refs.set(refKey(ref), ref);
  if (inView === undefined && issue !== null && !refs.has(refKey(issue)))
    refs.set(refKey(issue), issue);
  return [...refs.values()];
}

/** The agents the words mention (`@owner/name`), each once, as written. */
export function agentsNamed(text: string): string[] {
  const named = new Map<string, string>();
  for (const { login } of found(text, null))
    if (login?.includes("/") === true && !named.has(login.toLowerCase()))
      named.set(login.toLowerCase(), login);
  return [...named.values()];
}

/** Words in runs, each reference and mention its own run with where it goes; `bareIn` is bareRepo's of the whole status. */
export function linkedParts(
  text: string,
  bareIn: string | null,
  now: RefsNow = new Map(),
  agentHref: AgentHref = (login) => accountPath(login, "agent"),
): StatusPart[] {
  const parts: StatusPart[] = [];
  let at = 0;
  for (const f of found(text, bareIn)) {
    const to = f.ref === null ? undefined : now.get(refKey(f.ref));
    const href =
      f.login !== undefined
        ? f.login.includes("/")
          ? agentHref(f.login)
          : accountPath(f.login, "user")
        : f.ref === null || to === null
          ? undefined
          : refHref({ ...f.ref, repo: to?.repo ?? f.ref.repo });
    if (href === undefined) continue;
    if (f.at > at) parts.push({ text: text.slice(at, f.at) });
    parts.push({ text: f.whole, href });
    at = f.at + f.whole.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** A whole status's words in runs, as linkedParts has them. */
export const statusParts = (
  text: string,
  home: string | null = null,
  now?: RefsNow,
  agentHref?: AgentHref,
): StatusPart[] => linkedParts(text, bareRepo(text, home), now, agentHref);

/**
 * A linked reference as a page that belongs to the repository `within` shows it: `#12` for its own
 * `owner/name#12`, as GitHub does; every other in full.
 */
export function shortRef(text: string, within: string | undefined): string {
  return within !== undefined &&
    text.toLowerCase().startsWith(`${within.toLowerCase()}#`)
    ? text.slice(within.length)
    : text;
}

/**
 * The rows beside or under a status's words: each issue and pull request it points to with its title and state.
 * One that wasn't looked up is a link in the words already, so it's listed only when they don't name it.
 * `inView` is statusRefs' own.
 */
export function statusLinks(
  said: SaidStatus,
  now: RefsNow,
  inView?: string,
): StatusLink[] {
  const inWords = new Set(
    found(said.text, bareRepo(said.text, said.issue?.repo ?? null)).flatMap(
      ({ ref }) => (ref === null ? [] : [refKey(ref)]),
    ),
  );
  return statusRefs(said, inView).flatMap((ref): StatusLink[] => {
    const to = now.get(refKey(ref));
    if (to === null || (to === undefined && inWords.has(refKey(ref))))
      return [];
    const here = { ...ref, repo: to?.repo ?? ref.repo };
    return [
      {
        href: refHref(here),
        repo: here.repo,
        short: `#${String(here.number)}`,
        now: to ?? null,
      },
    ];
  });
}
