// GET /api/v3/search/code and /search/commits, GitHub's "Search code" and "Search commits", over each named
// repository's own index: repo's code reads (RepoService /code/search and /code/searchCommits), one call a
// repository, each deciding the caller's access and reading the index in the same call.
//
// A search names its repositories with repo:, and with org: or user: those of one owner the caller reads, the most
// recently pushed first (its name, then its Tenant's list, two calls): MAX_REPO_QUALIFIERS in all, and incomplete_results when
// the owner has more. A stranger naming one they can't read is
// told what its pages tell them, 404; a signed-in caller, GitHub's 422. Each repository answers its own first results
// and they're merged by score. With one repository that's exactly its page; with several, each is asked for the
// merged page's end, so a page past the first MAX_PER_PAGE results across several repositories is refused (422)
// rather than guessed.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type {
  CodeAnswered,
  CodeClient,
  CodeFailed,
  Refused,
} from "@githost/repo/packs";
import {
  accountByLogin,
  accountsByIds,
  namedByIds,
  reposAndLogins,
  reposByIds,
  type DirectoryAccount,
  type DirectoryRepo,
} from "@githost/directory/read";
import { termsOf } from "@githost/directory/rank";
import { issueId, nodeId } from "@githost/github-shapes/ids";
import { ASSOCIATION } from "@githost/github-shapes/issues";
import { repoMinimalShape } from "@githost/github-shapes/repos";
import type { Account } from "@githost/github-shapes/users";
import * as IssuesClient from "@githost/repo/issues-client";
import * as ReadsClient from "@githost/repo/reads";
import { listRepos } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { answered as codeAnswered } from "./code.ts";
import { cloneUrl } from "./names.ts";
import {
  LINKED_CALLS,
  LINKED_LIMIT,
  linkedIssues,
  linksNamed,
  oneRepoOf,
} from "./search-linked.ts";
import {
  issueQuery,
  readOrder,
  repoQuery,
  type IssueQuery,
  wikiQuery,
} from "./search-query.ts";

/** repo: qualifiers one search takes, at most (main's MAX_REPO_QUALIFIERS). */
export const MAX_REPO_QUALIFIERS = 5;
/**
 * Repositories one issue search reads, at most: each costs its access and its reviews, and api's
 * busiest route (GraphQL's) sets every request's ceiling. Code and commit search take
 * MAX_REPO_QUALIFIERS.
 */
export const MAX_ISSUE_REPOS = 2;
/** As GitHub: only the first 1,000 results of a search are available. */
export const MAX_RESULTS = 1000;
/** Results a page lists by default, and at most. */
export const PER_PAGE = 30;
export const MAX_PER_PAGE = 100;
/**
 * Subrequests at most: one code read a repository searched, and org:'s or user:'s list; an issue search's are its names, each
 * named repository's access and its reviews, and who and where the results are.
 */
export const BOUNDS = {
  // The owner's name and its repositories, and one code read a repository.
  searchCode: 2 + MAX_REPO_QUALIFIERS,
  searchCommits: 2 + MAX_REPO_QUALIFIERS,
  // The names, each repository's access and reviews, the people and repositories listed, and the
  // kept page read and the next one kept, and what blocked-by: and blocking: name.
  searchIssues: 1 + 2 * MAX_ISSUE_REPOS + 2 + 2 + LINKED_CALLS,
  // @me's login (2), the search and its owners, and, with no words to rank, the kept page read and
  // the next one kept.
  searchRepositories: 2 + 2 + 2,
  searchWikis: 1,
  searchIndex: 1,
} as const;

/** GitHub's message for a scope the caller can't search (main's CANNOT). */
export const CANNOT =
  "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";

export interface CodeSearchQuery {
  /** `q` as given. */
  readonly q: string;
  /** `page` and `per_page` as given; null when absent. */
  readonly page: string | null;
  readonly perPage: string | null;
  /** The caller asked for text matches (Accept: application/vnd.github.text-match+json). */
  readonly textMatch: boolean;
}

/**
 * Refuses a query with qualifiers it can't apply, naming them: searching without one answers more
 * than was asked for, and nothing in GitHub's answer could say so.
 */
function applied(ignored: readonly string[]): void {
  if (ignored.length > 0)
    failed(
      "invalid",
      "This search can't apply " +
        ignored.join(", ") +
        ': leave it out, or put it in "quotes" to search for the words',
    );
}

/** A 422, as the port's other REST validation failures answer it: the reason in the message. */
function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/**
 * GitHub's Validation Failed for the query: `{message: "Validation Failed", errors: [{resource:
 * "Search", field: "q", code, message}]}`, where `code` is `missing` for something the query
 * lacks and `invalid` for something it can't have (docs/api/code.md, "Code search").
 */
function failed(code: "missing" | "invalid", message: string): never {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "Validation Failed",
    errors: [{ resource: "Search", field: "q", code, message }],
  });
}

