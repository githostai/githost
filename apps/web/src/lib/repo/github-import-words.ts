// A copy from GitHub in words: what came, what didn't and why, and why one stopped.
import { formatBytes } from "@githost/lib/plan-config";
import type * as GithubImport from "@githost/repo/github-import";

/** GitHub's form for a token that can read a project and change nothing, filled in. */
export const GITHUB_TOKEN_FORM =
  "https://github.com/settings/personal-access-tokens/new?name=Copy+to+githost&contents=read&issues=read&pull_requests=read&deployments=read";

const NUMBER = new Intl.NumberFormat("en-US");

/** "1 issue", "1,319 issues". */
export const count = (n: number, one: string, many = one + "s"): string =>
  `${NUMBER.format(n)} ${n === 1 ? one : many}`;

type List = Exclude<GithubImport.View["list"], "threads">;

const CAME: Readonly<Record<List, readonly [string, string]>> = {
  issues: ["issue", "issues"],
  comments: ["comment", "comments"],
  labels: ["label", "labels"],
  milestones: ["milestone", "milestones"],
  pulls: ["pull request", "pull requests"],
  "line-comments": ["comment on lines of code", "comments on lines of code"],
  reviews: ["review", "reviews"],
  releases: ["release", "releases"],
};

/** What came, the most telling first, leaving out what there was none of. */
export const cameWords = (came: GithubImport.View["came"]): readonly string[] =>
  (
    [
      "issues",
      "pulls",
      "reviews",
      "releases",
      "comments",
      "line-comments",
      "labels",
      "milestones",
    ] as const
  ).flatMap((list) => {
    const n = came[list] ?? 0;
    return n === 0 ? [] : [count(n, ...CAME[list])];
  });

/**
 * Which conversations on lines were resolved on GitHub, in a line: undefined where there's nothing to say. GitHub tells
 * only somebody with a token.
 */
export const resolvedWords = (
  came: GithubImport.View["came"],
): string | undefined =>
  (came["line-comments"] ?? 0) === 0
    ? undefined
    : came.threads === undefined
      ? "This copy didn't find out which conversations on lines were resolved on GitHub, so none of them is marked. GitHub tells only a copy that has a token."
      : came.threads === 0
        ? undefined
        : `${count(came.threads, "conversation")} on lines of code ${came.threads === 1 ? "was" : "were"} resolved on GitHub, and marked so here.`;

/** Vercel, having put nothing online for this long, may not be the site's host any more. GitHub Pages goes on serving. */
const LATELY_MS = 366 * 24 * 60 * 60_000;

/** What puts its website online on GitHub's side, and whether changes made here may be refused there. */
export interface SiteThere {
  readonly host: string;
  readonly at: number;
  /** Vercel goes by a commit's author in a private repository, and doesn't know githost's addresses (githost#1123). */
  readonly mayRefuse: boolean;
  /** Whether githost passes changes on to it already; undefined for whoever may not know. */
  readonly mirrored: boolean | undefined;
}

export const siteThere = (
  { site }: Pick<GithubImport.View, "site">,
  now: number,
): SiteThere | undefined =>
  site === undefined ||
  (site.host !== "github-pages" && now - site.at > LATELY_MS)
    ? undefined
    : {
        host: site.host === "vercel" ? "Vercel" : "GitHub Pages",
        at: site.at,
        mayRefuse: site.host === "vercel" && site.private !== false,
        mirrored: site.mirrored,
      };

/**
 * What put the website online from GitHub when this was copied, for the card of a change merged here since that githost
 * hasn't passed on to it (githost#1115). Undefined once a mirror does, or something here puts the site online, and for
 * whoever can't set a mirror up or may not know.
 */
export const siteLeftThere = (
  copied: Pick<GithubImport.View, "site" | "startedAt"> | undefined,
  change: {
    readonly mergedAt: number;
    readonly wentOut: boolean;
    readonly siteHere: boolean | undefined;
  },
  now: number,
): SiteThere | undefined => {
  if (copied === undefined || change.mergedAt < copied.startedAt)
    return undefined;
  const site = siteThere(copied, now);
  return site?.mirrored === false &&
    !change.wentOut &&
    change.siteHere === false
    ? site
    : undefined;
};

