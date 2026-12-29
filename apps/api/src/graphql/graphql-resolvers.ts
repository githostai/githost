// /api/graphql's objects: each GraphQL type is a class whose methods are its fields (graphql-js calls a property that is a
// function with (args, context, info)). Data comes only through GraphqlData (graphql-data.ts): the
// repositories opened before execution, and one Domain call per source on the caller's seal. What
// each field may load is fixed in graphql-sources.ts, which graphql-plan.ts charges. Nothing here
// decides access or changes state on its own: every Domain decides on the seal.
import {
  authorIds,
  outsideId,
  outsideLogin,
  outsideNodeId,
  outsideUrl,
} from "@githost/github-shapes/people";
import { ASSOCIATION } from "@githost/github-shapes/issues";
import { JOB_ID } from "@githost/directory/read";
import { JOB_USER } from "@githost/github-shapes/users";
import {
  enforcementOf,
  rulesetName,
  ruleCount,
  rulesetId,
} from "@githost/rest/branches";
import { accountLogin } from "@githost/rest/search-query";
import { Kind, type GraphQLResolveInfo, type SelectionSetNode } from "graphql";
import {
  accountNodeId,
  graphqlDatabaseId,
  type Account,
  type AccountType,
} from "@githost/github-shapes/users";
import {
  issueId,
  issueTypeNodeId,
  nodeId,
  parseIssueTypeNodeId,
  parseNodeId,
  type NodeType,
} from "@githost/github-shapes/ids";
import { repoHtmlUrl } from "@githost/github-shapes/repos";
import { releaseNodeId } from "@githost/github-shapes/releases";
import { iso } from "@githost/github-shapes/time";
import type { Principal } from "@githost/lib/claims";
import type * as Ci from "@githost/repo/ci";
import type * as Issues from "@githost/repo/issues";
import type * as MergeQueue from "@githost/repo/merge-queue";
import * as Pulls from "@githost/repo/pulls";
import type * as Releases from "@githost/repo/releases";
import type * as Repo from "@githost/repo/repo";
import type * as Refs from "@githost/repo/refs";
import type { ReviewsAnswer } from "@githost/repo/reads";
import type { Directory, IssueTypes } from "@githost/repo/tenant";
import type { Names } from "@githost/rest/names";
import { callerOrgs } from "@githost/rest/orgs";
import type { RepoCreate, RepoFound } from "@githost/rest/repos";
import {
  GqlFail,
  accountOf,
  nameKey,
  searchKey,
  type GraphqlData,
  type GraphqlOtherRepo,
  type GraphqlPullCommit,
  type GraphqlRepo,
  type GraphqlScopes,
  type Named,
} from "./graphql-data.ts";
import type { GraphqlPlan } from "./graphql-plan.ts";
import * as GraphqlProjects from "./graphql-projects.ts";
import * as GraphqlUserStatus from "./graphql-user-status.ts";
import { FORK_VIEW_FIELDS } from "./graphql-sources.ts";

/** What every resolver reads: the request's data, its plan, and who is asking. */
interface GraphqlContext {
  readonly origin: string;
  /** The account asking; null for a CI job's token, which acts as github-actions[bot]. */
  readonly viewer: Principal | null;
  readonly scopes: GraphqlScopes;
  readonly data: GraphqlData;
  readonly plan: GraphqlPlan;
  /** repo's create on the caller's seal (createRepository), as REST's POST /user/repos makes it. */
  readonly createRepo: RepoCreate;
  /** The Projects it reaches (graphql-projects.ts), on the caller's seal. */
  readonly projects: GraphqlProjects.ProjectData;
  /** Who said what they're on (graphql-user-status.ts). */
  readonly statuses: GraphqlUserStatus.StatusContext;
  /** A Project item's repository, read whole (itemRepository below). */
  readonly itemRepository: (repoId: number) => Promise<RepositoryNode | null>;
}

// Field arguments, as the schema (graphql-schema.ts) declares them: graphql-js has coerced and
// validated them before a resolver runs. An optional argument is absent or null.

/** A connection's paging arguments. */
interface PageArgs {
  readonly first: number | null | undefined;
  readonly after: string | null | undefined;
  readonly last: number | null | undefined;
  readonly before: string | null | undefined;
}
interface IssueOrderArgs {
  readonly field: string;
  readonly direction: string;
}
interface IssueFiltersArgs {
  readonly assignee: string | null | undefined;
  readonly createdBy: string | null | undefined;
  readonly mentioned: string | null | undefined;
  readonly labels: readonly string[] | null | undefined;
  readonly milestone: string | null | undefined;
  readonly states: readonly string[] | null | undefined;
  readonly since: string | null | undefined;
  readonly issueFieldValues: readonly unknown[] | null | undefined;
}
interface IssuesArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly states: readonly string[] | null | undefined;
  readonly labels: readonly string[] | null | undefined;
  readonly filterBy: IssueFiltersArgs | null | undefined;
}
interface PullsArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly states: readonly string[] | null | undefined;
  readonly headRefName: string | null | undefined;
  readonly baseRefName: string | null | undefined;
}
interface LabelsArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly query: string | null | undefined;
}
interface RepositoriesArgs extends PageArgs {
  readonly privacy: string | null | undefined;
  readonly isFork: boolean | null | undefined;
  readonly ownerAffiliations: readonly string[] | null | undefined;
  readonly orderBy: IssueOrderArgs | null | undefined;
}
interface MilestonesArgs extends PageArgs {
  readonly states: readonly string[] | null | undefined;
}
interface IsRequiredArgs {
  readonly pullRequestId: string | null | undefined;
  readonly pullRequestNumber: number | null | undefined;
}
interface NumberArgs {
  readonly number: number;
}
/** A mutation's one argument, `input`. */
interface Input<T> {
  readonly input: T & { readonly clientMutationId: string | null | undefined };
}

/**
 * A client's string argument, decided once where a resolver reads it: graphql-js leaves an
 * omitted one absent and passes an explicit one as null, and a client can send "". All three mean
 * "not given", as they always have.
 */
const given = <T extends string | boolean>(
  v: T | null | undefined,
): T | undefined => (v === undefined || v === null || v === "" ? undefined : v);
/** A number argument: absent and null alike are not given. */
const givenNumber = (n: number | null | undefined): number | undefined =>
  n === undefined || n === null ? undefined : n;
const enc = encodeURIComponent;

// ---- cursors and connections ----

/**
 * A list cursor: where the next items start, as a page read from the Domain's cursor `from` ("" for
 * the first page) with `skip` items passed over. Opaque to clients.
 */
interface ListCursor {
  readonly from: string;
  readonly skip: number;
}

