import type { AstroGlobal } from "astro";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as PullsClient from "@githost/repo/pulls-client";
import * as Tenant from "@githost/repo/tenant";
import type * as Pulls from "@githost/repo/pulls";
import type * as Repo from "@githost/repo/repo";
import * as WatchesClient from "@githost/repo/watches-client";
import type {
  Commit,
  Grant,
  LogEntry,
  Readme,
  Ref,
  RepoDetail,
  Tree,
  TreeCommits,
} from "./api";
import { alreadyFound } from "./already-found";
import { readmeOrLate, type Late } from "./repo/front";
import { ApiError } from "./api-error";
import type { ListPage, Pull } from "./collab";
import { liftedBy } from "@githost/lib/lifted-by";
import { refName } from "./format";
import { load } from "./page";
import { onRepo, people, pullIds, pullOf, type People } from "./repo/collab";
import { forkOf, type ForkOf } from "./repo/forks";
import type { FoundRepo } from "./repo/page";
import { readRefs, type RefsCapped } from "./repo/read";
import { throughOther, type PersonSource } from "./people";
import { logEntryOf, logIds, readLog } from "./repo/ref-log";
import type { Services } from "./services/request";
import { findWatch, folderGlob, watchable, watchRef } from "./watch";

/** The open pull requests a repository's front pages read: RepoPulls shows 5, RepoSide its 5. */
export const OPEN_PULLS_LISTED = 100;

/** The people added directly that the side column lists; everyone is on People. */
export const ADDED_LISTED = 100;

/** Who is added directly, as the side column shows them. */
export interface Added {
  grants: Grant[];
  /** There are more than these. */
  more: boolean;
  /** What lets the viewer in, when it isn't being added directly or owning it: a team, or being a member. */
  through: PersonSource | undefined;
  /** For whoever administers it: who gets in, or may soon, without being on this list. */
  beside: Tenant.Reach.Beside | undefined;
}

/** The side column's reads, as repo answers them, before the directory names their people. */
export interface SideReads {
  refs: Ref[];
  capped: RefsCapped;
  log: readonly Repo.RefUpdate[];
  pulls: Repo.Page<Pulls.Stored>;
  /** Null: not shown to this viewer. */
  added: Tenant.Reach.PeopleAnswer | null;
  /** The agent that made it, by id (RepoDetail.madeBy). */
  madeBy: number | null | undefined;
}

/**
 * The people added directly to the repository, for someone who holds a role here; null for anyone
 * who reads it only because it's public, who isn't shown who else has access. Null for a wiki, which has no
 * access of its own: its repository's page says who has it, and the Tenant knows no repository by a wiki's id.
 */
async function readAdded(
  s: Services,
  found: FoundRepo,
): Promise<Tenant.Reach.PeopleAnswer | null> {
  if (!found.detail.inside || found.view.repo.wikiOf !== null) return null;
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("tenant people");
      return Tenant.people(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: found.view.repo.tenantId },
        {
          repoId: found.repoId,
          affiliation: "direct",
          after: null,
          limit: ADDED_LISTED,
        },
      );
    });
  } catch (e) {
    // An owner's agent is inside, and the Tenant refuses it the list until it's granted a role.
    if (e instanceof HttpError && e.status === 403) return null;
    throw e;
  }
}

/**
 * What a repository's front pages (the Overview, /tree) read beside their own: the refs (2, and
 * their totals 1 more when a page is capped), the newest ref updates (1), the open pull
 * requests, most recently updated first (1), and who is added directly (1, for someone who holds
 * a role here). 5 subrequests in parallel, then at most 1.
 */
/**
 * A side read the reader's grant doesn't reach (an agent's, or a token's, that reads only the code,
 * whose browser link opens these pages): the section goes without it, and the code still shows.
 */
const outside =
  <T>(none: T) =>
  (e: unknown): T => {
    if ((e instanceof HttpError || e instanceof ApiError) && e.status === 403)
      return none;
    throw e;
  };

export async function sideReads(
  s: Services,
  found: FoundRepo,
): Promise<SideReads> {
  const [{ refs, capped }, log, pulls, added] = await Promise.all([
    readRefs(s, found, { totals: true }),
    readLog(s, found.repoId).catch(outside<readonly Repo.RefUpdate[]>([])),
    onRepo(s, "repo open pulls", (a) =>
      PullsClient.list(a, found.repoId, {
        state: "open",
        sort: "updated",
        direction: "desc",
        limit: OPEN_PULLS_LISTED,
      }),
    ).catch(outside<Repo.Page<Pulls.Stored>>({ items: [], next: null })),
    readAdded(s, found),
  ]);
  return { refs, capped, log, pulls, added, madeBy: found.detail.madeBy };
}

