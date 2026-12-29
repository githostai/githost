// /api/graphql's only way to data (graphql-ops.ts): the repositories a request names, opened once,
// and one typed read or write per source (graphql-sources.ts), each a fixed number of subrequests.
// Every call goes to a Domain on the caller's seal, which decides what the caller may read or do;
// nothing here decides access. Reads are memoized per request (a source runs at most once for the
// same arguments), writes always run, and the plan (graphql-plan.ts) bounds how many distinct
// calls a query can make before any of them runs.
import { authorIds, editorIds } from "@githost/github-shapes/people";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  reposNamesIdsAndLogins,
  type DirectoryRepo,
} from "@githost/directory/read";
import type { Team } from "@githost/github-shapes/orgs";
import type { Account } from "@githost/github-shapes/users";
import { isUnanswered } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { MAX_VERSIONS_LIMIT, type VersionListed } from "@githost/lib/versions";
import type * as Ci from "@githost/repo/ci";
import * as CiClient from "@githost/repo/ci-client";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import * as MergeClient from "@githost/repo/merge-client";
import type * as MergeQueue from "@githost/repo/merge-queue";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import type * as Protection from "@githost/repo/protection";
import { readRules } from "@githost/repo/protection-client";
import type * as Pulls from "@githost/repo/pulls";
import * as PullsClient from "@githost/repo/pulls-client";
import type * as Refs from "@githost/repo/refs";
import * as RefsClient from "@githost/repo/refs-client";
import type * as Repo from "@githost/repo/repo";
import { LINKS_ELSEWHERE } from "./graphql-sources.ts";
import {
  readable as readReadable,
  reviews as readReviews,
  type ReadableAnswer,
  type ReviewsAnswer,
} from "@githost/repo/reads";
import * as RestCollaborators from "@githost/rest/collaborators";
import * as RestCommits from "@githost/rest/commits";
import type { Deps } from "@githost/rest/deps";
import {
  mentionsOf,
  namesAfter,
  namesOf,
  type MentionsIn,
  type Names,
} from "@githost/rest/names";
import { MAX_OTHER_REPOS, readable } from "@githost/rest/issues";
import * as RestPulls from "@githost/rest/pulls";
import * as RestRepos from "@githost/rest/repos";
import { narrowOf } from "@githost/rest/search";
import { LINKED_LIMIT, linkedIssues } from "@githost/rest/search-linked";
import { teamsSeen } from "@githost/rest/teams";
import { readOrder, type IssueQuery } from "@githost/rest/search-query";
import type * as Releases from "@githost/repo/releases";
import * as ReleasesClient from "@githost/repo/releases-client";
import {
  issueTypes as listIssueTypes,
  listRepos as listTenantRepos,
  teamsBySlug,
  type Directory,
  type IssueTypes,
} from "@githost/repo/tenant";

/** A page of an organization's teams. */
type GraphqlTeams = Awaited<ReturnType<typeof teamsBySlug>>;

/** A repository the request reads: one it opened, or one its issues link to. */
type GraphqlRepo = GraphqlOpened | GraphqlOtherRepo;

/** A repository the request opened: its directory row and the Repo's answer on the caller's seal. */
interface GraphqlOpened {
  readonly dir: DirectoryRepo;
  readonly view: Repo.View;
}

/** The order a page of labels is read in (GraphQL's LabelOrder). */
interface GraphqlLabelOrder {
  readonly sort: "name" | "created";
  readonly direction: "asc" | "desc";
}

/** A repository a request names: by `owner/name` (an argument, a `repo:` qualifier) or by id (a node id). */
type GraphqlRepoAsk =
  | { readonly kind: "name"; readonly owner: string; readonly name: string }
  | { readonly kind: "id"; readonly id: number };

/** The repositories a request named, opened: a name or id the caller can't read is absent. */
interface GraphqlScopes {
  readonly byName: ReadonlyMap<string, GraphqlOpened>;
  readonly byId: ReadonlyMap<number, GraphqlOpened>;
}

/** An issue in another repository that a link names, read there as the caller, and that repository. */
interface GraphqlLinked {
  readonly scope: GraphqlRepo;
  readonly issue: Issues.Val;
}

/** One read of who reacted, gathering what one place in the query asks until it's sent. */
interface GraphqlReactorsRead {
  readonly things: Map<
    string,
    { readonly subject: "issue" | "issue-comment"; readonly id: number }
  >;
  most: number;
  sent: boolean;
  readonly answer: Promise<Named<Issues.Reactors>>;
}

/**
 * A link's issue; null for one the caller can't open, `unread` past what one request reads, or `silent` where
 * its repository didn't answer.
 */
type GraphqlLinkRead = GraphqlLinked | "unread" | "silent" | null;

/** A link to read: an issue elsewhere, and for a parent the sub-issue its end must list. */
interface GraphqlLink {
  readonly to: Issues.Elsewhere;
  readonly parentOf: Issues.Elsewhere | null;
  readonly answer: (found: GraphqlLinkRead) => void;
  readonly fail: (error: unknown) => void;
}

/**
 * One `search` in a request: what it asks, and which of its repository's lists its results are in.
 * With no repository, it's across all the caller reads, and its results are what the search has.
 */
interface GraphqlSearchAsk {
  readonly query: string;
  readonly q: IssueQuery;
  readonly repo: { readonly owner: string; readonly name: string } | null;
  readonly first: number;
  readonly after: string | null;
  readonly pulls: boolean;
  readonly issues: boolean;
}

/** What makes two searches one read: the same question, from the same place. */
const searchKey = (
  s: Pick<GraphqlSearchAsk, "query" | "first" | "after">,
): string => JSON.stringify([s.query, s.first, s.after]);

/** An issue or a pull request a search found, as its repository's lists give it. */
type GraphqlFound =
  | { readonly kind: "pull"; readonly pull: Pulls.Listed }
  | { readonly kind: "issue"; readonly issue: Issues.Val }
  | {
      readonly kind: "across";
      readonly entry: ReviewsAnswer["reviews"][number];
      readonly scope: GraphqlOtherRepo;
    };

/** One search's page, newest update first. */
interface GraphqlSearchPage {
  readonly items: readonly GraphqlFound[];
  readonly next: string | null;
  /** The matches, counted on the first page (and carried in its cursors). */
  readonly total: number;
}

/** The request's searches, and the names all their results need. */
interface GraphqlSearches {
  readonly pages: ReadonlyMap<string, GraphqlSearchPage>;
  readonly names: Names;
}

/** A read's value and the names its ids resolve to (one directory batch with it). */
interface Named<T> {
  readonly value: T;
  readonly names: Names;
}

/** Why a field failed, in GitHub's GraphQL error types. */
type GqlFailType = "NOT_FOUND" | "FORBIDDEN" | "UNPROCESSABLE" | "INTERNAL";

/** Thrown into a resolver when a Domain refuses or fails: GraphQL errors carry `type`. */
class GqlFail extends Error {
  readonly type: GqlFailType;
  constructor(type: GqlFailType, message: string) {
    super(message);
    this.name = "GqlFail";
    this.type = type;
  }
}

/** A Domain's refusal as a GraphQL failure; anything but an HttpError is rethrown. */
function failOf(error: unknown): GqlFail {
  if (error instanceof GqlFail) return error;
  if (!(error instanceof HttpError)) throw error;
  const or = (fallback: string): string =>
    error.message === "" ? fallback : error.message;
  if (error.status === 404 || error.status === 401)
    return new GqlFail("NOT_FOUND", or("Not Found"));
  if (error.status === 403) return new GqlFail("FORBIDDEN", or("Forbidden"));
  if (error.status >= 400 && error.status < 500)
    return new GqlFail("UNPROCESSABLE", or("Unprocessable"));
  const failed = new GqlFail(
    "INTERNAL",
    or("Something went wrong while executing your query."),
  );
  // What postGraphql tells a call nobody answered by.
  failed.cause = error;
  return failed;
}

/** `p`, its HttpError turned into a GqlFail. */
async function failing<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (error) {
    throw failOf(error);
  }
}

/** A name's map key: GitHub's names match without regard to case. */
const nameKey = (owner: string, name: string): string =>
  (owner + "/" + name).toLowerCase();

/** The ids an issue (or a pull's issue part) names. */
const issueIds = (i: Issues.Val): number[] => [
  ...authorIds(i.author),
  ...editorIds(i.edited),
  ...authorIds(i.closedBy),
  ...i.assignees,
  ...(i.milestone === null ? [] : authorIds(i.milestone.creator)),
];

/** The ids a comment in a conversation names: who wrote it, and who last edited it. */
const commentIds = (c: Issues.CommentVal): number[] => [
  ...authorIds(c.author),
  ...editorIds(c.edited),
];

/** The ids a pull names: its issue part, who merged it, its reviewers, its auto-merge's enabler. */
const pullIds = (p: Pulls.Stored): number[] => [
  ...issueIds(p.issue),
  ...authorIds(p.merged?.by ?? null),
  ...p.requestedReviewers,
];

/** The ids a listed pull names: its own, and its status's auto-merge and reviewers. */
const listedIds = (p: Pulls.Listed): number[] => [
  ...pullIds(p),
  ...authorIds(p.status?.autoMerge?.enabledBy ?? null),
  ...(p.status?.verdicts.items ?? []).flatMap((v) => authorIds(v.author)),
];

/** The repository a pull's head is in, when it's another (a fork's). */
const forkIdsOf = (repoId: number, p: Pulls.Stored): number[] =>
  p.head.repoId === repoId ? [] : [p.head.repoId];

/**
 * A search's `after`: the reviews read's own cursor, with the total its first page counted (only a
 * first page counts). One that isn't ours is refused.
 */
function searchCursor(after: string | null): {
  readonly from: string | null;
  readonly total: number | undefined;
} {
  if (after === null) return { from: null, total: undefined };
  const m = /^S(\d+):(.+)$/.exec(after);
  if (m === null)
    throw new GqlFail(
      "UNPROCESSABLE",
      "`" + after + "` isn't a search's cursor.",
    );
  return { from: m[2] ?? null, total: Number(m[1]) };
}

