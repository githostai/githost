// What an agent gave as showing that its goal is done, as whoever decides Done or Not yet reads it (githost/githost#157):
// what to call each thing, and where it opens. The agent names them itself, as `owner/name#12` or an address. Pure.
import type * as Goal from "@githost/auth/goal";
import {
  commitPath,
  issuePath,
  pullFilesPath,
  pullPath,
  short,
} from "../format.ts";
import type { Finished } from "../went-out.ts";
import { refKey, type RefsNow, type StatusRef } from "../status-refs.ts";

/** One thing that shows it, as a page says it. */
export interface ShowsDone {
  /** Before its name: "pull request", "commit", or "its comment on"; null for the thing itself. */
  readonly before: string | null;
  readonly name: string;
  /** Null for words that lead nowhere. */
  readonly href: string | null;
  /** A pull request's state, after its name: done with the work only on a branch is worth knowing. */
  readonly after: string | null;
}

interface Named extends StatusRef {
  /** The comment there, by its id; null for the issue or pull request itself. */
  readonly comment: string | null;
  /** The site its address is on; null where it's named without one. */
  readonly origin: string | null;
}

const PULL_IS = {
  open: "not merged yet",
  merged: "merged",
  closed: "closed, not merged",
} as const;
/** The longest name of an address or of plain words. */
const NAME_MAX = 80;
const REF = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})$/;
const PAGE = /^\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/([1-9]\d{0,9})\/?$/;
const COMMENT = /^#issuecomment-(\d+)$/;
const COMMIT = /^([\w.-]+\/[\w.-]+)@([0-9a-f]{7,40})$/i;
const COMMIT_PAGE = /^\/([\w.-]+\/[\w.-]+)\/commit\/([0-9a-f]{7,40})\/?$/i;

const addressOf = (ref: string): URL | null =>
  /^https?:\/\/\S+$/.test(ref) && URL.canParse(ref) ? new URL(ref) : null;

/** The issue, pull request or comment there that `ref` names; null for anything else. */
function namedBy(ref: string): Named | null {
  const short = REF.exec(ref);
  if (short?.[1] !== undefined)
    return {
      repo: short[1],
      number: Number(short[2]),
      comment: null,
      origin: null,
    };
  const url = addressOf(ref);
  const page = url === null ? null : PAGE.exec(url.pathname);
  return url === null || page?.[1] === undefined
    ? null
    : {
        repo: page[1],
        number: Number(page[2]),
        comment: COMMENT.exec(url.hash)?.[1] ?? null,
        origin: url.origin,
      };
}

/**
 * The commit `ref` names, as `owner/name@6e998f1` or, where `origin` is given, by its address there; null for anything else. It isn't looked
 * up: Home shows many agents', and that would be a call for each. Its own page says so where it's gone or not theirs to read.
 * Naming its repository gives nothing away while only those who may read the agent's sessions get what it showed.
 */
export function commitNamed(
  ref: string,
  origin?: string,
): {
  readonly name: string;
  readonly repo: string;
  readonly oid: string;
  readonly href: string;
} | null {
  const url = addressOf(ref);
  const [, repo, oid] =
    (url === null
      ? COMMIT.exec(ref)
      : // A comment on its page isn't the commit.
        url.origin === origin && url.hash === ""
        ? COMMIT_PAGE.exec(url.pathname)
        : null) ?? [];
  return repo === undefined || oid === undefined
    ? null
    : {
        name: `${short(oid.toLowerCase())} in ${repo}`,
        repo,
        oid: oid.toLowerCase(),
        href: commitPath(repo, oid.toLowerCase()),
      };
}

/** The one commit that's all they gave to show it; null for anything else. */
export function onlyCommit(
  evidence: readonly Pick<Goal.Evidence, "ref">[],
  origin: string,
): ReturnType<typeof commitNamed> {
  const [shown, ...more] = evidence;
  return shown === undefined || more.length > 0
    ? null
    : commitNamed(shown.ref, origin);
}

/** Where what showed a goal done opens. */
export interface ShownPaths {
  readonly page: string;
  readonly changes: string;
  readonly work: Finished;
}