const b64u = (s: string): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function unb64u(s: string): string | undefined {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

const encodeCursor = (c: ListCursor): string =>
  b64u("L" + String(c.skip) + ":" + c.from);

const badCursor = (c: string): GqlFail =>
  new GqlFail(
    "UNPROCESSABLE",
    "`" + c + "` does not appear to be a valid cursor.",
  );

/** The place `after` names: the first page's start when none is given. */
function cursorAfter(after: string | null | undefined): ListCursor {
  const c = given(after);
  if (c === undefined) return { from: "", skip: 0 };
  const m = /^L(\d{1,4}):(.*)$/s.exec(unb64u(c) ?? "");
  const skip = m?.[1];
  const from = m?.[2];
  if (skip === undefined || from === undefined) throw badCursor(c);
  return { from, skip: Number(skip) };
}

/** A connection, as GitHub answers one. */
interface Connection<T> {
  readonly nodes: readonly T[];
  readonly edges: readonly { readonly cursor: string; readonly node: T }[];
  readonly totalCount: number;
  readonly pageInfo: {
    readonly hasNextPage: boolean;
    readonly hasPreviousPage: boolean;
    readonly startCursor: string | null;
    readonly endCursor: string | null;
  };
}

/** A connection over items each with its own cursor (the cursor after it). */
function connection<T>(
  items: readonly { readonly node: T; readonly cursor: string }[],
  total: number,
  hasNext: boolean,
  hasPrevious: boolean,
): Connection<T> {
  const first = items[0];
  const last = items[items.length - 1];
  return {
    nodes: items.map((i) => i.node),
    edges: items,
    totalCount: total,
    pageInfo: {
      hasNextPage: hasNext,
      hasPreviousPage: hasPrevious,
      startCursor: first === undefined ? null : first.cursor,
      endCursor: last === undefined ? null : last.cursor,
    },
  };
}

const emptyConnection = <T>(): Connection<T> =>
  connection<T>([], 0, false, false);

/** A connection over items already in hand (labels, assignees, review requests). */
function sliceConnection<T>(all: readonly T[], a: PageArgs): Connection<T> {
  const at = cursorAfter(a.after);
  if (at.from !== "") throw badCursor(given(a.after) ?? "");
  let from = Math.min(at.skip, all.length);
  let to = all.length;
  const first = givenNumber(a.first);
  const last = givenNumber(a.last);
  if (first !== undefined) to = Math.min(to, from + first);
  else if (last !== undefined) from = Math.max(from, to - last);
  return connection(
    all.slice(from, to).map((node, i) => ({
      node,
      cursor: encodeCursor({ from: "", skip: from + i + 1 }),
    })),
    all.length,
    to < all.length,
    from > 0,
  );
}

/** How many items a page asks for: `first`, else `last`, else 30 (GitHub's default). */
const wanted = (a: PageArgs): number =>
  Math.max(0, Math.min(100, givenNumber(a.first) ?? givenNumber(a.last) ?? 30));

/**
 * A connection over one page the Domain read from `at.from`: the items after `at.skip`, at most
 * `n`. The page's own `next` continues it once every item in it has been given.
 */
function pageConnection<V, T>(
  page: Repo.Page<V>,
  at: ListCursor,
  n: number,
  total: number,
  make: (v: V) => T,
): Connection<T> {
  const items = page.items.slice(at.skip, at.skip + n);
  const end = at.skip + items.length;
  const rest = end < page.items.length;
  const out = items.map((v, i) => {
    const after: ListCursor =
      at.skip + i + 1 === page.items.length && page.next !== null
        ? { from: page.next, skip: 0 }
        : { from: at.from, skip: at.skip + i + 1 };
    return { node: make(v), cursor: encodeCursor(after) };
  });
  const c = connection(
    out,
    total,
    rest || page.next !== null,
    at.from !== "" || at.skip > 0,
  );
  // An empty page with more to look through still says where from: a client that goes on without a
  // cursor (gh does) would ask for the first page for ever.
  return out.length > 0 || rest || page.next === null
    ? c
    : {
        ...c,
        pageInfo: {
          ...c.pageInfo,
          endCursor: encodeCursor({ from: page.next, skip: 0 }),
        },
      };
}

/** A connection whose total is read only when asked for (a list whose page has no count). */
type LaterCountConnection<T> = Omit<Connection<T>, "totalCount"> & {
  totalCount(): number | Promise<number>;
};

/**
 * One page of a list the Domain pages without a count (labels, milestones): its total is the page's
 * own length when the page is the whole list, else `count()`, read only if `totalCount` is asked.
 */
function laterCount<T>(
  c: Connection<T>,
  whole: boolean,
  wholeCount: number,
  count: () => Promise<number>,
): LaterCountConnection<T> {
  return {
    nodes: c.nodes,
    edges: c.edges,
    pageInfo: c.pageInfo,
    totalCount: () => (whole ? wholeCount : count()),
  };
}

/** A node id in GitHub's older form, base64 of `<kind>_<number>`, as text; undefined when it isn't base64. */
function decodedId(id: string): string | undefined {
  try {
    return atob(id);
  } catch {
    return undefined;
  }
}

/** An owner's node id (GitHub's REST node_id, `U_<id>` or `O_<id>` in base64) as its id. */
function ownerIdOf(id: string): number {
  const n = /^(?:U|O)_(\d{1,15})$/.exec(decodedId(id) ?? "")?.[1];
  if (n === undefined) throw notFoundNode(id);
  return Number(n);
}

/** An account's node id (GitHub's REST node_id, `U_<id>` or `BOT_<id>` in base64) as its id. */
function accountIdOf(id: string): number {
  const n = /^(?:U|BOT)_(\d{1,15})$/.exec(decodedId(id) ?? "")?.[1];
  if (n === undefined) throw notFoundNode(id);
  return Number(n);
}

/** A Team's number, from its node id. */
function teamIdOf(id: string): number {
  const n = /^T_(\d{1,15})$/.exec(decodedId(id) ?? "")?.[1];
  if (n === undefined) throw notFoundNode(id);
  return Number(n);
}

/** An issue type of `owner`'s. */
function issueTypeOf(
  owner: string,
  t: Omit<IssueTypes.Val, "color" | "createdAt" | "updatedAt"> & {
    readonly color: string | null;
  },
) {
  return {
    id: issueTypeNodeId(owner, t.typeId),
    name: t.name,
    description: t.description,
    // GitHub's IssueTypeColor: one of its eight, upper case.
    color: (t.color ?? "gray").toUpperCase(),
    isEnabled: t.isEnabled,
  };
}

interface TeamsArgs extends PageArgs {
  readonly orderBy:
    | { readonly field: "NAME"; readonly direction: "ASC" | "DESC" }
    | null
    | undefined;
}

interface IssueTypesArgs extends PageArgs {
  readonly orderBy: {
    readonly field: "CREATED_AT" | "NAME";
    readonly direction: "ASC" | "DESC";
  } | null;
}

/** A page of `owner`'s issue types (`issueTypeList`), oldest first unless `orderBy` says. */
async function issueTypesOf(
  ctx: GraphqlContext,
  ownerId: number,
  owner: string,
  a: IssueTypesArgs,
) {
  // The Tenant answers them oldest first.
  const types = [...(await ctx.data.issueTypes(ownerId))];
  if (a.orderBy?.field === "NAME")
    types.sort((x, y) => x.name.localeCompare(y.name, "en"));
  if (a.orderBy?.direction === "DESC") types.reverse();
  return sliceConnection(
    types.map((t) => issueTypeOf(owner, t)),
    a,
  );
}

// ---- accounts ----

/** An Actor (User, Bot or Organization) as the directory names it. */
/** Someone who wrote it on GitHub, before it was copied here (Repo.Outsider): GitHub's Mannequin. */
class OutsiderNode {
  readonly __typename = "Mannequin";
  private readonly ctx: GraphqlContext;
  private readonly o: Repo.Outsider["outside"];
  constructor(ctx: GraphqlContext, o: Repo.Outsider["outside"]) {
    this.ctx = ctx;
    this.o = o;
  }
  id(): string {
    return outsideNodeId(this.o);
  }
  login(): string {
    return outsideLogin(this.o);
  }
  avatarUrl(): string {
    return this.ctx.origin + "/avatars/ghost";
  }
  url(): string {
    return outsideUrl(this.o);
  }
  resourcePath(): string {
    return "/" + enc(this.o.login);
  }
}

/** A team, in the organization `organization`. */
function teamNode(
  t: { readonly id: number; readonly slug: string; readonly name: string },
  organization: ActorNode,
) {
  return {
    __typename: "Team",
    id: btoa("T_" + String(t.id)),
    name: t.name,
    slug: t.slug,
    organization,
  };
}

class ActorNode {
  readonly __typename: AccountType;
  private readonly ctx: GraphqlContext;
  private readonly a: Account;
  constructor(ctx: GraphqlContext, a: Account) {
    this.ctx = ctx;
    this.a = a;
    this.__typename = a.type;
  }
  id(): string {
    return accountNodeId(this.a.type, this.a.id);
  }
  /** Null for an agent's id past GraphQL's `Int` (github-shapes graphqlDatabaseId). */
  databaseId(): number | null {
    return graphqlDatabaseId(this.a.id);
  }
  login(): string {
    return this.a.login;
  }
  /**
   * An organization's own rulesets: githost's rules are each repository's (Repository.rulesets), so
   * an organization has none above them, and says so (gh ruleset list --org).
   */
  rulesets(a: PageArgs): Connection<never> {
    return sliceConnection([], a);
  }
  /**
   * The organizations a person is in (`ownOrgs`), as REST's /user/orgs lists them: the caller's own
   * alone, which its home Tenant holds. An agent is in none (gh org list).
   */
  async organizations(a: PageArgs): Promise<Connection<ActorNode>> {
    if (this.a.type === "Bot") return emptyConnection<ActorNode>();
    if (this.a.id !== this.ctx.viewer?.id)
      throw new GqlFail(
        "FORBIDDEN",
        "Only your own organizations are listed: ask for viewer { organizations }, or an organization's members",
      );
    const orgs = await callerOrgs(this.ctx.data.deps, this.a.id);
    return sliceConnection(
      orgs.map((o) => new ActorNode(this.ctx, o)),
      a,
    );
  }
  /** An organization's issue types (`issueTypeList`). */
  issueTypes(a: IssueTypesArgs) {
    return issueTypesOf(this.ctx, this.a.id, this.a.login, a);
  }
  /**
   * An organization's teams (`teamList`), by the slug each one's name makes. gh finds a team's id here
   * before it asks for its review.
   */
  async teams(a: TeamsArgs) {
    if (a.orderBy?.direction === "DESC")
      throw new GqlFail(
        "UNPROCESSABLE",
        "`teams` are ordered by name, A to Z: leave `direction` out or say ASC",
      );
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const { teams, next, total } = await this.ctx.data.teams(
      this.a.id,
      at.from,
      Math.min(100, at.skip + Math.max(1, n)),
    );
    return pageConnection(
      {
        items: teams,
        next: next === null ? null : (teams.at(-1)?.slug ?? null),
      },
      at,
      n,
      total,
      (t) => teamNode({ id: t.teamId, slug: t.slug, name: t.name }, this),
    );
  }
  name(): string | null {
    const n = this.a.name;
    return n === undefined || n === null || n === "" ? null : n;
  }
  avatarUrl(): string {
    return this.ctx.origin + "/avatars/" + enc(this.a.login);
  }
  url(): string {
    return this.ctx.origin + "/" + enc(this.a.login);
  }
  resourcePath(): string {
    return "/" + this.a.login;
  }
  /** Its Project by number (a User's or an Organization's): the directory and the Project's GET /. */
  projectV2(a: NumberArgs): Promise<GraphqlProjects.ProjectNode> {
    return GraphqlProjects.ownerProject(this.ctx, this.a.login, a.number);
  }
  /**
   * Its Projects, open and closed, those the caller may see, in `orderBy`'s order (newest number
   * first by default): its Tenant, then the directory's page. An agent owns none, and `gh issue
   * create --project` asks the caller for its own before it looks at the repository's.
   */
  async projectsV2(a: GraphqlProjects.ProjectsArgs) {
    if (this.a.type === "Bot") return emptyConnection<never>();
    return GraphqlProjects.ownerProjects(this.ctx, this.a.id, a);
  }
  /**
   * The repositories it owns that the caller reaches (`ownerRepos`: its Tenant's list, 1 call), in
   * GitHub's orders, narrowed by privacy and fork; totalCount is the owner's count as the caller may
   * count them, which bounds a narrowed list. Only what it owns: `ownerAffiliations` beyond OWNER
   * (a collaborator's or member's repositories elsewhere) are other owners' lists. An agent owns
   * none: what it makes is its owner's.
   */
  async repositories(a: RepositoriesArgs) {
    if (this.a.type === "Bot") return emptyConnection<RepositoryNode>();
    const o = a.orderBy;
    if (o?.field === "STARGAZERS")
      throw new GqlFail(
        "UNPROCESSABLE",
        "githost has no stars to order repositories by: order by NAME, CREATED_AT, UPDATED_AT or PUSHED_AT",
      );
    const sort =
      o?.field === "CREATED_AT"
        ? ("created" as const)
        : o?.field === "UPDATED_AT"
          ? ("updated" as const)
          : o?.field === "PUSHED_AT"
            ? ("pushed" as const)
            : ("name" as const);
    const direction =
      o === null || o === undefined
        ? null
        : o.direction === "DESC"
          ? ("desc" as const)
          : ("asc" as const);
    const privacy =
      a.privacy === "PUBLIC"
        ? ("public" as const)
        : a.privacy === "PRIVATE"
          ? ("private" as const)
          : undefined;
    const fork = a.isFork ?? undefined;
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const answer = await this.ctx.data.ownerRepos(this.a.id, {
      sort,
      direction,
      cursor: at.from === "" ? null : at.from,
      limit: Math.min(100, at.skip + Math.max(1, n)),
      ...(privacy === undefined ? {} : { privacy }),
      ...(fork === undefined ? {} : { fork }),
    });
    const listed =
      at.from === "" && answer.next === null ? answer.repos.length : undefined;
    const owner: Account = {
      id: this.a.id,
      login: this.a.login,
      type: this.a.type,
    };
    return pageConnection(
      { items: answer.repos, next: answer.next },
      at,
      n,
      // A narrowed list read whole is its own count; else the owner's, which bounds it.
      privacy !== undefined || fork !== undefined
        ? (listed ?? answer.count?.n ?? answer.repos.length)
        : (answer.count?.n ?? answer.repos.length),
      (e) => new RepositoryNode(this.ctx, undefined, entryFactsOf(e, owner)),
    );
  }
  /** Whether the viewer may make Projects here: the Tenant decides when one is made. */
  viewerCanCreateProjects(): boolean {
    return this.ctx.viewer !== null;
  }
  /** What it says it's on, as the viewer may read it (graphql-user-status.ts). */
  status(): Promise<GraphqlUserStatus.UserStatusNode | null> {
    return GraphqlUserStatus.userStatus(
      this.ctx.statuses,
      this.a,
      (a) => new ActorNode(this.ctx, a),
    );
  }
  /** githost, on a Bot: who it acts for, as the directory names it (0 calls). */
  agentOwner(): ActorNode | null {
    const o = this.a.owner;
    if (o === undefined || o === null) return null;
    return new ActorNode(this.ctx, {
      id: 0,
      login: o.login,
      type: o.type ?? "User",
    });
  }
}

/** An actor's account from a read's names (an agent with the owner it acted for). */
function actorOf(
  ctx: GraphqlContext,
  names: Names,
  a: Repo.Actor | null,
): ActorNode | null;
function actorOf(
  ctx: GraphqlContext,
  names: Names,
  a: Repo.Author | null,
): ActorNode | OutsiderNode | null;
function actorOf(
  ctx: GraphqlContext,
  names: Names,
  a: Repo.Author | null,
): ActorNode | OutsiderNode | null {
  if (a === null) return null;
  if (a.outside !== undefined) return new OutsiderNode(ctx, a.outside);
  const account = accountOf(names, a.accountId);
  if (account.type !== "Bot" || a.ownerId === null)
    return new ActorNode(ctx, account);
  const owner = accountOf(names, a.ownerId);
  return new ActorNode(ctx, {
    ...account,
    owner: { login: owner.login, type: owner.type },
  });
}

/** The caller, from the seal it verified with: no further call. */
function viewerOf(ctx: GraphqlContext): ActorNode {
  const p = ctx.viewer;
  if (p === null) return new ActorNode(ctx, JOB_USER);
  return new ActorNode(ctx, {
    id: p.id,
    login: p.login,
    type: p.kind === "agent" ? "Bot" : "User",
  });
}

/** Whether `a` is the caller (an agent's own account, not its owner's). */
const isViewer = (ctx: GraphqlContext, a: Repo.Author | null): boolean =>
  a !== null &&
  a.outside === undefined &&
  a.accountId === (ctx.viewer?.id ?? JOB_ID);

// ---- repositories ----

const notFoundRepo = (full: string): GqlFail =>
  new GqlFail(
    "NOT_FOUND",
    "Could not resolve to a Repository with the name '" + full + "'.",
  );

const notFoundNode = (id: string): GqlFail =>
  new GqlFail(
    "NOT_FOUND",
    "Could not resolve to a node with the global id of '" + id + "'",
  );

/** The opened repository `owner/name`, or NOT_FOUND (as for an outsider: no existence leak). */
function scopeOf(
  ctx: GraphqlContext,
  owner: string,
  name: string,
): GraphqlRepo {
  const r = ctx.scopes.byName.get(nameKey(owner, name));
  if (r === undefined) throw notFoundRepo(owner + "/" + name);
  return r;
}

/** A repository a mutation just made, from REST's answer: not one the plan opened. */
const madeNode = (
  ctx: GraphqlContext,
  m: RepoFound["repository"],
): RepositoryNode =>
  new RepositoryNode(ctx, undefined, {
    id: m.id,
    owner: { id: m.owner.id, login: m.owner.login, type: m.owner.type },
    name: m.name,
    visibility: m.visibility,
    description: m.description,
    defaultBranch: m.default_branch,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    pushedAt: m.pushed_at,
    permission: m.role_name,
    parentId: null,
    archived: m.archived,
    hasWiki: m.has_wiki,
    hasIssues: m.has_issues,
    isTemplate: m.is_template,
    topics: m.topics,
    view: null,
  });

/** The repository a node id names, by the repository id it carries, and the object within it. */
function scopeOfNode(
  ctx: GraphqlContext,
  id: string,
  want: readonly NodeType[] | undefined,
): {
  readonly scope: GraphqlRepo;
  readonly type: NodeType;
  readonly key: string;
} {
  const n = parseNodeId(id);
  if (n === undefined || (want !== undefined && !want.includes(n.type)))
    throw notFoundNode(id);
  const scope = ctx.scopes.byId.get(n.repoId);
  if (scope === undefined) throw notFoundNode(id);
  return { scope, type: n.type, key: n.key };
}

const naming = (r: GraphqlRepo) => ({
  id: r.dir.id,
  owner: r.dir.owner,
  name: r.dir.name,
});

const PERMISSION = {
  admin: "ADMIN",
  maintain: "MAINTAIN",
  write: "WRITE",
  triage: "TRIAGE",
  read: "READ",
} as const;

/** What a Repository answers from: an opened repository, a fork head's names, or one just made. */
interface RepoFacts {
  readonly id: number;
  readonly owner: Account;
  readonly name: string;
  /** null: not known here (a fork head's), answered as private. */
  readonly visibility: Repo.Visibility | null;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly pushedAt: string | null;
  readonly permission: Repo.Permission | null;
  /** The repository it's a fork of; null when it isn't one, or isn't known here. */
  readonly parentId: number | null;
  /** Whether it's archived, and whether its wiki and issues are on; null: not known here, as its topics. */
  readonly archived: boolean | null;
  readonly hasWiki: boolean | null;
  readonly hasIssues: boolean | null;
  readonly isTemplate: boolean | null;
  /** Its topics; null: not known here (a fork named to a private base). */
  readonly topics: readonly string[] | null;
  /** Its own view, where it was read by name or id; null on a list, which carries less. */
  readonly view: Repo.View | null;
}

function factsOf(r: GraphqlRepo): RepoFacts {
  if ("entry" in r) return otherFactsOf(r);
  const v = r.view.repo;
  return {
    id: r.dir.id,
    owner: { id: r.dir.ownerId, login: r.dir.owner, type: r.dir.ownerType },
    name: r.dir.name,
    visibility: v.visibility,
    description: v.description,
    defaultBranch: r.view.empty
      ? null
      : v.defaultBranch.replace(/^refs\/heads\//, ""),
    createdAt: iso(v.createdAt),
    updatedAt: iso(v.updatedAt),
    pushedAt: iso(v.pushedAt),
    permission: r.view.permission,
    parentId: v.parentId,
    archived: v.settings.archived,
    hasWiki: v.settings.hasWiki,
    hasIssues: v.settings.hasIssues,
    isTemplate: v.settings.isTemplate,
    topics: v.topics,
    view: r.view,
  };
}

/** A repository its owner's list gives, from its Tenant entry. */
function entryFactsOf(e: Directory.OwnedEntry, owner: Account): RepoFacts {
  return {
    id: e.repoId,
    owner,
    name: e.name,
    visibility: e.visibility,
    description: e.description,
    defaultBranch: e.defaultBranch,
    createdAt: iso(e.createdAt),
    updatedAt: iso(e.updatedAt),
    pushedAt: iso(e.pushedAt),
    permission: e.role,
    parentId: e.parentId,
    archived: e.archived,
    hasWiki: e.hasWiki,
    hasIssues: e.hasIssues,
    isTemplate: e.isTemplate,
    topics: e.topics,
    view: null,
  };
}

/** A repository read beside the opened ones (a parent), from its Tenant entry and its names. */
function otherFactsOf(o: GraphqlOtherRepo): RepoFacts {
  const e = o.entry;
  return {
    id: e.repoId,
    owner: { id: o.dir.ownerId, login: o.dir.owner, type: o.dir.ownerType },
    name: o.dir.name,
    visibility: e.visibility,
    description: e.description,
    defaultBranch: e.defaultBranch,
    createdAt: iso(e.createdAt),
    updatedAt: iso(e.updatedAt),
    pushedAt: iso(e.pushedAt),
    permission: e.role,
    parentId: e.parentId,
    archived: e.archived,
    hasWiki: e.hasWiki,
    hasIssues: e.hasIssues,
    isTemplate: e.isTemplate,
    topics: e.topics,
    view: null,
  };
}

/** Where a listed ref points: its object, and the commit an annotated tag's object tags. */
interface RefPoint {
  readonly r: GraphqlRepo;
  readonly oid: string;
  readonly peeled: string | null;
}

/** An annotated tag's object, as a tag ref's `target`: its `target` is the commit it tags. */
class TagNode {
  readonly __typename = "Tag";
  private readonly ctx: GraphqlContext;
  private readonly at: RefPoint & { readonly peeled: string };
  constructor(ctx: GraphqlContext, at: RefPoint & { readonly peeled: string }) {
    this.ctx = ctx;
    this.at = at;
  }
  id(): string {
    return nodeId("Tag", repoKeyOf(this.at.r), this.at.oid);
  }
  oid(): string {
    return this.at.oid;
  }
  abbreviatedOid(): string {
    return this.at.oid.slice(0, 7);
  }
  target(): CommitNode {
    return new CommitNode(this.ctx, this.at.r, this.at.peeled, undefined);
  }
}

/** A repository's key as node ids take it. */
function repoKeyOf(r: GraphqlRepo): RefNode["repo"] {
  return { id: r.dir.id, owner: r.dir.owner, name: r.dir.name };
}

interface RepoNamed {
  readonly owner: string;
  readonly name: string;
}

/** A branch, or a tag where `refs` lists one. */
class RefNode {
  readonly __typename = "Ref";
  readonly prefix: string;
  readonly name: string;
  private readonly ctx: GraphqlContext;
  private readonly repo: {
    readonly id: number;
    readonly owner: string;
    readonly name: string;
  };
  private readonly rule: () => Promise<Pulls.Standing["rule"]>;
  /** Where it points, where `refs` listed it; else the opened repository its tip is read in. */
  private readonly at: RefPoint | GraphqlRepo | undefined;
  private readonly fork: () => Promise<RepoNamed | undefined>;
  constructor(
    ctx: GraphqlContext,
    repo: RefNode["repo"],
    name: string,
    /** The rule that protects it: known of a pull request's base (graphql-plan.ts refuses the rest). */
    rule: () => Promise<Pulls.Standing["rule"]> = () => Promise.resolve(null),
    prefix = "refs/heads/",
    at?: RefPoint | GraphqlRepo,
    /** The fork a pull request into this branch comes from: `compare` finds it by its owner. */
    fork: () => Promise<RepoNamed | undefined> = () =>
      Promise.resolve(undefined),
  ) {
    this.ctx = ctx;
    this.fork = fork;
    this.repo = repo;
    this.name = name;
    this.rule = rule;
    this.prefix = prefix;
    this.at = at;
  }
  /** The object it points at: a commit, or an annotated tag's object where `refs` listed it. */
  async target(): Promise<CommitNode | TagNode | null> {
    const at = this.at;
    if (at === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        `A ref's \`target\` is answered on one repository: ask repository(owner: "${this.repo.owner}", name: "${this.repo.name}")`,
      );
    if (!("oid" in at)) {
      const page = await this.ctx.data.commitLog(at, {
        from: this.prefix + this.name,
        path: undefined,
        first: 1,
        after: undefined,
      });
      const tip = page.items[0];
      return tip === undefined
        ? null
        : new CommitNode(this.ctx, at, tip.sha, undefined, tip);
    }
    return at.peeled === null
      ? new CommitNode(this.ctx, at.r, at.oid, undefined)
      : new TagNode(this.ctx, { ...at, peeled: at.peeled });
  }
  id(): string {
    return nodeId("Ref", this.repo, this.prefix + this.name);
  }
  async branchProtectionRule() {
    const rule = await this.rule();
    return rule === null
      ? null
      : {
          requiresStrictStatusChecks: rule.strict,
          requiredApprovingReviewCount: rule.approvals,
        };
  }
  /**
   * `compare`: this branch as the base, against another of the repository's branches, or
   * `owner:branch` in its fork network, as `gh pr update-branch` names a fork's. An owner alone means
   * their repository of the same name, unless the pull request this was reached from comes from
   * another of theirs.
   */
  async compare({ headRef }: { readonly headRef: string }) {
    const [owner = "", branch, more] = headRef.split(":");
    let head = headRef;
    if (branch !== undefined && more === undefined) {
      const fork = await this.fork();
      if (fork?.owner.toLowerCase() === owner.toLowerCase())
        head = `${fork.owner}:${fork.name}:${branch}`;
    }
    const c = await this.ctx.data.compare(this.repo, this.name, head);
    return {
      aheadBy: c.ahead_by,
      behindBy: c.behind_by,
      status: c.status.toUpperCase(),
    };
  }
}

class RepositoryNode {
  readonly __typename = "Repository";
  private readonly ctx: GraphqlContext;
  /** The opened repository, when it is one; a fork head or a new one answers from its facts. */
  readonly scope: GraphqlRepo | undefined;
  private readonly f: RepoFacts;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo | undefined,
    f: RepoFacts,
  ) {
    this.ctx = ctx;
    this.scope = scope;
    this.f = f;
  }
  private opened(): GraphqlRepo {
    if (this.scope === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "query " +
          this.f.owner.login +
          "/" +
          this.f.name +
          " with repository(owner:, name:) for its issues and pull requests",
      );
    return this.scope;
  }
  id(): string {
    return nodeId("Repository", {
      id: this.f.id,
      owner: this.f.owner.login,
      name: this.f.name,
    });
  }
  databaseId(): number {
    return this.f.id;
  }
  /**
   * The Projects linked to it, open and closed, those the caller may see, in `orderBy`'s order: its
   * owner's Tenant, then the directory's page.
   */
  projectsV2(a: GraphqlProjects.ProjectsArgs) {
    return GraphqlProjects.repoProjects(
      this.ctx,
      { id: this.f.id, ownerId: this.f.owner.id },
      a,
    );
  }
  name(): string {
    return this.f.name;
  }
  nameWithOwner(): string {
    return this.f.owner.login + "/" + this.f.name;
  }
  url(): string {
    return repoHtmlUrl(this.ctx.origin, this.f.owner.login, this.f.name);
  }
  resourcePath(): string {
    return "/" + this.f.owner.login + "/" + this.f.name;
  }
  sshUrl(): string {
    return this.url() + ".git";
  }
  isPrivate(): boolean {
    return this.f.visibility !== "public";
  }
  visibility(): string {
    return (this.f.visibility ?? "private").toUpperCase();
  }
  isFork(): boolean {
    return this.f.parentId !== null;
  }
  isArchived(): boolean {
    return this.f.archived ?? this.view("isArchived").repo.settings.archived;
  }
  hasIssuesEnabled(): boolean {
    return (
      this.f.hasIssues ?? this.view("hasIssuesEnabled").repo.settings.hasIssues
    );
  }
  hasWikiEnabled(): boolean {
    return this.f.hasWiki ?? this.view("hasWikiEnabled").repo.settings.hasWiki;
  }
  hasProjectsEnabled(): boolean {
    return this.view("hasProjectsEnabled").repo.settings.hasProjects;
  }
  mergeCommitAllowed(): boolean {
    return this.view("mergeCommitAllowed").repo.settings.allowMergeCommit;
  }
  rebaseMergeAllowed(): boolean {
    return this.view("rebaseMergeAllowed").repo.settings.allowRebaseMerge;
  }
  squashMergeAllowed(): boolean {
    return this.view("squashMergeAllowed").repo.settings.allowSquashMerge;
  }
  /** What only the repository's own view says (`gh repo view --json`), refused where a list gave it. */
  private view(field: string): Repo.View {
    if (this.f.view === null)
      throw new GqlFail(
        "UNPROCESSABLE",
        `${field} is answered on one repository, not on a list or as a parent: ask repository(owner:, name:)`,
      );
    return this.f.view;
  }
  archivedAt(): string | null {
    return iso(this.view("archivedAt").repo.archivedAt);
  }
  deleteBranchOnMerge(): boolean {
    return this.view("deleteBranchOnMerge").repo.settings.deleteBranchOnMerge;
  }
  allowUpdateBranch(): boolean {
    return this.view("allowUpdateBranch").repo.settings.allowUpdateBranch;
  }
  homepageUrl(): string | null {
    return this.view("homepageUrl").repo.homepage;
  }
  isEmpty(): boolean {
    return this.view("isEmpty").empty;
  }
  /** Its public direct forks, as REST's forks_count. */
  forkCount(): number {
    return this.view("forkCount").forksCount ?? 0;
  }
  /** How many watch it, as REST's subscribers_count. */
  watchers(): { totalCount: number } {
    return { totalCount: this.view("watchers").subscribersCount ?? 0 };
  }
  viewerSubscription(): string {
    return this.view("viewerSubscription").subscribed === true
      ? "SUBSCRIBED"
      : "UNSUBSCRIBED";
  }
  repositoryTopics(a: PageArgs) {
    const topics = this.f.topics ?? this.view("repositoryTopics").repo.topics;
    return sliceConnection(
      topics.map((name) => ({ topic: { name } })),
      a,
    );
  }
  isInOrganization(): boolean {
    return this.f.owner.type === "Organization";
  }
  viewerCanAdminister(): boolean {
    return this.f.permission === "admin";
  }
  // What githost has none of, as REST's repository says it: templates, mirrors, a license or
  // language read from the code, discussions and stars.
  isTemplate(): boolean {
    return (
      this.f.isTemplate ?? this.view("isTemplate").repo.settings.isTemplate
    );
  }
  isMirror(): boolean {
    return false;
  }
  hasDiscussionsEnabled(): boolean {
    return false;
  }
  viewerHasStarred(): boolean {
    return false;
  }
  stargazerCount(): number {
    return 0;
  }
  viewerPermission(): string | null {
    return this.f.permission === null ? null : PERMISSION[this.f.permission];
  }
  /** The repository it's a fork of, as the caller reads it (the `repoParent` read); null for none. */
  async parent(): Promise<RepositoryNode | null> {
    const id = this.f.parentId;
    if (id === null) return null;
    const o = await this.ctx.data.otherRepo(id);
    return o === null
      ? null
      : new RepositoryNode(this.ctx, undefined, otherFactsOf(o));
  }
  description(): string | null {
    return this.f.description;
  }
  defaultBranchRef(): RefNode | null {
    const b = this.f.defaultBranch;
    return b === null
      ? null
      : new RefNode(
          this.ctx,
          { id: this.f.id, owner: this.f.owner.login, name: this.f.name },
          b,
          undefined,
          undefined,
          this.scope,
        );
  }
  createdAt(): string | null {
    return this.f.createdAt;
  }
  updatedAt(): string | null {
    return this.f.updatedAt ?? this.f.createdAt;
  }
  pushedAt(): string | null {
    return this.f.pushedAt;
  }
  owner(): ActorNode {
    return new ActorNode(this.ctx, this.f.owner);
  }

  // Issues and pull requests (the Repo's issues and pulls aspects).
  async issue(a: NumberArgs): Promise<IssueNode> {
    const r = this.opened();
    const j = await this.ctx.data
      .issue(r, a.number)
      .catch(
        notFound(
          "Could not resolve to an Issue with the number of " +
            String(a.number) +
            ".",
        ),
      );
    if (j.value.isPull)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to an Issue with the number of " +
          String(a.number) +
          ".",
      );
    return new IssueNode(this.ctx, r, a.number, j);
  }
  async issueOrPullRequest(
    a: NumberArgs,
  ): Promise<IssueNode | PullRequestNode> {
    const r = this.opened();
    const j = await this.ctx.data
      .issue(r, a.number)
      .catch(
        notFound(
          "Could not resolve to an issue or pull request with the number of " +
            String(a.number) +
            ".",
        ),
      );
    return j.value.isPull
      ? new PullRequestNode(this.ctx, r, a.number, { issue: j })
      : new IssueNode(this.ctx, r, a.number, j);
  }
  /** A branch's merge queue (the default branch's without `branch`): no call until a field needs its data. */
  mergeQueue(a: {
    readonly branch: string | null | undefined;
  }): MergeQueueNode {
    const r = this.opened();
    return new MergeQueueNode(
      this.ctx,
      r,
      given(a.branch) ??
        ("view" in r
          ? r.view.repo.defaultBranch
          : (r.entry.defaultBranch ?? "main")
        ).replace(/^refs\/heads\//, ""),
    );
  }
  async pullRequest(a: NumberArgs): Promise<PullRequestNode> {
    const pr = new PullRequestNode(this.ctx, this.opened(), a.number, {});
    await pr
      .view()
      .catch(
        notFound(
          "Could not resolve to a PullRequest with the number of " +
            String(a.number) +
            ".",
        ),
      );
    return pr;
  }
  async issues(a: IssuesArgs): Promise<Connection<IssueNode>> {
    const r = this.opened();
    const f = a.filterBy;
    if ((f?.issueFieldValues ?? []).length > 0)
      throw new GqlFail(
        "UNPROCESSABLE",
        "githost has no issue fields to filter by: a Project's fields hold values for its items",
      );
    const [one, ...others] = a.states ?? f?.states ?? [];
    /** An account filter: undefined when not given, null for a login no account has. */
    const who = (l: string | null | undefined): number | undefined | null => {
      const g = given(l);
      return g === undefined
        ? undefined
        : this.ctx.data.planned(accountLogin(g));
    };
    const assigneeArg = given(f?.assignee);
    const assignee =
      assigneeArg === "*"
        ? ("any" as const)
        : assigneeArg === "none"
          ? ("none" as const)
          : who(assigneeArg);
    const author = who(f?.createdBy);
    const mentioned = who(f?.mentioned);
    const milestoneArg = given(f?.milestone);
    const since = given(f?.since);
    // A login no account has: GitHub answers no issues.
    if (assignee === null || author === null || mentioned === null)
      return emptyConnection();
    const labels = a.labels ?? f?.labels ?? [];
    const order = orderOf(
      a.orderBy,
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined,
    );
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const q: Issues.Query = {
      pulls: false,
      state:
        one !== undefined && others.length === 0
          ? one === "CLOSED"
            ? "closed"
            : "open"
          : "all",
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee === undefined ? {} : { assignee }),
      ...(author === undefined ? {} : { author }),
      ...(mentioned === undefined ? {} : { mentioned }),
      ...(milestoneArg === undefined
        ? {}
        : {
            milestone:
              milestoneArg === "*"
                ? ("any" as const)
                : milestoneArg === "none"
                  ? ("none" as const)
                  : Number(milestoneArg),
          }),
      ...(since === undefined ? {} : { since: Date.parse(since) }),
      ...order,
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    };
    const list = await this.ctx.data.issues(r, q);
    const c = list.value.counts;
    const total =
      q.state === "open"
        ? c.open
        : q.state === "closed"
          ? c.closed
          : c.open + c.closed;
    return pageConnection(
      list.value,
      at,
      n,
      total,
      (v) =>
        new IssueNode(this.ctx, r, v.number, { value: v, names: list.names }),
    );
  }
  /**
   * The repository's labels (`labelList`): a page by name or by when each was made, either way up,
   * its total only when asked; with `query`, those whose name holds it, by name whatever `orderBy`
   * says (gh sends its default order with a search, and tells people a search can't be ordered), with
   * their count (at most 100: a picker, so a page past them is refused).
   */
  /**
   * Who may be assigned (gh on an Enterprise host reads it for --add-assignee): the people and agents
   * with triage or more, by login; `query` keeps those whose login starts with it, on the page read.
   */
  async assignableUsers(
    a: PageArgs & { readonly query?: string | null | undefined },
  ): Promise<Connection<ActorNode>> {
    const r = this.opened();
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const page = await this.ctx.data.assignable(
      r,
      at.from === "" ? null : at.from,
      Math.min(100, at.skip + Math.max(1, n)),
    );
    const q = (given(a.query) ?? "").toLowerCase();
    const items =
      q === ""
        ? page.items
        : page.items.filter((p) => p.login.toLowerCase().startsWith(q));
    return pageConnection(
      { items, next: page.next },
      at,
      n,
      items.length,
      (p) => new ActorNode(this.ctx, p),
    );
  }
  async labels(a: LabelsArgs) {
    const r = this.opened();
    const o = a.orderBy;
    // By their issues' count, which the Repo doesn't keep, is by name from A: most first says nothing
    // of which way names go.
    const order = {
      sort:
        o?.field === "CREATED_AT" ? ("created" as const) : ("name" as const),
      direction:
        o?.direction === "DESC" && o.field !== "ISSUE_COUNT"
          ? ("desc" as const)
          : ("asc" as const),
    };
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const q = given(a.query) ?? "";
    if (q !== "") {
      if (at.from !== "") throw badCursor(given(a.after) ?? "");
      const limit = Math.min(100, at.skip + Math.max(1, n));
      const found = await this.ctx.data.labelSearch(r, q, limit);
      const all = found.items.map((l) => labelOf(r, l));
      const c = sliceConnection(all, a);
      return {
        ...c,
        totalCount: found.total,
        pageInfo: {
          ...c.pageInfo,
          hasNextPage:
            c.pageInfo.hasNextPage || (found.total > all.length && limit < 100),
        },
      };
    }
    const page = await this.ctx.data.labels(
      r,
      {
        ...(at.from === "" ? {} : { cursor: at.from }),
        limit: Math.min(100, at.skip + Math.max(1, n)),
      },
      order,
    );
    return laterCount(
      pageConnection(page, at, n, 0, (l) => labelOf(r, l)),
      at.from === "" && page.next === null,
      page.items.length,
      async () => await this.ctx.data.labelTotal(r),
    );
  }
  async label(a: { readonly name: string }) {
    const r = this.opened();
    const l = await this.ctx.data.label(r, a.name);
    return l === null ? null : labelOf(r, l);
  }
  /** githost has no issue fields. */
  issueFields(): Connection<never> {
    return emptyConnection();
  }
  /**
   * Its branches or tags by name (`refList`), those whose name past the prefix holds `query`,
   * ignoring case: one page from the Repo, and its count only when asked past a page that isn't the
   * whole list. TAG_COMMIT_DATE is refused: the Repo keeps refs by name.
   */
  async refs(
    a: PageArgs & {
      readonly refPrefix: string;
      readonly query?: string | null | undefined;
      readonly orderBy?:
        | { readonly field: string; readonly direction: string }
        | null
        | undefined;
      readonly direction?: string | null | undefined;
    },
  ) {
    const r = this.opened();
    const prefix = a.refPrefix;
    if (!prefix.startsWith("refs/") || !prefix.endsWith("/"))
      throw new GqlFail(
        "UNPROCESSABLE",
        'refPrefix names a kind of ref, ending in a slash: "refs/heads/" or "refs/tags/"',
      );
    if (a.orderBy?.field === "TAG_COMMIT_DATE")
      throw new GqlFail(
        "UNPROCESSABLE",
        "refs are listed by name here (orderBy: {field: ALPHABETICAL})",
      );
    const descending = (a.orderBy?.direction ?? a.direction) === "DESC";
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const contains = given(a.query) ?? "";
    const q: Refs.ListQuery = {
      prefix,
      after: at.from,
      descending,
      limit: Math.min(100, at.skip + Math.max(1, n)),
      ...(contains === "" ? {} : { contains }),
    };
    const page = await this.ctx.data.refs(r, q);
    const key = repoKeyOf(r);
    return laterCount(
      pageConnection(
        page,
        at,
        n,
        0,
        (v) =>
          new RefNode(
            this.ctx,
            key,
            v.name.slice(prefix.length),
            undefined,
            prefix,
            { r, oid: v.oid, peeled: v.peeled },
          ),
      ),
      at.from === "" && page.next === null,
      page.items.length,
      async () =>
        (
          await this.ctx.data.refs(r, {
            prefix,
            after: "",
            limit: 1,
            count: true,
            ...(contains === "" ? {} : { contains }),
          })
        ).total ?? 0,
    );
  }
  /**
   * Its releases, newest first (`releaseList`: one page, which also says which is the latest);
   * drafts only to a writer. The Repo keeps them in the order they were made: CREATED_AT DESC is
   * that order; any other is refused, as a count past one page is.
   */
  async releases(
    a: PageArgs & { readonly orderBy: IssueOrderArgs | null | undefined },
  ) {
    const r = this.opened();
    const o = a.orderBy;
    if (
      o !== null &&
      o !== undefined &&
      (o.field !== "CREATED_AT" || o.direction !== "DESC")
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "releases are listed newest first here (orderBy: {field: CREATED_AT, direction: DESC})",
      );
    const at = cursorAfter(a.after);
    if (at.from !== "" && !/^\d{1,15}$/.test(at.from))
      throw badCursor(given(a.after) ?? "");
    const n = wanted(a);
    const list = await this.ctx.data.releases(r, {
      ...(at.from === "" ? {} : { before: Number(at.from) }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    const whole = at.from === "" && list.next === null;
    const c = pageConnection(list, at, n, list.items.length, (v) =>
      releaseNodeOf(this.ctx, r, v, list.latest === v.releaseId),
    );
    return {
      ...c,
      totalCount: () => {
        if (whole) return list.items.length;
        throw new GqlFail(
          "UNPROCESSABLE",
          "releases are counted here only when one page holds them all",
        );
      },
    };
  }
  /** A release by its tag (`release`); null for none, or a draft the caller can't see. */
  async release(a: { readonly tagName: string }) {
    const r = this.opened();
    const v = await this.ctx.data.release(r, { kind: "tag", tag: a.tagName });
    return v === null ? null : releaseNodeOf(this.ctx, r, v, undefined);
  }
  /** The latest release (`release`); null for none. */
  async latestRelease() {
    const r = this.opened();
    const v = await this.ctx.data.release(r, { kind: "latest" });
    return v === null ? null : releaseNodeOf(this.ctx, r, v, true);
  }
  /** Its rulesets, one a protected pattern, as REST lists them (`rulesetList`). */
  async rulesets(a: PageArgs) {
    const r = this.opened();
    const rules = await this.ctx.data.rulesets(r);
    return sliceConnection(
      rules.map((v) => ({
        databaseId: rulesetId(r.dir.id, v),
        name: rulesetName(v),
        target: v.pattern.startsWith("refs/tags/") ? "TAG" : "BRANCH",
        enforcement: enforcementOf(v) === "active" ? "ACTIVE" : "DISABLED",
        source: this,
        rules: { totalCount: ruleCount(v) },
      })),
      a,
    );
  }
  /** Its owner's issue types, which its issues may carry (`issueTypeList`): gh issue create --type. */
  issueTypes(a: IssueTypesArgs) {
    const { ownerId, owner } = this.opened().dir;
    return issueTypesOf(this.ctx, ownerId, owner, a);
  }
  /** The repository's milestones in `states` (both when none or both): a page (`milestoneList`). */
  async milestones(a: MilestonesArgs) {
    const r = this.opened();
    const states = a.states ?? [];
    const open = states.includes("OPEN");
    const closed = states.includes("CLOSED");
    const state = open === closed ? "all" : open ? "open" : "closed";
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const page = await this.ctx.data.milestones(r, state, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return laterCount(
      pageConnection(page, at, n, 0, (m) => milestoneOf(r, m)),
      at.from === "" && page.next === null,
      page.items.length,
      async () => await this.ctx.data.milestoneTotal(r, state),
    );
  }
  async pullRequests(a: PullsArgs): Promise<Connection<PullRequestNode>> {
    const r = this.opened();
    const states = a.states ?? [];
    const open = states.includes("OPEN");
    const closed = states.includes("CLOSED");
    const merged = states.includes("MERGED");
    const state =
      states.length === 0 || (open && (closed || merged))
        ? ("all" as const)
        : open
          ? ("open" as const)
          : ("closed" as const);
    // Closed and merged are both "closed" to the Repo: one without the other is kept here.
    const keep = (p: Pulls.Listed): boolean =>
      p.issue.state === "open"
        ? open || states.length === 0
        : p.merged !== null
          ? merged || states.length === 0
          : closed || states.length === 0;
    const head = given(a.headRefName);
    const base = given(a.baseRefName);
    const order = orderOf(
      a.orderBy,
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined,
    );
    const at = cursorAfter(a.after);
    // By branch, asked what only a pull's own reads answer: the one pull gh takes (graphql-plan.ts).
    const one = head !== undefined && this.ctx.plan.headOne;
    const n = one ? Math.min(1, wanted(a)) : wanted(a);
    const q: Pulls.Query = {
      state,
      ...(head === undefined ? {} : { head: { repoId: r.dir.id, ref: head } }),
      ...(base === undefined ? {} : { base }),
      ...(order.sort === "comments"
        ? {}
        : { sort: order.sort, direction: order.direction }),
      ...(at.from === "" ? {} : { cursor: at.from }),
      // The one pull is chosen from the whole page asked.
      limit: Math.min(100, at.skip + Math.max(1, wanted(a))),
      // Asked of one pull alone, its view answers (graphql-plan.ts has it so).
      ...(this.ctx.plan.pullStatus && wanted(a) > 1 ? { status: true } : {}),
    };
    const list = await this.ctx.data.pulls(r, q);
    const c = list.value.counts;
    const total =
      state === "open"
        ? c.open
        : state === "closed"
          ? c.closed
          : c.open + c.closed;
    const listed = list.value.items.filter(keep);
    // gh prefers an open pull, then the newest: the order it sorts what it finds in.
    const kept = one
      ? [...listed].sort(
          (x, y) =>
            Number(y.issue.state === "open") - Number(x.issue.state === "open"),
        )
      : listed;
    return pageConnection(
      { items: kept, next: list.value.next },
      at,
      n,
      kept.length === list.value.items.length ? total : kept.length,
      (p) =>
        new PullRequestNode(this.ctx, r, p.issue.number, {
          base: { value: p, names: list.names },
          status: p.status,
        }),
    );
  }
}

/** The order an IssueOrder asks: `last` without `first` reads the other way, and is turned back. */
function orderOf(
  o: IssueOrderArgs | null | undefined,
  reversed: boolean,
): {
  readonly sort: "created" | "updated" | "comments";
  readonly direction: "asc" | "desc";
} {
  const sort =
    o?.field === "UPDATED_AT"
      ? ("updated" as const)
      : o?.field === "COMMENTS"
        ? ("comments" as const)
        : ("created" as const);
  const asc = o?.direction === "ASC";
  return { sort, direction: asc !== reversed ? "asc" : "desc" };
}

/** A NOT_FOUND from a read, with the message GitHub gives for what wasn't found. */
const notFound =
  (message: string) =>
  (e: unknown): never => {
    if (e instanceof GqlFail && e.type === "NOT_FOUND")
      throw new GqlFail("NOT_FOUND", message);
    throw e;
  };

// ---- issues and pull requests: what they share ----

const REACTIONS = [
  ["+1", "THUMBS_UP"],
  ["-1", "THUMBS_DOWN"],
  ["laugh", "LAUGH"],
  ["hooray", "HOORAY"],
  ["confused", "CONFUSED"],
  ["heart", "HEART"],
  ["rocket", "ROCKET"],
  ["eyes", "EYES"],
] as const;

const NO_REACTIONS: Issues.ReactionCounts = {
  total: 0,
  counts: {
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
  },
};

/** What a reaction is on, for the read of who left it; null for what takes none (a review). */
interface Reactable {
  readonly ctx: GraphqlContext;
  readonly r: GraphqlRepo;
  readonly subject: "issue" | "issue-comment";
  readonly id: number;
  readonly info: GraphQLResolveInfo;
}

/** A field's place in the query, as the plan charges it: its path without the items' places. */
function placeOf(info: GraphQLResolveInfo): string {
  const keys: string[] = [];
  let at: GraphQLResolveInfo["path"] | undefined = info.path;
  while (at !== undefined) {
    if (typeof at.key === "string") keys.unshift(at.key);
    at = at.prev;
  }
  return keys.join("/");
}

/**
 * An object's reactions: their counts, which it carries, and who left each and whether the reader
 * did, read once for every object at this place in the query (`reactors`). One without any reads
 * nothing.
 */
function reactionGroups(c: Issues.ReactionCounts, on: Reactable | null) {
  const read = (most: number) =>
    on === null || c.total === 0
      ? null
      : on.ctx.data.reactors(on.r, {
          place: placeOf(on.info),
          reads: on.ctx.plan.sources.filter((s) => s === "reactors").length,
          subject: on.subject,
          id: on.id,
          most,
        });
  return REACTIONS.map(([k, content]) => {
    const total = c.counts[k];
    const isThis = (x: Issues.Reacted): boolean =>
      on !== null &&
      x.subject === on.subject &&
      x.subjectId === on.id &&
      x.content === k;
    // A count alone reads nothing.
    const people = (only: "User" | null) => (a: PageArgs) => {
      const first = givenNumber(a.first) ?? 0;
      /** The first to leave it: fewer than `first` where a busy page named all it could. */
      const named = async () => {
        const got = total === 0 || first === 0 ? null : await read(first);
        if (got === null) return [];
        return (got.value.items.find(isThis)?.people ?? [])
          .slice(0, first)
          .map((p) => ({ ...p, by: accountOf(got.names, p.account) }));
      };
      const edges = async () =>
        (await named()).flatMap((p, i) =>
          on === null || (only !== null && p.by.type !== only)
            ? []
            : [
                {
                  cursor: encodeCursor({ from: "", skip: i + 1 }),
                  node: new ActorNode(on.ctx, p.by),
                  reactedAt: iso(p.at),
                },
              ],
        );
      return {
        totalCount: total,
        nodes: async () => (await edges()).map((e) => e.node),
        edges,
        pageInfo: async () => {
          const n = (await named()).length;
          return {
            hasNextPage: total > n,
            hasPreviousPage: false,
            startCursor: n === 0 ? null : encodeCursor({ from: "", skip: 1 }),
            endCursor: n === 0 ? null : encodeCursor({ from: "", skip: n }),
          };
        },
      };
    };
    return {
      content,
      users: people("User"),
      reactors: people(null),
      viewerHasReacted: async () =>
        total > 0 && ((await read(0))?.value.mine.some(isThis) ?? false),
    };
  });
}

function labelOf(r: GraphqlRepo, l: Issues.LabelVal) {
  return {
    id: nodeId("Label", naming(r), l.name),
    name: l.name,
    description: l.description,
    color: l.color,
  };
}

/**
 * A release as GitHub's Release. `latest`: whether it's the latest, when the read that gave it says
 * so; undefined asks (the `release` source's latest).
 */
function releaseNodeOf(
  ctx: GraphqlContext,
  r: GraphqlRepo,
  v: Releases.Val,
  latest: boolean | undefined,
) {
  const path =
    "/" +
    r.dir.owner +
    "/" +
    r.dir.name +
    "/releases/tag/" +
    v.tag.split("/").map(enc).join("/");
  return {
    id: releaseNodeId(v.releaseId),
    databaseId: v.releaseId,
    name: v.name,
    tagName: v.tag,
    description: v.body,
    isDraft: v.draft,
    isPrerelease: v.prerelease,
    isLatest: async (): Promise<boolean> =>
      latest ??
      (await ctx.data.release(r, { kind: "latest" }))?.releaseId ===
        v.releaseId,
    createdAt: iso(v.createdAt),
    publishedAt: iso(v.publishedAt),
    url: ctx.origin + path,
    resourcePath: path,
  };
}

function milestoneOf(r: GraphqlRepo, m: Issues.MilestoneVal | null) {
  if (m === null) return null;
  return {
    id: nodeId("Milestone", naming(r), m.number),
    number: m.number,
    title: m.title,
    description: m.description,
    dueOn: iso(m.dueOn),
    state: m.state.toUpperCase(),
    url:
      repoHtmlUrl("", r.dir.owner, r.dir.name) +
      "/milestone/" +
      String(m.number),
  };
}

class CommentNode {
  readonly __typename = "IssueComment";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly c: Issues.CommentVal;
  private readonly names: Names;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    c: Issues.CommentVal,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.c = c;
    this.names = names;
  }
  id(): string {
    return nodeId("IssueComment", naming(this.r), this.c.commentId);
  }
  databaseId(): number {
    return this.c.commentId;
  }
  author(): ActorNode | OutsiderNode | null {
    return actorOf(this.ctx, this.names, this.c.author);
  }
  authorAssociation(): string {
    return ASSOCIATION[this.c.authorRelation];
  }
  body(): string {
    return this.c.body;
  }
  bodyText(): string {
    return this.c.body;
  }
  createdAt(): string | null {
    return iso(this.c.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.c.updatedAt ?? this.c.createdAt);
  }
  lastEditedAt(): string | null {
    return iso(this.c.edited?.at ?? null);
  }
  /** Null too where it was edited and nobody kept by whom. */
  editor(): ActorNode | OutsiderNode | null {
    return editorOf(this.ctx, this.names, this.c.edited);
  }
  includesCreatedEdit(): boolean {
    return false;
  }
  /** Its edits (contentEdits). */
  userContentEdits(
    a: PageArgs,
  ): Promise<Connection<UserContentEditNode> | null> {
    return contentEdits(
      this.ctx,
      this.r,
      "comment/" + String(this.c.commentId),
      {
        body: this.c.body,
        author: this.c.author,
        createdAt: this.c.createdAt,
      },
      a,
    );
  }
  isMinimized(): boolean {
    return false;
  }
  minimizedReason(): null {
    return null;
  }
  reactionGroups(_: unknown, ctx: GraphqlContext, info: GraphQLResolveInfo) {
    return reactionGroups(this.c.reactions, {
      ctx,
      r: this.r,
      subject: "issue-comment",
      id: this.c.commentId,
      info,
    });
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/issues/" +
      String(this.c.issue) +
      "#issuecomment-" +
      String(this.c.commentId)
    );
  }
  viewerDidAuthor(): boolean {
    return isViewer(this.ctx, this.c.author);
  }
}

const editorOf = (
  ctx: GraphqlContext,
  names: Names,
  edited: Issues.LastEdit | undefined,
): ActorNode | OutsiderNode | null =>
  actorOf(
    ctx,
    names,
    edited?.by === undefined ? null : { accountId: edited.by, ownerId: null },
  );

/** One edit of a body, as UserContentEditNode answers it. */
interface ContentEdit {
  /** The version it made; 0 for the text the body was created with. */
  readonly version: number;
  readonly editor: Repo.Author | undefined;
  readonly at: number;
  /** The text it left. */
  readonly text: string;
}

/** GitHub's UserContentEdit: who edited a body, when, and the text the edit left (`diff`). */
class UserContentEditNode {
  readonly __typename = "UserContentEdit";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly thing: string;
  private readonly e: ContentEdit;
  private readonly names: Names;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    thing: string,
    e: ContentEdit,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.thing = thing;
    this.e = e;
    this.names = names;
  }
  id(): string {
    return nodeId(
      "UserContentEdit",
      naming(this.r),
      this.thing + ":" + String(this.e.version),
    );
  }
  createdAt(): string | null {
    return iso(this.e.at);
  }
  updatedAt(): string | null {
    return iso(this.e.at);
  }
  editedAt(): string | null {
    return iso(this.e.at);
  }
  editor(): ActorNode | OutsiderNode | null {
    return actorOf(this.ctx, this.names, this.e.editor ?? null);
  }
  /** githost deletes a version from a history outright, so none is listed as deleted. */
  deletedAt(): null {
    return null;
  }
  deletedBy(): null {
    return null;
  }
  diff(): string {
    return this.e.text;
  }
}

/** A kept version's text: the body it replaced, as the Repo stored it (JSON, a string or `{body}`). */
function keptText(prior: string): string {
  try {
    const v: unknown = JSON.parse(prior);
    if (typeof v === "string") return v;
    if (
      typeof v === "object" &&
      v !== null &&
      "body" in v &&
      typeof v.body === "string"
    )
      return v.body;
  } catch {
    // Stored as plain text.
  }
  return prior;
}

/**
 * A body's edits, newest first, as GitHub's `userContentEdits` lists them: each with the text it
 * left, and last the text it was created with, by its author. githost keeps what each edit replaced
 * for 90 days (packages/lib/src/versions.ts), so the text an edit left is the next one's replaced
 * text, or the body now; the created text is there while version 1 is. null for a reader who may not
 * see the history.
 */
async function contentEdits(
  ctx: GraphqlContext,
  r: GraphqlRepo,
  thing: string,
  now: {
    readonly body: string;
    readonly author: Repo.Author;
    readonly createdAt: number;
  },
  a: PageArgs,
): Promise<Connection<UserContentEditNode> | null> {
  const kept = await ctx.data.contentEdits(r, thing, authorIds(now.author));
  if (kept === null) return null;
  const v = kept.value;
  const edits: ContentEdit[] = v.map((e, i) => ({
    version: e.version,
    editor:
      e.actor === undefined ? undefined : { accountId: e.actor, ownerId: null },
    at: e.at,
    text: i === 0 ? now.body : keptText(v[i - 1]?.prior ?? ""),
  }));
  const first = v.at(-1);
  if (first !== undefined && first.version === 1)
    edits.push({
      version: 0,
      editor: now.author,
      at: now.createdAt,
      text: keptText(first.prior),
    });
  return sliceConnection(
    edits.map((e) => new UserContentEditNode(ctx, r, thing, e, kept.names)),
    a,
  );
}

/** The issue part (title, body, people, labels, comments): an issue's, or a pull's. */
abstract class Conversation {
  protected readonly ctx: GraphqlContext;
  readonly scope: GraphqlRepo;
  readonly number: number;
  constructor(ctx: GraphqlContext, scope: GraphqlRepo, number: number) {
    this.ctx = ctx;
    this.scope = scope;
    this.number = number;
  }
  /** The issue part and its names. */
  protected abstract shared(): Promise<Named<Issues.Val>>;
  protected abstract readonly kind: "Issue" | "PullRequest";
  id(): string {
    return nodeId(this.kind, naming(this.scope), this.number);
  }
  /** REST's `id`, where GraphQL's 32-bit `Int` holds it, else null; `fullDatabaseId` is never null. */
  async databaseId(): Promise<number | null> {
    return graphqlDatabaseId(Number(await this.fullDatabaseId()));
  }
  async fullDatabaseId(): Promise<string> {
    const { number } = (await this.shared()).value;
    return String(issueId(this.scope.dir.id, number));
  }
  async title(): Promise<string> {
    return (await this.shared()).value.title;
  }
  async body(): Promise<string> {
    return (await this.shared()).value.body;
  }
  /** When its description last changed; null while it's as first written. */
  async lastEditedAt(): Promise<string | null> {
    return iso((await this.shared()).value.edited?.at ?? null);
  }
  async editor(): Promise<ActorNode | OutsiderNode | null> {
    const { value, names } = await this.shared();
    return editorOf(this.ctx, names, value.edited);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.scope.dir.owner, this.scope.dir.name) +
      (this.kind === "PullRequest" ? "/pull/" : "/issues/") +
      String(this.number)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  async closed(): Promise<boolean> {
    return (await this.shared()).value.state === "closed";
  }
  async closedAt(): Promise<string | null> {
    return iso((await this.shared()).value.closedAt);
  }
  async createdAt(): Promise<string | null> {
    return iso((await this.shared()).value.createdAt);
  }
  async updatedAt(): Promise<string | null> {
    return iso((await this.shared()).value.updatedAt);
  }
  async author(): Promise<ActorNode | OutsiderNode | null> {
    const s = await this.shared();
    return actorOf(this.ctx, s.names, s.value.author);
  }
  async authorAssociation(): Promise<string> {
    return ASSOCIATION[(await this.shared()).value.authorRelation];
  }
  async locked(): Promise<boolean> {
    return (await this.shared()).value.locked;
  }
  /** GitHub's LockReason for why it's locked; null when it isn't, or was locked with none. */
  async activeLockReason(): Promise<string | null> {
    const { locked, lockReason } = (await this.shared()).value;
    return locked && lockReason !== null ? LOCK_REASONS[lockReason] : null;
  }
  async milestone() {
    return milestoneOf(this.scope, (await this.shared()).value.milestone);
  }
  async assignees(a: PageArgs): Promise<Connection<ActorNode>> {
    const s = await this.shared();
    return sliceConnection(
      s.value.assignees.map(
        (id) => new ActorNode(this.ctx, accountOf(s.names, id)),
      ),
      a,
    );
  }
  /** GitHub's newer name for the assignees, Users and Bots alike. */
  async assignedActors(a: PageArgs): Promise<Connection<ActorNode>> {
    return await this.assignees(a);
  }
  async labels(a: PageArgs) {
    const s = await this.shared();
    return sliceConnection(
      s.value.labels.map((l) => labelOf(this.scope, l)),
      a,
    );
  }
  async reactionGroups(
    _: unknown,
    ctx: GraphqlContext,
    info: GraphQLResolveInfo,
  ) {
    return reactionGroups((await this.shared()).value.reactions, {
      ctx,
      r: this.scope,
      subject: "issue",
      id: this.number,
      info,
    });
  }
  async viewerDidAuthor(): Promise<boolean> {
    return isViewer(this.ctx, (await this.shared()).value.author);
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.scope, factsOf(this.scope));
  }
  /**
   * The comments: `last` with no cursor is the `commentsLast` read; anything else one page of the
   * `comments` read, from the cursor. The total is the conversation's own count, and asked alone
   * reads no comments (the plan's countAlone).
   */
  async comments(
    a: PageArgs,
    ctx: GraphqlContext,
    info: GraphQLResolveInfo,
  ): Promise<Connection<CommentNode>> {
    const total = (await this.shared()).value.comments;
    if (fieldNames(info).every((n) => n === "totalCount" || n === "__typename"))
      return connection<CommentNode>([], total, total > 0, false);
    const last = givenNumber(a.last);
    const at = cursorAfter(a.after);
    if (
      last !== undefined &&
      givenNumber(a.first) === undefined &&
      given(a.after) === undefined
    ) {
      const tail = await this.ctx.data.lastComments(
        this.scope,
        this.number,
        Math.max(1, Math.min(100, last)),
      );
      return tailConnection(this.ctx, this.scope, tail, last, total);
    }
    const n = wanted(a);
    const page = await this.ctx.data.comments(this.scope, this.number, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return pageConnection(
      page.value,
      at,
      n,
      total,
      (c) => new CommentNode(this.ctx, this.scope, c, page.names),
    );
  }
  /** Its description's edits (contentEdits). */
  async userContentEdits(
    a: PageArgs,
  ): Promise<Connection<UserContentEditNode> | null> {
    const v = (await this.shared()).value;
    return await contentEdits(
      this.ctx,
      this.scope,
      "issue/" + String(this.number) + "/body",
      { body: v.body, author: v.author, createdAt: v.createdAt },
      a,
    );
  }
  /** The Projects it's an item of (graphql-projects.ts issueProjectItems). */
  projectItems(a: PageArgs) {
    return GraphqlProjects.issueProjectItems(
      this.ctx,
      this.scope.dir,
      this.number,
      a,
    );
  }
}

/** The last comments of a conversation, oldest first: no cursor pages back from them. */
function tailConnection(
  ctx: GraphqlContext,
  r: GraphqlRepo,
  tail: Named<readonly Issues.CommentVal[]>,
  last: number,
  total: number,
): Connection<CommentNode> {
  const items = tail.value.slice(Math.max(0, tail.value.length - last));
  return connection(
    items.map((c) => ({
      node: new CommentNode(ctx, r, c, tail.names),
      // The cursor after a comment: the Domain's own (its id), the page read from there.
      cursor: encodeCursor({ from: String(c.commentId), skip: 0 }),
    })),
    Math.max(total, items.length),
    false,
    items.length < total,
  );
}

/** An issue reached as a parent or a sub-issue: its title and state are in hand, the rest loads when asked. */
function headNode(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  head: Issues.Head,
): IssueNode {
  return new IssueNode(ctx, scope, head.number, undefined, head);
}

/** GitHub's IssueDependencyOrder, which blockedBy and blocking take. */
interface DependencyOrder {
  readonly orderBy?:
    | {
        readonly field: "CREATED_AT" | "DEPENDENCY_ADDED_AT";
        readonly direction: "ASC" | "DESC";
      }
    | null
    | undefined;
}
const LATEST_LINKED = {
  field: "DEPENDENCY_ADDED_AT",
  direction: "DESC",
} as const;

class IssueNode extends Conversation {
  readonly __typename = "Issue";
  protected readonly kind = "Issue";
  private loaded: Named<Issues.Val> | undefined;
  /** What a link to it showed, when it was reached as a parent or a sub-issue (the plan's issueHead). */
  private readonly head: Issues.Head | undefined;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    number: number,
    loaded: Named<Issues.Val> | undefined,
    head?: Issues.Head,
  ) {
    super(ctx, scope, number);
    this.loaded = loaded;
    this.head = head;
  }
  protected async shared(): Promise<Named<Issues.Val>> {
    this.loaded ??= await this.ctx.data.issue(this.scope, this.number);
    return this.loaded;
  }
  /** Its title and state: from the link it was reached by, else the issue itself. */
  private async headOf(): Promise<Issues.Head> {
    return this.head ?? (await this.shared()).value;
  }
  /** githost has no pinned issues. */
  isPinned(): boolean {
    return false;
  }
  /** Its parent, sub-issues and dependencies (issueFamily). */
  private family(): Promise<Issues.Family> {
    return this.ctx.data.family(this.scope, this.number);
  }
  override async title(): Promise<string> {
    return (await this.headOf()).title;
  }
  override async closed(): Promise<boolean> {
    return (await this.headOf()).state === "closed";
  }
  async state(): Promise<string> {
    return (await this.headOf()).state === "closed" ? "CLOSED" : "OPEN";
  }
  async stateReason(): Promise<string | null> {
    const r = (await this.headOf()).stateReason;
    return r === null ? null : r.toUpperCase();
  }
  /** Its issue type, as this repository holds its owner's types (issues-types.ts). */
  async issueType() {
    const t = (await this.shared()).value.type;
    return t === null ? null : issueTypeOf(this.scope.dir.owner, t);
  }
  /** githost has no issue fields. */
  issueFieldValues(): Connection<never> {
    return emptyConnection();
  }
  /** This issue, as a link to it from another repository names it. */
  private key(): Issues.Elsewhere {
    return { repoId: this.scope.dir.id, number: this.number };
  }
  /**
   * Its parent, as a link shows it (issueFamily); the rest of it loads only when asked. One in
   * another repository is read there as the caller (linksElsewhere): null when they can't open it, or
   * its end doesn't list this issue. One past what the request reads is an error on this field alone.
   */
  async parent(): Promise<IssueNode | null> {
    const f = await this.family();
    if (f.parent !== null) return headNode(this.ctx, this.scope, f.parent);
    if (f.parentElsewhere === null) return null;
    const p = await this.ctx.data.elsewhere(f.parentElsewhere, this.key());
    if (p === "silent")
      throw new GqlFail(
        "INTERNAL",
        "#" +
          String(this.number) +
          "'s parent is in another repository, which isn't answering just now. Try again in a minute.",
      );
    if (p === "unread")
      throw new GqlFail(
        "UNPROCESSABLE",
        "#" +
          String(this.number) +
          "'s parent is in another repository, and this request already reads as many as one may: ask for it by itself.",
      );
    return p === null ? null : headNode(this.ctx, p.scope, p.issue);
  }
  /**
   * Its sub-issues in their order, as links show them: at most 100, in the one family read. Those in
   * other repositories are read there as the caller (linksElsewhere), and left out where they can't
   * open them or that end names another parent. Those past what the request reads are left out too,
   * and stay in `totalCount`.
   */
  async subIssues(a: PageArgs): Promise<Connection<IssueNode>> {
    const f = await this.family();
    const here = new Map(f.subIssues.map((h) => [h.number, h]));
    const me = this.key();
    let unread = 0;
    const all = await Promise.all(
      f.subIssueOrder.map(
        async ({ repoId, number }): Promise<readonly IssueNode[]> => {
          if (repoId === null) {
            const h = here.get(number);
            return h === undefined ? [] : [headNode(this.ctx, this.scope, h)];
          }
          const found = await this.ctx.data.elsewhere({ repoId, number });
          if (found === "unread" || found === "silent") {
            unread += 1;
            return [];
          }
          const parent = found?.issue.parentElsewhere;
          return found !== null &&
            parent?.repoId === me.repoId &&
            parent.number === me.number
            ? [headNode(this.ctx, found.scope, found.issue)]
            : [];
        },
      ),
    );
    const items = all.flat();
    return pageConnection(
      { items, next: null },
      cursorAfter(a.after),
      wanted(a),
      items.length + unread,
      (n) => n,
    );
  }
  async subIssuesSummary() {
    const all = (await this.family()).subIssues;
    const total = all.length;
    const completed = all.filter((h) => h.state === "closed").length;
    return {
      total,
      completed,
      percentCompleted: total === 0 ? 0 : Math.floor((completed * 100) / total),
    };
  }
  /**
   * What blocks it, as links show them: at most 50, in the one family read. Those in other
   * repositories are read there as the caller (linksElsewhere). One they can't open, or past what
   * the request reads, is left out of the nodes and stays in `totalCount`, as in issueDependenciesSummary.
   */
  async blockedBy(
    a: PageArgs & DependencyOrder,
  ): Promise<Connection<IssueNode>> {
    const f = await this.family();
    return await this.linked(a, f.blockedBy, f.away?.blockedBy ?? []);
  }
  /** The pull requests here that close it (issueClosing), the latest to name it first. */
  async closedByPullRequestsReferences(
    a: PageArgs & {
      readonly includeClosedPrs: boolean | null;
      readonly orderByState: boolean | null;
    },
  ): Promise<Connection<PullRequestNode>> {
    const c = await this.ctx.data.closing(this.scope, this.number);
    const pulls = c.value.pulls.filter(
      (p) => p.merged || p.state === "open" || a.includeClosedPrs === true,
    );
    const open = (p: Issues.ClosingPull): boolean => p.state === "open";
    const inOrder =
      a.orderByState === true
        ? [...pulls.filter(open), ...pulls.filter((p) => !open(p))]
        : pulls;
    return sliceConnection(
      inOrder.map((p) => new ClosingPullNode(this.ctx, this.scope, p, c.names)),
      a,
    );
  }
  /** What it blocks, the same way. */
  async blocking(
    a: PageArgs & DependencyOrder,
  ): Promise<Connection<IssueNode>> {
    const f = await this.family();
    return await this.linked(a, f.blocking, f.away?.blocking ?? []);
  }
  async issueDependenciesSummary(): Promise<Issues.DependencyCounts> {
    return (await this.shared()).value.dependencies;
  }
  private async linked(
    a: PageArgs & DependencyOrder,
    found: readonly Issues.Dependency[],
    away: readonly Issues.DependencyElsewhere[],
  ): Promise<Connection<IssueNode>> {
    const { field, direction } = a.orderBy ?? LATEST_LINKED;
    const at = (d: {
      readonly createdAt: number;
      readonly addedAt: number;
    }): number => (field === "CREATED_AT" ? d.createdAt : d.addedAt);
    const sign = direction === "ASC" ? 1 : -1;
    const others = await Promise.all(
      away.map(async ({ addedAt, ...to }) => {
        const l = await this.ctx.data.elsewhere(to);
        return l === null || l === "unread" || l === "silent"
          ? []
          : [{ ...l.issue, addedAt, scope: l.scope }];
      }),
    );
    const items = [
      ...found.map((d) => ({ ...d, scope: this.scope })),
      ...others.flat(),
    ].sort((x, y) => {
      const apart = at(x) - at(y);
      return sign * (apart === 0 ? x.number - y.number : apart);
    });
    return pageConnection(
      { items, next: null },
      cursorAfter(a.after),
      wanted(a),
      found.length + away.length,
      (d) => headNode(this.ctx, d.scope, d),
    );
  }
}