/** The account ids the side column names, for the page's one directory batch. */
export const sideIds = (r: SideReads): number[] => [
  ...logIds(r.log),
  ...r.pulls.items.flatMap(pullIds),
  ...(r.added?.people ?? []).map((p) => p.accountId),
  ...(r.madeBy == null ? [] : [r.madeBy]),
];

const GRANT_ROLE: Readonly<Record<string, string>> = {
  read: "reader",
  write: "writer",
};

/** The direct grants on a page of people, highest role first, then by name. The owner's isn't one. */
function addedOf(a: Tenant.Reach.PeopleAnswer, who: People): Added {
  const rank = ["admin", "maintain", "write", "triage", "read"];
  const grants = a.people
    .flatMap((p) => {
      const direct = p.sources.find((x) => x.kind === "direct");
      return direct === undefined ? [] : [{ p, role: direct.role }];
    })
    .map(({ p, role }) => ({
      at: rank.indexOf(role),
      grant: {
        name: who(p.accountId).login,
        kind: isAgentId(p.accountId) ? ("agent" as const) : ("user" as const),
        role: GRANT_ROLE[role] ?? role,
        // A limit something else lifts holds nothing: not said.
        refs: liftedBy(p.sources) === undefined ? p.refs : null,
        paths: liftedBy(p.sources) === undefined ? p.paths : null,
      },
    }))
    .sort((x, y) =>
      x.at === y.at ? x.grant.name.localeCompare(y.grant.name) : x.at - y.at,
    )
    .map((x) => x.grant);
  return {
    grants,
    more: a.next !== null,
    through: throughOther(a.you ?? []),
    beside: a.beside,
  };
}

/** The side column as the pages draw it (RepoSide, RecentPushes, RepoPulls). */
export function sideOf(
  r: SideReads,
  who: People,
): {
  refs: Ref[];
  capped: RefsCapped;
  log: LogEntry[];
  openPulls: ListPage<Pull>;
  added: Added | null;
  /** The login of the agent that made it; undefined where a person did, or the reader isn't told. */
  maker: string | undefined;
} {
  return {
    maker: r.madeBy == null ? undefined : who(r.madeBy).login,
    refs: r.refs,
    capped: r.capped,
    log: r.log.map((u) => logEntryOf(u, who)),
    // One page of them: `next` says there are more than it holds.
    openPulls: {
      items: r.pulls.items.map((p) => pullOf(p, who)),
      page: 1,
      next: r.pulls.next === null ? null : 2,
      prev: null,
      last: r.pulls.next === null ? 1 : 2,
    },
    added: r.added === null ? null : addedOf(r.added, who),
  };
}

/** What Code's front page (CodeHome) shows: the tree at a ref, its latest commit and README, and the side column's reads. */
export interface CodeHomeData {
  repo: RepoDetail;
  /** Open pull requests, for the header's counter. */
  openCount: number;
  refs: Ref[];
  capped: RefsCapped;
  log: LogEntry[];
  openPulls: ListPage<Pull>;
  added: Added | null;
  /** The login of the agent that made it; undefined where a person did, or the reader isn't told. */
  maker: string | undefined;
  tree: Tree | null;
  latestList: Commit[] | null;
  /** Each entry's last commit (null: not read, and the list shows sizes instead). */
  entryCommits: TreeCommits | null;
  /** LATE when it took longer than the page waits: an island brings it (components/repo/LateFront.astro). */
  readme: Readme | null | Late;
  /** What it was forked from and how the branch shown stands; null when it isn't a fork. */
  fork: ForkOf | null;
  /** Whether the viewer watches every file here; null where that isn't offered: signed out, or at a commit. */
  watching: boolean | null;
}

/**
 * Code's front page reads, for /tree at the root. `asked` is `?ref=`, if any. An empty repository
 * has no tree: null, and the page shows how to push the first branch instead.
 *
 * Calls: the side column's 5 (sideReads), and beside them the tree, the latest commit, the README
 * and each entry's last commit (1 each; none in an empty repository); then the people they name
 * (1); the side column's refs add their totals (1) when a page of them is capped. Signed in, the
 * viewer's watches (1). On a fork, its parent and how the branch stands (3, forks.ts). With the
 * repository's 2 (repoPage), at most 17.
 */
