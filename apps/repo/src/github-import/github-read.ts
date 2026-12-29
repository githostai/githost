// One page of a GitHub repository's issues, pull requests, releases or what's on them, asked for and read. The
// import (github-import) asks for one page a step, so a step costs one call however large the
// repository is, and the address of the next page is all it has to keep to go on.
//
// - The token goes to api.github.com and nowhere else: the next page's address is GitHub's own answer,
//   so it's held to this host and to the list it continues (nextOf) before it's kept or asked for.
// - No error here holds the token or GitHub's words, since what stopped an import is shown to people.
// - What GitHub leaves out or changes is read as absent where a person could still use the rest. An
//   item with no number, id or time can't be placed, so it's counted as unread and never guessed at.
import { textWithin, type JsonBody } from "@githost/lib/body-within";
import { HttpError } from "@githost/lib/http-error";
import type { Look as GithubLook } from "./github-look.ts";

const API = "https://api.github.com";
/** GitHub's most items a page. */
const PER_PAGE = 100;
/** Releases a page: each lists every file attached to it, and a hundred of electron's are 15.9 MB. */
const RELEASES_PER_PAGE = 30;
/**
 * A page's most bytes. Its text and what's parsed from it are in memory together, in a Worker with 128 MB
 * that other repositories may share. A full page of ky's comments is 0.2 MB, and 100 bodies of GitHub's
 * longest (65,536 characters) are 6.5.
 */
const MAX_PAGE_BYTES = 12 << 20;
/** Longest one page is waited for. */
const WAIT_MS = 30_000;
/** The longest wait taken from GitHub, whose limits start over each hour: then it's asked again. */
const MAX_WAIT_MS = 2 * 60 * 60_000;
/** When GitHub says to wait and not how long. */
const PAUSE_MS = 60_000;

const NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

interface GithubRepository {
  readonly owner: string;
  readonly name: string;
}

/** What a repository says it is: "" and none where it says nothing. */
interface GithubAbout {
  readonly description: string;
  readonly homepage: string;
  readonly topics: readonly string[];
  /** Whether only some may read it; undefined where GitHub didn't say. */
  readonly private?: boolean | undefined;
  /** Whether its wiki and its discussions are on; a wiki that's on may have no page. Undefined where GitHub didn't say. */
  readonly hasWiki?: boolean | undefined;
  readonly hasDiscussions?: boolean | undefined;
}

/**
 * A host whose putting a website online can be told from GitHub's record of deployments: Vercel, whose app writes there as
 * itself, and GitHub Pages. Netlify's and Cloudflare's apps mostly don't write there (githost#1115).
 */
type GithubSiteHost = "vercel" | "github-pages";

interface GithubSite {
  readonly host: GithubSiteHost;
  /** When it last put something online. */
  readonly at: number;
}

type GithubList =
  | "issues"
  | "comments"
  | "labels"
  | "milestones"
  | "pulls"
  | "line-comments"
  | "releases"
  | "reviews";

/** Whoever GitHub says wrote something: its id for them, which a rename keeps, and their login then. */
interface GithubPerson {
  readonly id: number;
  readonly login: string;
}

interface GithubLabel {
  readonly name: string;
  readonly color: string;
  readonly description: string | null;
}