// ---- pull requests ----

const REVIEW_STATE = {
  APPROVED: "APPROVED",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  COMMENTED: "COMMENTED",
  DISMISSED: "DISMISSED",
  PENDING: "PENDING",
} as const;

/** What a pull request was reached with: its issue part (issueOrPullRequest), or its stored pull. */
interface PullReached {
  readonly issue?: Named<Issues.Val>;
  readonly base?: Named<Pulls.Stored>;
  /** Its status, when the list it came in read it (the plan's pullStatus). */
  readonly status?: Pulls.ListedStatus | undefined;
}

/** A file's REST status as GitHub's PatchStatus. */
const CHANGE_TYPE: Readonly<Record<string, string>> = {
  added: "ADDED",
  removed: "DELETED",
  modified: "MODIFIED",
  renamed: "RENAMED",
  copied: "COPIED",
  changed: "CHANGED",
};

class PullRequestNode extends Conversation {
  readonly __typename = "PullRequest";
  protected readonly kind = "PullRequest";
  private loadedView: Promise<Named<Pulls.View>> | undefined = undefined;
  private readonly issue: Named<Issues.Val> | undefined;
  private base: Named<Pulls.Stored> | undefined;
  /** Asked for by number or id (its view is read): comments come from the view, as the plan has it. */
  private readonly byNumber: boolean;
  private readonly status: Named<Pulls.ListedStatus> | undefined;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    number: number,
    reached: PullReached,
  ) {
    super(ctx, scope, number);
    this.issue = reached.issue;
    this.base = reached.base;
    this.byNumber = reached.issue === undefined && reached.base === undefined;
    this.status =
      reached.status === undefined || reached.base === undefined
        ? undefined
        : { value: reached.status, names: reached.base.names };
  }
  /**
   * The Repo's GET /pulls/:n/view: the pull, its first reviews and comments, its last comments, its
   * head's checks rolled up from the request's one contexts cursor (graphql-plan.ts), and its base's
   * required contexts, in one read.
   */
  view(): Promise<Named<Pulls.View>> {
    this.loadedView ??= this.ctx.data.pullView(
      this.scope,
      this.number,
      rollupCursorOf(this.ctx.plan.contextsAfter),
    );
    return this.loadedView;
  }
  /** The issues here its description closes when it merges (issueClosing), as it names them. */
  async closingIssuesReferences(a: PageArgs): Promise<Connection<IssueNode>> {
    const { issues } = (await this.ctx.data.closing(this.scope, this.number))
      .value;
    return sliceConnection(
      issues.map((h) => headNode(this.ctx, this.scope, h)),
      a,
    );
  }
  private async pull(): Promise<Named<Pulls.Stored>> {
    if (this.base !== undefined) return this.base;
    const v = await this.view();
    this.base = { value: v.value.pull, names: v.names };
    return this.base;
  }
  private async full(): Promise<Named<Pulls.Val>> {
    const v = await this.view();
    return { value: v.value.pull, names: v.names };
  }
  protected async shared(): Promise<Named<Issues.Val>> {
    if (this.issue !== undefined) return this.issue;
    const p = await this.pull();
    return { value: p.value.issue, names: p.names };
  }
  async state(): Promise<string> {
    if (this.base === undefined && this.issue !== undefined)
      return this.issue.value.mergedAt !== null
        ? "MERGED"
        : this.issue.value.state === "closed"
          ? "CLOSED"
          : "OPEN";
    const p = (await this.pull()).value;
    if (p.merged !== null) return "MERGED";
    return p.issue.state === "closed" ? "CLOSED" : "OPEN";
  }
  async merged(): Promise<boolean> {
    return (await this.pull()).value.merged !== null;
  }
  async mergedAt(): Promise<string | null> {
    return iso((await this.pull()).value.merged?.at);
  }
  /** The commit its merge put on the base branch (REST's merge_commit_sha); null until it's merged. */
  async mergeCommit(): Promise<CommitNode | null> {
    const oid = (await this.pull()).value.merged?.oid;
    return oid === undefined
      ? null
      : new CommitNode(this.ctx, this.scope, oid, undefined);
  }
  async mergedBy(): Promise<ActorNode | OutsiderNode | null> {
    const p = await this.pull();
    return actorOf(this.ctx, p.names, p.value.merged?.by ?? null);
  }
  async isDraft(): Promise<boolean> {
    return (await this.pull()).value.draft;
  }
  async maintainerCanModify(): Promise<boolean> {
    return (await this.pull()).value.maintainerCanModify;
  }
  async baseRef(): Promise<RefNode> {
    return new RefNode(
      this.ctx,
      this.scope.dir,
      await this.baseRefName(),
      async () => (await this.standing()).rule,
      undefined,
      this.scope,
      async () => {
        const p = await this.pull();
        return p.names.repos.get(p.value.head.repoId);
      },
    );
  }
  async baseRefName(): Promise<string> {
    return short((await this.pull()).value.base.ref);
  }
  async headRefName(): Promise<string> {
    return short((await this.pull()).value.head.ref);
  }
  async headRefOid(): Promise<string> {
    return (await this.pull()).value.head.oid;
  }
  async baseRefOid(): Promise<string> {
    return (await this.pull()).value.base.oid;
  }
  async isCrossRepository(): Promise<boolean> {
    return (await this.pull()).value.head.repoId !== this.scope.dir.id;
  }
  async headRepository(
    _a: unknown,
    _ctx: unknown,
    info: GraphQLResolveInfo,
  ): Promise<RepositoryNode | null> {
    const p = await this.pull();
    const head = p.value.head;
    // A pull request opened by a refs/for push has no head branch, only refs/pull/<n>/head: null,
    // as GitHub answers for a head with no branch to fetch, so `gh pr checkout` fetches
    // refs/pull/<n>/head instead of looking for a branch named pull/<n>/head.
    if (short(head.ref) === "pull/" + String(this.number) + "/head")
      return null;
    if (head.repoId === this.scope.dir.id)
      return new RepositoryNode(this.ctx, this.scope, factsOf(this.scope));
    const fork = p.names.repos.get(head.repoId);
    if (fork === undefined || head.goneAt !== null) return null;
    // Fields past its names need the fork's own view (the plan's `forkRepo`): read it, on the
    // caller's seal, exactly when one is selected. A fork the caller can't see answers null.
    const seen = selectsAny(info, FORK_VIEW_FIELDS)
      ? await this.ctx.data
          .forkView(fork.id)
          .then((view) =>
            view === null
              ? null
              : new RepositoryNode(
                  this.ctx,
                  undefined,
                  factsOf({ dir: fork, view }),
                ),
          )
      : // Its names too are for its readers: the page's forks in one read.
        await this.ctx.itemRepository(fork.id);
    if (seen !== null) return seen;
    // Whoever reads a base that isn't public holds a role on it, and its private fork is named to
    // them, as GitHub's private forks take on their upstream's access: its names, read as private.
    // A public base's visitor gets only the forks they can open.
    if (factsOf(this.scope).visibility === "public") return null;
    return new RepositoryNode(this.ctx, undefined, {
      id: fork.id,
      owner: { id: fork.ownerId, login: fork.owner, type: fork.ownerType },
      name: fork.name,
      visibility: null,
      description: null,
      defaultBranch: null,
      createdAt: iso(fork.createdAt),
      updatedAt: null,
      pushedAt: null,
      permission: null,
      parentId: null,
      archived: null,
      hasWiki: null,
      hasIssues: null,
      isTemplate: null,
      topics: null,
      view: null,
    });
  }
  async headRepositoryOwner(): Promise<ActorNode | null> {
    const p = await this.pull();
    const head = p.value.head;
    if (head.repoId === this.scope.dir.id)
      return new ActorNode(this.ctx, {
        id: this.scope.dir.ownerId,
        login: this.scope.dir.owner,
        type: this.scope.dir.ownerType,
      });
    const fork = p.names.repos.get(head.repoId);
    return fork === undefined
      ? null
      : new ActorNode(this.ctx, {
          id: fork.ownerId,
          login: fork.owner,
          type: fork.ownerType,
        });
  }
  async autoMergeRequest() {
    const { am, names } =
      this.status === undefined
        ? await this.full().then((f) => ({
            am: f.value.autoMerge,
            names: f.names,
          }))
        : { am: this.status.value.autoMerge, names: this.status.names };
    if (am === null) return null;
    return {
      authorEmail: null,
      commitBody: am.commitMessage,
      commitHeadline: am.commitTitle,
      mergeMethod: am.method.toUpperCase(),
      enabledAt: am.enabledAt === undefined ? null : iso(am.enabledAt),
      enabledBy: actorOf(this.ctx, names, am.enabledBy),
      pullRequest: this,
    };
  }
  async mergeable(): Promise<string> {
    const p = (await this.pull()).value;
    return p.mergeable === "clean"
      ? "MERGEABLE"
      : p.mergeable === "conflicting"
        ? "CONFLICTING"
        : "UNKNOWN";
  }
  /**
   * How it stands against its base's rule: its list's status, else its view's. The same for every
   * reader, with no bypass applied, as GitHub's.
   */
  private async standing(): Promise<Pulls.Standing> {
    return this.status?.value ?? (await this.view()).value.standing;
  }
  /**
   * GitHub's mergeStateStatus: the merge gate's mergeable_state, so BLOCKED means a protection rule
   * isn't met (not that a review was merely requested).
   */
  async mergeStateStatus(): Promise<string> {
    return (await this.standing()).mergeableState.toUpperCase();
  }
  // The merge queue (the Repo's merge-queue aspect): the view's queueRequired and queueEntry.
  async isInMergeQueue(): Promise<boolean> {
    return (await this.full()).value.queueEntry !== null;
  }
  async isMergeQueueEnabled(): Promise<boolean> {
    return (await this.full()).value.queueRequired;
  }
  async mergeQueue(): Promise<MergeQueueNode | null> {
    const p = (await this.full()).value;
    return p.queueRequired
      ? new MergeQueueNode(this.ctx, this.scope, short(p.base.ref))
      : null;
  }
  async mergeQueueEntry(): Promise<MergeQueueEntryNode | null> {
    const p = await this.full();
    const e = p.value.queueEntry;
    return e === null
      ? null
      : new MergeQueueEntryNode(this.ctx, this.scope, e, p.names, this);
  }
  async additions(): Promise<number | null> {
    return (await this.pull()).value.additions;
  }
  async deletions(): Promise<number | null> {
    return (await this.pull()).value.deletions;
  }
  async changedFiles(): Promise<number | null> {
    return (await this.pull()).value.changedFiles;
  }
  /** What its reviews come to where its base's rule requires some; null where it requires none. */
  async reviewDecision(): Promise<string | null> {
    return (await this.standing()).decision?.toUpperCase() ?? null;
  }
  /**
   * Its commits, oldest first. `commits(last: 1)` is its head, from its view (gh's checks and
   * status ask that); anything else is its list of commits (graphql-plan.ts commitList), every one
   * in one read, at most 250 as its Commits tab and REST list them.
   */
  /** Whether its commits aren't here (Pulls.CommitsGone): `error` is then the code read's refusal, and the rest of the pull still answers. */
  private async commitsGone(error?: unknown): Promise<boolean> {
    if ((await this.pull()).value.commitsGone !== undefined) return true;
    if (error !== undefined) throw error;
    return false;
  }
  async commits(a: PageArgs) {
    // None to list, and no count of them, which would be a wrong one: gh shows the pull without them.
    const none = { ...connection([], 0, false, false), totalCount: null };
    const cursor =
      given(a.after) !== undefined || given(a.before) !== undefined;
    const headOnly =
      givenNumber(a.first) === undefined &&
      (givenNumber(a.last) ?? 2) <= 1 &&
      !cursor;
    if (!headOnly) {
      const list = await this.ctx.data
        .pullCommits(this.scope, this.number)
        .catch(async (error: unknown) => {
          await this.commitsGone(error);
          return null;
        });
      if (list === null) return none;
      const c = sliceConnection(
        list.items.map((x) => ({
          __typename: "PullRequestCommit",
          id: nodeId(
            "Commit",
            naming(this.scope),
            "pr" + String(this.number) + ":" + x.sha,
          ),
          url: this.url() + "/commits/" + x.sha,
          commit: new CommitNode(this.ctx, this.scope, x.sha, undefined, x),
        })),
        a,
      );
      return { ...c, totalCount: list.total };
    }
    if (await this.commitsGone()) return none;
    const p = (
      this.status === undefined ? await this.full() : await this.pull()
    ).value;
    const total = Math.max(1, p.commits ?? 1);
    const head = {
      __typename: "PullRequestCommit",
      id: nodeId(
        "Commit",
        naming(this.scope),
        "pr" + String(this.number) + ":" + p.head.oid,
      ),
      url: this.url() + "/commits/" + p.head.oid,
      commit: new CommitNode(this.ctx, this.scope, p.head.oid, this),
    };
    const last = givenNumber(a.last);
    const first = givenNumber(a.first);
    const wantsHead =
      last !== undefined
        ? last >= 1
        : first !== undefined
          ? total <= first
          : true;
    const items =
      wantsHead && given(a.after) === undefined
        ? [{ node: head, cursor: encodeCursor({ from: "", skip: total }) }]
        : [];
    return {
      ...connection(items, total, false, total > 1),
      // Not counted yet: null, never the one commit known of.
      totalCount: p.commits === null ? null : total,
    };
  }
  async reviewRequests(a: PageArgs) {
    const p = await this.pull();
    const people = p.value.requestedReviewers.map((id) => {
      const u = accountOf(p.names, id);
      return {
        id: nodeId(
          "PullRequestReview",
          naming(this.scope),
          "rq:" + String(this.number) + ":" + u.login,
        ),
        asCodeOwner: false,
        requestedReviewer: new ActorNode(this.ctx, u),
      };
    });
    const names = await this.ctx.data.teamsAsked(
      this.scope,
      p.value.requestedTeams,
    );
    const teams = p.value.requestedTeams.map((t) => ({
      id: nodeId(
        "PullRequestReview",
        naming(this.scope),
        "rqt:" + String(this.number) + ":" + String(t),
      ),
      asCodeOwner: false,
      // Somebody outside the organization isn't told what its teams are called: its number stands for one.
      requestedReviewer: teamNode(
        names.get(t) ?? { id: t, slug: String(t), name: String(t) },
        new ActorNode(this.ctx, {
          id: this.scope.dir.ownerId,
          login: this.scope.dir.owner,
          type: "Organization",
        }),
      ),
    }));
    return sliceConnection([...people, ...teams], a);
  }
  /**
   * The view's first reviews; with a cursor, `states` or `last` alone, the `reviewsPage` read; and for
   * `states: [PENDING]`, the caller's own draft.
   */
  async reviews(
    a: PageArgs & { readonly states: readonly string[] | null | undefined },
  ): Promise<Connection<ReviewNode>> {
    const states = statesAsked(a.states);
    const last =
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined;
    if (states !== undefined || last)
      return await this.reviewsOf(a, states, last);
    const v = await this.view();
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const make = (names: Names) => (x: Pulls.ReviewVal) =>
      new ReviewNode(this.ctx, this.scope, x, names);
    const first = v.value.reviews;
    if (at.from === "") {
      const total = first.items.length + (first.next === null ? 0 : 1);
      return pageConnection(first, at, n, total, make(v.names));
    }
    const page = await this.ctx.data.reviews(this.scope, this.number, {
      cursor: at.from,
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return pageConnection(
      page.value,
      at,
      n,
      first.items.length + page.value.items.length,
      make(page.names),
    );
  }
  /** `reviews` of some states, or its last ones. */
  private async reviewsOf(
    a: PageArgs,
    asked: readonly string[] | undefined,
    last: boolean,
  ): Promise<Connection<ReviewNode>> {
    const n = wanted(a);
    const { data } = this.ctx;
    if (asked?.includes("PENDING") === true) {
      if (asked.length > 1)
        throw new GqlFail(
          "UNPROCESSABLE",
          "`states: [PENDING]` is your own draft: ask for it by itself.",
        );
      const p = await data.pendingReview(this.scope, this.number);
      const items = p.value === undefined ? [] : [p.value];
      const at = cursorAfter(a.after);
      return pageConnection(
        { items, next: null },
        at,
        n,
        items.length,
        (x) => new ReviewNode(this.ctx, this.scope, x, p.names),
      );
    }
    const states =
      asked === undefined
        ? undefined
        : Pulls.SUBMITTED_STATES.filter((s) => asked.includes(s));
    if (last) {
      if (given(a.before) !== undefined || given(a.after) !== undefined)
        throw new GqlFail(
          "UNPROCESSABLE",
          "`reviews` pages forward here: use `first` and `after`, or `last` alone.",
        );
      const page = await data.reviews(this.scope, this.number, {
        limit: Math.max(1, n),
        order: "desc",
        states,
      });
      const items = page.value.items.slice(0, n).toReversed();
      return connection(
        items.map((x) => ({
          node: new ReviewNode(this.ctx, this.scope, x, page.names),
          cursor: encodeCursor({ from: String(x.reviewId), skip: 0 }),
        })),
        items.length + (page.value.next === null ? 0 : 1),
        false,
        page.value.next !== null,
      );
    }
    const at = cursorAfter(a.after);
    const page = await data.reviews(this.scope, this.number, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
      states,
    });
    return pageConnection(
      page.value,
      at,
      n,
      page.value.items.length + (page.value.next === null ? 0 : 1),
      (x) => new ReviewNode(this.ctx, this.scope, x, page.names),
    );
  }
  /** Its line conversations (`reviewThreads`): a page from a cursor, or its last ones. */
  async reviewThreads(a: PageArgs): Promise<Connection<ReviewThreadNode>> {
    const n = wanted(a);
    const make = (p: Named<Pulls.ReviewThreadsPage>) => {
      const { canResolve } = p.value;
      return (t: Pulls.ReviewThreadVal) =>
        new ReviewThreadNode(
          this.ctx,
          this.scope,
          { ...t, canResolve },
          p.names,
        );
    };
    const last =
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined;
    if (last || given(a.before) !== undefined) {
      if (
        !last ||
        given(a.before) !== undefined ||
        given(a.after) !== undefined
      )
        throw new GqlFail(
          "UNPROCESSABLE",
          "`reviewThreads` pages forward here: use `first` and `after`, or `last` alone.",
        );
      const page = await this.ctx.data.reviewThreads(this.scope, this.number, {
        limit: Math.max(1, n),
        order: "desc",
      });
      const items = page.value.items.slice(0, n).toReversed();
      return connection(
        items.map((t) => ({
          node: make(page)(t),
          cursor: encodeCursor({ from: String(t.threadId), skip: 0 }),
        })),
        items.length + (page.value.next === null ? 0 : 1),
        false,
        page.value.next !== null,
      );
    }
    const at = cursorAfter(a.after);
    if (at.from !== "" && !/^\d{1,15}$/.test(at.from))
      throw badCursor(given(a.after) ?? "");
    const page = await this.ctx.data.reviewThreads(this.scope, this.number, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
      order: "asc",
    });
    return pageConnection(
      page.value,
      at,
      n,
      page.value.items.length + (page.value.next === null ? 0 : 1),
      make(page),
    );
  }
  /**
   * Its files, head against the merge base (`pullFiles`: the engine's page of 100 holding this one),
   * at most 3,000; a cursor names the page and the place in it.
   */
  async files(a: PageArgs) {
    const at = cursorAfter(a.after);
    if (at.from !== "" && !/^\d{1,3}$/.test(at.from))
      throw badCursor(given(a.after) ?? "");
    const page = at.from === "" ? 1 : Number(at.from);
    const got = await this.ctx.data
      .pullFiles(this.scope, this.number, page)
      .catch(async (error: unknown) => {
        await this.commitsGone(error);
        return null;
      });
    if (got === null) return null;
    return pageConnection(
      { items: got.items, next: got.more ? String(page + 1) : null },
      at,
      wanted(a),
      got.total,
      (f) => ({
        path: f.filename,
        additions: f.additions,
        deletions: f.deletions,
        changeType: CHANGE_TYPE[f.status] ?? "MODIFIED",
      }),
    );
  }
  async latestReviews(a: PageArgs): Promise<Connection<ReviewNode>> {
    const s = this.status;
    if (s !== undefined)
      return sliceConnection(
        s.value.verdicts.items
          .filter((r) => r.state !== "COMMENTED")
          .map((x) => new ReviewNode(this.ctx, this.scope, x, s.names)),
        a,
      );
    const v = await this.view();
    const latest = new Map<number, Pulls.ReviewVal>();
    // Somebody on GitHub is told apart by their id there, below zero, where no account here has one.
    for (const r of v.value.reviews.items)
      if (r.state !== "COMMENTED")
        latest.set(
          r.author.outside === undefined
            ? r.author.accountId
            : outsideId(r.author.outside),
          r,
        );
    return sliceConnection(
      [...latest.values()].map(
        (x) => new ReviewNode(this.ctx, this.scope, x, v.names),
      ),
      a,
    );
  }
  /**
   * By number, the view's comments: `first` (no cursor) from its first 100, `last` (no cursor)
   * from its last 100; with a cursor, the `comments` read from it.
   */
  override async comments(
    a: PageArgs,
    ctx: GraphqlContext,
    info: GraphQLResolveInfo,
  ): Promise<Connection<CommentNode>> {
    if (!this.byNumber || given(a.after) !== undefined)
      return await super.comments(a, ctx, info);
    const v = await this.view();
    const total = v.value.pull.issue.comments;
    const last = givenNumber(a.last);
    if (last !== undefined && givenNumber(a.first) === undefined)
      return tailConnection(
        this.ctx,
        this.scope,
        { value: v.value.commentsLast, names: v.names },
        last,
        total,
      );
    return pageConnection(
      v.value.comments,
      { from: "", skip: 0 },
      wanted(a),
      total,
      (c) => new CommentNode(this.ctx, this.scope, c, v.names),
    );
  }
  /** The base branch's required contexts (the view's, from its rule). */
  async requiredChecks(): Promise<ReadonlySet<string>> {
    return new Set((await this.view()).value.required);
  }
  /**
   * The head commit's checks rolled up (its list's counts, or the view's), or undefined without
   * checks:read.
   */
  async headChecks(): Promise<Ci.Rollup | undefined> {
    if (this.status !== undefined) return this.status.value.rollup ?? undefined;
    return (await this.view()).value.rollup ?? undefined;
  }
}