/** The page here of the pull request or commit that `shown` names, and where what it changed is; null for one that's somewhere else, or no name of one. */
export function shownPaths(
  shown: Pick<Goal.Evidence, "kind" | "ref">,
  origin: string,
): ShownPaths | null {
  const pull = onlyPull([shown], origin);
  if (pull !== null)
    return {
      page: pullPath(pull.repo, pull.number),
      work: { repo: pull.repo, pull: pull.number },
      changes: pullFilesPath(pull.repo, pull.number),
    };
  const commit = commitNamed(shown.ref, origin);
  return commit === null
    ? null
    : {
        page: commit.href,
        changes: commit.href,
        work: { repo: commit.repo, oid: commit.oid },
      };
}

/** The issues and pull requests they name, for the page's one lookup of titles. */
export const shownRefs = (
  evidence: readonly Pick<Goal.Evidence, "ref">[],
): StatusRef[] =>
  evidence.flatMap(({ ref }) => {
    const at = namedBy(ref);
    return at === null ? [] : [{ repo: at.repo, number: at.number }];
  });

/**
 * The commit they show it by, the last where there are several: its page answers for the whole job. Null where they name
 * none, or name some in two repositories: one page would speak for half of it.
 */
export const lastCommit = (
  evidence: readonly Pick<Goal.Evidence, "ref">[],
  origin: string,
): { readonly repo: string; readonly oid: string } | null => {
  const named = evidence.flatMap(({ ref }) => commitNamed(ref, origin) ?? []);
  const last = named.at(-1);
  return last === undefined || named.some((c) => c.repo !== last.repo)
    ? null
    : last;
};

/** The one pull request or issue that's all they gave to show it, as auth's `answeredOn` takes it; null for anything else. */
export function onlyPull(
  evidence: readonly Pick<Goal.Evidence, "kind" | "ref">[],
  origin: string,
): StatusRef | null {
  const [shown, ...more] = evidence;
  if (shown?.kind !== "pull_request" || more.length > 0) return null;
  const at = namedBy(shown.ref);
  return at === null ||
    at.comment !== null ||
    (at.origin !== null && at.origin !== origin)
    ? null
    : { repo: at.repo, number: at.number };
}

const cut = (text: string): string =>
  text.length <= NAME_MAX ? text : `${text.slice(0, NAME_MAX - 1).trimEnd()}…`;

/**
 * Each of `evidence`, in the agent's order. `links`: what that lookup found for the reader, so one they can't see is
 * left out. `origin`: this githost's own.
 */
export function showsDone(
  evidence: readonly Pick<Goal.Evidence, "ref">[],
  links: RefsNow,
  origin: string,
): ShowsDone[] {
  // "Commit 6e998f1" says nothing to most who decide this (githost#1114). Several keep their numbers, which tell them apart.
  const commits = evidence.filter(
    ({ ref }) => commitNamed(ref, origin) !== null,
  ).length;
  return evidence.flatMap(({ ref }): ShowsDone[] => {
    const at = namedBy(ref);
    if (at !== null && (at.origin === null || at.origin === origin)) {
      const now = links.get(refKey(at));
      if (now === null) return [];
      return [
        {
          before:
            at.comment !== null
              ? "its comment on"
              : now?.isPull === true
                ? "pull request"
                : null,
          name: now?.title ?? `${at.repo}#${String(at.number)}`,
          href:
            (now?.isPull === true ? pullPath : issuePath)(
              now?.repo ?? at.repo,
              at.number,
            ) + (at.comment === null ? "" : `#issuecomment-${at.comment}`),
          after:
            at.comment === null && now?.isPull === true
              ? PULL_IS[now.state]
              : null,
        },
      ];
    }
    const commit = commitNamed(ref, origin);
    if (commit !== null)
      return [
        commits > 1
          ? {
              before: "commit",
              name: commit.name,
              href: commit.href,
              after: null,
            }
          : {
              before: null,
              name: `what it changed in ${commit.repo}`,
              href: commit.href,
              after: null,
            },
      ];
    const url = addressOf(ref);
    // Without https it's no link, but for this githost's own pages, which open however it's served.
    if (url === null || (url.protocol !== "https:" && url.origin !== origin))
      return [{ before: null, name: cut(ref), href: null, after: null }];
    return [
      {
        before: null,
        name: cut(
          url.origin === origin
            ? url.pathname === "/"
              ? url.host
              : url.pathname.slice(1)
            : url.href.replace(/^https:\/\/(?:www\.)?/, "").replace(/\/$/, ""),
        ),
        href: url.href,
        after: null,
      },
    ];
  });
}