/** The mirror's page, with the repository on GitHub filled in, after its path. */
export const mirrorTo = (repository: string): string =>
  `?to=${encodeURIComponent(`github.com/${repository}`)}`;

/** What it's reading now: "Reading comments". GitHub gives one pull request's reviews at a time, so those say how far. */
export const readingWords = ({
  list,
  reviewed = 0,
  came,
  commits,
}: Pick<GithubImport.View, "list" | "reviewed" | "came" | "commits">): string =>
  commits?.state === "coming"
    ? "Fetching closed pull requests' commits"
    : list === "reviews"
      ? `Reading reviews: ${NUMBER.format(reviewed)} of ${count(came.pulls ?? 0, ...CAME.pulls)} done`
      : list === "threads"
        ? "Finding out which comments on lines were resolved"
        : `Reading ${CAME[list][1]}`;

/**
 * What follows when a copy goes on after GitHub's limit. A large project meets the limit more than once, and one time
 * alone would send somebody away for an hour, to come back to the same sentence. How many hours isn't said: everybody's
 * copies without a token share one allowance, so githost can't know.
 */
export const waitAgainWords = ({
  list,
  reviewed = 0,
  came,
}: Pick<GithubImport.View, "list" | "reviewed" | "came">): string => {
  if (list !== "reviews") return ", and may have to wait again";
  const all = came.pulls ?? 0;
  const left = all - reviewed;
  return left <= 0
    ? ""
    : `, and may have to wait again: the reviews of ${NUMBER.format(left)} of ${count(all, ...CAME.pulls)} are still to come`;
};

/** Those still open on GitHub that this copy doesn't name: it keeps the first of them. */
export const moreElsewhere = ({
  missed,
  elsewhere = [],
}: Pick<GithubImport.View, "missed" | "elsewhere">): number =>
  Math.max(0, (missed["open-pull-requests"] ?? 0) - elsewhere.length);

const LIST = new Intl.ListFormat("en-US", { type: "conjunction" });

/** Something that didn't come: how much of it, and why. */
export interface Missed {
  readonly what: string;
  readonly why: string;
  /** The same within a sentence, where somebody could lose it by deleting the project on GitHub. */
  readonly short?: string | undefined;
  /** githost couldn't see whether there is any. */
  readonly isUnsure?: true | undefined;
  /** It waits for room in the owner's storage, so its page links to where that is shown. */
  readonly needsRoom?: true | undefined;
}

const MISSED: Readonly<
  Record<GithubImport.Missed, readonly [one: string, many: string, why: string]>
> = {
  "pull-requests": [
    "pull request",
    "pull requests",
    "This copy was made before githost could bring them. Their numbers are kept for them, and going on brings them.",
  ],
  "open-pull-requests": [
    "pull request still open on GitHub",
    "pull requests still open on GitHub",
    "One opens here when its branch is in the project and has something to merge. One from somebody's fork stays on GitHub, to be finished there. Their numbers are kept for them here.",
  ],
  "other-commits": [
    "open pull request with other commits here",
    "open pull requests with other commits here",
    "Each came at the commit its branch is at here, which isn't GitHub's. Push the branch again if it's behind.",
  ],
  "pull-request-comments": [
    "comment on a pull request",
    "comments on pull requests",
    "Each is on a pull request that's only on GitHub, or that GitHub no longer lists.",
  ],
  threads: [
    "conversation on lines of code",
    "conversations on lines of code",
    "GitHub didn't say which of them were resolved, so they show as open. What was said in each is here.",
  ],
  "no-issue": [
    "comment without its issue",
    "comments without their issues",
    "The issue was deleted on GitHub, or didn't come.",
  ],
  "release-files": [
    "file attached to a release",
    "files attached to releases",
    "They're only on GitHub, and go if the repository there does. Each release here links to its own.",
  ],
  tags: [
    "release without its tag here",
    "releases without their tags here",
    "Their notes are here. Push the repository's tags, and each release finds its own.",
  ],
  "draft-releases": [
    "draft release",
    "draft releases",
    "Only releases that were published come.",
  ],
  taken: [
    "issue, milestone or release",
    "issues, milestones or releases",
    "Something made here had the number, the title or the tag first.",
  ],
  unread: [
    "thing githost couldn't read",
    "things githost couldn't read",
    "GitHub's answer was missing a number or a date, or it was a review nobody had submitted yet.",
  ],
  assignees: [
    "assignment",
    "assignments",
    "The people assigned are on GitHub, and githost doesn't guess who they are here.",
  ],
  reactions: [
    "reaction",
    "reactions",
    "The people who reacted are on GitHub, and githost doesn't guess who they are here.",
  ],
};