interface GithubMilestone {
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly state: "open" | "closed";
  /** Null: an account that's gone from GitHub. */
  readonly creator: GithubPerson | null;
  readonly dueOn: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

interface GithubIssue {
  readonly number: number;
  readonly isPull: boolean;
  readonly title: string;
  readonly body: string;
  /** Null: an account that's gone from GitHub. */
  readonly author: GithubPerson | null;
  readonly state: "open" | "closed";
  readonly stateReason: string | null;
  readonly locked: boolean;
  readonly lockReason: string | null;
  readonly labels: readonly GithubLabel[];
  readonly milestone: number | null;
  readonly assignees: readonly GithubPerson[];
  /** How many reactions it has. */
  readonly reactions: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly closedBy: GithubPerson | null;
}

interface GithubComment {
  /** GitHub's id, which says whether it's here already. */
  readonly id: number;
  /** The issue or pull request it's on. */
  readonly number: number;
  readonly author: GithubPerson | null;
  readonly body: string;
  readonly reactions: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface GithubPull {
  /** Its issue part. Who closed it isn't in this list. */
  readonly issue: GithubIssue;
  readonly draft: boolean;
  /** `here`: the branch is the repository's own, not a fork's, nor one that's gone. */
  readonly head: {
    readonly ref: string;
    readonly oid: string;
    readonly here: boolean;
  };
  readonly base: { readonly ref: string; readonly oid: string };
  readonly mergedAt: number | null;
  readonly mergedOid: string | null;
}

type GithubSide = "LEFT" | "RIGHT";

interface GithubLineComment {
  readonly id: number;
  /** The pull request it's on. */
  readonly number: number;
  /** The review it came with. */
  readonly review: number | null;
  readonly inReplyTo: number | null;
  readonly author: GithubPerson | null;
  readonly body: string;
  readonly path: string;
  /** Null once a later push outdated it. */
  readonly line: number | null;
  readonly side: GithubSide;
  readonly startLine: number | null;
  readonly startSide: GithubSide | null;
  readonly commitOid: string;
  readonly originalCommitOid: string;
  /** Null: it's on the whole file. */
  readonly originalLine: number | null;
  readonly originalStartLine: number | null;
  /** The lines of the diff around it. */
  readonly hunk: string;
  readonly reactions: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface GithubReview {
  readonly id: number;
  readonly author: GithubPerson | null;
  readonly state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";
  readonly body: string;
  readonly commitOid: string;
  readonly submittedAt: number;
}

interface GithubRelease {
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly prerelease: boolean;
  /** Null: an account that's gone from GitHub. */
  readonly author: GithubPerson | null;
  readonly createdAt: number;
  /** Null for a draft, which GitHub shows only to those who may write there. */
  readonly publishedAt: number | null;
  /** How many files are attached to it. */
  readonly files: number;
  readonly reactions: number;
}

interface GithubItems {
  readonly releases: GithubRelease;
  readonly pulls: GithubPull;
  readonly "line-comments": GithubLineComment;
  readonly reviews: GithubReview;
  readonly issues: GithubIssue;
  readonly comments: GithubComment;
  readonly labels: GithubLabel;
  readonly milestones: GithubMilestone;
}

/** Why GitHub gave no page that asking again soon could change. */
type GithubRefusal =
  /** The token isn't one, or has ended. */
  | "token"
  /** GitHub knows the token and won't let it read this. */
  | "forbidden"
  /** No such repository, or one this token (or nobody without one) may see. */
  | "not-found"
  /** The repository has its issues turned off. */
  | "gone"
  /** The page is larger than is read at once: the copy can't go on past it. */
  | "too-large"
  /** The answer isn't one this code can read. */
  | "unreadable";

type GithubPage<T> =
  | {
      readonly kind: "page";
      readonly items: readonly T[];
      /** Items GitHub sent that couldn't be read: they didn't come, and are counted as such. */
      readonly unread: number;
      /** Where the list goes on; null at its end. */
      readonly next: string | null;
    }
  /**
   * GitHub's limit, or trouble there: ask again at `at`. `limited`: it's the limit; with `alone`, one shared with
   * whoever else is at githost's address.
   */
  | {
      readonly kind: "wait";
      readonly at: number;
      readonly limited: boolean;
      readonly alone?: true | undefined;
    }
  | { readonly kind: "refused"; readonly why: GithubRefusal };

type GithubSend = (
  url: string,
  init: {
    /** Absent: GET. */
    readonly method?: "POST";
    readonly body?: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  },
) => Promise<
  JsonBody & {
    readonly status: number;
    /** GitHub was asked by address alone, on an allowance shared with whoever else is at it. */
    readonly alone?: true | undefined;
  }
>;

// ---- which page ----

/** The most protected branches counted. */
const MAX_PROTECTED = 100;

/** Its address on github.com, however it's written: a browser's, or git's own. */
const ADDRESS =
  /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])/i;

/**
 * `owner/name`, or its address on github.com; undefined for anything else. An address may be of any page in it, as a phone's
 * browser gives it (`…/ky?tab=readme-ov-file`, `…/ky/tree/main`): only its owner and name are taken.
 */
function repositoryOf(text: string): GithubRepository | undefined {
  const typed = text.trim();
  const address = ADDRESS.exec(typed)?.[0];
  const path =
    address === undefined
      ? typed
      : typed.slice(address.length).replace(/[?#].*$/s, "");
  const [owner, called, ...rest] = path.replace(/\/$/, "").split("/");
  const name = called?.replace(/\.git$/i, "");
  return owner !== undefined &&
    name !== undefined &&
    (rest.length === 0 || address !== undefined) &&
    NAME.test(owner) &&
    NAME.test(name)
    ? { owner, name }
    : undefined;
}

const LISTS: {
  readonly [L in GithubList]: {
    readonly path: RegExp;
    readonly first: string;
    /** Items a page, where it isn't PER_PAGE. */
    readonly per?: number;
  };
} = {
  // Oldest first, so what's opened meanwhile lands on a page still to come and moves nothing.
  issues: {
    path: /^issues$/,
    first: "issues?state=all&sort=created&direction=asc&",
  },
  comments: {
    path: /^issues\/comments$/,
    first: "issues/comments?sort=created&direction=asc&",
  },
  labels: { path: /^labels$/, first: "labels?" },
  milestones: { path: /^milestones$/, first: "milestones?state=all&" },
  pulls: {
    path: /^pulls$/,
    first: "pulls?state=all&sort=created&direction=asc&",
  },
  "line-comments": {
    path: /^pulls\/comments$/,
    first: "pulls/comments?sort=created&direction=asc&",
  },
  // Newest first: GitHub takes no order for these. One published meanwhile moves the rest along by one, and one
  // read twice comes once.
  releases: {
    path: /^releases$/,
    first: "releases?",
    per: RELEASES_PER_PAGE,
  },
  // One pull request's (reviewsPage): GitHub has no list of a repository's.
  reviews: { path: /^pulls\/\d+\/reviews$/, first: "pulls/0/reviews?" },
};

const address = (
  { owner, name }: GithubRepository,
  rest: string,
  per = PER_PAGE,
): string => `${API}/repos/${owner}/${name}/${rest}per_page=${String(per)}`;

/** A list's first page. */
function firstPage(repository: GithubRepository, list: GithubList): string {
  const { first, per } = LISTS[list];
  return address(repository, first, per);
}

/** The first page of pull request `number`'s reviews. */
const reviewsPage = (repository: GithubRepository, number: number): string =>
  address(repository, `pulls/${String(number)}/reviews?`);

/** Whose reviews `url` lists; 0 for no pull request's. */
const reviewedAt = (url: string): number =>
  Number(/\/pulls\/(\d+)\/reviews\?/.exec(url)?.[1] ?? 0);

/** The release GitHub calls the latest. */
const latestAddress = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}/releases/latest`;

/** The repository itself: what it says it is. */
const aboutAddress = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}`;

/** The newest deployments: enough to meet one of the site itself among a day's previews. */
const deploymentsAddress = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}/deployments?per_page=30`;

/** Its protected branches: the first 100. */
const protectedAddress = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}/branches?protected=true&per_page=${String(MAX_PROTECTED)}`;

/** Where git reads its wiki, which only github.com says has a page or not. */
const wikiAddress = ({ owner, name }: GithubRepository): string =>
  `https://github.com/${owner}/${name}.wiki.git/info/refs?service=git-upload-pack`;

/** The newest issue or pull request alone, whose number is the highest: a page of `issues`. */
const newestPage = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}/issues?state=all&sort=created&direction=desc&per_page=1`;

/** An address on GitHub's API, as fetch reads it, and what follows the repository in its path, "" for the repository itself; undefined for any other. */
function onApi(
  text: string,
): { readonly href: string; readonly rest: string } | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  const rest = /^\/(?:repositories\/\d+|repos\/[^/]+\/[^/]+)(?:\/(.+))?$/.exec(
    url.pathname,
  );
  return url.origin === API &&
    url.username === "" &&
    url.password === "" &&
    rest !== null
    ? { href: url.href, rest: rest[1] ?? "" }
    : undefined;
}

/**
 * The next page's address in a Link header, null when there's none. GitHub names the repository by its
 * id there (`/repositories/123/issues`). Undefined for an address that isn't this list's on GitHub's API,
 * which the token must not be sent to.
 */
function nextOf(
  link: string | null,
  list: GithubList,
): string | null | undefined {
  const next = /<([^>]*)>\s*;\s*rel="next"/.exec(link ?? "")?.[1];
  if (next === undefined) return null;
  const at = onApi(next);
  return at !== undefined && LISTS[list].path.test(at.rest)
    ? at.href
    : undefined;
}

/**
 * The address to fetch for `url` where it's one a copy reads: a page of a list, a repository's latest release, its newest deployments,
 * its branches, or the repository itself.
 * auth asks for nothing else as githost's own app (its github-page-ops.ts).
 */
function copied(url: string): string | undefined {
  const at = onApi(url);
  return at !== undefined &&
    (at.rest === "" ||
      at.rest === "releases/latest" ||
      at.rest === "deployments" ||
      at.rest === "branches" ||
      Object.values(LISTS).some(({ path }) => path.test(at.rest)))
    ? at.href
    : undefined;
}

// ---- what a page holds ----

const at = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;
const textOf = (v: unknown): string | null =>
  typeof v === "string" ? v : null;
const idOf = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const stateOf = (v: unknown): "open" | "closed" =>
  v === "closed" ? "closed" : "open";

function timeOf(v: unknown): number | null {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

const reactionsOf = (v: unknown): number =>
  idOf(at(at(v, "reactions"), "total_count")) ?? 0;

function personOf(v: unknown): GithubPerson | null {
  const id = idOf(at(v, "id"));
  const login = textOf(at(v, "login"));
  return id === null || login === null || login === "" ? null : { id, login };
}

function labelOf(v: unknown): GithubLabel | null {
  // GitHub's schema lets an issue's label be only its name.
  const name = textOf(v) ?? textOf(at(v, "name"));
  if (name === null || name === "") return null;
  const color = textOf(at(v, "color")) ?? "";
  return {
    name,
    color: /^[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : "ededed",
    description: textOf(at(v, "description")),
  };
}

function milestoneOf(v: unknown): GithubMilestone | null {
  const number = idOf(at(v, "number"));
  const title = textOf(at(v, "title"));
  const createdAt = timeOf(at(v, "created_at"));
  if (number === null || title === null || createdAt === null) return null;
  return {
    number,
    title,
    description: textOf(at(v, "description")),
    state: stateOf(at(v, "state")),
    creator: personOf(at(v, "creator")),
    dueOn: timeOf(at(v, "due_on")),
    createdAt,
    updatedAt: timeOf(at(v, "updated_at")) ?? createdAt,
    closedAt: timeOf(at(v, "closed_at")),
  };
}

const present = <T>(v: T | null): v is T => v !== null;

function issueOf(v: unknown): GithubIssue | null {
  const number = idOf(at(v, "number"));
  const title = textOf(at(v, "title"));
  const createdAt = timeOf(at(v, "created_at"));
  if (number === null || title === null || createdAt === null) return null;
  const pull = at(v, "pull_request");
  return {
    number,
    isPull: typeof pull === "object" && pull !== null,
    title,
    body: textOf(at(v, "body")) ?? "",
    author: personOf(at(v, "user")),
    state: stateOf(at(v, "state")),
    stateReason: textOf(at(v, "state_reason")),
    locked: at(v, "locked") === true,
    lockReason: textOf(at(v, "active_lock_reason")),
    labels: listOf(at(v, "labels")).map(labelOf).filter(present),
    milestone: idOf(at(at(v, "milestone"), "number")),
    assignees: listOf(at(v, "assignees")).map(personOf).filter(present),
    reactions: reactionsOf(v),
    createdAt,
    updatedAt: timeOf(at(v, "updated_at")) ?? createdAt,
    closedAt: timeOf(at(v, "closed_at")),
    closedBy: personOf(at(v, "closed_by")),
  };
}

function commentOf(v: unknown): GithubComment | null {
  const id = idOf(at(v, "id"));
  const createdAt = timeOf(at(v, "created_at"));
  const on = /\/issues\/(\d+)$/.exec(textOf(at(v, "issue_url")) ?? "")?.[1];
  const number = idOf(Number(on));
  if (id === null || number === null || createdAt === null) return null;
  return {
    id,
    number,
    author: personOf(at(v, "user")),
    body: textOf(at(v, "body")) ?? "",
    reactions: reactionsOf(v),
    createdAt,
    updatedAt: timeOf(at(v, "updated_at")) ?? createdAt,
  };
}

const oidOf = (v: unknown): string | null => {
  const text = textOf(v);
  return text !== null && /^[0-9a-f]{40}$/.test(text) ? text : null;
};

function pullOf(v: unknown): GithubPull | null {
  const issue = issueOf(v);
  const head = at(v, "head");
  const base = at(v, "base");
  const headRef = textOf(at(head, "ref"));
  const headOid = oidOf(at(head, "sha"));
  const baseRef = textOf(at(base, "ref"));
  const baseOid = oidOf(at(base, "sha"));
  if (
    issue === null ||
    headRef === null ||
    headOid === null ||
    baseRef === null ||
    baseOid === null
  )
    return null;
  const from = idOf(at(at(head, "repo"), "id"));
  return {
    issue,
    draft: at(v, "draft") === true,
    head: {
      ref: headRef,
      oid: headOid,
      here: from !== null && from === idOf(at(at(base, "repo"), "id")),
    },
    base: { ref: baseRef, oid: baseOid },
    mergedAt: timeOf(at(v, "merged_at")),
    mergedOid: oidOf(at(v, "merge_commit_sha")),
  };
}

const sideOf = (v: unknown): GithubSide | null =>
  v === "LEFT" || v === "RIGHT" ? v : null;

function lineCommentOf(v: unknown): GithubLineComment | null {
  const id = idOf(at(v, "id"));
  const createdAt = timeOf(at(v, "created_at"));
  const on = /\/pulls\/(\d+)$/.exec(textOf(at(v, "pull_request_url")) ?? "");
  const number = idOf(Number(on?.[1]));
  const path = textOf(at(v, "path"));
  const originalCommitOid = oidOf(at(v, "original_commit_id"));
  if (
    id === null ||
    createdAt === null ||
    number === null ||
    path === null ||
    originalCommitOid === null
  )
    return null;
  return {
    id,
    number,
    review: idOf(at(v, "pull_request_review_id")),
    inReplyTo: idOf(at(v, "in_reply_to_id")),
    author: personOf(at(v, "user")),
    body: textOf(at(v, "body")) ?? "",
    path,
    line: idOf(at(v, "line")),
    side: sideOf(at(v, "side")) ?? "RIGHT",
    startLine: idOf(at(v, "start_line")),
    startSide: sideOf(at(v, "start_side")),
    commitOid: oidOf(at(v, "commit_id")) ?? originalCommitOid,
    originalCommitOid,
    originalLine: idOf(at(v, "original_line")),
    originalStartLine: idOf(at(v, "original_start_line")),
    hunk: textOf(at(v, "diff_hunk")) ?? "",
    reactions: reactionsOf(v),
    createdAt,
    updatedAt: timeOf(at(v, "updated_at")) ?? createdAt,
  };
}

/** One that's still being written is its author's alone: GitHub shows it only to them, and it doesn't come. */
function reviewOf(v: unknown): GithubReview | null {
  const id = idOf(at(v, "id"));
  const submittedAt = timeOf(at(v, "submitted_at"));
  const state = textOf(at(v, "state"));
  if (
    id === null ||
    submittedAt === null ||
    (state !== "COMMENTED" &&
      state !== "APPROVED" &&
      state !== "CHANGES_REQUESTED" &&
      state !== "DISMISSED")
  )
    return null;
  return {
    id,
    author: personOf(at(v, "user")),
    state,
    body: textOf(at(v, "body")) ?? "",
    // GitHub leaves it out where the commit is gone.
    commitOid: oidOf(at(v, "commit_id")) ?? "0".repeat(40),
    submittedAt,
  };
}

function releaseOf(v: unknown): GithubRelease | null {
  const tag = textOf(at(v, "tag_name"));
  const createdAt = timeOf(at(v, "created_at"));
  if (tag === null || tag === "" || createdAt === null) return null;
  const publishedAt = timeOf(at(v, "published_at"));
  return {
    tag,
    target: textOf(at(v, "target_commitish")) ?? "",
    name: textOf(at(v, "name")),
    body: textOf(at(v, "body")),
    prerelease: at(v, "prerelease") === true,
    author: personOf(at(v, "author")),
    createdAt,
    publishedAt: at(v, "draft") === true ? null : (publishedAt ?? createdAt),
    files: listOf(at(v, "assets")).length,
    reactions: reactionsOf(v),
  };
}

const READERS: {
  readonly [L in GithubList]: (v: unknown) => GithubItems[L] | null;
} = {
  issues: issueOf,
  comments: commentOf,
  labels: labelOf,
  milestones: milestoneOf,
  pulls: pullOf,
  "line-comments": lineCommentOf,
  reviews: reviewOf,
  releases: releaseOf,
};

// ---- asking ----

const header = (res: JsonBody, name: string): number | null => {
  const text = res.headers.get(name);
  return text !== null && /^\d+$/.test(text) ? Number(text) : null;
};

/**
 * When to ask again, from a 403 or 429: GitHub answers either for its hourly limit (none remaining, and
 * when it starts over) and for its limit on bursts (`retry-after`). Null: this 403 isn't a limit.
 */
function limitedUntil(
  res: JsonBody & { readonly status: number },
  now: number,
): number | null {
  const after = header(res, "retry-after");
  if (after !== null) return now + after * 1000;
  const reset = header(res, "x-ratelimit-reset");
  if (header(res, "x-ratelimit-remaining") === 0)
    return reset === null
      ? now + PAUSE_MS
      : Math.max(now + 1000, reset * 1000 + 1000);
  return res.status === 429 ? now + PAUSE_MS : null;
}

function refusalOf(status: number): GithubRefusal {
  switch (status) {
    case 401:
      return "token";
    case 403:
      return "forbidden";
    case 404:
      return "not-found";
    case 410:
      return "gone";
    default:
      return "unreadable";
  }
}

type GithubAnswer = Awaited<ReturnType<GithubSend>>;

/** What `url` answers with 200, or why it gave nothing. One call. */
async function ask(
  send: GithubSend,
  url: string,
  token: string | null,
  now: number,
  /** What to POST; without it, a GET. */
  post?: string,
): Promise<
  | { readonly kind: "answer"; readonly res: GithubAnswer }
  | Exclude<GithubPage<never>, { readonly kind: "page" }>
> {
  let res: GithubAnswer;
  try {
    res = await send(url, {
      ...(post === undefined ? {} : { method: "POST", body: post }),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        // GitHub refuses a request without one. It names no person and no repository here.
        "user-agent": "githost-import",
        ...(token === null ? {} : { authorization: "Bearer " + token }),
      },
      // A renamed repository answers with a redirect. fetch would take the token along to wherever it leads.
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch {
    return { kind: "wait", at: now + PAUSE_MS, limited: false };
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    if (res.status === 403 || res.status === 429) {
      const until = limitedUntil(res, now);
      if (until !== null)
        return {
          kind: "wait",
          at: Math.min(until, now + MAX_WAIT_MS),
          limited: true,
          alone: res.alone,
        };
    }
    return res.status >= 500
      ? { kind: "wait", at: now + PAUSE_MS, limited: false }
      : { kind: "refused", why: refusalOf(res.status) };
  }
  return { kind: "answer", res };
}

/** The page of `list` at `url`, which firstPage or an earlier page gave. One call. */
async function readPage<L extends GithubList>(
  send: GithubSend,
  list: L,
  url: string,
  token: string | null,
  now: number,
): Promise<GithubPage<GithubItems[L]>> {
  const got = await ask(send, url, token, now);
  if (got.kind !== "answer") return got;
  const { res } = got;
  const next = nextOf(res.headers.get("link"), list);
  let page: unknown;
  try {
    const text = await textWithin(res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's page is too large",
    });
    page = text === null ? null : JSON.parse(text);
  } catch (e) {
    // Too large, or not JSON, is the same next time; a connection that broke isn't.
    if (e instanceof HttpError) return { kind: "refused", why: "too-large" };
    return e instanceof SyntaxError
      ? { kind: "refused", why: "unreadable" }
      : { kind: "wait", at: now + PAUSE_MS, limited: false };
  }
  if (!Array.isArray(page) || next === undefined)
    return { kind: "refused", why: "unreadable" };
  const all: readonly unknown[] = page;
  const items = all.map(READERS[list]).filter(present);
  return { kind: "page", items, unread: all.length - items.length, next };
}

/** The conversation of a pull request that was resolved: its first comment there, and who did, null for an account that's gone. */
interface GithubResolved {
  readonly comment: number;
  readonly by: GithubPerson | null;
}

/** The most conversations of one pull request GitHub gives at once. */
const MOST_THREADS = 100;
/** Asked for beyond those here: one whose first comments were deleted there may still count. */
const SPARE_THREADS = 5;

/** GitHub's ids of comments are past what a GraphQL Int holds, so they come as text. */
const bigIdOf = (v: unknown): number | null =>
  typeof v === "string" && /^\d{1,16}$/.test(v) ? idOf(Number(v)) : idOf(v);

/** A thread of a GraphQL answer, where it was resolved. */
function resolvedOf(v: unknown): GithubResolved | null {
  if (at(v, "isResolved") !== true) return null;
  const [first] = listOf(at(at(v, "comments"), "nodes"));
  const comment = bigIdOf(at(first, "fullDatabaseId"));
  const by = at(v, "resolvedBy");
  return comment === null
    ? null
    : {
        comment,
        by: personOf({ id: at(by, "databaseId"), login: at(by, "login") }),
      };
}

/** Which conversations of `pulls` were resolved, in one GraphQL question, which GitHub answers only to a token. One call. */
async function readThreads(
  send: GithubSend,
  { owner, name }: GithubRepository,
  token: string,
  pulls: readonly { readonly number: number; readonly threads: number }[],
  now: number,
): Promise<
  | { readonly kind: "threads"; readonly resolved: readonly GithubResolved[] }
  | Exclude<GithubPage<never>, { readonly kind: "page" }>
> {
  const asked = pulls.map(
    ({ number, threads }) =>
      `p${String(number)}: pullRequest(number: ${String(number)}) { reviewThreads(first: ${String(Math.min(MOST_THREADS, threads + SPARE_THREADS))}) { nodes { isResolved resolvedBy { login databaseId } comments(first: 1) { nodes { fullDatabaseId } } } } }`,
  );
  const got = await ask(
    send,
    `${API}/graphql`,
    token,
    now,
    JSON.stringify({
      query: `query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${asked.join(" ")} } }`,
      variables: { owner, name },
    }),
  );
  if (got.kind !== "answer") return got;
  let said: unknown;
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's page is too large",
    });
    said = text === null ? null : JSON.parse(text);
  } catch (e) {
    return e instanceof HttpError || e instanceof SyntaxError
      ? { kind: "refused", why: "unreadable" }
      : { kind: "wait", at: now + PAUSE_MS, limited: false };
  }
  // GraphQL says it's past its limit in a 200.
  const errors = listOf(at(said, "errors"));
  if (errors.some((e) => at(e, "type") === "RATE_LIMITED")) {
    const until = limitedUntil(got.res, now) ?? now + PAUSE_MS;
    return {
      kind: "wait",
      at: Math.min(until, now + MAX_WAIT_MS),
      limited: true,
    };
  }
  const there = at(at(said, "data"), "repository");
  if (typeof there !== "object" || there === null)
    return { kind: "refused", why: "unreadable" };
  // One deleted there since is null, and says nothing.
  const threads = pulls.flatMap(({ number }) =>
    listOf(at(at(at(there, `p${String(number)}`), "reviewThreads"), "nodes")),
  );
  return { kind: "threads", resolved: threads.map(resolvedOf).filter(present) };
}

/**
 * The tag of the release GitHub calls the latest: undefined where none is, or GitHub won't say. Or that it
 * asks to wait. One call.
 */
async function readLatest(
  send: GithubSend,
  repository: GithubRepository,
  token: string | null,
  now: number,
): Promise<
  | { readonly kind: "latest"; readonly tag: string | undefined }
  | Extract<GithubPage<never>, { readonly kind: "wait" }>
> {
  const got = await ask(send, latestAddress(repository), token, now);
  if (got.kind === "wait") return got;
  if (got.kind === "refused") return { kind: "latest", tag: undefined };
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's release is too large",
    });
    const latest: unknown = text === null ? null : JSON.parse(text);
    return { kind: "latest", tag: textOf(at(latest, "tag_name")) ?? undefined };
  } catch (e) {
    return e instanceof HttpError || e instanceof SyntaxError
      ? { kind: "latest", tag: undefined }
      : { kind: "wait", at: now + PAUSE_MS, limited: false };
  }
}

/** What the repository says it is: nothing where GitHub won't say, or not now. One call. */
async function readAbout(
  send: GithubSend,
  repository: GithubRepository,
  token: string | null,
  now: number,
): Promise<GithubAbout> {
  const nothing: GithubAbout = { description: "", homepage: "", topics: [] };
  const got = await ask(send, aboutAddress(repository), token, now);
  if (got.kind !== "answer") return nothing;
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's repository is too large",
    });
    const about: unknown = text === null ? null : JSON.parse(text);
    const homepage = textOf(at(about, "homepage")) ?? "";
    const flag = (key: string): boolean | undefined => {
      const said = at(about, key);
      return typeof said === "boolean" ? said : undefined;
    };
    return {
      description: textOf(at(about, "description")) ?? "",
      // GitHub keeps whatever was typed there.
      homepage: /^https?:\/\//i.test(homepage) ? homepage : "",
      topics: listOf(at(about, "topics")).map(textOf).filter(present),
      private: flag("private"),
      hasWiki: flag("has_wiki"),
      hasDiscussions: flag("has_discussions"),
    };
  } catch {
    return nothing;
  }
}

/** What the repository is, before it's brought here: GitHub's name for it, whether it's private, and its size. One call. */
async function readLook(
  send: GithubSend,
  repository: GithubRepository,
  token: string | null,
  now: number,
): Promise<
  | { readonly kind: "look"; readonly look: Omit<GithubLook, "withheld"> }
  | Exclude<GithubPage<never>, { readonly kind: "page" }>
> {
  const got = await ask(send, aboutAddress(repository), token, now);
  if (got.kind !== "answer") return got;
  let about: unknown;
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's repository is too large",
    });
    about = text === null ? null : JSON.parse(text);
  } catch (e) {
    return e instanceof HttpError || e instanceof SyntaxError
      ? { kind: "refused", why: "unreadable" }
      : { kind: "wait", at: now + PAUSE_MS, limited: false };
  }
  const called = repositoryOf(textOf(at(about, "full_name")) ?? "");
  const closed = at(about, "private");
  if (called === undefined || typeof closed !== "boolean")
    return { kind: "refused", why: "unreadable" };
  const kilobytes = at(about, "size");
  return {
    kind: "look",
    look: {
      repository: `${called.owner}/${called.name}`,
      private: closed,
      description: textOf(at(about, "description")) ?? "",
      bytes:
        typeof kilobytes === "number" && kilobytes >= 0
          ? kilobytes * 1024
          : undefined,
    },
  };
}

/** What a token for a private project has to be let read, each with the shortest question that takes it. */
const PARTS = {
  contents: "branches?",
  issues: "issues?state=all&",
  pulls: "pulls?state=all&",
} as const;
type GithubPart = keyof typeof PARTS;
const PART_NAMES: readonly GithubPart[] = ["contents", "issues", "pulls"];

/**
 * The parts of `repository` that GitHub refuses `token`. It shows a project to any token that may read some of it, so one
 * made without a permission is only refused here. Only a 403 that isn't a limit counts: a 404 or 410 can be a part that's
 * turned off, and somebody would make a new token for nothing. A copy that stops there says so. Three calls at once.
 */
async function readWithheld(
  send: GithubSend,
  repository: GithubRepository,
  token: string,
  now: number,
): Promise<readonly GithubPart[]> {
  const refused = await Promise.all(
    PART_NAMES.map(async (part) => {
      const got = await ask(
        send,
        address(repository, PARTS[part], 1),
        token,
        now,
      );
      if (got.kind === "answer") await got.res.body?.cancel();
      return got.kind === "refused" && got.why === "forbidden";
    }),
  );
  return PART_NAMES.filter((_, i) => refused[i] === true);
}

/** Which host a deployment is one of; undefined for any other's. */
function siteHostOf(deployment: unknown): GithubSiteHost | undefined {
  // Only the app itself has a login with brackets, so nobody else's deployment reads as Vercel's.
  if (textOf(at(at(deployment, "creator"), "login")) === "vercel[bot]")
    return "vercel";
  return textOf(at(deployment, "environment")) === "github-pages"
    ? "github-pages"
    : undefined;
}

/**
 * What puts the repository's website online, by its newest deployment there: undefined where none is by a host that can
 * be told, or GitHub won't say (a token that may not read them), or not now. One call.
 */
async function readSite(
  send: GithubSend,
  repository: GithubRepository,
  token: string | null,
  now: number,
): Promise<GithubSite | undefined> {
  const got = await ask(send, deploymentsAddress(repository), token, now);
  if (got.kind !== "answer") return undefined;
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's deployments are too large",
    });
    const sites = listOf(text === null ? null : JSON.parse(text)).flatMap(
      (deployment): GithubSite[] => {
        const host = siteHostOf(deployment);
        const made = timeOf(at(deployment, "created_at"));
        return host === undefined || made === null ? [] : [{ host, at: made }];
      },
    );
    return sites.toSorted((a, b) => b.at - a.at)[0];
  } catch {
    return undefined;
  }
}

/** How many of its branches are protected, MAX_PROTECTED at most; undefined where GitHub doesn't say. One call. */
async function readProtected(
  send: GithubSend,
  repository: GithubRepository,
  token: string | null,
  now: number,
): Promise<number | undefined> {
  const got = await ask(send, protectedAddress(repository), token, now);
  if (got.kind !== "answer") return undefined;
  try {
    const text = await textWithin(got.res, MAX_PAGE_BYTES, {
      status: 413,
      type: "too-large",
      message: "GitHub's branches are too large",
    });
    const branches: unknown = text === null ? null : JSON.parse(text);
    return Array.isArray(branches) ? branches.length : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the wiki of a public repository has a page: git finds one there or doesn't. Undefined where that isn't
 * certain. Asked as anybody, so a token never goes to github.com for it. One call.
 */
async function readWiki(
  send: GithubSend,
  repository: GithubRepository,
): Promise<boolean | undefined> {
  try {
    const res = await send(wikiAddress(repository), {
      headers: { "user-agent": "githost-import" },
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
    });
    await res.body?.cancel();
    // GitHub asks for a name and password where a wiki has no page, as it does where there's nothing at all.
    return res.status === 200
      ? true
      : res.status === 401 || res.status === 404
        ? false
        : undefined;
  } catch {
    return undefined;
  }
}

export type {
  GithubAbout as About,
  GithubComment as Comment,
  GithubIssue as Issue,
  GithubItems as Items,
  GithubLabel as Label,
  GithubLineComment as LineComment,
  GithubList as List,
  GithubMilestone as Milestone,
  GithubPage as Page,
  GithubPart as Part,
  GithubPerson as Person,
  GithubPull as Pull,
  GithubRefusal as Refusal,
  GithubRelease as Release,
  GithubRepository as Repository,
  GithubReview as Review,
  GithubAnswer as Answer,
  GithubSend as Send,
  GithubSite as Site,
  GithubSiteHost as SiteHost,
};
export {
  copied,
  firstPage,
  newestPage,
  nextOf,
  readAbout,
  readLatest,
  readThreads,
  MOST_THREADS,
  readLook,
  readPage,
  readProtected,
  readSite,
  readWiki,
  readWithheld,
  repositoryOf,
  reviewedAt,
  reviewsPage,
};