/** At most this many repositories open per request (graphql-plan.ts MAX_REPOS keeps it so). */
const MAX_OPEN = 100;

/** One source's reads in a request, by their arguments' key: each runs once. */
class Memo<T> {
  private readonly reads = new Map<string, Promise<T>>();
  once(key: string, read: () => Promise<T>): Promise<T> {
    const had = this.reads.get(key);
    if (had !== undefined) return had;
    const p = failing(read());
    this.reads.set(key, p);
    return p;
  }
}

/** The request's data: its Deps on the caller's seal, the repositories opened once, reads memoized. */
class GraphqlData {
  private readonly issueReads = new Memo<Named<Issues.Val>>();
  private readonly issueLists = new Memo<Named<Issues.List<Issues.Val>>>();
  private readonly pullLists = new Memo<Named<Issues.List<Pulls.Listed>>>();
  private readonly commentPages = new Memo<
    Named<Repo.Page<Issues.CommentVal>>
  >();
  private readonly closings = new Memo<Named<Issues.Closing>>();
  private readonly families = new Memo<Issues.Family>();
  private readonly reactorReads = new Map<string, GraphqlReactorsRead>();
  private reactorsSent = 0;
  private readonly editReads = new Memo<Named<
    readonly VersionListed[]
  > | null>();
  private readonly commentTails = new Memo<
    Named<readonly Issues.CommentVal[]>
  >();
  private readonly pullViews = new Memo<Named<Pulls.View>>();
  private readonly reviewPages = new Memo<Named<Repo.Page<Pulls.ReviewVal>>>();
  private readonly draftReads = new Memo<Named<Pulls.ReviewVal | undefined>>();
  private readonly reviewReads = new Memo<Named<Pulls.ReviewVal>>();
  private readonly threadPages = new Memo<Named<Pulls.ReviewThreadsPage>>();
  private readonly rollups = new Memo<Ci.Rollup>();
  private readonly searchReads = new Memo<GraphqlSearches>();
  /** The accounts the plan's `logins` name, by lower-cased login, from the batch that opened the repositories. */
  private searched: ReadonlyMap<string, number> = new Map();
  private readonly queues = new Memo<Named<MergeQueue.QueueVal>>();
  private readonly logins = new Memo<ReadonlyMap<string, number>>();
  private readonly forkViews = new Memo<Repo.View | null>();
  private readonly others = new Memo<GraphqlOtherRepo | null>();
  private othersWaiting: {
    readonly repoId: number;
    readonly answer: (o: GraphqlOtherRepo | null) => void;
    readonly fail: (error: unknown) => void;
  }[] = [];
  private readonly labelPages = new Memo<Repo.Page<Issues.LabelVal>>();
  private readonly refPages = new Memo<Refs.ListPage>();
  private readonly assignablePages = new Memo<Repo.Page<Account>>();
  private readonly labelReads = new Memo<Issues.LabelVal | null>();
  private readonly labelPicks = new Memo<Issues.Picker<Issues.LabelVal>>();
  private readonly milestonePages = new Memo<Repo.Page<Issues.MilestoneVal>>();
  private readonly ruleReads = new Memo<readonly Protection.Val[]>();
  private readonly typeReads = new Memo<readonly IssueTypes.Val[]>();
  private readonly teamPages = new Memo<GraphqlTeams>();
  private askedTeams:
    | {
        readonly of: GraphqlRepo["dir"];
        readonly ids: Set<number>;
        readonly names: Promise<ReadonlyMap<number, Team>>;
      }
    | undefined;
  private readonly totals = new Memo<number>();
  private readonly filePages = new Memo<
    Awaited<ReturnType<typeof RestCommits.listPullFiles>>
  >();
  private readonly commitLists = new Memo<GraphqlPullCommits>();
  private readonly logs = new Memo<GraphqlLog>();
  private readonly releasePages = new Memo<Releases.List>();
  private readonly releaseReads = new Memo<Releases.Val | null>();
  private readonly ownerRepoPages = new Memo<Directory.ListReposAnswer>();
  /** The repositories the request can show: those it opened, and others its issues' links reached. */
  private readonly reached = new Map<number, GraphqlRepo>();
  private readonly linkReads = new Memo<GraphqlLinkRead>();
  /** Links asked and not yet read, and whether a read of them is on its way. */
  private waiting: GraphqlLink[] = [];
  private gathering = false;
  /** Family reads on their way: their links join the ones waiting. */
  private readonly familiesOut = new Set<Promise<unknown>>();
  /** What's left of the request's calls for links, and the other repositories it has asked for. */
  private linkCalls = LINKS_ELSEWHERE;
  private readonly othersAsked = new Set<number>();
  readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /**
   * The repositories asked, opened: one directory batch for every name and id (1), then each found
   * repository's Repo `GET /` on the caller's seal (1 each), in parallel. A repository the Repo
   * refuses (not found: it doesn't exist for the caller) is left out, so it answers NOT_FOUND as one
   * that doesn't exist. `logins`, the searches' and the issue filters', resolve in the same batch. 0
   * calls when neither is asked. `unlessSilent` stands between each and one that doesn't answer.
   */
  async open(
    asked: readonly GraphqlRepoAsk[],
    logins: readonly string[],
    unlessSilent: <T>(repo: DirectoryRepo, read: Promise<T>) => Promise<T>,
  ): Promise<GraphqlScopes> {
    const names = asked.flatMap((a) => (a.kind === "name" ? [a] : []));
    const ids = asked.flatMap((a) => (a.kind === "id" ? [a.id] : []));
    if (names.length + ids.length + logins.length === 0)
      return { byName: new Map(), byId: new Map() };
    if (names.length + ids.length > MAX_OPEN)
      throw new Error("graphql: the plan let through too many repositories");
    const found = await reposNamesIdsAndLogins(
      this.deps.directory,
      names,
      ids,
      logins,
    );
    this.searched = found.logins;
    const rows = new Map<number, DirectoryRepo>();
    for (const d of found.byName) if (d !== undefined) rows.set(d.id, d);
    for (const d of found.byId.values()) rows.set(d.id, d);
    const opened = new Map<number, GraphqlOpened>();
    await Promise.all(
      [...rows.values()].map(async (dir) => {
        try {
          opened.set(dir.id, {
            dir,
            view: await unlessSilent(
              dir,
              this.deps.repo.get({ repoId: dir.id }),
            ),
          });
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return;
          // As it is: nothing has run, so the whole request is answered with it, as REST's would be.
          throw error;
        }
      }),
    );
    const byName = new Map<string, GraphqlOpened>();
    names.forEach((n, i) => {
      const d = found.byName[i];
      const r = d === undefined ? undefined : opened.get(d.id);
      if (r !== undefined) byName.set(nameKey(n.owner, n.name), r);
    });
    const byId = new Map<number, GraphqlOpened>();
    for (const r of opened.values()) {
      byId.set(r.dir.id, r);
      this.reached.set(r.dir.id, r);
    }
    return { byName, byId };
  }

  /** The names `accountIds` and `repoIds` resolve to: one directory batch, 0 calls for none. */
  private async named<T>(
    value: T,
    repoIds: readonly number[],
    accountIds: readonly number[],
  ): Promise<Named<T>> {
    return { value, names: await namesOf(this.deps, repoIds, accountIds) };
  }

  /** The same for a write that's already saved, which a failed read of names never fails. */
  private async namedAfter<T>(
    value: T,
    repoIds: readonly number[],
    accountIds: readonly number[],
  ): Promise<Named<T>> {
    return { value, names: await namesAfter(this.deps, repoIds, accountIds) };
  }

  // ---- reads ----