/** A pull request as a link to it shows it: its title and state are in hand (linkedPull). */
class LinkedPullNode extends PullRequestNode {
  private readonly link: Omit<Issues.ClosingPull, "author">;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    link: Omit<Issues.ClosingPull, "author">,
  ) {
    super(ctx, scope, link.number, {});
    this.link = link;
  }
  override title(): Promise<string> {
    return Promise.resolve(this.link.title);
  }
  override closed(): Promise<boolean> {
    return Promise.resolve(this.link.state === "closed");
  }
  override state(): Promise<string> {
    const { merged, state } = this.link;
    return Promise.resolve(
      merged ? "MERGED" : state === "closed" ? "CLOSED" : "OPEN",
    );
  }
  override merged(): Promise<boolean> {
    return Promise.resolve(this.link.merged);
  }
  override isDraft(): Promise<boolean> {
    return Promise.resolve(this.link.draft);
  }
}

/** A pull request as the issue it closes shows it: who opened it too (closingPull). */
class ClosingPullNode extends LinkedPullNode {
  private readonly opener: ActorNode | OutsiderNode | null;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    link: Issues.ClosingPull,
    names: Names,
  ) {
    super(ctx, scope, link);
    this.opener = actorOf(ctx, names, link.author);
  }
  override author(): Promise<ActorNode | OutsiderNode | null> {
    return Promise.resolve(this.opener);
  }
}