/** A positive integer, or `def` when absent; null when it isn't one. */
function positive(v: string | null, def: number): number | null {
  if (v === null || v === "") return def;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** A word of a query: what's between spaces, a quoted phrase's own spaces included. */
export const TERM = /(?:[^\s"]|"[^"]*"?)+/g;

/**
 * The words, the repositories repo: names (`owner/name`, each once whatever its case; null for a
 * malformed one), the owners org: and user: name (each once whatever its case; null for a
 * malformed one), and fork:'s value (null without one).
 */
function parse(q: string): {
  readonly text: string;
  readonly repos: readonly (string | null)[];
  readonly owners: readonly (string | null)[];
  readonly fork: string | null;
} {
  const repos = new Map<string | null, string | null>();
  const owners = new Map<string | null, string | null>();
  let fork: string | null = null;
  const text = q.replace(TERM, (t) => {
    const m = /^(repo|fork|org|user):(.*)$/i.exec(t);
    if (m === null) return t;
    const v = (m[2] ?? "").replaceAll('"', "");
    const k = m[1]?.toLowerCase();
    if (k === "fork") fork = v.toLowerCase();
    else if (k === "org" || k === "user") {
      const login = OWNER_LOGIN.test(v) ? v : null;
      const key = login?.toLowerCase() ?? null;
      if (!owners.has(key)) owners.set(key, login);
    } else {
      const name = /^[\w.-]+\/[\w.-]+$/.test(v) ? v : null;
      const key = name?.toLowerCase() ?? null;
      if (!repos.has(key)) repos.set(key, name);
    }
    return "";
  });
  return {
    text: text.trim(),
    repos: [...repos.values()],
    owners: [...owners.values()],
    fork,
  };
}

/** An account's login, as org: and user: name one. */
const OWNER_LOGIN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i;

/** How many repositories a search's repo: qualifiers name. */
export const reposNamed = (q: string): number => parse(q).repos.length;

/** Whether a search names an owner with org: or user:, whose repositories it reads as well. */
const ownerNamed = (q: string): boolean => parse(q).owners.length > 0;

/**
 * How many of a search's results its pages of `per` can reach, for the Link header's `last`. Code
 * and commit search in one repository answer any page that starts within the first MAX_RESULTS;
 * across several, and issue search, a page must end within the first MAX_PER_PAGE, so only whole
 * pages of them count (issue search's own order goes on past it by its kept pages, not by number).
 * Repository search in its ranked order (`ranked`) reaches MAX_RESULTS by number.
 */
export function reachableOf(
  what: "code" | "commits" | "meta" | "ranked",
  q: string,
  per: number,
): number {
  if (what === "ranked") return MAX_RESULTS;
  if (what !== "meta" && reposNamed(q) <= 1 && !ownerNamed(q))
    return MAX_RESULTS;
  return Math.floor(MAX_PER_PAGE / per) * per;
}

/**
 * What a search costs the caller's rate: one a distinct repository it names (main charged each
 * repo:), at least 1 and at most MAX_REPO_QUALIFIERS, since a search naming more is refused; an
 * owner's, as many as it may read.
 */
export function chargeOf(q: string): number {
  if (ownerNamed(q)) return MAX_REPO_QUALIFIERS;
  const n = reposNamed(q);
  return Math.min(Math.max(n, 1), MAX_REPO_QUALIFIERS);
}

type SearchAnswer = CodeActions["search"]["answer"];

/** Which of an owner's repositories a search takes in: fork:'s value, or null, which leaves forks out. */
type OwnerForks = "true" | "only" | null;

/** An owner's repositories for a search, by full name, the most recently pushed first. */
export interface OwnedRepos {
  readonly repos: readonly string[];
  /** The owner may have others. */
  readonly more: boolean;
}

/** The repositories of the owner org: or user: names, or undefined for nobody. */
export type OwnerRepos = (
  login: string,
  fork: OwnerForks,
) => Promise<OwnedRepos | undefined>;

/**
 * What a code or commit search reads with: api's Deps, or a page's own, whose `ownerRepos` counts
 * its calls and asks again on a fresh seal (accountByLogin, then ownedRepos).
 */
export type CodeSearchDeps = Pick<Deps, "origin" | "code" | "viewer"> &
  (Pick<Deps, "directory" | "tenant"> | { readonly ownerRepos: OwnerRepos });

/** What a search's `repo:` scope and paging come to, once checked. */
interface Scope {
  readonly page: number;
  readonly per: number;
  /** `q` less its repo:, org:, user: and fork: qualifiers. */
  readonly text: string;
  readonly named: readonly string[];
  /** The owner org: or user: names, whose repositories are read besides; null for none. */
  readonly owner: string | null;
  /** fork:'s value: true or only reads the owner's forks as well, or only them; null leaves them out. */
  readonly fork: OwnerForks;
  /** fork:only: each repository that isn't a fork answers nothing (repo's `fork` param). */
  readonly forks: { readonly fork?: "only" };
  /** More than one repository: each is asked for the merged page's end. */
  readonly several: boolean;
  /** The refusal for a repository the caller can't read. */
  readonly cannot: () => never;
}

/**
 * The search's scope and page, or the 422 that says why it has none, before any call. `words`:
 * code search wants a term besides its qualifiers; commit search's qualifiers are terms.
 */
function scope(
  deps: CodeSearchDeps,
  query: {
    readonly q: string;
    readonly page: string | null;
    readonly perPage: string | null;
  },
  what: "code" | "commit",
): Scope {
  const page = positive(query.page, 1);
  const perPage = positive(query.perPage, PER_PAGE);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, MAX_PER_PAGE);
  if (query.q.trim() === "") return failed("missing", "q is missing.");
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  const { text, repos, owners, fork } = parse(query.q);
  if (text === "")
    return failed(
      "missing",
      what === "code"
        ? "A search term is required besides qualifiers."
        : "A search term or a qualifier besides repo: is required.",
    );
  if (repos.length === 0 && owners.length === 0)
    return failed(
      "missing",
      (what === "code" ? "Code" : "Commit") +
        " search needs repositories: add repo:owner/name (up to " +
        String(MAX_REPO_QUALIFIERS) +
        "), or org: or user: and an owner.",
    );
  if (owners.length > 1)
    return failed("invalid", "A search takes one org: or user:.");
  if (fork !== null && fork !== "true" && fork !== "only")
    return failed("invalid", "fork: is true or only.");
  if (repos.length > MAX_REPO_QUALIFIERS)
    return invalid(
      "at most " + String(MAX_REPO_QUALIFIERS) + " repo: qualifiers",
    );
  // A stranger is told what the repository's pages tell them; signed in, GitHub's 422.
  const cannot = (): never => {
    if (deps.viewer === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return failed("invalid", CANNOT);
  };
  const named: string[] = [];
  for (const n of repos) {
    if (n === null) return cannot();
    named.push(n);
  }
  const [o] = owners;
  if (o === null) return cannot();
  const owner = o ?? null;
  const several = named.length > 1 || owner !== null;
  if (several && page * per > MAX_PER_PAGE)
    return invalid(
      "With more than one repo:, or org: or user:, only the first " +
        String(MAX_PER_PAGE) +
        " results are available",
    );
  const forks: Scope["forks"] = fork === "only" ? { fork: "only" } : {};
  return {
    page,
    per,
    text,
    named,
    owner,
    fork: fork === "true" || fork === "only" ? fork : null,
    forks,
    several,
    cannot,
  };
}

/**
 * The repositories of `owner`'s a search may take in, from its own Tenant as REST's repository lists
 * are: those the caller reads, the public ones to a stranger. Forks come only with fork:true or
 * fork:only, as in GitHub's code search. 1 call.
 */
export async function ownedRepos(
  tenant: Deps["tenant"],
  owner: DirectoryAccount,
  fork: OwnerForks,
): Promise<OwnedRepos> {
  const answer = await listRepos(
    tenant,
    { tenantId: owner.id },
    {
      ownerId: owner.id,
      sort: "pushed",
      direction: null,
      cursor: null,
      // Those repo: names may be among them.
      limit: 2 * MAX_REPO_QUALIFIERS,
      ...(fork === "true" ? {} : { fork: fork === "only" }),
    },
  );
  return {
    repos: answer.repos.map((r) => owner.login + "/" + r.name),
    more: answer.next !== null,
  };
}

/** `ownerRepos` on api's Deps. 2 calls. */
async function ownerReposOf(
  deps: Pick<Deps, "directory" | "tenant">,
  login: string,
  fork: OwnerForks,
): Promise<OwnedRepos | undefined> {
  const owner = await accountByLogin(deps.directory, login);
  return owner === undefined
    ? undefined
    : await ownedRepos(deps.tenant, owner, fork);
}

/**
 * The repositories a search reads: those repo: names, then the owner's, in all at most
 * MAX_REPO_QUALIFIERS; `more` when the owner has others.
 */
async function searched(deps: CodeSearchDeps, s: Scope): Promise<OwnedRepos> {
  if (s.owner === null) return { repos: s.named, more: false };
  const owned = await ("ownerRepos" in deps
    ? deps.ownerRepos(s.owner, s.fork)
    : ownerReposOf(deps, s.owner, s.fork));
  if (owned === undefined) return { repos: s.named, more: false };
  const repos = [...s.named];
  const seen = new Set(repos.map((n) => n.toLowerCase()));
  for (const full of owned.repos) {
    if (seen.has(full.toLowerCase())) continue;
    if (repos.length === MAX_REPO_QUALIFIERS) return { repos, more: true };
    seen.add(full.toLowerCase());
    repos.push(full);
  }
  return { repos, more: owned.more };
}

/** `owner/name` as a code read names it. */
function repoOf(full: string): { owner: string; name: string } {
  const [owner = "", name = ""] = full.split("/");
  return { owner, name };
}

/** The page params each repository is asked: its own page, or the merged page's end. */
function pageOf(s: Scope): { page: number; per_page: number } {
  return s.several
    ? { page: 1, per_page: s.page * s.per }
    : { page: s.page, per_page: s.per };
}

/** GitHub's /search/code body, with ours. */
export type CodeSearchBody = {
  total_count: number;
  incomplete_results: boolean;
  /** Ours: named repositories with code their index doesn't cover yet. */
  unindexed?: string[];
  /** Ours: files among those searched whose content isn't indexed, only their path. */
  path_only_files?: number;
  items: ReturnType<typeof itemShape>[];
};

/**
 * The page of code search `query` asks for, as GitHub's /search/code body. `client` makes the
 * reads: a page passes its own, which counts each and asks again on a fresh seal.
 */
export async function searchCode(
  deps: CodeSearchDeps,
  query: CodeSearchQuery,
  client: Pick<CodeClient, "read"> = codeClient,
): Promise<CodeSearchBody> {
  const s = scope(deps, query, "code");
  const [access, { repos, more }] = await Promise.all([
    deps.code(),
    searched(deps, s),
  ]);
  const answers = await Promise.all(
    repos.map(async (full) => ({
      full,
      r: await client.read(access, {
        repo: repoOf(full),
        action: "search",
        params: { q: s.text, ...s.forks, ...pageOf(s) },
      }),
    })),
  );
  const found: { full: string; a: SearchAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({
      full,
      a: answered(r, s.cannot, deps.viewer !== undefined),
    });
  const items = found
    .flatMap(({ full, a }) =>
      a.items.map((it) => ({ full, ref: a.indexed ?? "", it })),
    )
    .sort((x, y) =>
      y.it.score !== x.it.score
        ? y.it.score - x.it.score
        : x.full === y.full
          ? x.it.path < y.it.path
            ? -1
            : 1
          : x.full < y.full
            ? -1
            : 1,
    );
  const listed = s.several
    ? items.slice((s.page - 1) * s.per, s.page * s.per)
    : items;
  const pathOnly = found.reduce((n, { a }) => n + (a.path_only ?? 0), 0);
  const unindexed = found
    .filter(({ a }) => a.indexed === null && a.behind)
    .map(({ full }) => full);
  return {
    total_count: Math.min(
      found.reduce((n, { a }) => n + a.total_count, 0),
      MAX_RESULTS,
    ),
    incomplete_results: more || found.some(({ a }) => a.incomplete_results),
    ...(unindexed.length > 0 ? { unindexed } : {}),
    // Ours: files among those searched whose content isn't, only their path.
    ...(pathOnly > 0 ? { path_only_files: pathOnly } : {}),
    items: listed.map(({ full, ref, it }) =>
      itemShape(deps.origin, full, ref, it, query.textMatch),
    ),
  };
}

export interface CommitSearchQuery {
  /** `q`, `page`, `per_page`, `sort` and `order` as given; null when absent. */
  readonly q: string;
  readonly page: string | null;
  readonly perPage: string | null;
  readonly sort: string | null;
  readonly order: string | null;
}

type CommitAnswer = CodeActions["searchCommits"]["answer"];
type CommitItem = CommitAnswer["items"][number];

/** GitHub's /search/commits body. */
export type CommitSearchBody = {
  total_count: number;
  incomplete_results: boolean;
  items: ReturnType<typeof commitShape>[];
};

/**
 * The page of commit search `query` asks for, as GitHub's /search/commits body: each named
 * repository's own commit index (RepoService /code/searchCommits), one call a repository, merged
 * best match first, or by `sort`'s date. A repository whose history isn't wholly indexed yet makes
 * the answer `incomplete_results`.
 */
export async function searchCommits(
  deps: CodeSearchDeps,
  query: CommitSearchQuery,
  client: Pick<CodeClient, "read"> = codeClient,
): Promise<CommitSearchBody> {
  const sort =
    query.sort === null || query.sort === ""
      ? undefined
      : query.sort === "author-date" || query.sort === "committer-date"
        ? query.sort
        : invalid("sort must be author-date or committer-date");
  const order =
    query.order === null || query.order === ""
      ? "desc"
      : query.order === "asc" || query.order === "desc"
        ? query.order
        : invalid("order must be asc or desc");
  const s = scope(deps, query, "commit");
  const [access, { repos, more }] = await Promise.all([
    deps.code(),
    searched(deps, s),
  ]);
  const answers = await Promise.all(
    repos.map(async (full) => ({
      full,
      r: await client.read(access, {
        repo: repoOf(full),
        action: "searchCommits",
        params: {
          q: s.text,
          ...s.forks,
          ...(sort === undefined ? {} : { sort }),
          order,
          ...pageOf(s),
        },
      }),
    })),
  );
  const found: { full: string; a: CommitAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({
      full,
      a: answered(r, s.cannot, deps.viewer !== undefined),
    });
  const dir = order === "asc" ? 1 : -1;
  const dateOf = (it: CommitItem): number =>
    sort === "author-date" ? it.author.at : it.committer.at;
  const items = found
    .flatMap(({ full, a }) => a.items.map((it) => ({ full, it })))
    .sort((x, y) =>
      sort !== undefined && dateOf(x.it) !== dateOf(y.it)
        ? dir * (dateOf(x.it) - dateOf(y.it))
        : y.it.score !== x.it.score
          ? y.it.score - x.it.score
          : y.it.committer.at - x.it.committer.at,
    );
  const listed = s.several
    ? items.slice((s.page - 1) * s.per, s.page * s.per)
    : items;
  return {
    total_count: Math.min(
      found.reduce((n, { a }) => n + a.total_count, 0),
      MAX_RESULTS,
    ),
    incomplete_results: more || found.some(({ a }) => a.incomplete_results),
    items: listed.map(({ full, it }) => commitShape(deps.origin, full, it)),
  };
}

/**
 * `GET /api/v3/search/index/:owner/:repo` (ours): what the code index holds for a repository the
 * caller reads, so an agent can tell whether its push is searchable yet (`indexed` against the
 * commit it pushed). The Repo's own manifest, one call; 404 for one the caller can't read.
 */
export async function searchIndex(
  deps: Deps,
  owner: string,
  name: string,
): Promise<IndexBody> {
  const a = codeAnswered<IndexAnswer>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "searchIndex",
      params: {},
    }),
  );
  return indexShape(owner, name, a);
}

type IndexAnswer = CodeActions["searchIndex"]["answer"];
type IndexBody = Readonly<Record<string, unknown>>;

/** What a repository's code index holds, as `/api/v3/search/index` gives it. */
export function indexShape(
  owner: string,
  name: string,
  a: IndexAnswer,
): IndexBody {
  return {
    repository: owner + "/" + name,
    indexed: a.indexed,
    updated_at:
      a.updatedAt === null
        ? null
        : new Date(a.updatedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    segments: a.segments,
    documents: a.documents,
    bytes: a.bytes,
    stats: a.stats,
  };
}

/** A signature as GitHub's git commit names it. */
function signature(sig: CommitItem["author"]) {
  return {
    name: sig.name,
    email: sig.email,
    date: new Date(sig.at).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

/** One commit as GitHub's commit search item. */
function commitShape(origin: string, full: string, it: CommitItem) {
  const [owner = "", name = ""] = full.split("/");
  const api = origin + "/api/v3/repos/" + full;
  const html = origin + "/" + full;
  return {
    url: api + "/commits/" + it.oid,
    sha: it.oid,
    html_url: html + "/commit/" + it.oid,
    comments_url: api + "/commits/" + it.oid + "/comments",
    commit: {
      url: api + "/git/commits/" + it.oid,
      author: signature(it.author),
      committer: signature(it.committer),
      message: it.message,
      tree: { url: api + "/git/trees/" + it.tree, sha: it.tree },
      comment_count: 0,
    },
    // GitHub's accounts for the signatures: the index keeps names and emails, not accounts.
    author: null,
    committer: null,
    parents: it.parents.map((sha) => ({
      url: api + "/commits/" + sha,
      html_url: html + "/commit/" + sha,
      sha,
    })),
    repository: {
      name,
      full_name: full,
      html_url: html,
      url: api,
      owner: { login: owner },
    },
    score: it.score,
  };
}

/**
 * A repository's search answer, or the refusal as `cannot` says it, or the failure as its error.
 * `signedIn`: the caller has a credential. The code read answers a stranger's private or missing
 * repository as "auth" (git's prompt for credentials); search tells a stranger it's missing, as
 * the repository's pages do (docs/api/code.md, "Code search").
 */
function answered<T>(
  r: CodeAnswered<T> | CodeFailed | Refused,
  cannot: () => never,
  signedIn: boolean,
): T {
  if ("refused" in r) {
    // A credential that doesn't open is the caller's to fix, whatever it searched.
    if (r.refused === "auth" && signedIn)
      throw new HttpError({ status: 401, type: "auth", message: r.message });
    return cannot();
  }
  if (!r.ok) {
    const v = r.value;
    const message = "error" in v ? v.error : v.message;
    if (r.status === 422) return invalid(message);
    throw new HttpError({ status: r.status, type: "unavailable", message });
  }
  return r.value;
}

/** One match as GitHub's code search item (for web's code reads too). */
function itemShape(
  origin: string,
  full: string,
  ref: string,
  it: SearchAnswer["items"][number],
  textMatch: boolean,
) {
  const [owner = "", name = ""] = full.split("/");
  const api = origin + "/api/v3/repos/" + full;
  const path = it.path.split("/").map(encodeURIComponent).join("/");
  return {
    name: it.path.split("/").at(-1) ?? it.path,
    path: it.path,
    sha: it.sha,
    url: api + "/contents/" + path + "?ref=" + ref,
    git_url: api + "/git/blobs/" + it.sha,
    html_url: origin + "/" + full + "/blob/" + ref + "/" + path,
    score: it.score,
    language: it.language,
    repository: {
      name,
      full_name: full,
      html_url: origin + "/" + full,
      url: api,
      owner: { login: owner },
    },
    ...(it.content_indexed === false ? { path_only: true } : {}),
    ...(textMatch
      ? {
          // Ours: matching lines past those listed.
          ...(it.match_lines !== undefined && it.match_lines > it.matches.length
            ? { text_matches_omitted: it.match_lines - it.matches.length }
            : {}),
          text_matches: it.matches.map((m) => ({
            object_url: api + "/contents/" + path + "?ref=" + ref,
            object_type: "FileContent",
            property: "content",
            fragment: m.text,
            // Ours: the line the fragment is.
            line: m.line,
            matches: m.ranges.map(([s, e]) => ({
              text: m.text.slice(s, e),
              indices: [s, e] as [number, number],
            })),
          })),
        }
      : {}),
  };
}

// ---- issues and repositories, on repo's merged reads ----

/** GET /search/issues and /search/repositories as given: `q`, and the paging and order params. */
export interface MetaSearchQuery {
  readonly q: string;
  readonly page: string | null;
  readonly perPage: string | null;
  readonly sort: string | null;
  readonly order: string | null;
}

/**
 * A repository search in the ranked read's own order: best match, or the latest push first. Its
 * pages reach MAX_RESULTS by number; another sort or order keeps to the first MAX_PER_PAGE.
 */
export function rankedOrder(query: MetaSearchQuery): boolean {
  const sort = (query.sort ?? "").toLowerCase();
  return (sort === "" || sort === "updated") && (query.order ?? "") !== "asc";
}

/**
 * The page and its window: repo's merged reads page by cursor, so a page past the first is read
 * as the first `page × per` (at most MAX_PER_PAGE, one read) and cut here.
 */
function windowOf(
  query: MetaSearchQuery,
  deep: boolean,
): {
  readonly page: number;
  readonly per: number;
  readonly order: "asc" | "desc";
} {
  const page = positive(query.page, 1);
  const perPage = positive(query.perPage, PER_PAGE);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, MAX_PER_PAGE);
  if (query.q.trim() === "") return failed("missing", "q is missing.");
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  if (!deep && page * per > MAX_PER_PAGE)
    return invalid(
      "Only the first " +
        String(MAX_PER_PAGE) +
        " results of this search are available: narrow it with qualifiers",
    );
  const order =
    query.order === null || query.order === ""
      ? "desc"
      : query.order === "asc" || query.order === "desc"
        ? query.order
        : invalid("order must be asc or desc");
  return { page, per, order };
}

// ---- Pages past the first 100: where the next one resumes, behind a number ----
//
// A page read by number reads every result before it, so a deep one reads more rows the deeper it
// is. Repo's reads resume from a cursor instead, but clients that follow GitHub's Link header (gh,
// go-github) take only digits from its page=. So the Link's next page is a number naming where
// the read stopped, kept in api's KV namespace for KEPT_SECONDS. KV can lag a write read from
// another location for up to a minute; a page it can't find is refused, saying to start again,
// which a client that follows Link as it's given never meets unless it waits out the ten minutes.

/** A page asked for by its number past what one read holds: the pages after it are named only by the one before. */
const BY_LINK = `Only the first ${String(MAX_PER_PAGE)} results of a search can be asked for by page number: follow the Link header's next page for the rest`;

/** A page= that names where a page resumes: 15 digits, beyond any page counted (at most 1,000). */
const KEPT = /^[1-9]\d{14}$/;
/** How long a next page is kept. */
const KEPT_SECONDS = 600;

/** The body's next page: its kept number, null on the last; absent where it pages by number. */
export const NEXT: unique symbol = Symbol("next page");

/** A meta search's answer: GitHub's body, and where its next page is (not serialized). */
export type MetaBody = Readonly<Record<string, unknown>> & {
  readonly [NEXT]?: string | null;
};

/** Where a search's next page resumes, and what its first page found. */
interface KeptState {
  readonly q: string;
  readonly sort: string | null;
  readonly order: "asc" | "desc";
  /** The read's cursor after the last row listed. */
  readonly cursor: string;
  /** Results listed before it. */
  readonly at: number;
  readonly total: number;
  readonly incomplete: boolean;
  readonly withheld: readonly string[];
  /** The account that asked, null for a stranger: a kept page is its own. */
  readonly viewer?: number | null;
}

const isKept = (v: unknown): v is KeptState => {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.q === "string" &&
    (r.sort === null || typeof r.sort === "string") &&
    (r.order === "asc" || r.order === "desc") &&
    typeof r.cursor === "string" &&
    typeof r.at === "number" &&
    typeof r.total === "number" &&
    typeof r.incomplete === "boolean" &&
    Array.isArray(r.withheld) &&
    (r.viewer === null || typeof r.viewer === "number")
  );
};

/**
 * The page `token` names, for this same search by this same caller; 422 for any other, and 503 when
 * the store can't be read, since the number may still be good.
 */
async function keptOf(
  deps: Deps,
  token: string,
  query: MetaSearchQuery,
  sort: string | null,
  order: "asc" | "desc",
): Promise<{ readonly state: KeptState }> {
  let raw: string | null | undefined;
  try {
    raw = await deps.searchPages?.get("search/" + token);
  } catch (error) {
    console.warn(failureLine("search: a kept page couldn't be read", error));
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "This page couldn't be read just now: ask for it again",
    });
  }
  let state: unknown = null;
  try {
    state = raw === null || raw === undefined ? null : JSON.parse(raw);
  } catch {
    state = null;
  }
  if (
    !isKept(state) ||
    state.q !== query.q ||
    state.sort !== sort ||
    state.order !== order ||
    state.viewer !== (deps.viewer?.accountId ?? null)
  )
    return invalid(
      "This page isn't one this search gave, or was given over ten minutes ago: start again from page 1",
    );
  if (state.at >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  return { state };
}

/**
 * Keeps where the next page resumes; its number, or undefined when it couldn't be kept. A store that
 * fails never fails the search: this page's results are good without a next one.
 */
async function keep(
  deps: Deps,
  state: Omit<KeptState, "viewer">,
): Promise<string | undefined> {
  if (deps.searchPages === undefined) return undefined;
  const digits = crypto.getRandomValues(new Uint8Array(15));
  const token = Array.from(digits, (d, i) =>
    String(i === 0 ? 1 + (d % 9) : d % 10),
  ).join("");
  try {
    await deps.searchPages.put(
      "search/" + token,
      JSON.stringify({ ...state, viewer: deps.viewer?.accountId ?? null }),
      { expirationTtl: KEPT_SECONDS },
    );
  } catch (error) {
    console.warn(failureLine("search: the next page couldn't be kept", error));
    return undefined;
  }
  return token;
}

/** GitHub's issue search sorts: best match (none) and these. */
const ISSUE_SORTS = ["created", "updated", "comments"] as const;

/** The people qualifiers an issue query names, as IssueQuery holds them. */
const PEOPLE = [
  "author",
  "assignee",
  "requested",
  "mentions",
  "commenter",
  "involves",
  // user: or org:, the account owning the repository.
  "owner",
] as const;

const isMe = (login: string): boolean => login.toLowerCase() === "@me";

/** The logins an issue search's qualifiers name, for the directory: @me is the caller's, not a login. */
export const loginsIn = (q: IssueQuery): string[] =>
  PEOPLE.map((k) => q[k]).filter((l): l is string => l !== null && !isMe(l));

/**
 * An issue search's qualifiers as repo's reviews read narrows by them, with the matches counted.
 * `idOf` gives a login's account, null for one nobody has; undefined when such a login (or @me
 * signed out) means nothing can match.
 */
export function narrowOf(
  q: IssueQuery,
  viewerId: number | undefined,
  idOf: (login: string) => number | null,
): ReadsClient.ReviewsQuery["narrow"] | undefined {
  const ids = new Map<(typeof PEOPLE)[number], number>();
  for (const k of PEOPLE) {
    const login = q[k];
    if (login === null) continue;
    const id = isMe(login) ? (viewerId ?? null) : idOf(login);
    if (id === null) return undefined;
    ids.set(k, id);
  }
  return {
    authorId: ids.get("author"),
    involvedId: ids.get("assignee"),
    noAssignee: q.noAssignee ? true : undefined,
    requestedId: ids.get("requested"),
    mentionedId: ids.get("mentions"),
    commenterId: ids.get("commenter"),
    involvesId: ids.get("involves"),
    ownerId: ids.get("owner"),
    labels: q.labels.length > 0 ? q.labels : undefined,
    notLabels: q.notLabels.length > 0 ? q.notLabels : undefined,
    noLabel: q.noLabel ? true : undefined,
    milestone: q.milestone ?? undefined,
    noMilestone: q.noMilestone ? true : undefined,
    parent: q.parent?.number,
    type: q.issueType ?? undefined,
    hasParent: q.hasParent,
    typed: q.typed,
    subIssues: q.subIssues,
    blocked: q.blocked ? true : undefined,
    blocking: q.blocking ? true : undefined,
    merged: q.merged,
    draft: q.draft,
    base: q.base ?? undefined,
    review: q.review,
    status: q.status,
    // GitHub's search includes archived repositories unless archived: says otherwise.
    archived: q.archived ?? "any",
    in: q.in.length === 0 ? undefined : q.in,
    comments: q.comments,
    updated: q.updated,
    created: q.created,
    closed: q.closed,
    mergedAt: q.mergedAt,
    count: true,
  };
}

/**
 * GET /search/issues: issues and pull requests the caller reads, as web's search reads them (repo's
 * merged reviews, the query's qualifiers narrowing them, user: and org: to an owner's repositories),
 * newest update first, or by `sort` (or the query's own sort:), in repo's order where it has one
 * (readOrder) and over the window read where it hasn't. repo: names the repositories to look in, at most
 * MAX_REPO_QUALIFIERS, each read to the page's end and merged; a signed-in caller naming one it
 * can't read is GitHub's 422, a stranger's 404. A qualifier it can't apply is refused. A login the
 * directory doesn't know matches nothing. Calls: the names (1, when the query names any), each
 * repository's access (1, with repo:) and reviews (1), the issue blocked-by: or blocking: names (1
 * each), their authors and repositories (2).
 */
export async function searchIssues(
  deps: Deps,
  query: MetaSearchQuery,
): Promise<MetaBody> {
  const q = issueQuery(query.q, { filter: "all", kind: null, state: "all" });
  // The sort and order parameters, or the query's own sort: without them.
  const given = query.sort === null || query.sort === "" ? null : query.sort;
  const by =
    given === null
      ? q.sort?.by
      : (ISSUE_SORTS.find((s) => s === given) ??
        invalid("sort must be created, updated or comments"));
  const sort = by ?? null;
  const asked: MetaSearchQuery =
    given === null && q.sort !== undefined
      ? { ...query, order: q.sort.direction }
      : query;
  // An order repo reads in resumes where a page ended: any but null.
  const reading = readOrder(
    by === undefined
      ? undefined
      : { by, direction: asked.order === "asc" ? "asc" : "desc" },
    q.repo !== null,
  );
  const ownOrder = reading !== null;
  const token =
    query.page !== null && KEPT.test(query.page) ? query.page : null;
  const { page, per, order } = windowOf(
    token === null ? asked : { ...asked, page: null },
    ownOrder,
  );
  const kept =
    token === null ? null : await keptOf(deps, token, query, sort, order);
  const named0 = [
    ...new Set(parse(query.q).repos.map((r) => r?.toLowerCase() ?? null)),
  ];
  // parent-issue: reads its parent's repository alone (a sub-issue is in it): with a repo: that
  // isn't that one, nothing matches.
  const parentRepo = q.parent?.repo.toLowerCase() ?? null;
  if (parentRepo !== null && named0.some((r) => r !== parentRepo))
    return {
      total_count: 0,
      incomplete_results: false,
      items: [],
      [NEXT]: null,
    };
  const repos = parentRepo === null ? named0 : [parentRepo];
  if (repos.length > MAX_REPO_QUALIFIERS)
    return failed(
      "invalid",
      "A search takes at most " +
        String(MAX_REPO_QUALIFIERS) +
        " repo: qualifiers.",
    );
  const cannot = (): never => {
    if (deps.viewer === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return failed("invalid", CANNOT);
  };
  const named = repos.map((r) => {
    const [owner = "", name = ""] = (r ?? cannot()).split("/");
    return { owner, name };
  });
  applied(q.ignored);
  const logins = loginsIn(q);
  const none = {
    total_count: 0,
    incomplete_results: false,
    items: [],
    [NEXT]: null,
  };
  // The issues blocked-by: and blocking: name are in repositories too, only not ones to search.
  const links = linksNamed(q);
  const found =
    logins.length > 0 || named.length > 0 || links.length > 0
      ? await reposAndLogins(
          deps.directory,
          [...named, ...links.map((l) => repoOf(l.repo))],
          logins,
        )
      : undefined;
  const [searched, linked] = [
    (found?.repos ?? []).slice(0, named.length),
    (found?.repos ?? []).slice(named.length),
  ];
  // An old name and the new one are one repository.
  const repoIds = [...new Set(searched.map((r) => r?.id ?? cannot()))];
  if (repoIds.length > MAX_ISSUE_REPOS)
    return failed(
      "invalid",
      "An issue search reads at most " +
        String(MAX_ISSUE_REPOS) +
        " repositories.",
    );
  // Each Repo decides whether the caller reads it: its refusal is the search's.
  const reads = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return cannot();
      throw error;
    }
  };
  const [among] = await Promise.all([
    linkedIssues(q, async (issue, side) => {
      const repoId = linked[links.indexOf(issue)]?.id ?? cannot();
      const page = IssuesClient.listDependencies(
        deps.collab,
        repoId,
        issue.number,
        side,
        { limit: LINKED_LIMIT },
      );
      return { repoId, found: await reads(page) };
    }),
    ...repoIds.map((repoId) => reads(deps.repo.get({ repoId }))),
  ]);
  const narrow = narrowOf(
    q,
    deps.viewer?.accountId,
    (login) =>
      found?.accounts.get(login.toLowerCase())?.id ??
      found?.agents.get(login.toLowerCase())?.id ??
      // What a retired agent wrote, and what's still assigned to it, is found by its name.
      found?.retired.get(login.toLowerCase())?.id ??
      null,
  );
  if (narrow === undefined || among?.length === 0) return none;
  // Issues all in one repository are found there, whether or not its owner's lists are the caller's.
  const oneRepo = among === undefined ? undefined : oneRepoOf(among);
  // One read in its own order resumes where the page ended: each page reads its own rows, however
  // deep. Two repositories' reads merged here can't, so they keep to the first MAX_PER_PAGE.
  const resumable = ownOrder && repoIds.length <= 1;
  if (!resumable && (kept !== null || page * per > MAX_PER_PAGE))
    return invalid(
      "Only the first " +
        String(MAX_PER_PAGE) +
        " results of this search are available: narrow it with qualifiers",
    );
  if (kept === null && page * per > MAX_PER_PAGE) return invalid(BY_LINK);
  const per1 = kept === null ? per : Math.min(per, MAX_RESULTS - kept.state.at);
  // A sort the read has no order for orders the window read, so the window is
  // every result there can be (MAX_PER_PAGE), not just this page's end: with per_page=1 and
  // sort=comments, the first item is the most commented of them all, not the newest.
  const resorted = !ownOrder;
  const window = resorted ? MAX_PER_PAGE : kept === null ? page * per : per1;
  const reviewsIn = (repoId: number | null) =>
    ReadsClient.reviews(deps.reads, {
      filter: q.filter,
      state: q.state,
      kind: q.kind,
      q: q.words,
      repoId,
      narrow: {
        ...narrow,
        among,
        count: kept === null,
        order: reading ?? undefined,
      },
      cursor: kept?.state.cursor ?? null,
      limit: window,
    });
  const answers = await Promise.all(
    repoIds.length === 0
      ? [reviewsIn(oneRepo ?? null)]
      : repoIds.map(reviewsIn),
  );
  const dir = order === "asc" ? 1 : -1;
  const keyOf = (e: (typeof answers)[number]["reviews"][number]): number =>
    sort === "created"
      ? e.createdAt
      : sort === "comments"
        ? e.comments
        : e.updatedAt;
  // Each read is its repository's first in the order, to the page's end: the first of them all are
  // among them. One read is in order already.
  const read =
    answers.length === 1
      ? (answers[0]?.reviews ?? [])
      : answers
          .flatMap((a) => a.reviews)
          .sort((a, b) =>
            reading === undefined || reading === null
              ? b.updatedAt - a.updatedAt
              : dir * (keyOf(a) - keyOf(b)),
          )
          .slice(0, window);
  const sorted = resorted
    ? [...read].sort((a, b) => dir * (keyOf(a) - keyOf(b)))
    : read;
  const listed =
    kept === null ? sorted.slice((page - 1) * per, page * per) : sorted;
  const total =
    kept?.state.total ??
    answers.reduce((n, a) => n + (a.total?.count ?? a.reviews.length), 0);
  const withheld = [
    ...new Set([
      ...(kept?.state.withheld ?? []),
      ...answers.flatMap((a) => a.withheld ?? []),
    ]),
  ];
  const incomplete =
    kept?.state.incomplete === true ||
    answers.some(
      (a) =>
        a.total?.capped === true ||
        (a.omitted ?? 0) > 0 ||
        a.incomplete === true ||
        a.heldTo !== undefined,
    ) ||
    (sorted !== read && total > read.length);
  // Where the next page starts: the read's cursor, after this page's last row.
  const at = (kept?.state.at ?? (page - 1) * per) + listed.length;
  const resume = resumable ? (answers[0]?.cursor ?? null) : null;
  const more = resume !== null && at < MAX_RESULTS;
  const keptNext = more
    ? await keep(deps, {
        q: query.q,
        sort,
        order,
        cursor: resume,
        at,
        total,
        incomplete,
        withheld,
      })
    : undefined;
  const next = resumable ? (keptNext ?? null) : undefined;
  const [people, names] = await Promise.all([
    namedByIds(
      deps.directory,
      listed.map((e) => e.authorId),
    ),
    reposByIds(
      deps.directory,
      listed.map((e) => e.repoId),
    ),
  ]);
  return {
    total_count: Math.min(total, MAX_RESULTS),
    // A sort the read has no order for orders only the window read: said so when more matched. So is
    // a next page that couldn't be kept, or this one would look like the last.
    incomplete_results: incomplete || (more && keptNext === undefined),
    ...(next === undefined ? {} : { [NEXT]: next }),
    // githost's own: a search that finds nothing for want of a permission isn't taken for "none".
    ...(withheld.length === 0 ? {} : { withheld }),
    items: listed.flatMap((e) => {
      const r = names.get(e.repoId);
      if (r === undefined) return [];
      const agent = people.agents.get(e.authorId);
      const account = people.accounts.get(e.authorId);
      return [
        issueShape(deps.origin, r, e, {
          login: agent?.login ?? account?.login ?? "ghost",
          id: e.authorId,
          type: agent !== undefined ? "Bot" : "User",
          // A Bot's owner, as GET /users/:login shows it (a stranger's answer drops it).
          ...(agent === undefined
            ? {}
            : { agent_owner: { login: agent.owner, type: agent.ownerType } }),
        }),
      ];
    }),
  };
}

type Listed = ReadsClient.ReviewsAnswer["reviews"][number];

/** One issue or pull request as GitHub's issue search item. */
function issueShape(
  origin: string,
  r: DirectoryRepo,
  e: Listed,
  user: {
    readonly login: string;
    readonly id: number;
    readonly type: string;
    readonly agent_owner?:
      | { readonly login: string; readonly type: string }
      | undefined;
  },
): Readonly<Record<string, unknown>> {
  const full = r.owner + "/" + r.name;
  const api = origin + "/api/v3/repos/" + full;
  const html = origin + "/" + full;
  const iso = (ms: number): string =>
    new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const pull = e.kind === "pull";
  return {
    id: issueId(r.id, e.number),
    url: api + "/issues/" + String(e.number),
    repository_url: api,
    labels_url: api + "/issues/" + String(e.number) + "/labels{/name}",
    comments_url: api + "/issues/" + String(e.number) + "/comments",
    html_url: html + (pull ? "/pull/" : "/issues/") + String(e.number),
    node_id: nodeId(
      pull ? "PullRequest" : "Issue",
      { id: r.id, owner: r.owner, name: r.name },
      e.number,
    ),
    number: e.number,
    title: e.title,
    user: {
      login: user.login,
      id: user.id,
      type: user.type,
      ...(user.agent_owner === undefined
        ? {}
        : { agent_owner: user.agent_owner }),
    },
    labels: e.labels.map((l) => ({ name: l.name, color: l.color })),
    state: e.state === "open" ? "open" : "closed",
    locked: false,
    assignees: [],
    comments: e.comments,
    created_at: iso(e.createdAt),
    updated_at: iso(e.updatedAt),
    closed_at: e.closedAt === null ? null : iso(e.closedAt),
    // Left out where the index hasn't been told it: NONE would call its author a stranger.
    ...(e.authorRelation === null
      ? {}
      : { author_association: ASSOCIATION[e.authorRelation] }),
    ...(pull
      ? {
          draft: e.pull?.draft ?? false,
          pull_request: {
            url: api + "/pulls/" + String(e.number),
            html_url: html + "/pull/" + String(e.number),
            merged_at: e.mergedAt === null ? null : iso(e.mergedAt),
          },
        }
      : {}),
    body: null,
    score: 1,
  };
}

/**
 * GET /search/repositories: every public repository and the caller's own, as web's search reads
 * them (repo's merged reads, rank=bm25: BM25 over the public corpus, the exact name first), with
 * in:, user: and org:, topic:, and pushed:; sort=updated is the latest push first. GitHub's other sorts
 * (stars, forks, help-wanted-issues) have nothing here to order by: best match, said so as
 * incomplete. Calls: the search (1), the owners (1), and with no words to rank, the kept page read
 * and the next one kept (2).
 */
export async function searchRepositories(
  deps: Deps,
  query: MetaSearchQuery,
): Promise<MetaBody> {
  const asked =
    query.sort === null || query.sort === "" ? null : query.sort.toLowerCase();
  if (
    asked !== null &&
    asked !== "updated" &&
    asked !== "stars" &&
    asked !== "forks" &&
    asked !== "help-wanted-issues"
  )
    return invalid("sort must be stars, forks, help-wanted-issues or updated");
  const token =
    query.page !== null && KEPT.test(query.page) ? query.page : null;
  const { page, per, order } = windowOf(
    token === null ? query : { ...query, page: null },
    rankedOrder(query),
  );
  const parsed = repoQuery(query.q);
  applied(parsed.ignored);
  const q = await mine(deps, parsed);
  if (q === NOBODY)
    return await repositoriesBody(deps, [], { total: 0, incomplete: false });
  const updated = asked === "updated" || q.sort === "updated";
  // Repo ranks what has words or a topic, and pages that by offset. Anything else it reads in its
  // own order by cursor, which no page number reaches: so past the first MAX_PER_PAGE, the Link's
  // next page is a kept number naming where the read stopped, as issue search's is.
  const ranks = rankedOrder(query) && (q.topic !== null || rankable(q.words));
  const resumable = rankedOrder(query) && !ranks;
  if (!resumable && token !== null)
    return invalid(
      "This page isn't one this search gave, or was given over ten minutes ago: start again from page 1",
    );
  if (resumable && token === null && page * per > MAX_PER_PAGE)
    return invalid(BY_LINK);
  const kept =
    token === null ? null : await keptOf(deps, token, query, asked, order);
  if (kept !== null) {
    const per1 = Math.min(per, MAX_RESULTS - kept.state.at);
    const answer = await ReadsClient.search(deps.reads, {
      q: q.words,
      narrow: narrowed(q, false),
      cursor: kept.state.cursor,
      limit: per1,
      rank: "bm25",
      ...(updated ? { sort: "updated" } : {}),
    });
    return await repositoriesBody(deps, answer.repos, {
      total: kept.state.total,
      incomplete: kept.state.incomplete || (answer.omitted ?? 0) > 0,
      next: await nextKept(deps, query, asked, order, {
        cursor: answer.cursor,
        at: kept.state.at + answer.repos.length,
        total: kept.state.total,
        incomplete: kept.state.incomplete,
      }),
    });
  }
  const answer = await ReadsClient.search(deps.reads, {
    q: q.words,
    narrow: narrowed(q, true),
    // The ranked read pages by offset over the candidates its stores walk, which are as many on a
    // deep page as on the first: so each page reads its own. Any other reads the window to this
    // page's end, at most MAX_PER_PAGE.
    ...(ranks
      ? {
          cursor: page === 1 ? null : "r" + String((page - 1) * per),
          limit: per,
        }
      : { cursor: null, limit: page * per }),
    rank: "bm25",
    ...(updated ? { sort: "updated" } : {}),
  });
  const read =
    updated && order === "asc" ? [...answer.repos].reverse() : answer.repos;
  const listed = ranks ? read : read.slice((page - 1) * per, page * per);
  const total = answer.total?.count ?? answer.repos.length;
  const incomplete =
    answer.total?.capped === true ||
    (answer.omitted ?? 0) > 0 ||
    (asked !== null && asked !== "updated") ||
    (updated && order === "asc" && total > answer.repos.length);
  return await repositoriesBody(deps, listed, {
    total,
    incomplete,
    ...(resumable
      ? {
          next: await nextKept(deps, query, asked, order, {
            cursor: answer.cursor,
            at: (page - 1) * per + listed.length,
            total,
            incomplete,
          }),
        }
      : {}),
  });
}

/** A repository search whose owner owns nothing: an owned agent's @me. */
const NOBODY = "nobody";

/**
 * user:@me or org:@me as the caller's own login (directory, at most 2 calls); a stranger's is a 422.
 * An owned agent owns no repositories (it creates in its owner's account), so its @me is NOBODY.
 */
async function mine(
  deps: Deps,
  q: ReturnType<typeof repoQuery>,
): Promise<ReturnType<typeof repoQuery> | typeof NOBODY> {
  if (q.owner !== "@me") return q;
  if (deps.viewer === undefined)
    return failed("invalid", "@me is whoever is signed in: sign in to use it.");
  const me = await accountsByIds(deps.directory, [deps.viewer.accountId]);
  const login = me.get(deps.viewer.accountId)?.login;
  return login === undefined ? NOBODY : { ...q, owner: login };
}

/** Whether repo ranks `words`: it has terms as the stores index them (too many is repo's 400). */
function rankable(words: string): boolean {
  try {
    return termsOf(words).length > 0;
  } catch (error) {
    if (error instanceof RangeError) return true;
    throw error;
  }
}

/** A repository query's narrowing as repo's search takes it, counted on the first page. */
function narrowed(
  q: ReturnType<typeof repoQuery>,
  count: boolean,
): ReadsClient.SearchQuery["narrow"] {
  return {
    ...(q.in === undefined ? {} : { in: q.in }),
    ...(q.owner === null ? {} : { owner: q.owner }),
    ...(q.topic === null ? {} : { topic: q.topic }),
    ...(q.pushed === undefined ? {} : { pushed: q.pushed }),
    ...(count ? { count: true } : {}),
  };
}

/**
 * The kept number of the page after one a repository search read by cursor, null on the last (or
 * when it couldn't be kept, which says the results are incomplete only by stopping there).
 */
async function nextKept(
  deps: Deps,
  query: MetaSearchQuery,
  sort: string | null,
  order: "asc" | "desc",
  at: {
    readonly cursor: string | null;
    readonly at: number;
    readonly total: number;
    readonly incomplete: boolean;
  },
): Promise<string | null> {
  if (at.cursor === null || at.at >= MAX_RESULTS) return null;
  return (
    (await keep(deps, {
      q: query.q,
      sort,
      order,
      cursor: at.cursor,
      at: at.at,
      total: at.total,
      incomplete: at.incomplete,
      withheld: [],
    })) ?? null
  );
}

/** A repository search's body: GitHub's, with its next page where it pages by a kept number. */
async function repositoriesBody(
  deps: Deps,
  listed: ReadsClient.SearchAnswer["repos"],
  found: {
    readonly total: number;
    readonly incomplete: boolean;
    readonly next?: string | null;
  },
): Promise<MetaBody> {
  const owners = await accountsByIds(
    deps.directory,
    listed.map((r) => r.ownerId),
  );
  const iso = (ms: number | null): string | null =>
    ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    total_count: Math.min(found.total, MAX_RESULTS),
    incomplete_results: found.incomplete,
    items: listed.map((r) => {
      const o = owners.get(r.ownerId);
      const owner: Account = {
        id: r.ownerId,
        login: r.ownerLogin,
        type: o?.type ?? "User",
      };
      return {
        ...repoMinimalShape(r, {
          origin: deps.origin,
          owner,
          cloneUrl: cloneUrl(deps.origin, r.ownerLogin, r.name),
        }),
        description: r.description,
        topics: r.topics,
        fork: r.parentId !== null,
        created_at: iso(r.createdAt),
        updated_at: iso(r.updatedAt),
        pushed_at: iso(r.pushedAt),
        default_branch: r.defaultBranch,
        open_issues_count: r.openPulls,
        score: 1,
      };
    }),
    ...(found.next === undefined ? {} : { [NEXT]: found.next }),
  };
}