/** Whole things first. */
const MISSED_ORDER = [
  "pull-requests",
  "open-pull-requests",
  "other-commits",
  "pull-request-comments",
  "no-issue",
  "draft-releases",
  "tags",
  "release-files",
  "taken",
  "unread",
  "threads",
  "assignees",
  "reactions",
] as const;

const wordsOf = (
  missed: GithubImport.View["missed"],
  kinds: readonly (typeof MISSED_ORDER)[number][],
): readonly Missed[] =>
  kinds.flatMap((kind) => {
    const n = missed[kind] ?? 0;
    const [one, many, why] = MISSED[kind];
    return n === 0 ? [] : [{ what: count(n, one, many), why }];
  });

/** What didn't come, whole things first and what hangs on them after. */
export const missedWords = (
  missed: GithubImport.View["missed"],
): readonly Missed[] => wordsOf(missed, MISSED_ORDER);

/** Of what didn't come, what somebody could lose by deleting the project on GitHub. */
const LEFT_THERE = ["open-pull-requests", "release-files"] as const;
const LEFT_SHORT: Readonly<
  Record<(typeof LEFT_THERE)[number], readonly [string, string]>
> = {
  "open-pull-requests": ["open pull request", "open pull requests"],
  "release-files": ["release file", "release files"],
};

/** missedWords in two: what's left on GitHub to finish or fetch, and the rest. */
export const missedInTwo = (
  missed: GithubImport.View["missed"],
): { readonly there: readonly Missed[]; readonly rest: readonly Missed[] } => ({
  there: LEFT_THERE.flatMap((kind) =>
    wordsOf(missed, [kind]).map((m) => ({
      ...m,
      short: count(missed[kind] ?? 0, ...LEFT_SHORT[kind]),
    })),
  ),
  rest: wordsOf(
    missed,
    MISSED_ORDER.filter((kind) => !LEFT_THERE.some((k) => k === kind)),
  ),
});

/** What closed pull requests' commits take of the owner's storage, in a line: undefined where they take nothing. */
export const commitsTake = (
  commits: GithubImport.View["commits"],
): string | undefined =>
  commits === undefined || commits.bytes === 0
    ? undefined
    : `Closed pull requests' commits: ${formatBytes(commits.bytes)}.`;

const COMMITS_LEFT: Readonly<
  Record<NonNullable<GithubImport.Commits["why"]>, string>
> = {
  "no-room":
    "They'd have taken the account that pays for this repository past 80% of its plan's storage, so they stayed on GitHub.",
  "too-large":
    "With them, this repository would be larger than githost can open.",
  trouble: "They couldn't be fetched, after several tries.",
  removal:
    "A commit was removed here for good, and one of them could bring it back.",
  refused: "Too many of them hold something that can't be taken here.",
};

/** The closed pull requests whose commits stayed on GitHub, once the copy is past them. */
export const commitsLeft = (
  commits: GithubImport.View["commits"],
): readonly Missed[] =>
  commits === undefined || commits.state === "coming" || commits.left === 0
    ? []
    : [
        {
          what: `Commits of ${count(commits.left, "closed pull request")}`,
          why: `${
            commits.why === undefined
              ? "GitHub no longer has all of them, or something in them can't be taken here."
              : COMMITS_LEFT[commits.why]
          } What was said on each is here, with a link to its changes there.`,
          short: `commits of ${count(commits.left, "closed pull request")}`,
        },
      ];