type Found = ReviewsAnswer["reviews"][number];

/** An issue a search across repositories found: what the search has of it (graphql-sources FOUND_FIELDS). */
class FoundIssueNode extends IssueNode {
  private readonly entry: Found;
  constructor(ctx: GraphqlContext, scope: GraphqlRepo, entry: Found) {
    super(ctx, scope, entry.number, undefined, {
      number: entry.number,
      title: entry.title,
      state: entry.state === "open" ? "open" : "closed",
      stateReason: null,
    });
    this.entry = entry;
  }
  override createdAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.createdAt));
  }
  override updatedAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.updatedAt));
  }
  override closedAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.closedAt));
  }
}

/** A pull request a search across repositories found, the same way. */
class FoundPullNode extends LinkedPullNode {
  private readonly entry: Found;
  constructor(ctx: GraphqlContext, scope: GraphqlRepo, entry: Found) {
    super(ctx, scope, {
      number: entry.number,
      title: entry.title,
      state: entry.state === "open" ? "open" : "closed",
      merged: entry.state === "merged",
      draft: entry.pull?.draft ?? false,
    });
    this.entry = entry;
  }
  override createdAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.createdAt));
  }
  override updatedAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.updatedAt));
  }
  override closedAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.closedAt));
  }
  override mergedAt(): Promise<string | null> {
    return Promise.resolve(iso(this.entry.mergedAt));
  }
}

/** Every field a selection asks, by name, those its fragments bring among them. */
function fieldNames(info: GraphQLResolveInfo): readonly string[] {
  const within = (set: SelectionSetNode | undefined): readonly string[] =>
    (set?.selections ?? []).flatMap((sel) =>
      sel.kind === Kind.FIELD
        ? [sel.name.value]
        : within(
            sel.kind === Kind.INLINE_FRAGMENT
              ? sel.selectionSet
              : info.fragments[sel.name.value]?.selectionSet,
          ),
    );
  return info.fieldNodes.flatMap((f) => within(f.selectionSet));
}

/** What an issue's or a pull request's id answers of it, with no read. */
const ID_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "__typename",
  "issueFieldValues",
]);

/**
 * Whether `nodes(ids:)` is answered from the ids themselves: issues and pull requests asked for
 * nothing more (`fields`, by name). GitHub's MCP server asks each result of a search for its issue
 * fields so, whichever repositories they're in. It says nothing of whether they exist.
 */
const fromIdsAlone = (
  ids: readonly string[],
  fields: readonly string[],
): boolean =>
  fields.every((n) => ID_FIELDS.has(n)) &&
  ids.every((id) => {
    const type = parseNodeId(id)?.type;
    return type === "Issue" || type === "PullRequest";
  });

/** Whether a field's selection asks any of `names`, through inline fragments and fragment spreads. */
function selectsAny(
  info: GraphQLResolveInfo,
  names: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  const within = (set: SelectionSetNode | undefined): boolean =>
    set !== undefined &&
    set.selections.some((sel) => {
      if (sel.kind === Kind.FIELD) return names.has(sel.name.value);
      if (sel.kind === Kind.INLINE_FRAGMENT) return within(sel.selectionSet);
      const name = sel.name.value;
      if (seen.has(name)) return false;
      seen.add(name);
      return within(info.fragments[name]?.selectionSet);
    });
  return info.fieldNodes.some((f) => within(f.selectionSet));
}

const short = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** A line conversation, by the read that gave it: its comments and their names in hand. */
class ReviewThreadNode {
  readonly __typename = "PullRequestReviewThread";
  readonly path: string;
  readonly isOutdated: boolean;
  readonly isResolved: boolean;
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly t: Pulls.ReviewThreadRead;
  private readonly names: Names;
  /** Its first comment that's still there: every one of a thread's is on the same lines. */
  private readonly at: Pulls.ReviewCommentVal | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    t: Pulls.ReviewThreadRead,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.t = t;
    this.names = names;
    this.path = t.path;
    this.isOutdated = t.outdated;
    this.isResolved = t.resolved !== null;
    this.at = t.comments[0];
  }
  id(): string {
    return nodeId(
      "PullRequestReviewThread",
      naming(this.r),
      String(this.t.pull) + "/" + String(this.t.threadId),
    );
  }
  isCollapsed(): boolean {
    return this.isResolved;
  }
  viewerCanResolve(): boolean {
    return this.t.canResolve && !this.isResolved;
  }
  viewerCanUnresolve(): boolean {
    return this.t.canResolve && this.isResolved;
  }
  resolvedBy(): ActorNode | OutsiderNode | null {
    return this.t.resolved === null
      ? null
      : actorOf(this.ctx, this.names, this.t.resolved.by);
  }
  subjectType(): "LINE" | "FILE" {
    return this.at?.subject === "file" ? "FILE" : "LINE";
  }
  line(): number | null {
    return this.at?.line ?? null;
  }
  startLine(): number | null {
    return this.at?.startLine ?? null;
  }
  originalLine(): number | null {
    return this.at?.originalLine ?? null;
  }
  originalStartLine(): number | null {
    return this.at?.originalStartLine ?? null;
  }
  diffSide(): Pulls.DiffSide {
    return this.at?.side ?? "RIGHT";
  }
  startDiffSide(): Pulls.DiffSide | null {
    return this.at?.startSide ?? null;
  }
  comments(a: PageArgs): Connection<ReviewCommentNode> {
    if (
      this.t.more &&
      givenNumber(a.first) === undefined &&
      givenNumber(a.last) !== undefined
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "A review thread gives its first 100 comments, and this one has more: ask with `first`.",
      );
    return {
      ...sliceConnection(
        this.t.comments.map(
          (c) => new ReviewCommentNode(this.ctx, this.r, c, this.names, this.t),
        ),
        a,
      ),
      totalCount: Math.max(this.t.comments.length, this.t.replies + 1),
    };
  }
  pullRequest(): PullRequestNode {
    return new PullRequestNode(this.ctx, this.r, this.t.pull, {});
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.r, factsOf(this.r));
  }
}

/** A comment on a line or a file of a pull request. */
class ReviewCommentNode {
  readonly __typename = "PullRequestReviewComment";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly c: Pulls.ReviewCommentVal;
  private readonly names: Names;
  /** The thread it was read with; undefined for a comment read alone. */
  private readonly thread: Pulls.ReviewThreadVal | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    c: Pulls.ReviewCommentVal,
    names: Names,
    thread?: Pulls.ReviewThreadVal,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.c = c;
    this.names = names;
    this.thread = thread;
  }
  id(): string {
    return nodeId("PullRequestReviewComment", naming(this.r), this.c.commentId);
  }
  databaseId(): number | null {
    return graphqlDatabaseId(this.c.commentId);
  }
  fullDatabaseId(): string {
    return String(this.c.commentId);
  }
  author(): ActorNode | OutsiderNode | null {
    return actorOf(this.ctx, this.names, this.c.author);
  }
  authorAssociation(): string {
    return ASSOCIATION[this.c.authorRelation];
  }
  body(): string {
    return this.c.body;
  }
  bodyText(): string {
    return this.c.body;
  }
  createdAt(): string | null {
    return iso(this.c.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.c.updatedAt ?? this.c.createdAt);
  }
  publishedAt(): string | null {
    return iso(this.c.createdAt);
  }
  pullRequestReview(): ReviewRefNode | null {
    return this.c.reviewId === null
      ? null
      : new ReviewRefNode(this.ctx, this.r, this.c.pull, this.c.reviewId);
  }
  path(): string {
    return this.c.path;
  }
  subjectType(): "LINE" | "FILE" {
    return this.c.subject === "file" ? "FILE" : "LINE";
  }
  line(): number | null {
    return this.c.line;
  }
  startLine(): number | null {
    return this.c.startLine;
  }
  originalLine(): number | null {
    return this.c.originalLine;
  }
  originalStartLine(): number | null {
    return this.c.originalStartLine;
  }
  outdated(): boolean {
    return this.c.outdated;
  }
  diffHunk(): string {
    return this.c.diffHunk;
  }
  commit(): CommitNode {
    return new CommitNode(this.ctx, this.r, this.c.commitOid, undefined);
  }
  originalCommit(): CommitNode {
    return new CommitNode(
      this.ctx,
      this.r,
      this.c.originalCommitOid,
      undefined,
    );
  }
  /**
   * The comment it answers, its thread's first: in hand with its thread (null once it's deleted), and
   * read for a comment reached alone (`reviewComment`).
   */
  async replyTo(): Promise<ReviewCommentNode | null> {
    const to = this.c.inReplyTo;
    if (to === null) return null;
    if (this.thread !== undefined) {
      const first = this.thread.comments.find((c) => c.commentId === to);
      return first === undefined
        ? null
        : new ReviewCommentNode(
            this.ctx,
            this.r,
            first,
            this.names,
            this.thread,
          );
    }
    const c = await this.ctx.data.reviewComment(this.r, to);
    return new ReviewCommentNode(this.ctx, this.r, c.value, c.names);
  }
  isMinimized(): boolean {
    return false;
  }
  minimizedReason(): null {
    return null;
  }
  reactionGroups() {
    return reactionGroups(this.c.reactions, null);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/pull/" +
      String(this.c.pull) +
      "#discussion_r" +
      String(this.c.commentId)
    );
  }
  viewerDidAuthor(): boolean {
    return isViewer(this.ctx, this.c.author);
  }
  pullRequest(): PullRequestNode {
    return new PullRequestNode(this.ctx, this.r, this.c.pull, {});
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.r, factsOf(this.r));
  }
}

/** A review's id names its pull request too, as REST's node_id does: a review is read there. */
const reviewNodeId = (r: GraphqlRepo, pull: number, reviewId: number): string =>
  nodeId("PullRequestReview", naming(r), String(pull) + "/" + String(reviewId));

/** A review named by one of its comments: its id in hand, the rest read when it's asked (`review`). */
class ReviewRefNode {
  readonly __typename = "PullRequestReview";
  readonly databaseId: number;
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly pull: number;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    pull: number,
    reviewId: number,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.pull = pull;
    this.databaseId = reviewId;
  }
  id(): string {
    return reviewNodeId(this.r, this.pull, this.databaseId);
  }
  private async whole(): Promise<ReviewNode> {
    const v = await this.ctx.data.review(this.r, this.pull, this.databaseId);
    return new ReviewNode(this.ctx, this.r, v.value, v.names);
  }
  async author(): Promise<ActorNode | OutsiderNode | null> {
    return (await this.whole()).author();
  }
  async authorAssociation(): Promise<string> {
    return (await this.whole()).authorAssociation();
  }
  async body(): Promise<string> {
    return (await this.whole()).body();
  }
  async state(): Promise<string> {
    return (await this.whole()).state();
  }
  async submittedAt(): Promise<string | null> {
    return (await this.whole()).submittedAt();
  }
  async createdAt(): Promise<string | null> {
    return (await this.whole()).createdAt();
  }
  async commit(): Promise<CommitNode> {
    return (await this.whole()).commit();
  }
  async url(): Promise<string> {
    return (await this.whole()).url();
  }
  includesCreatedEdit(): boolean {
    return false;
  }
  /** A review takes none (ReviewNode). */
  reactionGroups() {
    return reactionGroups(NO_REACTIONS, null);
  }
}

class ReviewNode {
  readonly __typename = "PullRequestReview";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly x: Pulls.ReviewVal;
  private readonly names: Names;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    x: Pulls.ReviewVal,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.x = x;
    this.names = names;
  }
  id(): string {
    return reviewNodeId(this.r, this.x.pull, this.x.reviewId);
  }
  databaseId(): number {
    return this.x.reviewId;
  }
  author(): ActorNode | OutsiderNode | null {
    return actorOf(this.ctx, this.names, this.x.author);
  }
  authorAssociation(): string {
    return ASSOCIATION[this.x.authorRelation];
  }
  body(): string {
    return this.x.body;
  }
  state(): string {
    return REVIEW_STATE[this.x.state];
  }
  submittedAt(): string | null {
    return iso(this.x.submittedAt);
  }
  createdAt(): string | null {
    return iso(this.x.submittedAt);
  }
  commit(): CommitNode {
    return new CommitNode(this.ctx, this.r, this.x.commitOid, undefined);
  }
  includesCreatedEdit(): boolean {
    return false;
  }
  reactionGroups() {
    return reactionGroups(NO_REACTIONS, null);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/pull/" +
      String(this.x.pull) +
      "#pullrequestreview-" +
      String(this.x.reviewId)
    );
  }
}

// ---- the merge queue ----

