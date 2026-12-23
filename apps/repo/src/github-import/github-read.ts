// One page of a GitHub repository's issues, comments, labels or milestones, asked for and read. The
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

const API = "https://api.github.com";
/** GitHub's most items a page. */
const PER_PAGE = 100;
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

type GithubList = "issues" | "comments" | "labels" | "milestones";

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

interface GithubItems {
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
  /** GitHub's limit, or trouble there: ask again at `at`. `limited`: it's the limit. */
  | { readonly kind: "wait"; readonly at: number; readonly limited: boolean }
  | { readonly kind: "refused"; readonly why: GithubRefusal };

type GithubSend = (
  url: string,
  init: {
    readonly headers: Readonly<Record<string, string>>;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  },
) => Promise<JsonBody & { readonly status: number }>;

// ---- which page ----

/** `owner/name`, or its address on github.com; undefined for anything else. */
function repositoryOf(text: string): GithubRepository | undefined {
  const [owner, name, ...rest] = text
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/i, "")
    .split("/");
  return owner !== undefined &&
    name !== undefined &&
    rest.length === 0 &&
    NAME.test(owner) &&
    NAME.test(name)
    ? { owner, name }
    : undefined;
}

const LISTS: {
  readonly [L in GithubList]: { readonly path: string; readonly query: string };
} = {
  // Oldest first, so what's opened meanwhile lands on a page still to come and moves nothing.
  issues: {
    path: "issues",
    query: "state=all&sort=created&direction=asc&",
  },
  comments: {
    path: "issues/comments",
    query: "sort=created&direction=asc&",
  },
  labels: { path: "labels", query: "" },
  milestones: { path: "milestones", query: "state=all&" },
};

/** A list's first page. */
function firstPage(repository: GithubRepository, list: GithubList): string {
  const { path, query } = LISTS[list];
  return `${API}/repos/${repository.owner}/${repository.name}/${path}?${query}per_page=${String(PER_PAGE)}`;
}

/** The newest issue or pull request alone, whose number is the highest: a page of `issues`. */
const newestPage = ({ owner, name }: GithubRepository): string =>
  `${API}/repos/${owner}/${name}/issues?state=all&sort=created&direction=desc&per_page=1`;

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
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    return undefined;
  }
  const { path } = LISTS[list];
  const here =
    url.origin === API &&
    url.username === "" &&
    url.password === "" &&
    (/^\/repositories\/\d+\/(.+)$/.exec(url.pathname)?.[1] === path ||
      /^\/repos\/[^/]+\/[^/]+\/(.+)$/.exec(url.pathname)?.[1] === path);
  return here ? url.href : undefined;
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

const READERS: {
  readonly [L in GithubList]: (v: unknown) => GithubItems[L] | null;
} = {
  issues: issueOf,
  comments: commentOf,
  labels: labelOf,
  milestones: milestoneOf,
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

/** The page of `list` at `url`, which firstPage or an earlier page gave. One call. */
async function readPage<L extends GithubList>(
  send: GithubSend,
  list: L,
  url: string,
  token: string | null,
  now: number,
): Promise<GithubPage<GithubItems[L]>> {
  let res: Awaited<ReturnType<GithubSend>>;
  try {
    res = await send(url, {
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
        };
    }
    return res.status >= 500
      ? { kind: "wait", at: now + PAUSE_MS, limited: false }
      : { kind: "refused", why: refusalOf(res.status) };
  }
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

export type {
  GithubComment as Comment,
  GithubIssue as Issue,
  GithubItems as Items,
  GithubLabel as Label,
  GithubList as List,
  GithubMilestone as Milestone,
  GithubPage as Page,
  GithubPerson as Person,
  GithubRefusal as Refusal,
  GithubRepository as Repository,
  GithubSend as Send,
};
export { firstPage, newestPage, nextOf, readPage, repositoryOf };