/** That something didn't come, in a line, by the most telling of it: undefined where all of it came. */
export const missingLine = (
  missed: GithubImport.View["missed"],
): string | undefined => {
  const [first, ...rest] = missedWords(missed);
  if (first === undefined) return undefined;
  return `${first.what}${rest.length > 0 ? " and more" : ""} didn't come.`;
};

/** That some of a project is only on GitHub, for the top of its page: the first three such things. Undefined for none. */
export const leftInShort = (only: readonly Missed[]): string | undefined => {
  const named = only.filter((m) => m.short !== undefined);
  const sure = named.filter((m) => m.isUnsure !== true);
  const [things, is] =
    sure.length > 0 ? [sure, "is"] : ([named, "may be"] as const);
  if (things.length === 0) return undefined;
  const shorts = things.map((m) => m.short ?? "");
  return `Some of it ${is} only on GitHub: ${LIST.format(
    shorts.length > 3 ? [...shorts.slice(0, 3), "more"] : shorts,
  )}.`;
};

/** The order it reads them in (GithubImport.LISTS). */
const ORDER: readonly List[] = [
  "labels",
  "milestones",
  "pulls",
  "issues",
  "comments",
  "line-comments",
  "releases",
  "reviews",
];

/** What a copy that stopped hadn't read yet: the rest of what it was reading, and what comes after. */
export const unreadYet = (
  copied: Pick<GithubImport.View, "came" | "list" | "stopped">,
): Missed => {
  // Past the comments on lines, and only finding out which were resolved.
  const list = copied.list === "threads" ? "releases" : copied.list;
  const lists = ORDER.slice(ORDER.indexOf(list)).map((list) => CAME[list][1]);
  const all = new Intl.ListFormat("en-US").format(lists);
  const begun = (copied.came[list] ?? 0) > 0;
  return {
    what: begun
      ? `The rest of the ${all}`
      : all.charAt(0).toUpperCase() + all.slice(1),
    why:
      copied.stopped === "too-large"
        ? "It stopped before them, and can't go on past that page yet."
        : "It stopped before them. Going on brings them.",
  };
};

/**
 * Why a copy stopped, and what going on takes. Where GitHub refused one list with others already here, that list is
 * named: the token may read the project, and lacks what's needed for it.
 */
export const whyStopped = (
  { list, code }: Pick<GithubImport.View, "list" | "code">,
  stopped: NonNullable<GithubImport.View["stopped"]>,
): string =>
  (stopped === "forbidden" || stopped === "not-found") &&
  // GitHub refusing that never stops a copy.
  list !== "threads" &&
  (code === undefined || code.state === "here")
    ? `GitHub doesn't show githost the ${CAME[list][1]}. Going on takes a token for this project that may read its contents, issues and pull requests.`
    : STOPPED[stopped];

/** Each reason by itself. */
const STOPPED: Readonly<
  Record<NonNullable<GithubImport.View["stopped"]>, string>
> = {
  token:
    "GitHub stopped accepting the token. It may have ended or been revoked. Going on takes another.",
  forbidden:
    "GitHub refused to show githost this repository. Going on takes a token that may read its contents, issues and pull requests.",
  "not-found":
    "GitHub no longer shows that repository. If it's private now, going on takes a token that may read it.",
  gone: "The repository's issues were turned off on GitHub.",
  "too-large":
    "The next page from GitHub is over 12 MB, more than githost reads at once, and it can't go on past that page yet.",
  unreadable: "GitHub gave an answer that githost couldn't read.",
  trouble: "GitHub had trouble answering for several hours.",
  access:
    "Whoever began it no longer administers this repository. Someone who does can have it go on.",
  full: "This repository takes all the room a copy may use.",
  asked: "Someone stopped it.",
  "code-too-large":
    "The code is larger than githost can open: at most 15 GB of history. Large files make up most of a history like that, and moving them to Git LFS on GitHub makes room.",
  "no-room": "Whoever pays for this repository has no storage left for it.",
  "too-long": "The code took longer to arrive than githost waits.",
  "code-refused": "Something in the code can't be taken here.",
  "too-many-refs": "It has more branches and tags than githost takes.",
};