/** A branch's merge queue: the Repo's GET /merge-queue?branch= once a field needs it. */
class MergeQueueNode {
  readonly __typename = "MergeQueue";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  /** The branch (short name). */
  private readonly branch: string;
  constructor(ctx: GraphqlContext, r: GraphqlRepo, branch: string) {
    this.ctx = ctx;
    this.r = r;
    this.branch = branch;
  }
  private load(): Promise<Named<MergeQueue.QueueVal>> {
    return this.ctx.data.mergeQueue(this.r, this.branch);
  }
  id(): string {
    return nodeId("MergeQueue", naming(this.r), this.branch);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/queue/" +
      enc(this.branch)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.r, factsOf(this.r));
  }
  nextEntryEstimatedTimeToMerge(): null {
    return null;
  }
  async configuration() {
    const c = (await this.load()).value.configuration;
    if (c === null) return null;
    return {
      checkResponseTimeout: c.timeout,
      maximumEntriesToBuild: c.maxBuild,
      maximumEntriesToMerge: c.maxMerge,
      mergeMethod: c.method,
      mergingStrategy: c.grouping,
      minimumEntriesToMerge: c.minMerge,
      minimumEntriesToMergeWaitTime: c.minWait,
    };
  }
  async entries(a: PageArgs): Promise<Connection<MergeQueueEntryNode>> {
    const q = await this.load();
    return sliceConnection(
      q.value.entries.map(
        (e) => new MergeQueueEntryNode(this.ctx, this.r, e, q.names, undefined),
      ),
      a,
    );
  }
}

/** A merge queue entry, as the Repo's merge queue answers it. */
class MergeQueueEntryNode {
  readonly __typename = "MergeQueueEntry";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly e: MergeQueue.EntryVal;
  private readonly names: Names;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    e: MergeQueue.EntryVal,
    names: Names,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.e = e;
    this.names = names;
    this.pr = pr;
  }
  id(): string {
    return nodeId("MergeQueueEntry", naming(this.r), this.e.number);
  }
  position(): number {
    return this.e.position;
  }
  state(): string {
    return this.e.state;
  }
  enqueuedAt(): string | null {
    return iso(this.e.enqueuedAt);
  }
  enqueuer(): ActorNode | null {
    return actorOf(this.ctx, this.names, this.e.enqueuer);
  }
  jump(): boolean {
    return this.e.jump;
  }
  solo(): boolean {
    return false;
  }
  estimatedTimeToMerge(): null {
    return null;
  }
  /** The group's commit, once built (what will land). */
  headCommit(): CommitNode | null {
    const g = this.e.group;
    return g === null
      ? null
      : new CommitNode(this.ctx, this.r, g.head, undefined);
  }
  baseCommit(): CommitNode | null {
    const g = this.e.group;
    return g === null
      ? null
      : new CommitNode(this.ctx, this.r, g.base, undefined);
  }
  pullRequest(): PullRequestNode {
    return this.pr ?? new PullRequestNode(this.ctx, this.r, this.e.number, {});
  }
  mergeQueue(): MergeQueueNode {
    return new MergeQueueNode(this.ctx, this.r, short(this.e.base));
  }
}

// ---- commits and checks (the Repo's ci aspect) ----

/** The rollup's cursor a GraphQL contexts cursor carries (graphql-plan.ts contextsAfter). */
function rollupCursorOf(after: string | null): string | null {
  if (after === null) return null;
  const c = unb64u(after);
  if (c === undefined || !/^[cs]:/.test(c)) throw badCursor(after);
  return c;
}

/** A commit's author or committer, or a co-author its message names (GitHub's GitActor). */
interface GitActorNode {
  readonly name: string;
  readonly email: string;
  readonly date: string | null;
  readonly user: ActorNode | null;
  avatarUrl(): string;
}

function gitActor(
  ctx: GraphqlContext,
  sig: {
    readonly name: string;
    readonly email: string;
    readonly date: string | null;
  },
  who: GraphqlPullCommit["author"],
): GitActorNode {
  // `user` is a User: an agent's commit (a Bot) answers none, as GitHub's does for an app.
  const user =
    who === null || who.type !== "User"
      ? null
      : new ActorNode(ctx, { id: who.id, login: who.login, type: "User" });
  return {
    name: sig.name,
    email: sig.email,
    date: sig.date,
    user,
    avatarUrl: () =>
      ctx.origin + "/avatars/" + enc(who === null ? "ghost" : who.login),
  };
}

/** A commit message's first line. */
function headlineOf(message: string): string {
  const end = message.indexOf("\n");
  return (end === -1 ? message : message.slice(0, end)).trimEnd();
}

/** A commit message past its first line and the blank lines after it. */
function bodyOf(message: string): string {
  const end = message.indexOf("\n");
  if (end === -1) return "";
  const rest = message.slice(end + 1);
  return rest.replace(/^\s*\n/, "").trimEnd();
}

/** A `Co-authored-by: Name <email>` trailer, GitHub's way of naming a commit's other authors. */
const CO_AUTHOR = /^co-authored-by:\s*(.+?)\s*<([^<>\s]+)>\s*$/gim;

/** The people a message's `Co-authored-by: Name <email>` trailers name, in order, each once. */
function coAuthorsOf(
  message: string,
): { readonly name: string; readonly email: string }[] {
  const out: { name: string; email: string }[] = [];
  const seen = new Set<string>();
  for (const m of message.matchAll(CO_AUTHOR)) {
    const name = m[1] ?? "";
    const email = m[2] ?? "";
    if (email === "" || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    out.push({ name, email });
  }
  return out;
}

interface HistoryArgs {
  readonly first: number | null | undefined;
  readonly after: string | null | undefined;
  readonly path: string | null | undefined;
}

class CommitNode {
  readonly __typename = "Commit";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  readonly sha: string;
  /** The pull request this commit was reached from (its head: the rollup and isRequired). */
  readonly pr: PullRequestNode | undefined;
  /** Its message, dates and authors, where a list of commits made it. */
  private readonly listed: GraphqlPullCommit | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    sha: string,
    pr: PullRequestNode | undefined,
    listed?: GraphqlPullCommit,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.sha = sha;
    this.pr = pr;
    this.listed = listed;
  }
  private async info(): Promise<GraphqlPullCommit> {
    if (this.listed !== undefined) return this.listed;
    if (this.pr === undefined) {
      const page = await this.ctx.data.commitLog(this.r, {
        from: this.sha,
        path: undefined,
        first: 1,
        after: undefined,
      });
      const own = page.items[0];
      if (own === undefined)
        throw new GqlFail("NOT_FOUND", "No commit found for " + this.sha);
      return own;
    }
    // A pull request's head commit: its list has it, with the rest of the pull's.
    const list = await this.ctx.data.pullCommits(this.r, this.pr.number);
    const found = list.items.find((x) => x.sha === this.sha);
    if (found === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "This pull request has more commits than the 250 listed, so its head's message isn't answered here.",
      );
    return found;
  }
  async message(): Promise<string> {
    return (await this.info()).commit.message;
  }
  /** Its message's first line. */
  async messageHeadline(): Promise<string> {
    return headlineOf((await this.info()).commit.message);
  }
  /** Its message past the first line, without the blank lines between. */
  async messageBody(): Promise<string> {
    return bodyOf((await this.info()).commit.message);
  }
  async committedDate(): Promise<string | null> {
    return (await this.info()).commit.committer.date;
  }
  async authoredDate(): Promise<string | null> {
    return (await this.info()).commit.author.date;
  }
  async author(): Promise<GitActorNode> {
    const c = await this.info();
    return gitActor(this.ctx, c.commit.author, c.author);
  }
  async committer(): Promise<GitActorNode> {
    const c = await this.info();
    return gitActor(this.ctx, c.commit.committer, c.committer);
  }
  /** Its author, then each `Co-authored-by:` trailer's, as GitHub's `authors` lists them. */
  async authors(a: PageArgs): Promise<Connection<GitActorNode>> {
    const c = await this.info();
    const known = new Map<string, GraphqlPullCommit["author"]>();
    for (const [sig, who] of [
      [c.commit.author, c.author],
      [c.commit.committer, c.committer],
    ] as const)
      if (who !== null) known.set(sig.email.toLowerCase(), who);
    const all = [
      gitActor(this.ctx, c.commit.author, c.author),
      ...coAuthorsOf(c.commit.message).map((p) =>
        gitActor(
          this.ctx,
          { ...p, date: c.commit.author.date },
          known.get(p.email.toLowerCase()) ?? null,
        ),
      ),
    ];
    return sliceConnection(all, a);
  }
  /**
   * It and its ancestors, newest first, or those that change `path`: a page, on from `after` (the
   * page's endCursor). Not counted: that would walk every one.
   */
  async history(a: HistoryArgs) {
    const first = a.first ?? 0;
    const after = given(a.after);
    const page =
      first === 0
        ? { items: [], next: null }
        : await this.ctx.data.commitLog(this.r, {
            from: this.sha,
            path: given(a.path),
            first,
            after: after === "" ? undefined : after,
          });
    return {
      nodes: page.items.map(
        (x) => new CommitNode(this.ctx, this.r, x.sha, undefined, x),
      ),
      pageInfo: {
        hasNextPage: page.next !== null,
        hasPreviousPage: false,
        startCursor: null,
        endCursor: page.next,
      },
    };
  }
  id(): string {
    return nodeId("Commit", naming(this.r), this.sha);
  }
  oid(): string {
    return this.sha;
  }
  abbreviatedOid(): string {
    return this.sha.slice(0, 7);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/commit/" +
      this.sha
    );
  }
  /**
   * The commit's checks rolled up: state and counts over every check run and status, and the page
   * of contexts the request's cursor asks for. A pull request's head commit has it in the pull's
   * view; another commit is the `checks` read.
   */
  async statusCheckRollup(): Promise<RollupNode> {
    let r: Ci.Rollup;
    if (this.pr !== undefined) {
      const fromView = await this.pr.headChecks();
      if (fromView === undefined)
        throw new GqlFail(
          "FORBIDDEN",
          "Resource not accessible by integration",
        );
      r = fromView;
    } else
      r = await this.ctx.data.rollup(
        this.r,
        this.sha,
        rollupCursorOf(this.ctx.plan.contextsAfter),
      );
    return new RollupNode(this.ctx, this.r, this.sha, r, this.pr);
  }
}

const CHECK_BAD: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

/** The schema's CheckRunState: a run with no state of these is in the total alone. */
const CHECK_STATES: ReadonlySet<string> = new Set([
  "ACTION_REQUIRED",
  "CANCELLED",
  "COMPLETED",
  "FAILURE",
  "IN_PROGRESS",
  "NEUTRAL",
  "PENDING",
  "QUEUED",
  "SKIPPED",
  "STALE",
  "STARTUP_FAILURE",
  "SUCCESS",
  "TIMED_OUT",
  "WAITING",
]);

/** Counts summed by state, in first-seen order. */
function byState(
  xs: readonly { readonly state: string; readonly count: number }[],
): { readonly state: string; readonly count: number }[] {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x.state, (m.get(x.state) ?? 0) + x.count);
  return [...m].map(([state, count]) => ({ state, count }));
}

class RollupNode {
  readonly __typename = "StatusCheckRollup";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly sha: string;
  private readonly rollup: Ci.Rollup;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    sha: string,
    rollup: Ci.Rollup,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.sha = sha;
    this.rollup = rollup;
    this.pr = pr;
  }
  id(): string {
    return nodeId("Commit", naming(this.r), "rollup:" + this.sha);
  }
  /** Over every check run and status, from their counts: never only the page's. */
  state(): string {
    const checks = this.rollup.checkCounts.filter((c) => c.count > 0);
    const statuses = this.rollup.statusCounts.filter((s) => s.count > 0);
    const failed = checks.some(
      (c) => c.status === "completed" && CHECK_BAD.has(c.conclusion ?? ""),
    );
    const bad =
      failed ||
      statuses.some((s) => s.state === "failure" || s.state === "error");
    if (bad)
      return statuses.some((s) => s.state === "error") &&
        !checks.some((c) => CHECK_BAD.has(c.conclusion ?? ""))
        ? "ERROR"
        : "FAILURE";
    const pending =
      checks.some((c) => c.status !== "completed") ||
      statuses.some((s) => s.state === "pending");
    return pending ? "PENDING" : "SUCCESS";
  }
  contexts(a: PageArgs) {
    const r = this.rollup;
    const total = r.checkRunsTotal + r.statusesTotal;
    const page: {
      readonly node: CheckRunNode | StatusContextNode;
      readonly cursor: string;
    }[] = [
      ...r.checks.map((c) => ({
        node: new CheckRunNode(this.ctx, this.r, c, this.pr),
        cursor: b64u("c:" + c.name),
      })),
      ...r.statuses.map((s) => ({
        node: new StatusContextNode(this.r, s, this.pr),
        cursor: b64u("s:" + s.context),
      })),
    ];
    if (
      rollupCursorOf(given(a.after) ?? null) !==
      rollupCursorOf(this.ctx.plan.contextsAfter)
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "Every `contexts` in a request must ask from the same cursor; split the query.",
      );
    const first = givenNumber(a.first);
    const last = givenNumber(a.last);
    let items = page;
    if (first !== undefined) items = page.slice(0, first);
    else if (last !== undefined) {
      // The last N, when the page in hand reaches the end; past it, page forward with `after`.
      if (r.next !== null)
        throw new GqlFail(
          "UNPROCESSABLE",
          "This commit has " +
            String(total) +
            " check contexts: page them with `first` and `after`.",
        );
      items = page.slice(Math.max(0, page.length - last));
    }
    const conn = connection(
      items,
      total,
      items.length < page.length || r.next !== null,
      given(a.after) !== undefined || items.length < page.length,
    );
    return {
      ...conn,
      checkRunCount: r.checkRunsTotal,
      checkRunCountsByState: byState(
        r.checkCounts.map((c) => ({
          state:
            c.status === "completed"
              ? (c.conclusion ?? "completed").toUpperCase()
              : c.status.toUpperCase(),
          count: c.count,
        })),
      ).filter((x) => CHECK_STATES.has(x.state)),
      statusContextCount: r.statusesTotal,
      statusContextCountsByState: byState(
        r.statusCounts.map((s) => ({
          state: s.state.toUpperCase(),
          count: s.count,
        })),
      ),
    };
  }
}

/** isRequired(pullRequestId): only for the pull request the commit was reached from (its view's rule). */
async function isRequired(
  pr: PullRequestNode | undefined,
  name: string,
  a: IsRequiredArgs,
): Promise<boolean> {
  const id = given(a.pullRequestId);
  const number = givenNumber(a.pullRequestNumber);
  if (
    (id !== undefined && id !== pr?.id()) ||
    (number !== undefined && number !== pr?.number)
  )
    throw new GqlFail(
      "UNPROCESSABLE",
      "isRequired answers for the pull request this commit was reached from",
    );
  return pr !== undefined && (await pr.requiredChecks()).has(name);
}

class CheckRunNode {
  readonly __typename = "CheckRun";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly c: Ci.CheckVal;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    c: Ci.CheckVal,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.c = c;
    this.pr = pr;
  }
  id(): string {
    return nodeId("CheckRun", naming(this.r), this.c.checkId);
  }
  databaseId(): number {
    return this.c.checkId;
  }
  name(): string {
    return this.c.name;
  }
  status(): string {
    return this.c.status.toUpperCase();
  }
  conclusion(): string | null {
    return this.c.conclusion === null ? null : this.c.conclusion.toUpperCase();
  }
  startedAt(): string | null {
    return iso(this.c.startedAt);
  }
  completedAt(): string | null {
    return iso(this.c.completedAt);
  }
  private runUrl(run: number): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/actions/runs/" +
      String(run)
    );
  }
  detailsUrl(): string | null {
    if (this.c.detailsUrl !== null) return this.c.detailsUrl;
    const run = this.c.runId;
    return run === null
      ? null
      : this.runUrl(run) + "/job/" + String(this.c.checkId);
  }
  checkSuite() {
    const run = this.c.runId;
    return {
      id: nodeId("CheckSuite", naming(this.r), this.c.suiteId),
      workflowRun:
        run === null
          ? null
          : {
              id: nodeId("WorkflowRun", naming(this.r), run),
              databaseId: run,
              event: this.c.runEvent ?? "",
              runNumber: 0,
              url: this.runUrl(run),
              workflow: {
                id: nodeId(
                  "Workflow",
                  naming(this.r),
                  this.c.workflowName ?? "",
                ),
                name: this.c.workflowName ?? "",
              },
            },
    };
  }
  isRequired(a: IsRequiredArgs): Promise<boolean> {
    return isRequired(this.pr, this.c.name, a);
  }
}

class StatusContextNode {
  readonly __typename = "StatusContext";
  private readonly r: GraphqlRepo;
  private readonly s: Ci.StatusVal;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    r: GraphqlRepo,
    s: Ci.StatusVal,
    pr: PullRequestNode | undefined,
  ) {
    this.r = r;
    this.s = s;
    this.pr = pr;
  }
  id(): string {
    return nodeId("StatusContext", naming(this.r), this.s.statusId);
  }
  context(): string {
    return this.s.context;
  }
  state(): string {
    return this.s.state.toUpperCase();
  }
  targetUrl(): string | null {
    return this.s.targetUrl;
  }
  description(): string | null {
    return this.s.description;
  }
  createdAt(): string | null {
    return iso(this.s.createdAt);
  }
  isRequired(a: IsRequiredArgs): Promise<boolean> {
    return isRequired(this.pr, this.s.context, a);
  }
}

// ---- roots ----

/** The Issue or PullRequest an id names (no call until a field needs data). */
function conversationOf(
  ctx: GraphqlContext,
  id: string,
  want: readonly ("Issue" | "PullRequest")[],
): IssueNode | PullRequestNode {
  const { scope, type, key } = scopeOfNode(ctx, id, want);
  const n = Number(key);
  if (!/^[1-9]\d{0,15}$/.test(key) || !Number.isSafeInteger(n))
    throw notFoundNode(id);
  return type === "PullRequest"
    ? new PullRequestNode(ctx, scope, n, {})
    : new IssueNode(ctx, scope, n, undefined);
}

/** GitHub's LockReason for each of the Repo's lock reasons. */
const LOCK_REASONS: Readonly<Record<Issues.LockReason, string>> = {
  "off-topic": "OFF_TOPIC",
  "too heated": "TOO_HEATED",
  resolved: "RESOLVED",
  spam: "SPAM",
};

/** The Repo's lock reason a LockReason names; undefined for none. */
function lockReasonOf(
  v: string | null | undefined,
): Issues.LockReason | undefined {
  if (v === null || v === undefined) return undefined;
  const found = (Object.keys(LOCK_REASONS) as Issues.LockReason[]).find(
    (k) => LOCK_REASONS[k] === v,
  );
  if (found === undefined)
    throw new GqlFail("UNPROCESSABLE", "lockReason must be a LockReason");
  return found;
}

interface BlockedByInput {
  readonly issueId: string;
  readonly blockingIssueId: string;
}

/**
 * addBlockedBy and removeBlockedBy: a write on the blocked issue, and for a blocker in another
 * repository (another owner's only where it's public), on the blocker's too. One the caller can't
 * read, or another owner's private one, fails alike.
 */
async function changeBlockedBy(
  ctx: GraphqlContext,
  i: Input<BlockedByInput>["input"],
  how: "add" | "remove",
) {
  const s = conversationOf(ctx, i.issueId, ["Issue"]);
  const by = conversationOf(ctx, i.blockingIssueId, ["Issue"]);
  const j = await ctx.data
    .changeBlockedBy(s.scope, s.number, by, how)
    .catch(
      mutationFail(
        how === "add" ? "add the dependency" : "remove the dependency",
      ),
    );
  return {
    clientMutationId: mutationId(i),
    issue: new IssueNode(ctx, s.scope, s.number, j),
    blockingIssue: new IssueNode(ctx, by.scope, by.number, undefined),
  };
}

/**
 * A sub-issue by its id: in `parent`'s repository, or in another of the same owner, as GitHub allows.
 * One of another owner gets the words one that isn't there would.
 */
function subIssueOf(
  ctx: GraphqlContext,
  parent: IssueNode | PullRequestNode,
  id: string,
): IssueNode | PullRequestNode {
  const sub = conversationOf(ctx, id, ["Issue"]);
  if (sub.scope.dir.ownerId !== parent.scope.dir.ownerId)
    throw new GqlFail(
      "UNPROCESSABLE",
      "subIssueId names no issue you can read in a repository of this owner",
    );
  return sub;
}

const elsewhere = (): GqlFail =>
  new GqlFail(
    "UNPROCESSABLE",
    "githost names a sibling, or a sub-issue by its URL, in the parent's repository only, so far",
  );

/** The issue a `subIssueUrl` names, in `parent`'s repository. */
function subIssueAt(
  ctx: GraphqlContext,
  parent: IssueNode | PullRequestNode,
  url: string,
): IssueNode {
  const path = URL.canParse(url) ? new URL(url).pathname : "";
  const [, owner, name, n] =
    /^\/([^/]+)\/([^/]+)\/issues\/([1-9]\d{0,14})\/?$/.exec(path) ?? [];
  if (owner === undefined || name === undefined || n === undefined)
    throw new GqlFail("UNPROCESSABLE", "subIssueUrl isn't an issue's URL");
  const { dir } = parent.scope;
  if (
    owner.toLowerCase() !== dir.owner.toLowerCase() ||
    name.toLowerCase() !== dir.name.toLowerCase()
  )
    throw elsewhere();
  return new IssueNode(ctx, parent.scope, Number(n), undefined);
}

/** The pull request an id names. */
function pullOf(ctx: GraphqlContext, id: string): PullRequestNode {
  const { scope, key } = scopeOfNode(ctx, id, ["PullRequest"]);
  const n = Number(key);
  if (!/^[1-9]\d{0,15}$/.test(key) || !Number.isSafeInteger(n))
    throw notFoundNode(id);
  return new PullRequestNode(ctx, scope, n, {});
}

/** An issue or pull request as a write answered it: its issue part in hand. */
function afterWrite(
  ctx: GraphqlContext,
  subject: IssueNode | PullRequestNode,
  j: Named<Issues.Val>,
): IssueNode | PullRequestNode {
  return subject instanceof PullRequestNode
    ? new PullRequestNode(ctx, subject.scope, subject.number, { issue: j })
    : new IssueNode(ctx, subject.scope, subject.number, j);
}

/** A failed mutation: NOT_FOUND as it came, others with their message (or what couldn't be done). */
const mutationFail =
  (op: string) =>
  (e: unknown): never => {
    if (e instanceof GqlFail && e.type !== "NOT_FOUND" && e.message === "")
      throw new GqlFail(e.type, "could not " + op);
    // As it is, with what it came of (graphql-ops.ts unansweredIn).
    throw e;
  };

const MERGE_METHOD = (m: string | null | undefined): Pulls.MergeMethod =>
  m === "SQUASH" ? "squash" : m === "REBASE" ? "rebase" : "merge";

const mutationId = (i: {
  readonly clientMutationId: string | null | undefined;
}) => i.clientMutationId ?? null;