/** A wiki page as GET /search/wikis answers it. */
function wikiShape(
  origin: string,
  p: ReadsClient.WikiPage,
): Readonly<Record<string, unknown>> {
  const full = p.ownerLogin + "/" + p.repoName;
  const html = origin + "/" + full;
  return {
    name: p.name,
    path: p.path,
    title: p.title,
    title_ranges: p.titleRanges,
    html_url: html + "/wiki/" + encodeURIComponent(p.name),
    repository: {
      id: p.repoId,
      name: p.repoName,
      full_name: full,
      private: p.visibility !== "public",
      visibility: p.visibility,
      html_url: html,
    },
    lines: p.lines,
  };
}

/**
 * GET /search/wikis, githost's own: the pages that say `q` in every wiki the caller reads (repo's merged
 * reads, which decide it), best first, to the first 100. There's no count, since one would tell of
 * pages the caller can't read. Calls: the search (1).
 */
export async function searchWikis(
  deps: Pick<Deps, "origin" | "reads">,
  query: Pick<MetaSearchQuery, "q" | "page" | "perPage">,
): Promise<{
  readonly body: Readonly<Record<string, unknown>>;
  readonly page: number;
  readonly perPage: number;
  readonly more: boolean;
}> {
  const page = positive(query.page, 1);
  const perPage = positive(query.perPage, PER_PAGE);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  if (query.q.trim() === "") return failed("missing", "q is missing.");
  const q = wikiQuery(query.q);
  applied(q.ignored);
  const per = Math.min(perPage, MAX_PER_PAGE);
  const answer = await ReadsClient.searchWikis(deps.reads, {
    q: q.words,
    in: q.in,
    ...(q.owner === null ? {} : { owner: q.owner }),
    page,
    perPage: per,
  });
  return {
    page,
    perPage: per,
    more: answer.more,
    body: {
      // An owner not asked, or one that didn't answer: never that a page was left out.
      incomplete_results:
        answer.incomplete === true || answer.omitted !== undefined,
      ...(answer.withheld === undefined ? {} : { withheld: answer.withheld }),
      items: answer.pages.map((p) => wikiShape(deps.origin, p)),
    },
  };
}