export async function codeHomeData(
  Astro: AstroGlobal,
  name: string,
  asked: string | undefined,
  found: FoundRepo,
): Promise<CodeHomeData | Response> {
  const s = Astro.locals.services;
  const empty = found.view.empty;
  const code = await s.code();
  const branch = asked ?? found.detail.defaultBranch ?? "";
  const canWatch =
    Astro.locals.me !== null && !empty && branch !== "" && watchable(branch);
  // Asked for no ref, a 404 is a repository with nothing pushed yet, as far as this reader may know: no tree, no README.
  const orEmpty = <T>(p: Promise<T>): Promise<T | null> =>
    p.catch((e: unknown) => {
      if (asked === undefined && e instanceof ApiError && e.status === 404)
        return null;
      throw e;
    });
  const data = await load(Astro, () => {
    const readme = empty ? null : orEmpty(code.readme(name, { ref: asked }));
    return Promise.all([
      // The repository is found: its side column failing is an error to try again, never "Not found".
      alreadyFound(Astro.locals.me !== null, "This repository's branches", () =>
        sideReads(s, found),
      ),
      empty ? null : orEmpty(code.tree(name, { ref: asked })),
      empty ? null : orEmpty(code.commits(name, { ref: asked, limit: 1 })),
      // A ref without a README has none to show: null (code.readme says so). An island answers nobody
      // signed out, so a stranger's page waits for it.
      readme === null || Astro.locals.me === null
        ? readme
        : readmeOrLate(readme),
      // Each entry's last commit, one bounded engine walk; the list does without it if it fails.
      empty ? null : code.treeCommits(name, { ref: asked }).catch(() => null),
      alreadyFound(Astro.locals.me !== null, "Where this fork stands", () =>
        forkOf(s, found, branch === "" ? null : refName(branch)),
      ),
      // Unread, the button still watches: one already there is only said again.
      canWatch
        ? onRepo(s, "repo watches", (a) =>
            WatchesClient.listWatches(a, found.repoId),
          ).then(
            (w) => w.watches,
            () => [],
          )
        : null,
    ]);
  });
  if (data instanceof Response) return data;
  const [side, tree, latestList, readme, entryCommits, fork, watches] = data;
  const who = await people(s, sideIds(side));
  return {
    repo: found.detail,
    openCount: found.openPulls,
    ...sideOf(side, who),
    tree,
    latestList,
    entryCommits,
    readme,
    fork,
    watching:
      watches === null
        ? null
        : findWatch(
            watches,
            folderGlob(""),
            watchRef(branch, found.detail.defaultBranch),
            found.detail.defaultBranch ?? "main",
          ) !== undefined,
  };
}

/**
 * The newest commit that changed any entry of a folder, which is the newest that changed the folder:
 * it heads the list of files. Null when the entries' commits weren't read.
 */
export function newestOf(entries: TreeCommits | null): Commit | null {
  if (entries === null) return null;
  return Object.values(entries.commits).reduce<Commit | null>(
    (a, c) => (a === null || c.committer.at > a.committer.at ? c : a),
    null,
  );
}

/**
 * The default branch's name when no branch has it: every branch was read and none is it, though
 * others are (a repository whose first push named another branch, or whose default was deleted).
 * The pages say so, rather than show another branch's files under the default's name or link to
 * a tree that isn't there. Undefined when it's there, when nothing is pushed, or when the branches
 * read are capped and it may be past them.
 */
export function missingDefault(
  defaultBranch: string | null | undefined,
  refs: readonly Ref[],
  capped: RefsCapped | undefined,
): string | undefined {
  if (
    defaultBranch === null ||
    defaultBranch === undefined ||
    defaultBranch === ""
  )
    return undefined;
  const heads = refs.filter((r) => r.name.startsWith("refs/heads/"));
  if (heads.length === 0 || capped?.branches === true) return undefined;
  const full = defaultBranch.startsWith("refs/")
    ? defaultBranch
    : `refs/heads/${defaultBranch}`;
  return heads.some((r) => r.name === full)
    ? undefined
    : defaultBranch.replace(/^refs\/heads\//, "");
}