interface CreateRepositoryArgs {
  readonly name: string;
  readonly ownerId: string | null | undefined;
  readonly description: string | null | undefined;
  readonly visibility: string;
  readonly template: boolean | null | undefined;
  readonly homepageUrl: string | null | undefined;
  readonly hasWikiEnabled: boolean | null | undefined;
  readonly hasIssuesEnabled: boolean | null | undefined;
  readonly teamId: string | null | undefined;
}
interface CloneTemplateRepositoryArgs {
  readonly repositoryId: string;
  readonly name: string;
  readonly ownerId: string;
  readonly description: string | null | undefined;
  readonly visibility: string;
  readonly includeAllBranches: boolean | null | undefined;
}
interface CreateIssueArgs {
  readonly repositoryId: string;
  readonly title: string;
  readonly body: string | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
  readonly issueTypeId: string | null | undefined;
  readonly parentIssueId: string | null | undefined;
}
interface UpdateIssueArgs {
  readonly id: string;
  readonly title: string | null | undefined;
  readonly body: string | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly state: string | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
  readonly issueTypeId: string | null | undefined;
}

/** A label of `scope` by its node id: its name (the id carries it), or NOT_FOUND for another repository's. */
function labelNameOf(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  id: string,
): string {
  const n = scopeOfNode(ctx, id, ["Label"]);
  if (n.scope.dir.id !== scope.dir.id || n.key === "") throw notFoundNode(id);
  return n.key;
}

/** A milestone of `scope` by its node id: its number, or NOT_FOUND for another repository's. */
function milestoneNumberOf(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  id: string,
): number {
  const n = scopeOfNode(ctx, id, ["Milestone"]);
  const number = Number(n.key);
  if (
    n.scope.dir.id !== scope.dir.id ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    throw notFoundNode(id);
  return number;
}

/** An issue comment by its node id: its repository and id. */
function commentOf(
  ctx: GraphqlContext,
  id: string,
): { readonly scope: GraphqlRepo; readonly commentId: number } {
  const n = scopeOfNode(ctx, id, ["IssueComment"]);
  const commentId = Number(n.key);
  if (!Number.isSafeInteger(commentId) || commentId <= 0)
    throw notFoundNode(id);
  return { scope: n.scope, commentId };
}

/** An issue type of `scope`'s owner by its node id: its id there, or NOT_FOUND for another owner's. */
function issueTypeIdOf(scope: GraphqlRepo, id: string): number {
  const t = parseIssueTypeNodeId(id);
  if (
    t === undefined ||
    t.owner.toLowerCase() !== scope.dir.owner.toLowerCase() ||
    !Number.isSafeInteger(t.typeId) ||
    t.typeId <= 0
  )
    throw notFoundNode(id);
  return t.typeId;
}

const unsupportedIssueFields = (i: {
  readonly projectIds: readonly string[] | null | undefined;
}): void => {
  if ((i.projectIds ?? []).length > 0)
    throw new GqlFail(
      "UNPROCESSABLE",
      "projectIds name GitHub's classic projects: add it to a Project with addProjectV2ItemById",
    );
};

interface UpdatePullRequestArgs {
  readonly pullRequestId: string;
  readonly baseRefName: string | null | undefined;
  readonly title: string | null | undefined;
  readonly body: string | null | undefined;
  readonly state: string | null | undefined;
  readonly maintainerCanModify: boolean | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
}
interface RequestReviewsByIdArgs {
  readonly pullRequestId: string;
  readonly userIds: readonly string[] | null | undefined;
  readonly botIds: readonly string[] | null | undefined;
  readonly teamIds: readonly string[] | null | undefined;
  readonly union: boolean | null | undefined;
}

interface RequestReviewsArgs {
  readonly pullRequestId: string;
  readonly userLogins: readonly string[] | null | undefined;
  readonly botLogins: readonly string[] | null | undefined;
  readonly teamSlugs: readonly string[] | null | undefined;
  readonly union: boolean | null | undefined;
}

/** A write's answer as a pull request: the pull as stored, or only its issue part. */
function pullAfter(
  ctx: GraphqlContext,
  s: PullRequestNode,
  j: Named<Pulls.Stored> | Named<Issues.Val>,
): PullRequestNode {
  const v = j.value;
  return "head" in v
    ? new PullRequestNode(ctx, s.scope, s.number, {
        base: { value: v, names: j.names },
      })
    : new PullRequestNode(ctx, s.scope, s.number, {
        issue: { value: v, names: j.names },
      });
}

/** The ids of the accounts `logins` name (one directory batch), or NOT_FOUND for one nobody has. */
async function accountIdsOf(
  ctx: GraphqlContext,
  logins: readonly string[],
): Promise<number[]> {
  const found =
    logins.length === 0 ? undefined : await ctx.data.accounts(logins);
  return logins.map((l) => {
    const id = found?.get(l.toLowerCase());
    if (id === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to an Actor with the login of '" + l + "'.",
      );
    return id;
  });
}

interface CreatePullRequestArgs {
  readonly repositoryId: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRepositoryId: string | null | undefined;
  readonly title: string;
  readonly body: string | null | undefined;
  readonly draft: boolean | null | undefined;
  readonly maintainerCanModify: boolean | null | undefined;
}
interface ReviewThreadArgs {
  readonly path: string;
  readonly line: number;
  readonly side: string | null | undefined;
  readonly startLine: number | null | undefined;
  readonly startSide: string | null | undefined;
  readonly body: string;
}
interface AddReviewArgs {
  readonly pullRequestId: string;
  readonly commitOID: string | null | undefined;
  readonly body: string | null | undefined;
  readonly event: string | null | undefined;
  readonly comments: readonly unknown[] | null | undefined;
  readonly threads: readonly (ReviewThreadArgs | null)[] | null | undefined;
}
interface MergeArgs {
  readonly pullRequestId: string;
  readonly commitHeadline: string | null | undefined;
  readonly commitBody: string | null | undefined;
  readonly expectedHeadOid: string | null | undefined;
  readonly mergeMethod: string | null | undefined;
}

const side = (s: string | null | undefined): "LEFT" | "RIGHT" | undefined =>
  s === "LEFT" || s === "RIGHT" ? s : undefined;

const VERDICTS = {
  APPROVE: "APPROVE",
  REQUEST_CHANGES: "REQUEST_CHANGES",
  COMMENT: "COMMENT",
} as const;

/** The review states a `reviews` field asks for; undefined when it names none. */
export function statesAsked(states: unknown): readonly string[] | undefined {
  if (typeof states === "string") return [states];
  if (!Array.isArray(states) || states.length === 0) return undefined;
  return [...new Set(states.filter((s) => typeof s === "string"))];
}

/** A review a node id names, and the pull request it's on. */
function reviewOf(
  ctx: GraphqlContext,
  id: string,
): {
  readonly scope: GraphqlRepo;
  readonly pull: number;
  readonly reviewId: number;
} {
  const { scope, key } = scopeOfNode(ctx, id, ["PullRequestReview"]);
  const [, pull, reviewId] =
    /^([1-9]\d{0,14})\/([1-9]\d{0,14})$/.exec(key) ?? [];
  if (pull === undefined || reviewId === undefined) throw notFoundNode(id);
  return { scope, pull: Number(pull), reviewId: Number(reviewId) };
}

/** The pending review a write names: by its id, or as the caller's own on a pull request. */
function draftOf(
  ctx: GraphqlContext,
  i: {
    readonly pullRequestId: string | null | undefined;
    readonly pullRequestReviewId: string | null | undefined;
  },
): {
  readonly scope: GraphqlRepo;
  readonly pull: number;
  readonly reviewId: number | undefined;
} {
  const review = given(i.pullRequestReviewId);
  if (review !== undefined) return reviewOf(ctx, review);
  const id = given(i.pullRequestId);
  if (id === undefined)
    throw new GqlFail(
      "UNPROCESSABLE",
      "Name the review by pullRequestReviewId, or its pull request by pullRequestId",
    );
  const s = pullOf(ctx, id);
  return { scope: s.scope, pull: s.number, reviewId: undefined };
}

/** A review thread a node id names: its pull request, and its first comment's id. */
function threadOf(
  ctx: GraphqlContext,
  id: string,
): {
  readonly scope: GraphqlRepo;
  readonly pull: number;
  readonly threadId: number;
} {
  const { scope, key } = scopeOfNode(ctx, id, ["PullRequestReviewThread"]);
  const [, pull, threadId] =
    /^([1-9]\d{0,14})\/([1-9]\d{0,14})$/.exec(key) ?? [];
  if (pull === undefined || threadId === undefined) throw notFoundNode(id);
  return { scope, pull: Number(pull), threadId: Number(threadId) };
}

/** A thread resolved or reopened, as it is after. */
async function resolution(
  i: Input<{ readonly threadId: string }>["input"],
  ctx: GraphqlContext,
  resolved: boolean,
) {
  const { scope, pull, threadId } = threadOf(ctx, i.threadId);
  const t = await ctx.data
    .resolveThread(scope, pull, threadId, resolved)
    .catch(
      mutationFail(
        resolved ? "resolve the review thread" : "reopen the review thread",
      ),
    );
  return {
    clientMutationId: mutationId(i),
    thread: new ReviewThreadNode(ctx, scope, t.value, t.names),
  };
}

/** `node(id:)` for a repository's node: the repository, or what's in it. */
async function repoNode(
  a: { readonly id: string },
  ctx: GraphqlContext,
): Promise<
  | RepositoryNode
  | IssueNode
  | PullRequestNode
  | ReviewThreadNode
  | ReviewCommentNode
  | ReviewNode
> {
  const { scope, type, key } = scopeOfNode(ctx, a.id, undefined);
  if (type === "PullRequestReviewThread") {
    const at = threadOf(ctx, a.id);
    const t = await ctx.data.reviewThread(scope, at.pull, at.threadId);
    return new ReviewThreadNode(ctx, scope, t.value, t.names);
  }
  if (type === "PullRequestReview") {
    const at = reviewOf(ctx, a.id);
    const v = await ctx.data.review(scope, at.pull, at.reviewId);
    return new ReviewNode(ctx, scope, v.value, v.names);
  }
  if (type === "PullRequestReviewComment") {
    if (!/^[1-9]\d{0,14}$/.test(key)) throw notFoundNode(a.id);
    const c = await ctx.data.reviewComment(scope, Number(key));
    return new ReviewCommentNode(ctx, scope, c.value, c.names);
  }
  if (type === "Repository")
    return new RepositoryNode(ctx, scope, factsOf(scope));
  if (type === "Issue" || type === "PullRequest")
    return conversationOf(ctx, a.id, [type]);
  throw notFoundNode(a.id);
}

/** An issue's or a pull request's URL: `/<owner>/<name>/(issues|pull)/<n>`, or undefined. */
function resourceOf(
  url: string,
):
  | { readonly owner: string; readonly name: string; readonly number: number }
  | undefined {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const m = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d{1,9})\/?$/.exec(path);
  const [, owner, name, n] = m ?? [];
  return owner === undefined || name === undefined || n === undefined
    ? undefined
    : {
        owner: decodeURIComponent(owner),
        name: decodeURIComponent(name),
        number: Number(n),
      };
}