  /**
   * A fork head's repository as the caller sees it: its Repo `GET /` on the caller's seal (the
   * `forkRepo` source, 1). null when the Repo refuses it (not found: the caller can't see it).
   */
  forkView(repoId: number): Promise<Repo.View | null> {
    return this.forkViews.once("fork " + String(repoId), async () => {
      try {
        return await this.deps.repo.get({ repoId });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    });
  }

  /**
   * A repository not opened for the request (a fork's parent, a Project item's), as the caller
   * reads it: its Tenant entry from repo's merged `readable` on the caller's seal (1), and its owner
   * from the directory's names (1), in parallel (the `repoParent` and `projectItemRepos` sources,
   * 2). Those asked for together, such as every item's on a page, are read together, up to
   * OTHER_REPOS_A_READ at once. null when the caller can't read it or the directory no longer
   * names it.
   */
  otherRepo(repoId: number): Promise<GraphqlOtherRepo | null> {
    return this.others.once(
      "other " + String(repoId),
      () =>
        new Promise((answer, fail) => {
          this.othersWaiting.push({ repoId, answer, fail });
          if (this.othersWaiting.length === 1)
            setTimeout(() => void this.readOthers(), 0);
        }),
    );
  }

  /** Read the repositories waiting, OTHER_REPOS_A_READ at a time. */
  private async readOthers(): Promise<void> {
    const some = this.othersWaiting.splice(0, OTHER_REPOS_A_READ);
    if (this.othersWaiting.length > 0)
      setTimeout(() => void this.readOthers(), 0);
    const ids = some.map((w) => w.repoId);
    try {
      const [found, names] = await Promise.all([
        readReadable(this.deps.reads, { names: [], ids }),
        namesOf(this.deps, ids, []),
      ]);
      for (const w of some) {
        const entry = found.found.find((f) => f.repo.repoId === w.repoId)?.repo;
        const dir = names.repos.get(w.repoId);
        w.answer(
          entry === undefined || dir === undefined ? null : { entry, dir },
        );
      }
    } catch (error) {
      for (const w of some) w.fail(error);
    }
  }

  /**
   * The account ids `logins` name, by lower-cased login: people and organizations, and owned
   * agents by their `owner/name`. One directory batch (part of
   * `replaceActorsForAssignable`).
   */
  accounts(logins: readonly string[]): Promise<ReadonlyMap<string, number>> {
    return this.logins.once("logins " + JSON.stringify(logins), async () => {
      const [people, owned] = await batch(this.deps.directory, [
        accountsByLoginsQuery(logins),
        agentsByLoginsQuery(logins),
      ] as const);
      return new Map([
        ...owned.map((x): [string, number] => [x.asked, x.id]),
        ...people.map((x): [string, number] => [x.asked, x.id]),
      ]);
    });
  }

  /** `issue` source: the Repo's GET /issues/:n (1) and its names (1). */
  issue(r: GraphqlRepo, number: number): Promise<Named<Issues.Val>> {
    return this.issueReads.once(
      "issue " + r.dir.id + " " + number,
      async () => {
        const v = await IssuesClient.get(this.deps.collab, r.dir.id, number);
        return await this.named(v, [], issueIds(v));
      },
    );
  }

  /**
   * `labelList` source, its page: the repository's labels by name or by when each was made, from
   * `page.cursor` (1).
   */
  labels(
    r: GraphqlRepo,
    page: Repo.PageParams,
    order: GraphqlLabelOrder,
  ): Promise<Repo.Page<Issues.LabelVal>> {
    return this.labelPages.once(
      "labels " + r.dir.id + " " + JSON.stringify([page, order]),
      async () =>
        await IssuesClient.listLabels(this.deps.collab, r.dir.id, page, order),
    );
  }

  /**
   * `assignableUsers` source: a page of the repository's people with triage or more, by login, as
   * REST's GET /assignees lists them (rest listCollaborators, 3). The page may be short, even
   * empty, with `next` to follow: the Tenant reads a window of logins at a time.
   */
  assignable(
    r: GraphqlRepo,
    after: string | null,
    limit: number,
  ): Promise<Repo.Page<Account>> {
    return this.assignablePages.once(
      "assignable " + r.dir.id + " " + JSON.stringify([after, limit]),
      async () => {
        const page = await RestCollaborators.listCollaborators(
          this.deps,
          r.dir.owner,
          r.dir.name,
          {
            ...(after === null ? {} : { cursor: after }),
            limit,
            affiliation: "all",
          },
        );
        return {
          items: page.items
            .filter((c) => c.permissions.triage)
            .map((c): Account => ({ id: c.id, login: c.login, type: c.type })),
          next: page.next,
        };
      },
    );
  }

  /**
   * `ownerRepos` source: a page of the repositories `ownerId` owns that the caller reaches, from its
   * Tenant (an organization's, or a person's), with the owner's count (1).
   */
  ownerRepos(
    ownerId: number,
    q: Omit<Directory.ListReposQuery, "ownerId">,
  ): Promise<Directory.ListReposAnswer> {
    return this.ownerRepoPages.once(
      "repos " + String(ownerId) + " " + JSON.stringify(q),
      async () =>
        await listTenantRepos(
          this.deps.tenant,
          { tenantId: ownerId },
          { ...q, ownerId },
        ),
    );
  }

  /** `pullFiles` source: a page of 100 of a pull request's files, by number from 1 (1). */
  pullFiles(r: GraphqlRepo, number: number, page: number) {
    return this.filePages.once(
      "files " + r.dir.id + " " + number + " " + page,
      async () =>
        await RestCommits.listPullFiles(
          this.deps,
          r.dir.owner,
          r.dir.name,
          number,
          { page, perPage: 100 },
        ),
    );
  }

  /**
   * `pullCommits` source: a pull request's commits, oldest first, every one its Commits tab lists
   * (at most RestCommits.PULL_COMMITS_MAX) in one page, with their authors' accounts (3).
   */
  pullCommits(r: GraphqlRepo, number: number): Promise<GraphqlPullCommits> {
    return this.commitLists.once(
      "commits " + r.dir.id + " " + number,
      async () =>
        await RestCommits.listPullCommits(
          this.deps,
          r.dir.owner,
          r.dir.name,
          number,
          { page: 1, perPage: RestCommits.PULL_COMMITS_MAX },
          false,
        ),
    );
  }

  /**
   * `commitLog` source: a page of commits, newest first, from a commit or a ref by its full name,
   * past the commit `after`, with their authors' accounts (3).
   */
  commitLog(
    r: GraphqlRepo,
    q: {
      readonly from: string;
      readonly path: string | undefined;
      readonly first: number;
      readonly after: string | undefined;
    },
  ): Promise<GraphqlLog> {
    return this.logs.once("log " + r.dir.id + " " + JSON.stringify(q), () =>
      RestCommits.listCommits(
        this.deps,
        r.dir.owner,
        r.dir.name,
        {
          sha: q.from,
          path: q.path,
          perPage: q.first,
          page: 1,
          cursor: q.after,
        },
        false,
      ),
    );
  }

  /** `releaseList` source: a page of releases, newest first, before `before`'s id (1). */
  releases(r: GraphqlRepo, q: Releases.ListQuery): Promise<Releases.List> {
    return this.releasePages.once(
      "releases " + r.dir.id + " " + JSON.stringify(q),
      async () =>
        await ReleasesClient.listReleases(this.deps.collab, r.dir.id, q),
    );
  }

  /** `release` source: a release by its tag, or the latest; null for none (1). */
  release(r: GraphqlRepo, which: Releases.Which): Promise<Releases.Val | null> {
    return this.releaseReads.once(
      "release " + r.dir.id + " " + JSON.stringify(which),
      async () => {
        try {
          return await ReleasesClient.getRelease(
            this.deps.collab,
            r.dir.id,
            which,
          );
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        }
      },
    );
  }

  /** `label` source: the repository's label of that name; null for none (1). */
  label(r: GraphqlRepo, name: string): Promise<Issues.LabelVal | null> {
    return this.labelReads.once("label " + r.dir.id + " " + name, async () => {
      try {
        return await IssuesClient.getLabel(this.deps.collab, r.dir.id, name);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    });
  }

  /** `labelList` source, searched: the first `limit` labels whose name holds `q`, by name, and how many do (1). */
  labelSearch(
    r: GraphqlRepo,
    q: string,
    limit: number,
  ): Promise<Issues.Picker<Issues.LabelVal>> {
    return this.labelPicks.once(
      "labels " + r.dir.id + " " + JSON.stringify([q, limit]),
      async () =>
        await IssuesClient.pickLabels(this.deps.collab, r.dir.id, q, limit),
    );
  }

  /**
   * `refList` source: a page of the repository's refs under `q.prefix` by name, from past `q.after`,
   * those whose name holds `q.contains`; with `q.count`, how many there are in all (1).
   */
  refs(r: GraphqlRepo, q: Refs.ListQuery): Promise<Refs.ListPage> {
    return this.refPages.once(
      "refs " + r.dir.id + " " + JSON.stringify(q),
      async () => await RefsClient.list(this.deps.collab, r.dir.id, q),
    );
  }

  /** `labelList` source, its total: the label picker's count (1). */
  labelTotal(r: GraphqlRepo): Promise<number> {
    return this.totals.once(
      "labels " + r.dir.id,
      async () =>
        (await IssuesClient.pickLabels(this.deps.collab, r.dir.id, "", 1))
          .total,
    );
  }

  /** `rulesetList` source: every protected pattern's rule, in the order they were protected (1). */
  rulesets(r: GraphqlRepo): Promise<readonly Protection.Val[]> {
    return this.ruleReads.once(
      "rules " + r.dir.id,
      async () => (await readRules(this.deps.collab, r.dir.id, false)).rules,
    );
  }

  /** `issueTypeList` source: an organization's issue types, oldest first; none for a person (1). */
  issueTypes(ownerId: number): Promise<readonly IssueTypes.Val[]> {
    return this.typeReads.once(
      "types " + String(ownerId),
      async () => await listIssueTypes(this.deps.tenant, { tenantId: ownerId }),
    );
  }

  /**
   * `teamList` source: a page of an organization's teams by slug, after `after` (1). Its Tenant shows
   * them to those inside it; anyone else sees none, as on GitHub.
   */
  teams(ownerId: number, after: string, limit: number): Promise<GraphqlTeams> {
    return this.teamPages.once(
      "teams " + String(ownerId) + " " + JSON.stringify([after, limit]),
      async () => {
        try {
          return await teamsBySlug(
            this.deps.tenant,
            { tenantId: ownerId },
            { after, limit },
          );
        } catch (error) {
          if (
            error instanceof HttpError &&
            [401, 403, 404].includes(error.status)
          )
            return { teams: [], next: null, total: 0 };
          throw error;
        }
      },
    );
  }

  /**
   * `askedTeams` source: the teams a pull request asks a review of, by id, as their organization names
   * them to the caller. Those asked for together, such as every pull request's on a page, are named in
   * one read (1), of the first organization asked: a team of another one, as a search across
   * repositories can show, isn't named.
   */
  async teamsAsked(
    r: GraphqlRepo,
    ids: readonly number[],
  ): Promise<ReadonlyMap<number, Team>> {
    if (ids.length === 0) return new Map();
    if (this.askedTeams === undefined) {
      const all = new Set<number>();
      this.askedTeams = {
        of: r.dir,
        ids: all,
        names: new Promise((resolve) => setTimeout(resolve, 0)).then(() =>
          teamsSeen(this.deps, r.dir, [...all]),
        ),
      };
    }
    const asked = this.askedTeams;
    if (asked.of.ownerId !== r.dir.ownerId) return new Map();
    for (const id of ids) asked.ids.add(id);
    return await asked.names;
  }

  /** `milestoneList` source, its page: milestones in `state`, from `page.cursor` (1). */
  milestones(
    r: GraphqlRepo,
    state: Issues.State | "all",
    page: Repo.PageParams,
  ): Promise<Repo.Page<Issues.MilestoneVal>> {
    return this.milestonePages.once(
      "milestones " + r.dir.id + " " + state + " " + JSON.stringify(page),
      async () =>
        await IssuesClient.listMilestones(
          this.deps.collab,
          r.dir.id,
          state,
          page,
        ),
    );
  }

  /** `milestoneList` source, its total: the milestone picker's count in `state` (1). */
  milestoneTotal(r: GraphqlRepo, state: Issues.State | "all"): Promise<number> {
    return this.totals.once(
      "milestones " + r.dir.id + " " + state,
      async () =>
        (
          await IssuesClient.pickMilestones(
            this.deps.collab,
            r.dir.id,
            "",
            1,
            state,
          )
        ).total,
    );
  }

  /** The account a login in the plan's `logins` names; null for one nobody has. 0 calls. */
  planned(login: string): number | null {
    return this.searched.get(login.toLowerCase()) ?? null;
  }

  /** `issueList` source: a page of issues (1) and its names (1). */
  issues(
    r: GraphqlRepo,
    q: Issues.Query,
  ): Promise<Named<Issues.List<Issues.Val>>> {
    return this.issueLists.once(
      "issues " + r.dir.id + " " + JSON.stringify(q),
      async () => {
        const list = await IssuesClient.list(this.deps.collab, r.dir.id, q);
        return await this.named(list, [], list.items.flatMap(issueIds));
      },
    );
  }

  /** `pullList` source: a page of pull requests (1) and its names and head forks (1). */
  pulls(
    r: GraphqlRepo,
    q: Pulls.Query,
  ): Promise<Named<Issues.List<Pulls.Listed>>> {
    return this.pullLists.once(
      "pulls " + r.dir.id + " " + JSON.stringify(q),
      async () => {
        const list = await PullsClient.list(this.deps.collab, r.dir.id, q);
        return await this.named(
          list,
          list.items.flatMap((p) => forkIdsOf(r.dir.id, p)),
          list.items.flatMap(listedIds),
        );
      },
    );
  }

  /** `issueClosing` source: what a pull request closes, or the pull requests that close an issue (1), and who opened those (1). */
  closing(r: GraphqlRepo, number: number): Promise<Named<Issues.Closing>> {
    return this.closings.once(
      "closing " + r.dir.id + " " + number,
      async () => {
        const c = await IssuesClient.getClosing(
          this.deps.collab,
          r.dir.id,
          number,
          r.dir.owner + "/" + r.dir.name,
        );
        return await this.named(
          c,
          [],
          c.pulls.flatMap((p) => authorIds(p.author)),
        );
      },
    );
  }

  /** `issueFamily` source: an issue's parent, sub-issues and dependencies as links show them (1); they name nobody. */
  family(r: GraphqlRepo, number: number): Promise<Issues.Family> {
    return this.families.once("family " + r.dir.id + " " + number, async () => {
      const read = IssuesClient.getFamily(this.deps.collab, r.dir.id, number);
      this.familiesOut.add(read);
      try {
        return await read;
      } finally {
        this.familiesOut.delete(read);
      }
    });
  }

  /**
   * `linksElsewhere` source: the issue a link names in another repository, read there as the caller;
   * null when they can't read it, `unread` when it's past what one request reads. `parentOf` asks for it as that
   * issue's parent, which it is only while its own end lists it. The links a request's issues name
   * are read together: at most MAX_OTHER_REPOS other repositories and LINKS_ELSEWHERE calls for the
   * whole request, whatever its depth. Each batch reads its new repositories' entries (1) and names
   * (1), and each repository's issues (1 for up to 100, 1 for each parent), all at once.
   */
  elsewhere(
    to: Issues.Elsewhere,
    parentOf: Issues.Elsewhere | null = null,
  ): Promise<GraphqlLinkRead> {
    return this.linkReads.once(
      "link " + JSON.stringify([to.repoId, to.number, parentOf]),
      () =>
        new Promise((answer, fail) => {
          this.waiting.push({ to, parentOf, answer, fail });
          if (this.gathering) return;
          this.gathering = true;
          void this.gather();
        }),
    );
  }

  /** Read the links waiting, once every family on its way has named its own. */
  private async gather(): Promise<void> {
    do {
      await Promise.allSettled(this.familiesOut);
      // The resolvers that waited on those families ask for their links before this.
      await new Promise((next) => setTimeout(next, 0));
    } while (this.familiesOut.size > 0);
    const links = this.waiting;
    this.waiting = [];
    this.gathering = false;
    try {
      const found = await this.readLinks(links);
      links.forEach((l, i) => {
        l.answer(found[i] ?? null);
      });
    } catch (error) {
      for (const l of links) l.fail(error);
    }
  }

  private async readLinks(
    links: readonly GraphqlLink[],
  ): Promise<readonly GraphqlLinkRead[]> {
    const { collab } = this.deps;
    const keyOf = (l: Pick<GraphqlLink, "to" | "parentOf">): string =>
      JSON.stringify([l.to.repoId, l.to.number, l.parentOf]);
    const found = new Map<string, Issues.Val>();
    /** The links whose read was made, whatever it answered. */
    const asked = new Set<string>();
    // What to read, parents first: each is one issue, and the way up.
    const reads: {
      readonly repoId: number;
      readonly keys: readonly string[];
      readonly read: () => Promise<void>;
    }[] = [];
    /** One whose repository doesn't answer isn't read, and the rest of the request is as it was (githost#787). */
    const silent = new Set<string>();
    const unread =
      (keys: readonly string[]) =>
      (error: unknown): void => {
        if (!isUnanswered(error)) throw error;
        for (const key of keys) silent.add(key);
      };
    const numbers = new Map<number, number[]>();
    for (const { to, parentOf } of links)
      if (parentOf === null)
        numbers.set(to.repoId, [...(numbers.get(to.repoId) ?? []), to.number]);
      else
        reads.push({
          repoId: to.repoId,
          keys: [keyOf({ to, parentOf })],
          read: async () => {
            asked.add(keyOf({ to, parentOf }));
            const parent = await readable(
              IssuesClient.subIssueOf(collab, to.repoId, to.number, parentOf),
            );
            if (parent !== undefined)
              found.set(keyOf({ to, parentOf }), parent);
          },
        });
    for (const [repoId, all] of numbers)
      for (let i = 0; i < all.length; i += 100) {
        const some = all.slice(i, i + 100);
        const keys = some.map((number) =>
          keyOf({ to: { repoId, number }, parentOf: null }),
        );
        reads.push({
          repoId,
          keys,
          read: async () => {
            for (const key of keys) asked.add(key);
            const list = await readable(
              IssuesClient.list(collab, repoId, {
                numbers: some,
                state: "all",
                limit: some.length,
              }),
            );
            for (const issue of list?.items ?? [])
              found.set(
                keyOf({ to: { repoId, number: issue.number }, parentOf: null }),
                issue,
              );
          },
        });
      }
    // Those the request still has calls and repositories for. The first new repository brings two
    // calls for all of this batch's: their entries and their names.
    const fresh: number[] = [];
    const within = reads.filter(({ repoId }) => {
      const known = this.reached.has(repoId) || fresh.includes(repoId);
      const cost = known || fresh.length > 0 ? 1 : 3;
      if (cost > this.linkCalls) return false;
      if (!known) {
        // (One asked for before and not reached is one the caller can't open.)
        if (
          this.othersAsked.has(repoId) ||
          this.othersAsked.size === MAX_OTHER_REPOS
        )
          return false;
        this.othersAsked.add(repoId);
        fresh.push(repoId);
      }
      this.linkCalls -= cost;
      return true;
    });
    const [entries, names] = await Promise.all([
      fresh.length === 0
        ? undefined
        : readReadable(this.deps.reads, { names: [], ids: fresh }),
      namesOf(this.deps, fresh, []),
      ...within.map((r) => r.read().catch(unread(r.keys))),
    ]);
    for (const { repo } of entries?.found ?? []) {
      const dir = names.repos.get(repo.repoId);
      if (dir !== undefined)
        this.reached.set(repo.repoId, { entry: repo, dir });
    }
    return links.map((l) => {
      const scope = this.reached.get(l.to.repoId);
      const issue = found.get(keyOf(l));
      if (scope !== undefined && issue !== undefined) return { scope, issue };
      if (scope !== undefined && silent.has(keyOf(l))) return "silent";
      // Not read: past the request's calls or repositories, and not in one it already couldn't open.
      const hidden = this.othersAsked.has(l.to.repoId) && scope === undefined;
      return asked.has(keyOf(l)) || hidden ? null : "unread";
    });
  }

  /**
   * `changeBlockedBy`: the Repo's POST or DELETE …/dependencies/blocked_by (1) and its names (1). A
   * blocker in another repository is written at both ends (the Repo's issues-deps-away.ts): the
   * blocker's end (1), then the blocked end (1), the first undone if the second refuses (1); removing
   * it is the blocked end alone, which tells the other.
   */
  async changeBlockedBy(
    r: GraphqlRepo,
    number: number,
    by: { readonly scope: GraphqlRepo; readonly number: number },
    how: "add" | "remove",
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    const blocker = { repoId: by.scope.dir.id, number: by.number };
    const write = (): Promise<Issues.Val> =>
      by.scope.dir.id === r.dir.id
        ? (how === "add"
            ? IssuesClient.addBlockedBy
            : IssuesClient.removeBlockedBy)(collab, r.dir.id, number, by.number)
        : how === "add"
          ? IssuesClient.addBlockedByElsewhere(
              collab,
              { repoId: r.dir.id, number },
              blocker,
              by.scope.dir.ownerId !== r.dir.ownerId,
            )
          : IssuesClient.dropDependencyElsewhere(
              collab,
              r.dir.id,
              number,
              "blocked_by",
              blocker,
            );
    const v = await failing(write());
    return await this.namedAfter(v, [], issueIds(v));
  }

  /**
   * `changeSubIssues`: one write on the parent (1), which answers it, and its names (1). A sub-issue in
   * another repository (`elsewhere`) is written at both ends (the Repo's issues-subs.ts): its own end
   * takes the parent (1), then the parent's end adds it (1), and the first is undone if the second
   * refuses (1); removing it is the parent's end alone, which tells the other.
   */
  async changeSubIssues(
    r: GraphqlRepo,
    parent: number,
    change:
      | { readonly how: "add"; readonly add: Issues.SubIssueAdd }
      | {
          readonly how: "add-elsewhere";
          readonly sub: GraphqlRepo;
          readonly number: number;
          readonly replaceParent: boolean;
        }
      | { readonly how: "remove"; readonly subIssue: number }
      | { readonly how: "remove-elsewhere"; readonly sub: Issues.Elsewhere }
      | { readonly how: "move"; readonly move: Issues.SubIssueMove },
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    const id = r.dir.id;
    const write = async (): Promise<Issues.Val> => {
      switch (change.how) {
        case "add":
          return IssuesClient.addSubIssue(collab, id, parent, change.add);
        case "remove":
          return IssuesClient.removeSubIssue(
            collab,
            id,
            parent,
            change.subIssue,
          );
        case "remove-elsewhere":
          return IssuesClient.removeSubIssueElsewhere(
            collab,
            id,
            parent,
            change.sub,
          );
        case "move":
          return IssuesClient.moveSubIssue(collab, id, parent, change.move);
        case "add-elsewhere": {
          const at = { repoId: id, number: parent };
          const { below } = await IssuesClient.takeParentElsewhere(
            collab,
            change.sub.dir.id,
            change.number,
            { parent: at, replaceParent: change.replaceParent },
          );
          try {
            return await IssuesClient.addSubIssueElsewhere(collab, id, parent, {
              sub: { repoId: change.sub.dir.id, number: change.number },
              below,
            });
          } catch (error) {
            await IssuesClient.dropParentElsewhere(
              collab,
              change.sub.dir.id,
              change.number,
              at,
            ).catch(() => undefined);
            throw error;
          }
        }
      }
    };
    const v = await failing(write());
    return await this.namedAfter(v, [], issueIds(v));
  }

  /** `comments` source: a page of a conversation's comments, oldest first (1), and its names (1). */
  comments(
    r: GraphqlRepo,
    number: number,
    page: Repo.PageParams,
  ): Promise<Named<Repo.Page<Issues.CommentVal>>> {
    return this.commentPages.once(
      "comments " + r.dir.id + " " + number + " " + JSON.stringify(page),
      async () => {
        const p = await IssuesClient.listComments(
          this.deps.collab,
          r.dir.id,
          number,
          page,
        );
        return await this.named(p, [], p.items.flatMap(commentIds));
      },
    );
  }

  /**
   * `contentEdits` source: a body's kept versions, newest first (1), and the names of their editors
   * and of `authors` (1). null for a reader who may not see its history: the Repo's 404, since a
   * history is who may make the change's to read (docs/contributing/issues.md).
   */
  contentEdits(
    r: GraphqlRepo,
    thing: string,
    authors: readonly number[],
  ): Promise<Named<readonly VersionListed[]> | null> {
    return this.editReads.once("edits " + r.dir.id + " " + thing, async () => {
      let items: readonly VersionListed[];
      try {
        items = (
          await IssuesClient.listVersions(this.deps.collab, r.dir.id, thing, {
            limit: MAX_VERSIONS_LIMIT,
          })
        ).items;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
      return await this.named(
        items,
        [],
        [
          ...authors,
          ...items.flatMap((v) => (v.actor === undefined ? [] : [v.actor])),
        ],
      );
    });
  }

  /**
   * `reactors` source: who reacted to an issue or a comment, and which reactions are the caller's own
   * (1), and names (1). Every object at one place in the query is read together, `reads` times at
   * most in a request: the plan charged one for each place.
   */
  reactors(
    r: GraphqlRepo,
    ask: {
      readonly place: string;
      readonly reads: number;
      readonly subject: "issue" | "issue-comment";
      readonly id: number;
      readonly most: number;
    },
  ): Promise<Named<Issues.Reactors>> {
    const key = String(r.dir.id) + " " + ask.place;
    const thing = ask.subject + " " + String(ask.id);
    const had = this.reactorReads.get(key);
    if (had !== undefined && (!had.sent || had.things.has(thing))) {
      had.things.set(thing, ask);
      had.most = Math.max(had.most, ask.most);
      return had.answer;
    }
    this.reactorsSent += 1;
    if (this.reactorsSent > ask.reads)
      return Promise.reject(
        new Error("graphql: the plan let through too many reads of reactions"),
      );
    const batch: GraphqlReactorsRead = {
      things: new Map([[thing, ask]]),
      most: ask.most,
      sent: false,
      answer: failing(
        // The place's other objects ask before this.
        new Promise((next) => setTimeout(next, 0)).then(async () => {
          batch.sent = true;
          const things = [...batch.things.values()];
          const of = (subject: "issue" | "issue-comment"): number[] =>
            things.flatMap((t) => (t.subject === subject ? [t.id] : []));
          const found = await IssuesClient.reactors(
            this.deps.collab,
            r.dir.id,
            {
              issues: of("issue"),
              comments: of("issue-comment"),
              most: batch.most,
            },
          );
          return await this.named(
            found,
            [],
            found.items.flatMap((i) => i.people.map((p) => p.account)),
          );
        }),
      ),
    };
    this.reactorReads.set(key, batch);
    return batch.answer;
  }

  /** `commentsLast` source: a conversation's last `last` comments, oldest first (1), and names (1). */
  lastComments(
    r: GraphqlRepo,
    number: number,
    last: number,
  ): Promise<Named<readonly Issues.CommentVal[]>> {
    return this.commentTails.once(
      "last-comments " + r.dir.id + " " + number + " " + last,
      async () => {
        const { items } = await IssuesClient.listLastComments(
          this.deps.collab,
          r.dir.id,
          number,
          last,
        );
        return await this.named(items, [], items.flatMap(commentIds));
      },
    );
  }

  /**
   * `pull` source: the Repo's GET /pulls/:n/view (1), the pull with its first reviews and comments,
   * its last comments, its head's checks rolled up (from `checksCursor`) and its base's required
   * contexts; and its names and head fork (1).
   */
  pullView(
    r: GraphqlRepo,
    number: number,
    checksCursor: string | null,
  ): Promise<Named<Pulls.View>> {
    return this.pullViews.once(
      "pull " + r.dir.id + " " + number + " " + (checksCursor ?? ""),
      async () => {
        const v = await PullsClient.view(
          this.deps.collab,
          r.dir.id,
          number,
          checksCursor,
        );
        return await this.named(v, forkIdsOf(r.dir.id, v.pull), [
          ...pullIds(v.pull),
          ...authorIds(v.pull.autoMerge?.enabledBy ?? null),
          ...v.reviews.items.flatMap((x) => authorIds(x.author)),
          ...v.comments.items.flatMap(commentIds),
          ...v.commentsLast.flatMap(commentIds),
        ]);
      },
    );
  }

  /** `reviewsPage` source: a page of a pull's submitted reviews (1) and its names (1). */
  reviews(
    r: GraphqlRepo,
    number: number,
    page: Repo.PageParams & {
      readonly order?: Pulls.PageOrder;
      readonly states?: readonly Pulls.SubmittedState[] | undefined;
    },
  ): Promise<Named<Repo.Page<Pulls.ReviewVal>>> {
    return this.reviewPages.once(
      "reviews " + r.dir.id + " " + number + " " + JSON.stringify(page),
      async () => {
        const p = await PullsClient.listReviews(
          this.deps.collab,
          r.dir.id,
          number,
          page,
        );
        return await this.named(
          p,
          [],
          p.items.flatMap((x) => authorIds(x.author)),
        );
      },
    );
  }

  /** The caller's own pending review on a pull (1); undefined when they have none. */
  private async draft(
    r: GraphqlRepo,
    number: number,
  ): Promise<Pulls.PendingReviewVal | undefined> {
    try {
      return await PullsClient.pendingReview(
        this.deps.collab,
        r.dir.id,
        number,
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw failOf(error);
    }
  }

  /** The caller's pending review, which is `reviewId` when that's given: refused when it isn't. 1 call. */
  private async ownDraft(
    r: GraphqlRepo,
    number: number,
    reviewId: number | undefined,
  ): Promise<Pulls.PendingReviewVal> {
    const p = await this.draft(r, number);
    if (
      p !== undefined &&
      (reviewId === undefined || p.review.reviewId === reviewId)
    )
      return p;
    throw new GqlFail(
      "NOT_FOUND",
      reviewId === undefined
        ? "You have no pending review on this pull request."
        : "That isn't your pending review: it's been submitted or discarded, or it's someone else's.",
    );
  }

  /** `pendingReview` source: the caller's own (1) and its author's name (1). */
  pendingReview(
    r: GraphqlRepo,
    number: number,
  ): Promise<Named<Pulls.ReviewVal | undefined>> {
    return this.draftReads.once(
      "draft " + r.dir.id + " " + number,
      async () => {
        const v = (await this.draft(r, number))?.review;
        return await this.named(
          v,
          [],
          v === undefined ? [] : authorIds(v.author),
        );
      },
    );
  }

  /**
   * `addDraftThread`: a comment added to the caller's pending review `reviewId` (1); without an id,
   * to the one they have on that pull (1, 1), or to one begun with it (1, 1, 1). Then the comment as
   * it's stored (1) and its author's name (1).
   */
  async addDraftThread(
    r: GraphqlRepo,
    number: number,
    reviewId: number | undefined,
    comment: PullsClient.WireLineComment,
  ): Promise<Named<Pulls.ReviewCommentVal>> {
    const { collab } = this.deps;
    const to =
      reviewId ?? (await this.draft(r, number))?.review.reviewId ?? undefined;
    if (to === undefined)
      await failing(
        PullsClient.submitReview(collab, r.dir.id, number, {
          body: "",
          comments: [comment],
        }),
      );
    const now = await failing(
      to === undefined
        ? PullsClient.pendingReview(collab, r.dir.id, number)
        : PullsClient.addPendingComments(collab, r.dir.id, number, to, [
            comment,
          ]),
    );
    // The drafts as they stand with this one: ids only grow, so it's the highest.
    const added = Math.max(...now.comments.map((c) => c.commentId));
    return await this.reviewComment(r, added);
  }

  /** `submitDraft`: the caller's pending review (1), whom it @mentions (1), sent (1), and its author's name (1). */
  async submitDraft(
    r: GraphqlRepo,
    number: number,
    reviewId: number | undefined,
    event: Pulls.ReviewVerdict,
    body: string | undefined,
  ): Promise<Named<Pulls.ReviewVal>> {
    const p = await this.ownDraft(r, number, reviewId);
    const said = [body ?? p.review.body, ...p.comments.map((c) => c.body)];
    const mentionsIn = await this.mentioned(r, said);
    // Nothing was told while it was a draft: the whole review tells everyone it names, once.
    const told = said.map((t) => mentionsIn(t));
    const mentions = [...new Set(told.flatMap((m) => m.mentions ?? []))];
    const mentionedTeams = [
      ...new Set(told.flatMap((m) => m.mentionedTeams ?? [])),
    ];
    const v = await failing(
      PullsClient.submitPending(this.deps.collab, r.dir.id, number, {
        event,
        ...(body === undefined ? {} : { body }),
        ...(mentions.length === 0 ? {} : { mentions }),
        ...(mentionedTeams.length === 0 ? {} : { mentionedTeams }),
      }),
    );
    return await this.namedAfter(v, [], authorIds(v.author));
  }

  /** `discardDraft`: the caller's pending review (1) discarded (1), as it was, with its author's name (1). */
  async discardDraft(
    r: GraphqlRepo,
    number: number,
    reviewId: number,
  ): Promise<Named<Pulls.ReviewVal>> {
    const { review } = await this.ownDraft(r, number, reviewId);
    await failing(
      PullsClient.discardPending(this.deps.collab, r.dir.id, number),
    );
    return await this.namedAfter(review, [], authorIds(review.author));
  }

  private namedThreads<T>(
    value: T,
    threads: readonly Pulls.ReviewThreadVal[],
  ): Promise<Named<T>> {
    return this.named(
      value,
      [],
      threads.flatMap((t) => [
        ...(t.resolved === null ? [] : authorIds(t.resolved.by)),
        ...t.comments.flatMap((c) => authorIds(c.author)),
      ]),
    );
  }

  /** `reviewThreads` source: a page of a pull's line conversations (1) and its names (1). */
  reviewThreads(
    r: GraphqlRepo,
    number: number,
    page: { readonly cursor?: string; readonly limit: number } & {
      readonly order: Pulls.PageOrder;
    },
  ): Promise<Named<Pulls.ReviewThreadsPage>> {
    return this.threadPages.once(
      "threads " + r.dir.id + " " + number + " " + JSON.stringify(page),
      async () => {
        const p = await PullsClient.listThreads(
          this.deps.collab,
          r.dir.id,
          number,
          page,
        );
        return await this.namedThreads(p, p.items);
      },
    );
  }

  /** `reviewThread` source: one line conversation by its first comment's id (1) and its names (1). */
  async reviewThread(
    r: GraphqlRepo,
    number: number,
    threadId: number,
  ): Promise<Named<Pulls.ReviewThreadRead>> {
    const t = await failing(
      PullsClient.getThread(this.deps.collab, r.dir.id, number, threadId),
    );
    return await failing(this.namedThreads(t, [t]));
  }

  /** `review` source: one review (1) and its author's name (1). */
  review(
    r: GraphqlRepo,
    number: number,
    reviewId: number,
  ): Promise<Named<Pulls.ReviewVal>> {
    return this.reviewReads.once(
      "review " + r.dir.id + " " + number + " " + reviewId,
      async () => {
        const v = await PullsClient.getReview(
          this.deps.collab,
          r.dir.id,
          number,
          reviewId,
        );
        return await this.named(v, [], authorIds(v.author));
      },
    );
  }

  /** `reviewComment` source: one line comment (1) and its author's name (1). */
  async reviewComment(
    r: GraphqlRepo,
    commentId: number,
  ): Promise<Named<Pulls.ReviewCommentVal>> {
    const c = await failing(
      PullsClient.getLineComment(this.deps.collab, r.dir.id, commentId),
    );
    return await this.namedAfter(c, [], authorIds(c.author));
  }

  /**
   * `resolveThread`: the thread read as that pull request's (1), the Repo's PUT
   * /pulls/comments/:id/resolution (1), and the thread as it is after with its names (2).
   */
  async resolveThread(
    r: GraphqlRepo,
    number: number,
    threadId: number,
    resolved: boolean,
  ): Promise<Named<Pulls.ReviewThreadRead>> {
    const { collab } = this.deps;
    await failing(PullsClient.getThread(collab, r.dir.id, number, threadId));
    await failing(
      PullsClient.resolveThread(collab, r.dir.id, threadId, resolved),
    );
    return await this.reviewThread(r, number, threadId);
  }

  /** `replyInThread`, held in the caller's pending review: added there (1), read back (1), its name (1). */
  async draftReply(
    r: GraphqlRepo,
    number: number,
    reviewId: number,
    threadId: number,
    body: string,
  ): Promise<Named<Pulls.ReviewCommentVal>> {
    return await this.addDraftThread(
      r,
      number,
      reviewId,
      RestPulls.replyOf({ body }, threadId),
    );
  }

  /** `replyInThread`: its @mentions (1), the Repo's POST /pulls/:n/comments (1) and its names (1). */
  async replyInThread(
    r: GraphqlRepo,
    number: number,
    threadId: number,
    body: string,
  ): Promise<Named<Pulls.ReviewCommentVal>> {
    const mentionsIn = await this.mentioned(r, [body]);
    const c = await failing(
      PullsClient.commentOnLine(this.deps.collab, r.dir.id, number, {
        ...RestPulls.replyOf({ body }, threadId),
        ...mentionsIn(body),
      }),
    );
    return await this.namedAfter(c, [], authorIds(c.author));
  }

  /** `checks` source: a commit's checks rolled up, a page of contexts from `cursor` (1). */
  rollup(
    r: GraphqlRepo,
    oid: string,
    cursor: string | null,
  ): Promise<Ci.Rollup> {
    return this.rollups.once(
      "rollup " + r.dir.id + " " + oid + " " + (cursor ?? ""),
      async () =>
        await CiClient.rollup(this.deps.collab, r.dir.id, oid, {
          cursor: cursor ?? undefined,
          limit: 100,
        }),
    );
  }

  /**
   * The request's searches, run together on the first one asked: each is one read of repo's merged
   * reviews (`search`), then each repository's pulls and issues they found are one read each by number
   * (`searchPulls`, with each pull's status when `status`; `searchIssues`), and one names batch
   * (`searchNames`). A search across repositories lists what the reviews say, each in its repository
   * (`searchRepos`, one read of them all). A login nobody has matches nothing; a repository the
   * caller can't read has nothing.
   */
  searches(
    asks: readonly GraphqlSearchAsk[],
    scopes: GraphqlScopes,
    status: boolean,
  ): Promise<GraphqlSearches> {
    return this.searchReads.once("searches", async () => {
      const read = await Promise.all(
        asks.map(async (ask) => await this.searchOne(ask, scopes)),
      );
      const across = new Map<number, GraphqlOtherRepo>();
      await Promise.all(
        [
          ...new Set(
            read.flatMap((r) =>
              r.ask.repo === null ? r.entries.map((e) => e.repoId) : [],
            ),
          ),
        ].map(async (id) => {
          const o = await this.otherRepo(id);
          if (o !== null) across.set(id, o);
        }),
      );
      const byRepo = new Map<
        GraphqlRepo,
        { readonly pulls: Set<number>; readonly issues: Set<number> }
      >();
      for (const r of read) {
        if (r.repo === undefined) continue;
        const of = byRepo.get(r.repo) ?? {
          pulls: new Set<number>(),
          issues: new Set<number>(),
        };
        byRepo.set(r.repo, of);
        for (const e of r.entries)
          (e.kind === "pull" ? of.pulls : of.issues).add(e.number);
      }
      const found = new Map<string, GraphqlFound>();
      const key = (repoId: number, number: number): string =>
        String(repoId) + "#" + String(number);
      const forks: number[] = [];
      const people: number[] = [];
      await Promise.all(
        [...byRepo].flatMap(([repo, of]) => [
          (async () => {
            if (of.pulls.size === 0) return;
            const list = await PullsClient.list(this.deps.collab, repo.dir.id, {
              numbers: [...of.pulls],
              state: "all",
              status,
              limit: of.pulls.size,
            });
            for (const pull of list.items) {
              found.set(key(repo.dir.id, pull.issue.number), {
                kind: "pull",
                pull,
              });
              forks.push(...forkIdsOf(repo.dir.id, pull));
              people.push(...listedIds(pull));
            }
          })(),
          (async () => {
            if (of.issues.size === 0) return;
            const list = await IssuesClient.list(
              this.deps.collab,
              repo.dir.id,
              { numbers: [...of.issues], state: "all", limit: of.issues.size },
            );
            for (const issue of list.items) {
              found.set(key(repo.dir.id, issue.number), {
                kind: "issue",
                issue,
              });
              people.push(...issueIds(issue));
            }
          })(),
        ]),
      );
      return {
        names: await namesOf(this.deps, forks, people),
        pages: new Map(
          read.map((r) => [
            searchKey(r.ask),
            {
              items: r.entries.flatMap((e): GraphqlFound[] => {
                const scope = across.get(e.repoId);
                if (r.ask.repo === null)
                  return scope === undefined
                    ? []
                    : [{ kind: "across", entry: e, scope }];
                const at = found.get(key(r.repo?.dir.id ?? 0, e.number));
                return at === undefined ? [] : [at];
              }),
              next: r.next,
              total: r.total,
            },
          ]),
        ),
      };
    });
  }

  /** One search's read: what it found, by number, and how many match. */
  private async searchOne(
    ask: GraphqlSearchAsk,
    scopes: GraphqlScopes,
  ): Promise<{
    readonly ask: GraphqlSearchAsk;
    readonly repo: GraphqlRepo | undefined;
    readonly entries: ReviewsAnswer["reviews"];
    readonly next: string | null;
    readonly total: number;
  }> {
    const none = { ask, repo: undefined, entries: [], next: null, total: 0 };
    const repo =
      ask.repo === null
        ? undefined
        : scopes.byName.get(nameKey(ask.repo.owner, ask.repo.name));
    const narrow = narrowOf(
      ask.q,
      this.deps.viewer?.accountId,
      (login) => this.searched.get(login.toLowerCase()) ?? null,
    );
    if (narrow === undefined || (repo === undefined && ask.repo !== null))
      return none;
    // One the caller can't read, or that isn't there, matches nothing, as a repository does.
    let among: Awaited<ReturnType<typeof linkedIssues>>;
    try {
      among = await linkedIssues(ask.q, async (issue, side) => {
        const [owner = "", name = ""] = issue.repo.split("/");
        const of = scopes.byName.get(nameKey(owner, name));
        if (of === undefined)
          throw new HttpError({
            status: 404,
            type: "not-found",
            message: "Not Found",
          });
        const repoId = of.dir.id;
        return {
          repoId,
          found: await IssuesClient.listDependencies(
            this.deps.collab,
            repoId,
            issue.number,
            side,
            { limit: LINKED_LIMIT },
          ),
        };
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return none;
      throw error;
    }
    if (among?.length === 0) return none;
    const at = searchCursor(ask.after);
    const got = await readReviews(this.deps.reads, {
      filter: ask.q.filter,
      state: ask.q.state,
      kind: ask.pulls && ask.issues ? null : ask.pulls ? "pull" : "issue",
      q: ask.q.words,
      repoId: repo?.dir.id ?? null,
      narrow: {
        ...narrow,
        among,
        order: readOrder(ask.q.sort, repo !== undefined) ?? undefined,
      },
      cursor: at.from,
      limit: Math.max(1, ask.first),
    });
    // Finding nothing for want of a permission isn't taken for "none".
    if ((got.withheld ?? []).length > 0)
      throw new GqlFail("FORBIDDEN", "Resource not accessible by integration");
    return {
      ask,
      repo,
      entries: got.reviews.slice(0, ask.first),
      next: got.cursor,
      total: at.total ?? got.total?.count ?? got.reviews.length,
    };
  }

  /** `mergeQueue` source: a base's merge queue (1) and its names (1). */
  mergeQueue(
    r: GraphqlRepo,
    branch: string,
  ): Promise<Named<MergeQueue.QueueVal>> {
    return this.queues.once("queue " + r.dir.id + " " + branch, async () => {
      const q = await MergeQueueClient.readQueue(
        this.deps.collab,
        r.dir.id,
        branch,
      );
      return await this.named(
        q,
        [],
        q.entries.flatMap((e) => [
          ...authorIds(e.enqueuer),
          ...authorIds(e.author),
        ]),
      );
    });
  }

  // ---- writes: each runs every time it's asked ----

  /**
   * Who a write's texts @mention, as ids, resolved as REST does: the Repo tells only the ids it's
   * given. 1, or none when they name no one.
   */
  private mentioned(
    r: GraphqlRepo,
    texts: readonly (string | undefined)[],
  ): Promise<MentionsIn> {
    return failing(mentionsOf(this.deps, r.dir.owner, r.dir.name, texts));
  }

  /** `createIssue`: its @mentions (1), the Repo's POST /issues (1) and its names (1). */
  async createIssue(
    r: GraphqlRepo,
    create: Issues.Create,
  ): Promise<Named<Issues.Val>> {
    const mentionsIn = await this.mentioned(r, [create.body]);
    const v = await failing(
      IssuesClient.open(this.deps.collab, r.dir.id, {
        ...create,
        ...mentionsIn(create.body),
      }),
    );
    return await this.namedAfter(v, [], issueIds(v));
  }

  /** `addComment`: its @mentions (1), the Repo's POST /issues/:n/comments (1) and its names (1). */
  async addComment(
    r: GraphqlRepo,
    number: number,
    body: string,
  ): Promise<Named<Issues.CommentVal>> {
    const mentionsIn = await this.mentioned(r, [body]);
    const c = await failing(
      IssuesClient.commentOn(this.deps.collab, r.dir.id, number, {
        body,
        ...mentionsIn(body),
      }),
    );
    return await this.namedAfter(c, [], authorIds(c.author));
  }

  /**
   * `closeIssue`, `reopenIssue`, `updateIssue`: a new body's @mentions (1), the Repo's PATCH
   * /issues/:n (1) and its names (1).
   */
  async editIssue(
    r: GraphqlRepo,
    number: number,
    patch: Issues.Patch,
  ): Promise<Named<Issues.Val>> {
    const mentionsIn = await this.mentioned(r, [patch.body]);
    const v = await failing(
      IssuesClient.edit(this.deps.collab, r.dir.id, number, {
        ...patch,
        ...mentionsIn(patch.body),
      }),
    );
    return await this.namedAfter(v, [], issueIds(v));
  }

  /** `lockLockable` and `unlockLockable`: the Repo's PUT or DELETE /issues/:n/lock (1), then the issue (1) and its names (1). */
  async lock(
    r: GraphqlRepo,
    number: number,
    lock: Issues.Lock,
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    await failing(IssuesClient.lock(collab, r.dir.id, number, lock));
    const v = await failing(IssuesClient.get(collab, r.dir.id, number));
    return await this.namedAfter(v, [], issueIds(v));
  }

  /** `saveLabel`: the Repo's PUT /labels/:name (1), of a new label or of one there is. */
  async saveLabel(
    r: GraphqlRepo,
    save: Issues.LabelSave,
  ): Promise<Issues.LabelVal> {
    return await failing(
      IssuesClient.saveLabel(this.deps.collab, r.dir.id, save),
    );
  }

  /** `deleteLabel`: the Repo's DELETE /labels/:name (1). */
  async deleteLabel(r: GraphqlRepo, name: string): Promise<void> {
    await failing(IssuesClient.deleteLabel(this.deps.collab, r.dir.id, name));
  }

  /** `addLabelsToLabelable`: the Repo's POST /issues/:n/labels (1) and its names (1). */
  async addLabels(
    r: GraphqlRepo,
    number: number,
    labels: readonly string[],
  ): Promise<Named<Issues.Val>> {
    const { issue: v } = await failing(
      IssuesClient.label(this.deps.collab, r.dir.id, number, labels, "add"),
    );
    // Its node was read to get here, so only a permission taken away since leaves it out.
    if (v === null) throw new GqlFail("NOT_FOUND", "Not Found");
    return await this.namedAfter(v, [], issueIds(v));
  }

  /** `updateIssueComment`: its @mentions (1), the Repo's PATCH /issues/comments/:id (1) and its names (1). */
  async editComment(
    r: GraphqlRepo,
    commentId: number,
    body: string,
  ): Promise<Named<Issues.CommentVal>> {
    const mentionsIn = await this.mentioned(r, [body]);
    const c = await failing(
      IssuesClient.editComment(this.deps.collab, r.dir.id, commentId, {
        body,
        ...mentionsIn(body),
      }),
    );
    return await this.namedAfter(c, [], authorIds(c.author));
  }

  /** `deleteIssue`: the Repo's DELETE /issues/:n (1), a repository admin's; restorable for the window. */
  async deleteIssue(r: GraphqlRepo, number: number): Promise<void> {
    await failing(IssuesClient.deleteIssue(this.deps.collab, r.dir.id, number));
  }

  /** `deleteIssueComment`: the Repo's DELETE /issues/comments/:id (1). */
  async deleteComment(r: GraphqlRepo, commentId: number): Promise<void> {
    await failing(
      IssuesClient.deleteComment(this.deps.collab, r.dir.id, commentId),
    );
  }

  /** `closePullRequest`: the Repo's PATCH /pulls/:n (1) and its names and head fork (1). */
  async editPull(
    r: GraphqlRepo,
    number: number,
    patch: Pulls.Patch,
  ): Promise<Named<Pulls.Stored>> {
    const p = await failing(
      PullsClient.edit(this.deps.collab, r.dir.id, number, patch),
    );
    return await this.namedAfter(p, forkIdsOf(r.dir.id, p), pullIds(p));
  }

  /**
   * `updatePullRequest`: each part only when its fields are given, then one names batch (at most
   * 4). A new body's @mentions are read before any write; then the base, state and
   * maintainerCanModify are the pulls PATCH, so a base it refuses leaves nothing written; the issue
   * part (title, body, labels, assignees, milestone) the issues PATCH. With nothing to write, the
   * pull as read.
   */
  async updatePull(
    r: GraphqlRepo,
    number: number,
    u: {
      readonly base: string | undefined;
      readonly issue: Issues.Patch | undefined;
      readonly pull: Pulls.Patch | undefined;
    },
  ): Promise<Named<Pulls.Stored> | Named<Issues.Val>> {
    const { collab } = this.deps;
    const base =
      u.base === undefined
        ? {}
        : {
            base: {
              ref: u.base.replace(/^refs\/heads\//, ""),
              repoId: r.dir.id,
            },
          };
    const patch: Pulls.Patch = { ...u.pull, ...base };
    const mentionsIn = await this.mentioned(r, [u.issue?.body]);
    const stored =
      Object.keys(patch).length > 0
        ? await failing(PullsClient.edit(collab, r.dir.id, number, patch))
        : u.issue === undefined
          ? await failing(PullsClient.get(collab, r.dir.id, number))
          : undefined;
    const issue =
      u.issue === undefined
        ? undefined
        : await failing(
            IssuesClient.edit(collab, r.dir.id, number, {
              ...u.issue,
              ...mentionsIn(u.issue.body),
            }),
          );
    if (stored !== undefined) {
      const p = issue === undefined ? stored : { ...stored, issue };
      return await this.namedAfter(p, forkIdsOf(r.dir.id, p), pullIds(p));
    }
    if (issue === undefined)
      throw new Error("graphql: updatePull wrote nothing and read nothing");
    return await this.namedAfter(issue, [], issueIds(issue));
  }

  /**
   * `requestReviewsByLogin` and `requestReviews`: the teams its slugs or ids name, by the org's Tenant
   * (when there are any), which leaves out one that can't open the repository; then
   * with `union`, the reviewers and teams added (Repo POST /pulls/:n/requested_reviewers); without
   * it, the requested set replaced: the pull read (GET /pulls/:n), then what goes withdrawn (DELETE)
   * and what's new requested (POST). Then names. At most 5 (the logins' directory batch is the
   * resolver's).
   */
  async requestReviews(
    r: GraphqlRepo,
    number: number,
    reviewers: readonly number[],
    asked:
      | { readonly slugs: readonly string[] }
      | { readonly ids: readonly number[] },
    union: boolean,
  ): Promise<Named<Pulls.Stored>> {
    const c = this.deps.collab;
    const teams = await failing(
      "slugs" in asked
        ? RestPulls.teamIdsOf(
            this.deps,
            r.dir,
            asked.slugs,
            (slug) =>
              new GqlFail(
                "NOT_FOUND",
                "Could not resolve to a Team with the slug of '" + slug + "'.",
              ),
            r.dir.id,
          )
        : RestPulls.teamsThatOpen(
            this.deps,
            r.dir,
            asked.ids,
            (id) =>
              new GqlFail(
                "NOT_FOUND",
                "Could not resolve to a Team with the number " +
                  String(id) +
                  " that can open the repository.",
              ),
          ),
    );
    const now =
      union && reviewers.length + teams.length > 0
        ? undefined
        : await failing(PullsClient.get(c, r.dir.id, number));
    const change = (
      had: readonly number[],
      want: readonly number[],
    ): { readonly gone: number[]; readonly added: number[] } => ({
      gone: union ? [] : had.filter((id) => !want.includes(id)),
      added: [...new Set(want)].filter((id) => !had.includes(id)),
    });
    const people = change(now?.requestedReviewers ?? [], reviewers);
    const groups = change(now?.requestedTeams ?? [], teams);
    let last: Pulls.Stored | undefined = now;
    // Asked first, withdrawn after: refused or stopped between the two, nobody asked before is lost,
    // and the same mutation again finishes it.
    for (const [mode, which] of [
      ["add", "added"],
      ["remove", "gone"],
    ] as const) {
      if (people[which].length + groups[which].length === 0) continue;
      last = await failing(
        PullsClient.requestReviewers(
          c,
          r.dir.id,
          number,
          {
            ...(people[which].length > 0 ? { reviewers: people[which] } : {}),
            ...(groups[which].length > 0 ? { teams: groups[which] } : {}),
          },
          mode,
        ),
      );
    }
    if (last === undefined)
      throw new Error("graphql: requestReviews wrote nothing and read nothing");
    return await this.namedAfter(
      last,
      forkIdsOf(r.dir.id, last),
      pullIds(last),
    );
  }

  /**
   * `createPullRequest`: REST's openStoredPull (@githost/rest, its BOUNDS: 4 at most), which reads
   * a fork's head on the caller's seal itself, so a fork's repository is never opened here. The
   * answer's fields read the pull back through its view (the plan charges that).
   */
  async createPull(
    r: GraphqlRepo,
    body: RestPulls.PullCreateBody,
  ): Promise<Pulls.Stored> {
    const { stored } = await failing(
      RestPulls.openStoredPull(this.deps, r.dir.owner, r.dir.name, body),
    );
    return stored;
  }

  /** `addPullRequestReview`: its and its line comments' @mentions (1), the Repo's POST /pulls/:n/reviews (1) and its names (1). */
  async addReview(
    r: GraphqlRepo,
    number: number,
    review: PullsClient.WireReview,
  ): Promise<Named<Pulls.ReviewVal>> {
    // Without an event it's pending: it tells nobody yet, and the Repo refuses its mentions.
    const mentionsIn = await this.mentioned(
      r,
      review.event === undefined
        ? []
        : [review.body, ...(review.comments ?? []).map((c) => c.body)],
    );
    const v = await failing(
      PullsClient.submitReview(this.deps.collab, r.dir.id, number, {
        ...review,
        comments: review.comments?.map((c) => ({
          ...c,
          ...mentionsIn(c.body),
        })),
        ...mentionsIn(review.body),
      }),
    );
    return await this.namedAfter(v, [], authorIds(v.author));
  }

  /** `mergePullRequest`: the Repo's PUT /pulls/:n/merge (1). */
  async merge(
    r: GraphqlRepo,
    number: number,
    req: Parameters<typeof MergeClient.mergePull>[3],
  ): Promise<void> {
    await failing(
      MergeClient.mergePull(this.deps.collab, r.dir.id, number, req),
    );
  }

  /** `updatePullRequestBranch`: the Repo's PUT /pulls/:n/update-branch (1), and a fork's POST /forks/update-branch (1). */
  async updateBranch(
    r: GraphqlRepo,
    number: number,
    req: Parameters<typeof MergeClient.updateBranch>[3],
  ): Promise<void> {
    await failing(
      MergeClient.updateBranch(this.deps.collab, r.dir.id, number, req),
    );
  }

  /** `compare` source: how far `head` (a branch here, or one across the fork network) is ahead of and behind `base` (1). */
  async compare(
    repo: { readonly owner: string; readonly name: string },
    base: string,
    head: string,
  ) {
    return await failing(
      RestCommits.compareBranches(this.deps, repo.owner, repo.name, base, head),
    );
  }

  /** `enablePullRequestAutoMerge`: the Repo's PUT /pulls/:n/auto-merge (1). */
  async enableAutoMerge(
    r: GraphqlRepo,
    number: number,
    enable: Parameters<typeof MergeClient.enableAutoMerge>[3],
  ): Promise<void> {
    await failing(
      MergeClient.enableAutoMerge(this.deps.collab, r.dir.id, number, enable),
    );
  }

  /** `disablePullRequestAutoMerge`: the Repo's DELETE /pulls/:n/auto-merge (1). */
  async disableAutoMerge(r: GraphqlRepo, number: number): Promise<void> {
    await failing(
      MergeClient.disableAutoMerge(this.deps.collab, r.dir.id, number),
    );
  }

  /** `enqueuePullRequest`: the Repo's PUT /pulls/:n/queue (1) and its names (1). */
  async enqueue(
    r: GraphqlRepo,
    number: number,
    ask: MergeQueue.Enqueue,
  ): Promise<Named<MergeQueue.EntryVal>> {
    const e = await failing(
      MergeQueueClient.enqueue(this.deps.collab, r.dir.id, number, ask),
    );
    return await this.namedAfter(
      e,
      [],
      [...authorIds(e.enqueuer), ...authorIds(e.author)],
    );
  }

  /** `dequeuePullRequest`: the Repo's DELETE /pulls/:n/queue (1). */
  async dequeue(r: GraphqlRepo, number: number): Promise<void> {
    await failing(MergeQueueClient.dequeue(this.deps.collab, r.dir.id, number));
  }

  /**
   * `createRepository` source: REST's createUserRepo, on the caller's seal, in the caller's account
   * (an agent's owner's), or in `ownerId`'s (the caller's own, or an organization's, which costs
   * its directory row first). repo's service and the Tenant decide who may create, the token's
   * limits included.
   */
  async createRepository(
    body: Parameters<typeof RestRepos.createUserRepo>[2],
    create: Parameters<typeof RestRepos.createUserRepo>[1],
    ownerId?: number,
  ): Promise<RestRepos.RepoFound> {
    return await failing(
      ownerId === undefined
        ? RestRepos.createUserRepo(this.deps, create, body)
        : RestRepos.createOwnedRepo(this.deps, create, ownerId, body),
    );
  }

  /** `cloneTemplateRepository` source: a repository that starts with a template's files. */
  async cloneTemplateRepository(
    ask: Parameters<typeof RestRepos.cloneTemplateRepo>[2],
    create: Parameters<typeof RestRepos.cloneTemplateRepo>[1],
  ): Promise<RestRepos.RepoFound> {
    return await failing(RestRepos.cloneTemplateRepo(this.deps, create, ask));
  }
}

/** A pull request's commits as REST's list has them (rest listPullCommits), and how many it has. */
type GraphqlPullCommits = Awaited<
  ReturnType<typeof RestCommits.listPullCommits>
>;
/** A page of commits as REST's list has them (rest listCommits). */
type GraphqlLog = Awaited<ReturnType<typeof RestCommits.listCommits>>;
/** One of them. */
type GraphqlPullCommit = GraphqlPullCommits["items"][number];

/** The most repositories one `readable` read names (repo's MAX_READABLE). */
const OTHER_REPOS_A_READ = 100;

/** A repository read beside the opened ones: its Tenant entry as the caller reads it, and its names. */
interface GraphqlOtherRepo {
  readonly entry: ReadableAnswer["found"][number]["repo"];
  readonly dir: DirectoryRepo;
}

/** The account an id names, as the read's names have it ("ghost" for one the directory lost). */
function accountOf(names: Names, id: number): Account {
  return names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
}

export type {
  GraphqlFound,
  GraphqlPullCommit,
  GraphqlPullCommits,
  GraphqlSearchAsk,
  GraphqlSearchPage,
  GqlFailType,
  GraphqlLabelOrder,
  GraphqlOtherRepo,
  GraphqlRepo,
  GraphqlRepoAsk,
  GraphqlScopes,
  Named,
};
export { searchKey, GqlFail, GraphqlData, accountOf, failOf, failing, nameKey };