const rootValue = {
  repository(
    a: { readonly owner: string; readonly name: string },
    ctx: GraphqlContext,
  ): RepositoryNode {
    const r = scopeOf(ctx, a.owner, a.name);
    return new RepositoryNode(ctx, r, factsOf(r));
  },
  viewer(_a: unknown, ctx: GraphqlContext): ActorNode {
    return viewerOf(ctx);
  },
  async user(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    // An agent by its `owner/name`, so a GitHub client asks what it's on as it would any user's.
    if (a.login.includes("/")) {
      const agent = await GraphqlUserStatus.agentNamed(
        ctx.statuses.deps,
        a.login,
      );
      if (agent === undefined)
        throw new GqlFail(
          "NOT_FOUND",
          "Could not resolve to a User with the login of '" + a.login + "'.",
        );
      return new ActorNode(ctx, {
        id: agent.id,
        login: agent.login,
        type: "Bot",
        owner: { login: agent.owner, type: agent.ownerType },
      });
    }
    return new ActorNode(
      ctx,
      await GraphqlProjects.accountNamed(ctx, a.login, "User"),
    );
  },
  /** gh repo list's owner: a person or an organization (an agent too, which owns none). */
  async repositoryOwner(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    const found = await ctx.projects.account(a.login);
    if (found === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a RepositoryOwner with the login of '" +
          a.login +
          "'.",
      );
    return new ActorNode(ctx, found);
  },
  async organization(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    return new ActorNode(
      ctx,
      await GraphqlProjects.accountNamed(ctx, a.login, "Organization"),
    );
  },
  /**
   * A page of the issues and pull requests a search of one repository finds. A `first: 0` asks the
   * count alone. The request's searches are read together (GraphqlData.searches).
   */
  async search(a: PageArgs & { readonly query: string }, ctx: GraphqlContext) {
    const asked = {
      query: a.query,
      first: givenNumber(a.first) ?? givenNumber(a.last) ?? 0,
      after: given(a.after) ?? null,
    };
    const { pages, names } = await ctx.data.searches(
      ctx.plan.searches,
      ctx.scopes,
      ctx.plan.pullStatus,
    );
    const ask = ctx.plan.searches.find(
      (s) => searchKey(s) === searchKey(asked),
    );
    const page = pages.get(searchKey(asked));
    if (ask === undefined || page === undefined)
      throw new Error("graphql: a search the plan didn't hold");
    const scope =
      ask.repo === null
        ? undefined
        : ctx.scopes.byName.get(nameKey(ask.repo.owner, ask.repo.name));
    const nodes = page.items.flatMap((f): (IssueNode | PullRequestNode)[] => {
      if (f.kind === "across")
        return [
          f.entry.kind === "issue"
            ? new FoundIssueNode(ctx, f.scope, f.entry)
            : new FoundPullNode(ctx, f.scope, f.entry),
        ];
      if (scope === undefined) return [];
      return [
        f.kind === "issue"
          ? new IssueNode(ctx, scope, f.issue.number, { value: f.issue, names })
          : new PullRequestNode(ctx, scope, f.pull.issue.number, {
              base: { value: f.pull, names },
              status: ask.first > 1 ? f.pull.status : undefined,
            }),
      ];
    });
    const end =
      page.next === null ? null : "S" + String(page.total) + ":" + page.next;
    return {
      issueCount: page.total,
      nodes,
      edges: nodes.map((node) => ({ node, cursor: end ?? "" })),
      pageInfo: {
        hasNextPage: end !== null,
        hasPreviousPage: asked.after !== null,
        startCursor: null,
        endCursor: end,
      },
    };
  },
  /** An issue's or pull request's URL here: its repository opened by the plan, the issue read once. */
  async resource(
    a: { readonly url: string },
    ctx: GraphqlContext,
  ): Promise<IssueNode | PullRequestNode> {
    const at = resourceOf(a.url);
    if (at === undefined || new URL(a.url).origin !== ctx.origin)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a resource with the url '" + a.url + "'.",
      );
    const scope = scopeOf(ctx, at.owner, at.name);
    const j = await ctx.data.issue(scope, at.number);
    return j.value.isPull
      ? new PullRequestNode(ctx, scope, at.number, { issue: j })
      : new IssueNode(ctx, scope, at.number, j);
  },
  node(a: { readonly id: string }, ctx: GraphqlContext) {
    if (GraphqlProjects.isProjectId(a.id))
      return GraphqlProjects.projectNode(ctx, a.id);
    return repoNode(a, ctx);
  },
  /** Each as `node(id:)` answers it, or from the ids alone (fromIdsAlone, as the plan judged it). */
  nodes(
    a: { readonly ids: readonly string[] },
    ctx: GraphqlContext,
    info: GraphQLResolveInfo,
  ) {
    if (fromIdsAlone(a.ids, fieldNames(info)))
      return a.ids.map((id) => ({
        __typename: parseNodeId(id)?.type,
        id,
        issueFieldValues: () => emptyConnection(),
      }));
    return a.ids.map(async (id) =>
      GraphqlProjects.isProjectId(id)
        ? await GraphqlProjects.projectNode(ctx, id)
        : await repoNode({ id }, ctx),
    );
  },
  ...GraphqlProjects.projectMutations,
  async linkProjectV2ToRepository(
    {
      input: i,
    }: Input<{ readonly projectId: string; readonly repositoryId: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    await GraphqlProjects.linkRepository(ctx, i.projectId, scope.dir.id, true);
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, scope, factsOf(scope)),
    };
  },
  async unlinkProjectV2FromRepository(
    {
      input: i,
    }: Input<{ readonly projectId: string; readonly repositoryId: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    await GraphqlProjects.linkRepository(ctx, i.projectId, scope.dir.id, false);
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, scope, factsOf(scope)),
    };
  },

  // ---- mutations: each one Domain write ----
  async createRepository(
    { input: i }: Input<CreateRepositoryArgs>,
    ctx: GraphqlContext,
  ) {
    // gh names the owner by its REST node_id (GET /users/:login): the caller, an agent's owner, or
    // an organization, whose Tenant decides whether the caller may create there.
    const ownerNode = given(i.ownerId);
    const ownerId =
      ownerNode === undefined || ownerNode === viewerOf(ctx).id()
        ? undefined
        : ownerIdOf(ownerNode);
    if (given(i.teamId) !== undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "teamId gives a team access to an organization's repository; this creates one for the viewer",
      );
    const description = given(i.description);
    const homepage = given(i.homepageUrl);
    const wiki = given(i.hasWikiEnabled);
    const issues = given(i.hasIssuesEnabled);
    const made = await ctx.data
      .createRepository(
        {
          name: i.name,
          ...(description === undefined ? {} : { description }),
          ...(homepage === undefined ? {} : { homepage }),
          ...(wiki === undefined ? {} : { has_wiki: wiki }),
          ...(issues === undefined ? {} : { has_issues: issues }),
          ...(i.template === true ? { is_template: true } : {}),
          visibility: i.visibility === "PUBLIC" ? "public" : "private",
        },
        ctx.createRepo,
        ownerId,
      )
      .catch(mutationFail("create the repository"));
    return {
      clientMutationId: mutationId(i),
      repository: madeNode(ctx, made.repository),
    };
  },
  async cloneTemplateRepository(
    { input: i }: Input<CloneTemplateRepositoryArgs>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    const made = await ctx.data
      .cloneTemplateRepository(
        {
          template: {
            id: scope.dir.id,
            name: scope.dir.owner + "/" + scope.dir.name,
          },
          ownerId: ownerIdOf(i.ownerId),
          name: i.name,
          description: given(i.description),
          visibility: i.visibility === "PUBLIC" ? "public" : "private",
          everyBranch: i.includeAllBranches === true,
        },
        ctx.createRepo,
      )
      .catch(mutationFail("create the repository"));
    return {
      clientMutationId: mutationId(i),
      repository: madeNode(ctx, made.repository),
    };
  },
  async createIssue({ input: i }: Input<CreateIssueArgs>, ctx: GraphqlContext) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    unsupportedIssueFields(i);
    const labels = (i.labelIds ?? []).map((id) => labelNameOf(ctx, scope, id));
    const assignees = (i.assigneeIds ?? []).map(accountIdOf);
    const milestoneId = given(i.milestoneId);
    const issueTypeId = given(i.issueTypeId);
    const parentId = given(i.parentIssueId);
    const parent =
      parentId === undefined
        ? undefined
        : conversationOf(ctx, parentId, ["Issue"]);
    if (parent !== undefined && parent.scope.dir.ownerId !== scope.dir.ownerId)
      throw new GqlFail(
        "UNPROCESSABLE",
        "parentIssueId names no issue you can read in a repository of this owner",
      );
    const j = await ctx.data
      .createIssue(scope, {
        title: i.title,
        body: i.body ?? "",
        ...(labels.length > 0 ? { labels } : {}),
        ...(assignees.length > 0 ? { assignees } : {}),
        ...(milestoneId === undefined
          ? {}
          : { milestone: milestoneNumberOf(ctx, scope, milestoneId) }),
        ...(issueTypeId === undefined
          ? {}
          : { type: issueTypeIdOf(scope, issueTypeId) }),
      })
      .catch(mutationFail("create the issue"));
    // Its parent is a second write, and the issue is there whatever that says.
    if (parent !== undefined)
      await ctx.data
        .changeSubIssues(
          parent.scope,
          parent.number,
          parent.scope.dir.id === scope.dir.id
            ? {
                how: "add",
                add: { subIssue: j.value.number, replaceParent: false },
              }
            : {
                how: "add-elsewhere",
                sub: scope,
                number: j.value.number,
                replaceParent: false,
              },
        )
        .catch((e: unknown) => {
          if (!(e instanceof GqlFail)) throw e;
          throw new GqlFail(
            e.type,
            "#" +
              String(j.value.number) +
              " is opened, but it isn't a sub-issue of #" +
              String(parent.number) +
              ": " +
              e.message,
          );
        });
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, scope, j.value.number, j),
    };
  },
  async changeUserStatus(
    { input: i }: Input<GraphqlUserStatus.ChangeUserStatusInput>,
    ctx: GraphqlContext,
  ) {
    return {
      clientMutationId: i.clientMutationId ?? null,
      status: await GraphqlUserStatus.changeUserStatus(
        ctx.statuses,
        i,
        (a) => new ActorNode(ctx, a),
      ),
    };
  },
  async addComment(
    { input: i }: Input<{ readonly subjectId: string; readonly body: string }>,
    ctx: GraphqlContext,
  ) {
    const subject = conversationOf(ctx, i.subjectId, ["Issue", "PullRequest"]);
    const c = await ctx.data
      .addComment(subject.scope, subject.number, i.body)
      .catch(mutationFail("add the comment"));
    return {
      clientMutationId: mutationId(i),
      commentEdge: {
        cursor: encodeCursor({ from: String(c.value.commentId), skip: 0 }),
        node: new CommentNode(ctx, subject.scope, c.value, c.names),
      },
      subject,
    };
  },
  async closeIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly stateReason: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const reason =
      i.stateReason === "NOT_PLANNED"
        ? ("not_planned" as const)
        : i.stateReason === "DUPLICATE"
          ? ("duplicate" as const)
          : i.stateReason === "COMPLETED"
            ? ("completed" as const)
            : undefined;
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        state: "closed",
        ...(reason === undefined ? {} : { stateReason: reason }),
      })
      .catch(mutationFail("close the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  async reopenIssue(
    { input: i }: Input<{ readonly issueId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const j = await ctx.data
      .editIssue(s.scope, s.number, { state: "open" })
      .catch(mutationFail("reopen the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /**
   * GitHub's updateIssue: each field given replaces it (labels, assignees and the milestone whole;
   * a null milestoneId clears it), one PATCH on the caller's seal.
   */
  async updateIssue({ input: i }: Input<UpdateIssueArgs>, ctx: GraphqlContext) {
    const s = conversationOf(ctx, i.id, ["Issue"]);
    unsupportedIssueFields(i);
    const issueTypeId = i.issueTypeId;
    const title = i.title ?? undefined;
    const body = i.body ?? undefined;
    const labelIds = i.labelIds ?? undefined;
    const assigneeIds = i.assigneeIds ?? undefined;
    const milestoneId = i.milestoneId;
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        ...(title === undefined ? {} : { title }),
        ...(body === undefined ? {} : { body }),
        ...(i.state === "OPEN"
          ? { state: "open" as const }
          : i.state === "CLOSED"
            ? { state: "closed" as const }
            : {}),
        ...(labelIds === undefined
          ? {}
          : { labels: labelIds.map((id) => labelNameOf(ctx, s.scope, id)) }),
        ...(assigneeIds === undefined
          ? {}
          : { assignees: assigneeIds.map(accountIdOf) }),
        ...(milestoneId === undefined
          ? {}
          : {
              milestone:
                milestoneId === null
                  ? null
                  : milestoneNumberOf(ctx, s.scope, milestoneId),
            }),
        ...(issueTypeId === undefined
          ? {}
          : {
              type:
                issueTypeId === null
                  ? null
                  : issueTypeIdOf(s.scope, issueTypeId),
            }),
      })
      .catch(mutationFail("update the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /** GitHub's addBlockedBy: `blockingIssueId` blocks `issueId`. */
  addBlockedBy({ input }: Input<BlockedByInput>, ctx: GraphqlContext) {
    return changeBlockedBy(ctx, input, "add");
  },
  /** GitHub's removeBlockedBy: it no longer does. */
  removeBlockedBy({ input }: Input<BlockedByInput>, ctx: GraphqlContext) {
    return changeBlockedBy(ctx, input, "remove");
  },
  /** GitHub's addSubIssue: the sub-issue, by its id or its URL, made the issue's last. */
  async addSubIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly subIssueId: string | null | undefined;
      readonly subIssueUrl: string | null | undefined;
      readonly replaceParent: boolean | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const id = given(i.subIssueId);
    const url = given(i.subIssueUrl);
    if ((id === undefined) === (url === undefined))
      throw new GqlFail(
        "UNPROCESSABLE",
        "give one of subIssueId and subIssueUrl",
      );
    const sub =
      id !== undefined ? subIssueOf(ctx, s, id) : subIssueAt(ctx, s, url ?? "");
    const replaceParent = given(i.replaceParent) ?? false;
    const j = await ctx.data
      .changeSubIssues(
        s.scope,
        s.number,
        sub.scope.dir.id === s.scope.dir.id
          ? { how: "add", add: { subIssue: sub.number, replaceParent } }
          : {
              how: "add-elsewhere",
              sub: sub.scope,
              number: sub.number,
              replaceParent,
            },
      )
      .catch(mutationFail("add the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
      subIssue: new IssueNode(ctx, sub.scope, sub.number, undefined),
    };
  },
  /** GitHub's removeSubIssue: the sub-issue keeps its place in the repository, with no parent. */
  async removeSubIssue(
    {
      input: i,
    }: Input<{ readonly issueId: string; readonly subIssueId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const sub = subIssueOf(ctx, s, i.subIssueId);
    const j = await ctx.data
      .changeSubIssues(
        s.scope,
        s.number,
        sub.scope.dir.id === s.scope.dir.id
          ? { how: "remove", subIssue: sub.number }
          : {
              how: "remove-elsewhere",
              sub: { repoId: sub.scope.dir.id, number: sub.number },
            },
      )
      .catch(mutationFail("remove the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
      subIssue: new IssueNode(ctx, sub.scope, sub.number, undefined),
    };
  },
  /** GitHub's reprioritizeSubIssue: the sub-issue moved just after or just before a sibling. */
  async reprioritizeSubIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly subIssueId: string;
      readonly afterId: string | null | undefined;
      readonly beforeId: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const after = given(i.afterId);
    const before = given(i.beforeId);
    if ((after === undefined) === (before === undefined))
      throw new GqlFail("UNPROCESSABLE", "give one of afterId and beforeId");
    const key = (id: string): Issues.SubIssueKey => {
      const n = subIssueOf(ctx, s, id);
      return {
        repoId: n.scope.dir.id === s.scope.dir.id ? null : n.scope.dir.id,
        number: n.number,
      };
    };
    const j = await ctx.data
      .changeSubIssues(s.scope, s.number, {
        how: "move",
        move: {
          subIssue: key(i.subIssueId),
          after: after === undefined ? undefined : key(after),
          before: before === undefined ? undefined : key(before),
        },
      })
      .catch(mutationFail("move the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /** GitHub's updateIssueIssueType: the type set, or taken off with a null id; one PATCH. */
  async updateIssueIssueType(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly issueTypeId: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const typeId = given(i.issueTypeId);
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        type: typeId === undefined ? null : issueTypeIdOf(s.scope, typeId),
      })
      .catch(mutationFail("set the issue's type"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  async addPullRequestReviewThreadReply(
    {
      input: i,
    }: Input<{
      readonly pullRequestReviewThreadId: string;
      readonly pullRequestReviewId: string | null | undefined;
      readonly body: string;
    }>,
    ctx: GraphqlContext,
  ) {
    const { scope, pull, threadId } = threadOf(
      ctx,
      i.pullRequestReviewThreadId,
    );
    // With a pending review named, the reply waits in it; without one, it's posted at once.
    const held = given(i.pullRequestReviewId);
    const review = held === undefined ? undefined : reviewOf(ctx, held);
    if (
      review !== undefined &&
      (review.pull !== pull || review.scope.dir.id !== scope.dir.id)
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "The thread and the pending review are on different pull requests",
      );
    const c = await (
      review === undefined
        ? ctx.data.replyInThread(scope, pull, threadId, i.body)
        : ctx.data.draftReply(scope, pull, review.reviewId, threadId, i.body)
    ).catch(mutationFail("reply in the review thread"));
    return {
      clientMutationId: mutationId(i),
      comment: new ReviewCommentNode(ctx, scope, c.value, c.names),
    };
  },
  async addPullRequestReviewThread(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string | null | undefined;
      readonly pullRequestReviewId: string | null | undefined;
      readonly path: string | null | undefined;
      readonly body: string;
      readonly line: number | null | undefined;
      readonly side: string | null | undefined;
      readonly startLine: number | null | undefined;
      readonly startSide: string | null | undefined;
      readonly subjectType: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const { scope, pull, reviewId } = draftOf(ctx, i);
    const path = given(i.path);
    const line = givenNumber(i.line);
    const file = i.subjectType === "FILE";
    if (path === undefined || (line === undefined && !file))
      throw new GqlFail(
        "UNPROCESSABLE",
        "A review comment needs the path and the line it's on, or the path and subjectType FILE",
      );
    const startLine = file ? undefined : givenNumber(i.startLine);
    const c = await ctx.data
      .addDraftThread(scope, pull, reviewId, {
        path,
        body: i.body,
        line: file || line === undefined ? null : line,
        side: file ? undefined : side(i.side),
        startLine,
        // It defaults to RIGHT, which says nothing without a line to start from.
        startSide: startLine === undefined ? undefined : side(i.startSide),
      })
      .catch(mutationFail("add the comment to the pending review"));
    return {
      clientMutationId: mutationId(i),
      // Submitting keeps a draft's id, so this is the thread's from here on.
      thread: new ReviewThreadNode(
        ctx,
        scope,
        {
          threadId: c.value.commentId,
          pull,
          path: c.value.path,
          resolved: null,
          outdated: false,
          comments: [c.value],
          more: false,
          replies: 0,
          canResolve: false,
        },
        c.names,
      ),
    };
  },
  async submitPullRequestReview(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string | null | undefined;
      readonly pullRequestReviewId: string | null | undefined;
      readonly event: string;
      readonly body: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const { scope, pull, reviewId } = draftOf(ctx, i);
    if (
      i.event !== "APPROVE" &&
      i.event !== "REQUEST_CHANGES" &&
      i.event !== "COMMENT"
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "A pending review is submitted with APPROVE, REQUEST_CHANGES or COMMENT",
      );
    // GitHub's MCP server sends "" when it was given none: the draft's own stands.
    const body = i.body === "" ? undefined : given(i.body);
    const v = await ctx.data
      .submitDraft(scope, pull, reviewId, VERDICTS[i.event], body)
      .catch(mutationFail("submit the review"));
    return {
      clientMutationId: mutationId(i),
      pullRequestReview: new ReviewNode(ctx, scope, v.value, v.names),
    };
  },
  async deletePullRequestReview(
    { input: i }: Input<{ readonly pullRequestReviewId: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope, pull, reviewId } = reviewOf(ctx, i.pullRequestReviewId);
    const v = await ctx.data
      .discardDraft(scope, pull, reviewId)
      .catch(mutationFail("discard the pending review"));
    return {
      clientMutationId: mutationId(i),
      pullRequestReview: new ReviewNode(ctx, scope, v.value, v.names),
    };
  },
  async resolveReviewThread(
    { input: i }: Input<{ readonly threadId: string }>,
    ctx: GraphqlContext,
  ) {
    return await resolution(i, ctx, true);
  },
  async unresolveReviewThread(
    { input: i }: Input<{ readonly threadId: string }>,
    ctx: GraphqlContext,
  ) {
    return await resolution(i, ctx, false);
  },
  async updateIssueComment(
    { input: i }: Input<{ readonly id: string; readonly body: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope, commentId } = commentOf(ctx, i.id);
    const c = await ctx.data
      .editComment(scope, commentId, i.body)
      .catch(mutationFail("update the comment"));
    return {
      clientMutationId: mutationId(i),
      issueComment: new CommentNode(ctx, scope, c.value, c.names),
    };
  },
  async deleteIssueComment(
    { input: i }: Input<{ readonly id: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope, commentId } = commentOf(ctx, i.id);
    await ctx.data
      .deleteComment(scope, commentId)
      .catch(mutationFail("delete the comment"));
    return { clientMutationId: mutationId(i) };
  },
  /** GitHub's deleteIssue: an admin's, the issue hidden at once and restorable on githost for a while. */
  async deleteIssue(
    { input: i }: Input<{ readonly issueId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    await ctx.data
      .deleteIssue(s.scope, s.number)
      .catch(mutationFail("delete the issue"));
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, s.scope, factsOf(s.scope)),
    };
  },
  async createLabel(
    {
      input: i,
    }: Input<{
      readonly repositoryId: string;
      readonly name: string;
      readonly color: string;
      readonly description: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    const l = await ctx.data
      .saveLabel(scope, {
        name: i.name,
        only: "new",
        color: i.color.replace(/^#/, ""),
        description: given(i.description),
      })
      .catch(mutationFail("create the label"));
    return { clientMutationId: mutationId(i), label: labelOf(scope, l) };
  },
  /** GitHub's updateLabel: what's given changes, and the label keeps its issues. */
  async updateLabel(
    {
      input: i,
    }: Input<{
      readonly id: string;
      readonly name: string | null | undefined;
      readonly color: string | null | undefined;
      readonly description: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.id, ["Label"]);
    const l = await ctx.data
      .saveLabel(scope, {
        name: labelNameOf(ctx, scope, i.id),
        only: "existing",
        newName: given(i.name),
        color: given(i.color)?.replace(/^#/, ""),
        description: given(i.description),
      })
      .catch(mutationFail("change the label"));
    return { clientMutationId: mutationId(i), label: labelOf(scope, l) };
  },
  /** GitHub's deleteLabel: the label goes from every issue and pull request it's on. */
  async deleteLabel(
    { input: i }: Input<{ readonly id: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.id, ["Label"]);
    await ctx.data
      .deleteLabel(scope, labelNameOf(ctx, scope, i.id))
      .catch(mutationFail("delete the label"));
    return { clientMutationId: mutationId(i) };
  },
  /** GitHub's lockLockable: the issue or pull request locked, with a reason or none. */
  async lockLockable(
    {
      input: i,
    }: Input<{
      readonly lockableId: string;
      readonly lockReason: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.lockableId, ["Issue", "PullRequest"]);
    const j = await ctx.data
      .lock(s.scope, s.number, {
        locked: true,
        reason: lockReasonOf(i.lockReason),
      })
      .catch(mutationFail("lock the conversation"));
    return {
      clientMutationId: mutationId(i),
      lockedRecord: afterWrite(ctx, s, j),
    };
  },
  /** GitHub's unlockLockable. */
  async unlockLockable(
    { input: i }: Input<{ readonly lockableId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.lockableId, ["Issue", "PullRequest"]);
    const j = await ctx.data
      .lock(s.scope, s.number, { locked: false })
      .catch(mutationFail("unlock the conversation"));
    return {
      clientMutationId: mutationId(i),
      unlockedRecord: afterWrite(ctx, s, j),
    };
  },
  async addLabelsToLabelable(
    {
      input: i,
    }: Input<{
      readonly labelableId: string;
      readonly labelIds: readonly string[];
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.labelableId, ["Issue", "PullRequest"]);
    const names = i.labelIds.map((id) => labelNameOf(ctx, s.scope, id));
    const j = await ctx.data
      .addLabels(s.scope, s.number, names)
      .catch(mutationFail("add the labels"));
    return {
      clientMutationId: mutationId(i),
      labelable: afterWrite(ctx, s, j),
    };
  },
  /** Read, then replace with what's left: one write, however many labels go. */
  async removeLabelsFromLabelable(
    {
      input: i,
    }: Input<{
      readonly labelableId: string;
      readonly labelIds: readonly string[];
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.labelableId, ["Issue", "PullRequest"]);
    const gone = new Set(i.labelIds.map((id) => labelNameOf(ctx, s.scope, id)));
    const now = await ctx.data
      .issue(s.scope, s.number)
      .catch(mutationFail("remove the labels"));
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        labels: now.value.labels.map((l) => l.name).filter((n) => !gone.has(n)),
      })
      .catch(mutationFail("remove the labels"));
    return {
      clientMutationId: mutationId(i),
      labelable: afterWrite(ctx, s, j),
    };
  },
  /** The assignees replaced by account ids or by logins (one directory batch for logins). */
  async replaceActorsForAssignable(
    {
      input: i,
    }: Input<{
      readonly assignableId: string;
      readonly actorIds: readonly string[] | null | undefined;
      readonly actorLogins: readonly string[] | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.assignableId, ["Issue", "PullRequest"]);
    const byId = (i.actorIds ?? []).map(accountIdOf);
    const byLogin = await accountIdsOf(ctx, i.actorLogins ?? []);
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        assignees: [...new Set([...byId, ...byLogin])],
      })
      .catch(mutationFail("replace the assignees"));
    return {
      clientMutationId: mutationId(i),
      assignable: afterWrite(ctx, s, j),
    };
  },
  async reopenPullRequest(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { state: "open" })
      .catch(mutationFail("reopen the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async convertPullRequestToDraft(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { draft: true })
      .catch(mutationFail("convert the pull request to a draft"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async markPullRequestReadyForReview(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { draft: false })
      .catch(mutationFail("mark the pull request ready for review"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  /**
   * GitHub's updatePullRequest: each field given replaces it. gh sends baseRefName with every edit,
   * unchanged or not.
   */
  async updatePullRequest(
    { input: i }: Input<UpdatePullRequestArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    unsupportedIssueFields(i);
    const title = i.title ?? undefined;
    const body = i.body ?? undefined;
    const labelIds = i.labelIds ?? undefined;
    const assigneeIds = i.assigneeIds ?? undefined;
    const milestoneId = i.milestoneId;
    const issue: Issues.Patch = {
      ...(title === undefined ? {} : { title }),
      ...(body === undefined ? {} : { body }),
      ...(labelIds === undefined
        ? {}
        : { labels: labelIds.map((id) => labelNameOf(ctx, s.scope, id)) }),
      ...(assigneeIds === undefined
        ? {}
        : { assignees: assigneeIds.map(accountIdOf) }),
      ...(milestoneId === undefined
        ? {}
        : {
            milestone:
              milestoneId === null
                ? null
                : milestoneNumberOf(ctx, s.scope, milestoneId),
          }),
    };
    const mcm = i.maintainerCanModify ?? undefined;
    const pull: Pulls.Patch = {
      ...(i.state === "OPEN"
        ? { state: "open" as const }
        : i.state === "CLOSED"
          ? { state: "closed" as const }
          : {}),
      ...(mcm === undefined ? {} : { maintainerCanModify: mcm }),
    };
    const j = await ctx.data
      .updatePull(s.scope, s.number, {
        base: given(i.baseRefName),
        issue: Object.keys(issue).length === 0 ? undefined : issue,
        pull: Object.keys(pull).length === 0 ? undefined : pull,
      })
      .catch(mutationFail("update the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  /**
   * Reviewers by id: how gh asks as it opens a pull request on any host but GitHub's own, with the ids it
   * read from `assignableUsers` and an organization's `teams` (githost#1035). union adds, otherwise
   * replaces.
   */
  async requestReviews(
    { input: i }: Input<RequestReviewsByIdArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const people = [...(i.userIds ?? []), ...(i.botIds ?? [])].map(accountIdOf);
    const j = await ctx.data
      .requestReviews(
        s.scope,
        s.number,
        [...new Set(people)],
        { ids: [...new Set((i.teamIds ?? []).map(teamIdOf))] },
        i.union === true,
      )
      .catch(mutationFail("request the reviews"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  /** Reviewers by login (people's, and agents' as owner/name); union adds, otherwise replaces. */
  async requestReviewsByLogin(
    { input: i }: Input<RequestReviewsArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    // gh sends any reviewer with a slash as a team (`org/team`), and an agent's login is
    // `owner/name`: a slug that names an agent is that agent, and any other a team of the
    // repository's organization. One directory batch for the logins.
    const slugs = i.teamSlugs ?? [];
    const logins = [...(i.userLogins ?? []), ...(i.botLogins ?? [])];
    const found =
      logins.length + slugs.length === 0
        ? undefined
        : await ctx.data.accounts([...logins, ...slugs]);
    const isAgent = (slug: string): boolean =>
      slug.includes("/") && found?.get(slug.toLowerCase()) !== undefined;
    const ids = [...logins, ...slugs.filter(isAgent)].map((l) => {
      const id = found?.get(l.toLowerCase());
      if (id === undefined)
        throw new GqlFail(
          "NOT_FOUND",
          "Could not resolve to an Actor with the login of '" + l + "'.",
        );
      return id;
    });
    const j = await ctx.data
      .requestReviews(
        s.scope,
        s.number,
        [...new Set(ids)],
        { slugs: slugs.filter((t) => !isAgent(t)) },
        i.union === true,
      )
      .catch(mutationFail("request the reviews"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async closePullRequest(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { state: "closed" })
      .catch(mutationFail("close the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: new PullRequestNode(ctx, s.scope, s.number, { base: j }),
    };
  },
  async createPullRequest(
    { input: i }: Input<CreatePullRequestArgs>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    const branch = i.headRefName.replace(/^[^:]*:/, "");
    // From a fork: rest createPull's fork path (head "owner:branch", head_repo naming the fork),
    // which reads the fork's head on the caller's seal itself. The id need only parse.
    const headRepo = given(i.headRepositoryId);
    let fork: { readonly head: string; readonly head_repo?: string } | null =
      null;
    if (headRepo !== undefined && headRepo !== i.repositoryId) {
      const h = parseNodeId(headRepo);
      if (h === undefined || h.type !== "Repository")
        throw notFoundNode(headRepo);
      fork = {
        head: h.owner + ":" + branch,
        head_repo: h.owner + "/" + h.name,
      };
    } else if (i.headRefName.includes(":"))
      // "owner:branch" alone: the owner's repository of the base's name, as REST takes it.
      fork = { head: i.headRefName };
    const made = await ctx.data
      .createPull(scope, {
        title: i.title,
        body: i.body ?? "",
        head: branch,
        ...fork,
        base: i.baseRefName,
        draft: i.draft === true,
        ...(i.maintainerCanModify === undefined ||
        i.maintainerCanModify === null
          ? {}
          : { maintainer_can_modify: i.maintainerCanModify }),
      })
      .catch(mutationFail("create the pull request"));
    return {
      clientMutationId: mutationId(i),
      // Its fields read its view (the plan charges it): the answer's shape is REST's.
      pullRequest: new PullRequestNode(ctx, scope, made.issue.number, {}),
    };
  },
  async addPullRequestReview(
    { input: i }: Input<AddReviewArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    if ((i.comments ?? []).length > 0)
      throw new GqlFail(
        "UNPROCESSABLE",
        "comments (by diff position) are not supported; use threads",
      );
    const comments = (i.threads ?? []).map((t) => {
      if (t === null)
        throw new GqlFail("UNPROCESSABLE", "a review thread is null");
      const start = givenNumber(t.startLine);
      return {
        path: t.path,
        body: t.body,
        line: t.line,
        side: side(t.side),
        // A startLine of 0 is none (as before).
        startLine: start === undefined || start === 0 ? undefined : start,
        startSide: side(t.startSide),
        inReplyTo: undefined,
      };
    });
    const event =
      i.event === "APPROVE" ||
      i.event === "REQUEST_CHANGES" ||
      i.event === "COMMENT"
        ? VERDICTS[i.event]
        : undefined;
    const r = await ctx.data
      .addReview(s.scope, s.number, {
        event,
        body: i.body ?? "",
        commitOid: given(i.commitOID),
        comments: comments.length === 0 ? undefined : comments,
      })
      .catch(mutationFail("add the review"));
    return {
      clientMutationId: mutationId(i),
      pullRequestReview: new ReviewNode(ctx, s.scope, r.value, r.names),
    };
  },
  async mergePullRequest({ input: i }: Input<MergeArgs>, ctx: GraphqlContext) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .merge(s.scope, s.number, {
        method: MERGE_METHOD(i.mergeMethod),
        sha: given(i.expectedHeadOid),
        commitTitle: given(i.commitHeadline),
        commitMessage: given(i.commitBody),
      })
      .catch(mutationFail("merge the pull request"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async updatePullRequestBranch(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string;
      readonly expectedHeadOid: string | null | undefined;
      readonly updateMethod: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .updateBranch(s.scope, s.number, {
        method: i.updateMethod === "REBASE" ? "rebase" : "merge",
        expected: given(i.expectedHeadOid),
      })
      .catch(mutationFail("update the pull request's branch"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async enablePullRequestAutoMerge(
    { input: i }: Input<MergeArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .enableAutoMerge(s.scope, s.number, {
        method: MERGE_METHOD(i.mergeMethod),
        commitTitle: given(i.commitHeadline),
        commitMessage: given(i.commitBody),
      })
      .catch(mutationFail("enable auto-merge"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async disablePullRequestAutoMerge(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .disableAutoMerge(s.scope, s.number)
      .catch(mutationFail("disable auto-merge"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async enqueuePullRequest(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string;
      readonly expectedHeadOid: string | null | undefined;
      readonly jump: boolean | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const e = await ctx.data
      .enqueue(s.scope, s.number, {
        expectedHead: given(i.expectedHeadOid),
        jump: i.jump === true,
      })
      .catch(mutationFail("add the pull request to the merge queue"));
    return {
      clientMutationId: mutationId(i),
      mergeQueueEntry: new MergeQueueEntryNode(
        ctx,
        s.scope,
        e.value,
        e.names,
        s,
      ),
    };
  },
  async dequeuePullRequest(
    { input: i }: Input<{ readonly id: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.id);
    await ctx.data
      .dequeue(s.scope, s.number)
      .catch(mutationFail("remove the pull request from the merge queue"));
    // The entry is gone: GitHub answers the payload without it.
    return { clientMutationId: mutationId(i), mergeQueueEntry: null };
  },
};

/**
 * A Project item's repository as the caller reads it, whole: its Tenant entry and names, read with
 * every other item's the request asks about (GraphqlData.otherRepo). null when the caller can't read it.
 */
async function itemRepository(
  ctx: GraphqlContext,
  repoId: number,
): Promise<RepositoryNode | null> {
  const o = await ctx.data.otherRepo(repoId);
  return o === null
    ? null
    : new RepositoryNode(ctx, undefined, otherFactsOf(o));
}

export type { GraphqlContext };
export { fromIdsAlone, itemRepository, resourceOf, rootValue };
