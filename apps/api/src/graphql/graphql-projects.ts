// GitHub's Projects v2 in GraphQL (docs.github.com/graphql: ProjectV2, its fields, items and values,
// and the mutations `gh project` sends), over the Project Domain (repo's `p<id>`) on the caller's
// seal, which decides who reads and writes. Each Project's node id carries its id, so a mutation
// reaches it with no directory read; an owner's Project by number is one directory read and the
// Project's GET /. What each field loads is fixed in graphql-sources.ts and charged by
// graphql-plan.ts: a list of Projects is the directory's rows alone (their counts too), and an item's
// issue or pull request is the facts the item copied, so a page of items is one call whatever it holds,
// and one more when their bodies are asked for (ItemTexts).
//
// No import of graphql-resolvers.ts at runtime (it imports this): people and repositories here are
// this module's own small nodes.
import { failureLine } from "@githost/lib/failure-line";
import {
  accountByLogin,
  accountsByIds,
  namedByIds,
  type DirectoryAccount,
} from "@githost/directory/read";
import {
  listAfter,
  listCursor,
  listSearchOf,
  listedProjects,
  NEWEST_NUMBER,
  projectByNumber,
  projectsByIds,
  type DirectoryProject,
  type ListPage,
  type ListQuery,
  type ListScope,
  type ListSort,
  type ProjectsSeen,
} from "@githost/directory/project-reads";
import {
  nodeId,
  parseNodeId,
  parseProjectNodeId,
  projectNodeId,
  type ProjectNodeType,
} from "@githost/github-shapes/ids";
import { repoHtmlUrl } from "@githost/github-shapes/repos";
import { iso } from "@githost/github-shapes/time";
import { accountNodeId, graphqlDatabaseId } from "@githost/github-shapes/users";
import type { Principal } from "@githost/lib/claims";
import { readmeHtml } from "@githost/lib/project-markdown";
import * as Projects from "@githost/repo/projects";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as ProjectItemsClient from "@githost/repo/project-items-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "@githost/rest/deps";
import { Kind, type GraphQLResolveInfo, type SelectionSetNode } from "graphql";
import { GqlFail, failing } from "./graphql-data.ts";
import { ITEM_REPO_FIELDS } from "./graphql-sources.ts";

/** What these resolvers read from the request's context (graphql-resolvers.ts GraphqlContext). */
interface ProjectsContext {
  readonly origin: string;
  readonly viewer: Principal | null;
  readonly projects: ProjectData;
  /**
   * A repository as a Repository node answers it whole, as the caller reads it (graphql-resolvers.ts
   * itemRepository, the `projectItemRepos` source): null when the caller can't read it.
   */
  readonly itemRepository: (repoId: number) => Promise<unknown>;
}

interface PageArgs {
  readonly first: number | null | undefined;
  readonly after: string | null | undefined;
  readonly last: number | null | undefined;
  readonly before: string | null | undefined;
}

interface Mutation<T> {
  readonly input: T & { readonly clientMutationId: string | null | undefined };
}

const given = <T>(v: T | null | undefined): T | undefined =>
  v === null || v === undefined ? undefined : v;

const b64u = (s: string): string =>
  btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function unb64u(s: string): string | undefined {
  try {
    return atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return undefined;
  }
}

const unprocessable = (message: string): GqlFail =>
  new GqlFail("UNPROCESSABLE", message);

// ---- the request's Project reads, each memoized ----

/** One read per key per request: a field asked twice, or by two paths, reads once. */
class Once<T> {
  private readonly reads = new Map<string, Promise<T>>();
  get(key: string, read: () => Promise<T>): Promise<T> {
    const had = this.reads.get(key);
    if (had !== undefined) return had;
    const p = failing(read());
    this.reads.set(key, p);
    return p;
  }
}

/**
 * The Projects a request reaches: the directory's rows, and each Project's object on the caller's
 * seal (a CI job's token has none: it reads public Projects only, as a stranger).
 */
class ProjectData {
  readonly access: Projects.ProjectAccess;
  readonly deps: Deps;
  /** What "Auto-close issue" did with the last Status this request set, for its header. */
  autoClosed: Projects.AutoClose | null = null;
  private readonly accounts = new Once<DirectoryAccount | undefined>();
  private readonly numbered = new Once<DirectoryProject | undefined>();
  private readonly views = new Once<Projects.ProjectView>();
  private readonly fieldLists = new Once<readonly Projects.FieldVal[]>();
  private readonly itemPages = new Once<Projects.FramedItems>();
  private readonly viewLists = new Once<Projects.FramedViews>();
  private readonly workflowLists = new Once<Projects.FramedWorkflows>();
  private readonly statusPages = new Once<Projects.FramedStatusUpdates>();
  private readonly lists = new Once<ListPage>();
  private readonly loaded = new Map<number, Projects.ProjectView>();
  private readonly memberships = new Once<{
    readonly page: ProjectItemsClient.ListedPage;
    readonly shown: readonly {
      readonly listed: ProjectItemsClient.Listed;
      readonly row: DirectoryProject;
    }[];
  }>();
  /** The caller's account id, for its own Projects; undefined for a stranger or a job. */
  private readonly viewerId: number | undefined;
  /**
   * The caller's account id when a list may show it its own private Projects without asking its
   * Tenant: a person on a full credential. A fine-grained token stands outside its person's own
   * Tenant (no user permission for Projects, as on GitHub), and an agent's own account owns none.
   */
  private readonly ownId: number | undefined;

  constructor(access: Projects.ProjectAccess, deps: Deps, viewer?: Principal) {
    this.access = access;
    this.deps = deps;
    this.viewerId = viewer?.id;
    this.ownId =
      access.token !== undefined &&
      viewer?.kind === "user" &&
      viewer.token === null
        ? viewer.id
        : undefined;
  }

  /** An account by login: the directory (1). */
  account(login: string): Promise<DirectoryAccount | undefined> {
    return this.accounts.get(login.toLowerCase(), () =>
      accountByLogin(this.deps.directory, login),
    );
  }

  /** An account by id: the directory (1). */
  async accountById(id: number): Promise<DirectoryAccount | undefined> {
    return (await failing(accountsByIds(this.deps.directory, [id]))).get(id);
  }

  /** An owner's Project by number: the directory (1) and the Project's GET / (1). */
  async byNumber(
    ownerLogin: string,
    number: number,
  ): Promise<Projects.ProjectView | undefined> {
    const row = await this.numbered.get(
      ownerLogin.toLowerCase() + "#" + String(number),
      () => projectByNumber(this.deps.directory, ownerLogin, number),
    );
    if (row === undefined) return undefined;
    try {
      return await this.view(row.id);
    } catch (e) {
      // A Project the caller can't read is one it can't see.
      if (e instanceof GqlFail && e.type === "NOT_FOUND") return undefined;
      throw e;
    }
  }

  /** The Project's GET / (1): it, the caller's role, its counts and its fields. */
  view(id: number): Promise<Projects.ProjectView> {
    return this.views.get(String(id), async () => {
      const v = await ProjectsClient.get(this.access, id);
      this.loaded.set(id, v);
      return v;
    });
  }

  /** Its fields: from its GET / when that was read, else GET /fields (1). */
  fields(id: number): Promise<readonly Projects.FieldVal[]> {
    const had = this.loaded.get(id);
    if (had !== undefined) return Promise.resolve(had.fieldVals);
    return this.fieldLists.get(
      String(id),
      async () => (await ProjectsClient.fields(this.access, id)).fields,
    );
  }

  /** Its views, every one, with its fields (1). */
  viewList(id: number): Promise<Projects.FramedViews> {
    return this.viewLists.get(String(id), () =>
      ProjectsClient.views(this.access, id),
    );
  }

  /** Its workflows, every one, with its fields (1). */
  workflowList(id: number): Promise<Projects.FramedWorkflows> {
    return this.workflowLists.get(String(id), () =>
      ProjectsClient.workflows(this.access, id),
    );
  }

  /** A page of its status updates, newest first (1). */
  statusUpdates(
    id: number,
    q: Projects.StatusUpdatesQuery,
  ): Promise<Projects.FramedStatusUpdates> {
    return this.statusPages.get(String(id) + JSON.stringify(q), () =>
      ProjectsClient.statusUpdates(this.access, id, q),
    );
  }

  /**
   * A page of its items (1), whole: it ends before the first item whose repository's owner one read
   * couldn't ask, and its cursor goes on from there.
   */
  items(
    id: number,
    q: {
      readonly archived: Projects.Archived;
      readonly first: number;
      readonly after: string | undefined;
      readonly query: string;
    },
  ): Promise<Projects.FramedItems> {
    return this.itemPages.get(String(id) + JSON.stringify(q), () =>
      ProjectsClient.items(this.access, id, {
        ...q,
        texts: true,
        whole: true,
      }),
    );
  }

  /**
   * An owner's Projects, or a repository's linked ones, a page: the owner's Tenant for whether the
   * caller sees its private Projects (1), asked unless the caller is the owner or a job, then the
   * directory's page with its counts (1).
   */
  list(scope: ListScope, ownerId: number, q: ListArgs): Promise<ListPage> {
    return this.lists.get(JSON.stringify([scope, q]), async () =>
      listedProjects(this.deps.directory, scope, await this.seen(ownerId), q),
    );
  }

  /**
   * The Projects an issue or pull request is an item of, a page (issueProjectItems): its Repo (1),
   * the directory's rows for them (1), and the repository owner's Tenant for whether the caller sees
   * that owner's private ones (1), asked only when the page holds one. Another owner's private
   * Project is shown only to that owner: asking each owner would grow with the Projects.
   */
  issueItems(
    repo: { readonly id: number; readonly ownerId: number },
    number: number,
    q: { readonly first: number; readonly after: number },
  ): Promise<{
    readonly page: ProjectItemsClient.ListedPage;
    readonly shown: readonly {
      readonly listed: ProjectItemsClient.Listed;
      readonly row: DirectoryProject;
    }[];
  }> {
    return this.memberships.get(
      String(repo.id) + "#" + String(number) + JSON.stringify(q),
      async () => {
        const page = await ProjectItemsClient.list(
          this.deps.collab,
          repo.id,
          number,
          q,
        );
        const rows = await failing(
          projectsByIds(
            this.deps.directory,
            page.rows.map((r) => r.projectId),
          ),
        );
        const found = page.rows.flatMap((listed) => {
          const row = rows.get(listed.projectId);
          return row === undefined ? [] : [{ listed, row }];
        });
        const ownersPrivate = found.some(
          (f) => !f.row.public && f.row.ownerId === repo.ownerId,
        );
        const inside =
          ownersPrivate &&
          this.access.token !== undefined &&
          (await TenantClient.standing(this.deps.tenant, {
            tenantId: repo.ownerId,
          }).then((a) => a.standing !== "outside"));
        const viewer = this.viewerId;
        return {
          page,
          shown: found.filter(
            (f) =>
              f.row.public ||
              (f.row.ownerId === repo.ownerId && inside) ||
              (viewer !== undefined && f.row.ownerId === viewer),
          ),
        };
      },
    );
  }

  /**
   * Which private Projects a list shows the caller: its own, and the owner's when it isn't outside
   * the owner's Tenant (TenantClient.standing, as a Project judges it). A job's token, with no seal,
   * is a stranger's. Another owner's private Project linked to a repository shows only to that owner.
   */
  private async seen(ownerId: number): Promise<ProjectsSeen> {
    const viewerId = this.ownId;
    if (this.access.token === undefined || viewerId === ownerId)
      return { viewerId, insideOf: undefined };
    const { standing } = await TenantClient.standing(this.deps.tenant, {
      tenantId: ownerId,
    });
    return {
      viewerId,
      insideOf: standing === "outside" ? undefined : ownerId,
    };
  }
}

// ---- people and repositories, as an item's facts name them ----

/** An account as GitHub's Actor shows it: User, Bot or Organization. */
class PersonNode {
  readonly __typename: "User" | "Organization" | "Bot";
  private readonly ctx: ProjectsContext;
  private readonly p: Projects.ProjectPerson;
  /**
   * `as` is the type it answers as where GitHub's union has no Bot (ProjectV2Actor is User | Team): an
   * agent there is a User, so a client asking `... on User` sees it. Its id stays its own.
   */
  constructor(
    ctx: ProjectsContext,
    p: Projects.ProjectPerson,
    as: "User" | "Organization" | "Bot" = p.type,
  ) {
    this.ctx = ctx;
    this.p = p;
    this.__typename = as;
  }
  id(): string {
    return accountNodeId(this.p.type, this.p.id);
  }
  /** Null for an agent's id past GraphQL's `Int` (github-shapes graphqlDatabaseId). */
  databaseId(): number | null {
    return graphqlDatabaseId(this.p.id);
  }
  login(): string {
    return this.p.login;
  }
  name(): null {
    return null;
  }
  avatarUrl(): string {
    return this.ctx.origin + "/avatars/" + encodeURIComponent(this.p.login);
  }
  url(): string {
    return this.ctx.origin + "/" + encodeURIComponent(this.p.login);
  }
  resourcePath(): string {
    return "/" + this.p.login;
  }
}

interface RepoRef {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

const repoRefOf = (f: Projects.ContentFacts): RepoRef => ({
  id: f.repoId,
  owner: f.owner,
  name: f.repo,
});

/** An item's repository, as its facts name it: who owns it and what it's called. */
class ContentRepoNode {
  readonly __typename = "Repository";
  private readonly ctx: ProjectsContext;
  private readonly r: RepoRef;
  constructor(ctx: ProjectsContext, r: RepoRef) {
    this.ctx = ctx;
    this.r = r;
  }
  id(): string {
    return nodeId("Repository", this.r);
  }
  databaseId(): number {
    return this.r.id;
  }
  name(): string {
    return this.r.name;
  }
  nameWithOwner(): string {
    return this.r.owner + "/" + this.r.name;
  }
  url(): string {
    return repoHtmlUrl(this.ctx.origin, this.r.owner, this.r.name);
  }
}

/** Whether a field's selection asks for anything but `names`, through fragments and spreads. */
function selectsBeyond(
  info: GraphQLResolveInfo,
  names: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  const within = (set: SelectionSetNode | undefined): boolean =>
    set !== undefined &&
    set.selections.some((sel) => {
      if (sel.kind === Kind.FIELD)
        return sel.name.value !== "__typename" && !names.has(sel.name.value);
      if (sel.kind === Kind.INLINE_FRAGMENT) return within(sel.selectionSet);
      const name = sel.name.value;
      if (seen.has(name)) return false;
      seen.add(name);
      return within(info.fragments[name]?.selectionSet);
    });
  return info.fieldNodes.some((f) => within(f.selectionSet));
}

/**
 * An item's repository: its names from the item's facts, with no read; asked for anything more
 * (whether it's private, its owner, its settings), the repository itself as the caller reads it,
 * every item's on the page read together.
 */
function itemRepository(
  ctx: ProjectsContext,
  r: RepoRef,
  info: GraphQLResolveInfo,
): ContentRepoNode | Promise<unknown> {
  return selectsBeyond(info, ITEM_REPO_FIELDS)
    ? ctx.itemRepository(r.id)
    : new ContentRepoNode(ctx, r);
}

/** A list already in hand, as a connection (an item's labels, assignees; a Project's fields). */
function listConnection<T>(all: readonly T[], a: PageArgs) {
  const raw = given(a.after);
  const skip =
    raw === undefined ? 0 : Number(/^F(\d{1,4})$/.exec(unb64u(raw) ?? "")?.[1]);
  if (!Number.isSafeInteger(skip))
    throw unprocessable(
      "`" + String(raw) + "` does not appear to be a valid cursor.",
    );
  let from = Math.min(skip, all.length);
  let to = all.length;
  const first = given(a.first);
  const last = given(a.last);
  if (first !== undefined) to = Math.min(to, from + first);
  else if (last !== undefined) from = Math.max(from, to - last);
  const edges = all
    .slice(from, to)
    .map((node, i) => ({ node, cursor: b64u("F" + String(from + i + 1)) }));
  return {
    nodes: edges.map((e) => e.node),
    edges,
    totalCount: all.length,
    pageInfo: {
      hasNextPage: to < all.length,
      hasPreviousPage: from > 0,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  };
}

function labelsOf(f: Projects.ContentFacts) {
  return f.labels.map((l) => ({
    id: nodeId("Label", repoRefOf(f), l.name),
    name: l.name,
    description: l.description,
    color: l.color,
  }));
}

function milestoneOf(ctx: ProjectsContext, f: Projects.ContentFacts) {
  const m = f.milestone;
  if (m === null) return null;
  return {
    id: nodeId("Milestone", repoRefOf(f), m.number),
    number: m.number,
    title: m.title,
    description: m.description,
    dueOn: iso(m.dueOn),
    state: m.state.toUpperCase(),
    url:
      repoHtmlUrl(ctx.origin, f.owner, f.repo) +
      "/milestone/" +
      String(m.number),
  };
}

/**
 * What a page's issues and pull requests say now, read once for them all (GET /items/texts), when
 * the first of their bodies is asked for. The items hold no text of their own.
 */
class ItemTexts {
  private readonly ctx: ProjectsContext;
  private readonly projectId: number;
  private readonly items: readonly Projects.ItemVal[];
  private read: Promise<ReadonlyMap<number, string>> | undefined;
  constructor(
    ctx: ProjectsContext,
    projectId: number,
    items: readonly Projects.ItemVal[],
  ) {
    this.ctx = ctx;
    this.projectId = projectId;
    this.items = items;
  }
  async of(itemId: number): Promise<string> {
    this.read ??= failing(
      ProjectsClient.texts(
        this.ctx.projects.access,
        this.projectId,
        this.items,
      ),
    );
    const text = (await this.read).get(itemId);
    // Its repository stopped being the caller's to read since the page was: not an empty body.
    if (text === undefined)
      throw new GqlFail("NOT_FOUND", "This item's body couldn't be read.");
    return text;
  }
}

/**
 * An item's issue or pull request, from the facts the item holds: what a board shows; its body is
 * read from the issue itself. Anything more (its comments, a pull's reviews) is the issue's own,
 * read through `repository`.
 */
class ContentNode {
  readonly __typename: "Issue" | "PullRequest";
  private readonly ctx: ProjectsContext;
  private readonly f: Projects.ContentFacts;
  private readonly itemId: number;
  private readonly texts: ItemTexts;
  constructor(
    ctx: ProjectsContext,
    f: Projects.ContentFacts,
    itemId: number,
    texts: ItemTexts,
  ) {
    this.ctx = ctx;
    this.f = f;
    this.itemId = itemId;
    this.texts = texts;
    this.__typename = f.isPull ? "PullRequest" : "Issue";
  }
  id(): string {
    return nodeId(this.__typename, repoRefOf(this.f), this.f.number);
  }
  databaseId(): number {
    return this.f.number;
  }
  number(): number {
    return this.f.number;
  }
  title(): string {
    return this.f.title;
  }
  body(): Promise<string> {
    return this.texts.of(this.itemId);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.f.owner, this.f.repo) +
      (this.f.isPull ? "/pull/" : "/issues/") +
      String(this.f.number)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  state(): string {
    if (this.f.isPull && this.f.merged) return "MERGED";
    return this.f.state === "closed" ? "CLOSED" : "OPEN";
  }
  stateReason(): string | null {
    return this.f.stateReason === null
      ? null
      : this.f.stateReason.toUpperCase();
  }
  closed(): boolean {
    return this.f.state === "closed";
  }
  merged(): boolean {
    return this.f.merged;
  }
  closedAt(): string | null {
    return iso(this.f.closedAt);
  }
  createdAt(): string | null {
    return iso(this.f.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.f.updatedAt);
  }
  author(): PersonNode | null {
    return this.f.author === null
      ? null
      : new PersonNode(this.ctx, this.f.author);
  }
  viewerDidAuthor(): boolean {
    return this.f.author !== null && this.f.author.id === this.ctx.viewer?.id;
  }
  assignees(a: PageArgs) {
    return listConnection(
      this.f.assignees.map((p) => new PersonNode(this.ctx, p)),
      a,
    );
  }
  assignedActors(a: PageArgs) {
    return this.assignees(a);
  }
  labels(a: PageArgs) {
    return listConnection(labelsOf(this.f), a);
  }
  milestone() {
    return milestoneOf(this.ctx, this.f);
  }
  repository(
    _a: unknown,
    _c: unknown,
    info: GraphQLResolveInfo,
  ): ContentRepoNode | Promise<unknown> {
    return itemRepository(this.ctx, repoRefOf(this.f), info);
  }
}

/**
 * A pull request that names an item's issue (its Linked pull requests), from what the item keeps of
 * it: number, title, state and draft. Anything more is the pull's own, read through `repository`.
 */
class LinkedPullNode {
  readonly __typename = "PullRequest";
  private readonly ctx: ProjectsContext;
  private readonly of: Projects.ContentFacts;
  private readonly p: Projects.LinkedPull;
  constructor(
    ctx: ProjectsContext,
    of: Projects.ContentFacts,
    p: Projects.LinkedPull,
  ) {
    this.ctx = ctx;
    this.of = of;
    this.p = p;
  }
  id(): string {
    return nodeId("PullRequest", repoRefOf(this.of), this.p.number);
  }
  number(): number {
    return this.p.number;
  }
  title(): string {
    return this.p.title;
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.of.owner, this.of.repo) +
      "/pull/" +
      String(this.p.number)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  state(): string {
    if (this.p.merged) return "MERGED";
    return this.p.state === "closed" ? "CLOSED" : "OPEN";
  }
  closed(): boolean {
    return this.p.state === "closed";
  }
  merged(): boolean {
    return this.p.merged;
  }
  isDraft(): boolean {
    return this.p.draft;
  }
  repository(
    _a: unknown,
    _c: unknown,
    info: GraphQLResolveInfo,
  ): ContentRepoNode | Promise<unknown> {
    return itemRepository(this.ctx, repoRefOf(this.of), info);
  }
}

/** A draft: the Project's own, its id `DI_<project>:<item>`. */
class DraftNode {
  readonly __typename = "DraftIssue";
  private readonly ctx: ProjectsContext;
  private readonly projectId: number;
  private readonly item: Projects.ItemVal;
  private readonly d: Projects.DraftFacts;
  constructor(
    ctx: ProjectsContext,
    projectId: number,
    item: Projects.ItemVal,
    d: Projects.DraftFacts,
  ) {
    this.ctx = ctx;
    this.projectId = projectId;
    this.item = item;
    this.d = d;
  }
  id(): string {
    return projectNodeId("DraftIssue", this.projectId, this.item.itemId);
  }
  title(): string {
    return this.d.title;
  }
  body(): string {
    return this.d.body;
  }
  bodyText(): string {
    return this.d.body;
  }
  createdAt(): string | null {
    return iso(this.item.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.item.updatedAt);
  }
  creator(): PersonNode {
    return new PersonNode(this.ctx, this.item.creator);
  }
  assignees(a: PageArgs) {
    return listConnection(
      this.d.assignees.map((p) => new PersonNode(this.ctx, p)),
      a,
    );
  }
}

// ---- the Project, its fields, its items ----

const FIELD_TYPE = {
  SINGLE_SELECT: "ProjectV2SingleSelectField",
  MULTI_SELECT: "ProjectV2MultiSelectField",
  ITERATION: "ProjectV2IterationField",
} as const;

const fieldNodeType = (
  t: Projects.FieldType,
):
  | "ProjectV2Field"
  | "ProjectV2SingleSelectField"
  | "ProjectV2MultiSelectField"
  | "ProjectV2IterationField" =>
  t === "SINGLE_SELECT" || t === "MULTI_SELECT" || t === "ITERATION"
    ? FIELD_TYPE[t]
    : "ProjectV2Field";

/** An option as GitHub gives it, a single select's and a multi-select's alike. */
const optionOf = (o: Projects.FieldOption) => ({
  id: o.id,
  name: o.name,
  nameHTML: o.name,
  color: o.color,
  description: o.description,
  descriptionHTML: o.description,
});

const DAY = 86_400_000;

/** An iteration is completed once its last day is past (GitHub's completedIterations). */
const completed = (it: Projects.FieldIteration, now: number): boolean =>
  Date.parse(it.startDate + "T00:00:00Z") + it.duration * DAY <= now;

const iterationOf = (it: Projects.FieldIteration) => ({
  id: it.id,
  title: it.title,
  titleHTML: it.title,
  startDate: it.startDate,
  duration: it.duration,
});

class FieldNode {
  readonly __typename:
    | "ProjectV2Field"
    | "ProjectV2SingleSelectField"
    | "ProjectV2MultiSelectField"
    | "ProjectV2IterationField";
  private readonly of: ProjectNode;
  private readonly f: Projects.FieldVal;
  constructor(project: ProjectNode, f: Projects.FieldVal) {
    this.of = project;
    this.f = f;
    this.__typename = fieldNodeType(f.dataType);
  }
  id(): string {
    return projectNodeId(this.__typename, this.of.projectId, this.f.fieldId);
  }
  databaseId(): number {
    return this.f.fieldId;
  }
  name(): string {
    return this.f.name;
  }
  dataType(): Projects.FieldType {
    return this.f.dataType;
  }
  createdAt(): string | null {
    return iso(this.f.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.f.updatedAt);
  }
  /** The Project, as the answer that gave this field holds it. */
  project(): ProjectNode {
    return this.of;
  }
  options(a: { readonly names: readonly string[] | null | undefined }) {
    const names = given(a.names);
    return this.f.options
      .filter((o) => names === undefined || names.includes(o.name))
      .map(optionOf);
  }
  /** A multi-select's, those named without regard to case, as GitHub says of these. */
  multiSelectOptions(a: {
    readonly names: readonly string[] | null | undefined;
  }) {
    const names = given(a.names)?.map((n) => n.toLowerCase());
    return this.f.options
      .filter(
        (o) => names === undefined || names.includes(o.name.toLowerCase()),
      )
      .map(optionOf);
  }
  configuration() {
    const c = this.f.iteration;
    const now = Date.now();
    return {
      duration: c?.duration ?? 14,
      startDay: c?.startDay ?? 1,
      iterations: (c?.iterations ?? [])
        .filter((it) => !completed(it, now))
        .map(iterationOf),
      completedIterations: (c?.iterations ?? [])
        .filter((it) => completed(it, now))
        .map(iterationOf),
    };
  }
  /** The value this field's kind needs, from an item (fieldValues and fieldValueByName). */
  valueOf(item: ItemNode): object | null {
    return item.valueFor(this, this.f);
  }
}

const LAYOUT_ENUM: Readonly<Record<Projects.ViewLayout, string>> = {
  table: "TABLE_LAYOUT",
  board: "BOARD_LAYOUT",
  roadmap: "ROADMAP_LAYOUT",
};

const layoutOfEnum = (e: string): Projects.ViewLayout | undefined =>
  Projects.LAYOUTS.find((l) => LAYOUT_ENUM[l] === e);

/** A view (ProjectV2View), as its Project's views answer gives it, with the Project's fields. */
class ViewNode {
  readonly __typename = "ProjectV2View";
  private readonly of: ProjectNode;
  private readonly fieldVals: readonly Projects.FieldVal[];
  private readonly v: Projects.ViewVal;
  constructor(
    project: ProjectNode,
    fields: readonly Projects.FieldVal[],
    v: Projects.ViewVal,
  ) {
    this.of = project;
    this.fieldVals = fields;
    this.v = v;
  }
  static ofFramed(ctx: ProjectsContext, f: Projects.FramedView): ViewNode {
    return new ViewNode(ProjectNode.ofFramed(ctx, f), f.fields, f.view);
  }
  /** Its position among the views, for `orderBy: POSITION`. */
  get position(): number {
    return this.v.position;
  }
  get created(): number {
    return this.v.createdAt;
  }
  id(): string {
    return projectNodeId("ProjectV2View", this.of.projectId, this.v.number);
  }
  databaseId(): number {
    return this.v.viewId;
  }
  fullDatabaseId(): string {
    return String(this.v.viewId);
  }
  number(): number {
    return this.v.number;
  }
  name(): string {
    return this.v.name;
  }
  layout(): string {
    return LAYOUT_ENUM[this.v.layout];
  }
  filter(): string | null {
    return this.v.filter;
  }
  createdAt(): string | null {
    return iso(this.v.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.v.updatedAt);
  }
  project(): ProjectNode {
    return this.of;
  }
  private nodes(ids: readonly number[]): FieldNode[] {
    return ids
      .map((id) => this.fieldVals.find((f) => f.fieldId === id))
      .filter((f) => f !== undefined)
      .map((f) => new FieldNode(this.of, f));
  }
  /** Its visible fields, in the view's order (GitHub's `fields`). */
  fields(a: PageArgs) {
    return listConnection(this.nodes(this.v.visibleFields), a);
  }
  configuration() {
    return {
      visibleFields: (a: PageArgs) =>
        listConnection(this.nodes(this.v.visibleFields), a),
    };
  }
  groupByFields(a: PageArgs) {
    return listConnection(this.nodes(this.v.groupBy), a);
  }
  verticalGroupByFields(a: PageArgs) {
    return listConnection(this.nodes(this.v.verticalGroupBy), a);
  }
  sortByFields(a: PageArgs) {
    const sorts = this.v.sortBy.flatMap((s) => {
      const f = this.fieldVals.find((x) => x.fieldId === s.fieldId);
      return f === undefined
        ? []
        : [
            {
              field: new FieldNode(this.of, f),
              direction: s.direction === "asc" ? "ASC" : "DESC",
            },
          ];
    });
    return listConnection(sorts, a);
  }
  private node(id: number | null): FieldNode | null {
    return id === null ? null : (this.nodes([id])[0] ?? null);
  }
  sliceByField(): FieldNode | null {
    return this.node(this.v.sliceBy);
  }
  fieldSums() {
    return {
      fields: this.nodes(this.v.fieldSums.fields),
      count: this.v.fieldSums.count,
    };
  }
  roadmap() {
    const r = this.v.roadmap;
    return {
      startField: this.node(r.startField),
      targetField: this.node(r.targetField),
      zoom: r.zoom.toUpperCase(),
      markers: r.markers.map((m) => ({
        kind: m.kind.toUpperCase(),
        field: m.kind === "milestone" ? null : this.node(m.fieldId),
      })),
    };
  }
  columns() {
    return {
      limits: Object.entries(this.v.columns.limits).map(
        ([optionId, limit]) => ({ optionId, limit }),
      ),
      hidden: this.v.columns.hidden,
    };
  }
}

/**
 * One of GitHub's built-in workflows as the Project runs it. Each begins with its Project, so it's
 * as old as the Project, and is last updated then until someone changes it.
 */
class WorkflowNode {
  readonly __typename = "ProjectV2Workflow";
  private readonly of: ProjectNode;
  private readonly began: number;
  private readonly w: Projects.WorkflowVal;
  constructor(project: ProjectNode, began: number, w: Projects.WorkflowVal) {
    this.of = project;
    this.began = began;
    this.w = w;
  }
  static allOf(
    ctx: ProjectsContext,
    f: Projects.FramedWorkflows,
  ): WorkflowNode[] {
    const project = ProjectNode.ofFramed(ctx, f);
    return f.workflows.map(
      (w) => new WorkflowNode(project, f.project.createdAt, w),
    );
  }
  get created(): number {
    return this.began;
  }
  get updated(): number {
    return this.w.updatedAt ?? this.began;
  }
  id(): string {
    return projectNodeId("ProjectV2Workflow", this.of.projectId, this.w.number);
  }
  /** Its number: a Project's workflows are counted from 1 in each. */
  databaseId(): number {
    return this.w.number;
  }
  fullDatabaseId(): string {
    return String(this.w.number);
  }
  number(): number {
    return this.w.number;
  }
  name(): string {
    return this.w.name;
  }
  enabled(): boolean {
    return this.w.enabled;
  }
  createdAt(): string | null {
    return iso(this.created);
  }
  updatedAt(): string | null {
    return iso(this.updated);
  }
  project(): ProjectNode {
    return this.of;
  }
}

/** A status update: where its Project stands, in its writer's words. */
class StatusUpdateNode {
  readonly __typename = "ProjectV2StatusUpdate";
  private readonly ctx: ProjectsContext;
  private readonly projectId: number;
  private readonly u: Projects.StatusUpdateVal;
  constructor(
    ctx: ProjectsContext,
    projectId: number,
    u: Projects.StatusUpdateVal,
  ) {
    this.ctx = ctx;
    this.projectId = projectId;
    this.u = u;
  }
  id(): string {
    return projectNodeId("ProjectV2StatusUpdate", this.projectId, this.u.id);
  }
  /** Its number: a Project's status updates are counted from 1 in each. */
  databaseId(): number {
    return this.u.id;
  }
  fullDatabaseId(): string {
    return String(this.u.id);
  }
  status(): Projects.StatusUpdateStatus | null {
    return this.u.status;
  }
  startDate(): string | null {
    return this.u.startDate;
  }
  targetDate(): string | null {
    return this.u.targetDate;
  }
  body(): string {
    return this.u.body;
  }
  /** Its body as the status update page shows it (project-markdown.ts); "" for none, as GitHub's. */
  bodyHTML(): string {
    return readmeHtml(this.u.body) ?? "";
  }
  creator(): PersonNode {
    return new PersonNode(this.ctx, this.u.creator);
  }
  createdAt(): string | null {
    return iso(this.u.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.u.updatedAt);
  }
  async project(): Promise<ProjectNode> {
    return ProjectNode.ofView(
      this.ctx,
      await this.ctx.projects.view(this.projectId),
    );
  }
}

/** A Project. What it carries depends on how it was reached (graphql-sources.ts' levels). */
class ProjectNode {
  readonly __typename = "ProjectV2";
  private readonly ctx: ProjectsContext;
  readonly projectId: number;
  /** A listed Project's directory row: what a list shows of it. */
  private readonly row: DirectoryProject | undefined;
  /** The Project as an answer gave it. */
  private readonly val: Projects.ProjectVal | undefined;
  /** Its fields, when the answer held them. */
  private readonly fieldVals: readonly Projects.FieldVal[] | undefined;
  /** Its items not archived and its fields, counted, when known. */
  private readonly counts:
    | { readonly items: number; readonly fields: number }
    | undefined;

  constructor(
    ctx: ProjectsContext,
    from: {
      readonly id: number;
      readonly row?: DirectoryProject | undefined;
      readonly val?: Projects.ProjectVal | undefined;
      readonly fields?: readonly Projects.FieldVal[] | undefined;
      readonly counts?:
        | { readonly items: number; readonly fields: number }
        | undefined;
    },
  ) {
    this.ctx = ctx;
    this.projectId = from.id;
    this.row = from.row;
    this.val = from.val;
    this.fieldVals = from.fields;
    this.counts =
      from.counts ??
      (from.row === undefined
        ? undefined
        : { items: from.row.items, fields: from.row.fields });
  }

  static ofView(ctx: ProjectsContext, v: Projects.ProjectView): ProjectNode {
    return new ProjectNode(ctx, {
      id: v.project.id,
      val: v.project,
      fields: v.fieldVals,
      counts: { items: v.items, fields: v.fields },
    });
  }

  static ofFramed(ctx: ProjectsContext, f: Projects.Framed): ProjectNode {
    return new ProjectNode(ctx, {
      id: f.project.id,
      val: f.project,
      fields: f.fields,
    });
  }

  private whole(): Promise<Projects.ProjectView> {
    return this.ctx.projects.view(this.projectId);
  }
  /** What every way of reaching it gives: its own facts, or its directory row. */
  private facts(): {
    readonly ownerId: number;
    readonly ownerLogin: string;
    readonly ownerType: "User" | "Organization";
    readonly number: number;
    readonly title: string;
    readonly shortDescription: string | null;
    readonly readme: string | null;
    readonly public: boolean;
    readonly closed: boolean;
    readonly template: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
  } {
    if (this.val !== undefined)
      return { ...this.val, closed: this.val.closedAt !== null };
    if (this.row !== undefined)
      return {
        ...this.row,
        shortDescription: this.row.shortDescription ?? null,
        readme: this.row.readme ?? null,
      };
    throw new GqlFail("INTERNAL", "a Project reached without its facts");
  }
  private async full(): Promise<Projects.ProjectVal> {
    return this.val ?? (await this.whole()).project;
  }
  private async fieldList(): Promise<readonly Projects.FieldVal[]> {
    return this.fieldVals ?? (await this.ctx.projects.fields(this.projectId));
  }

  id(): string {
    return projectNodeId("ProjectV2", this.projectId);
  }
  databaseId(): number {
    return this.projectId;
  }
  fullDatabaseId(): string {
    return String(this.projectId);
  }
  number(): number {
    return this.facts().number;
  }
  title(): string {
    return this.facts().title;
  }
  shortDescription(): string | null {
    return this.facts().shortDescription;
  }
  readme(): string | null {
    return this.facts().readme;
  }
  public(): boolean {
    return this.facts().public;
  }
  closed(): boolean {
    return this.facts().closed;
  }
  template(): boolean {
    return this.facts().template;
  }
  createdAt(): string | null {
    return iso(this.facts().createdAt);
  }
  updatedAt(): string | null {
    return iso(this.facts().updatedAt);
  }
  resourcePath(): string {
    const f = this.facts();
    return (
      "/" +
      (f.ownerType === "Organization" ? "orgs" : "users") +
      "/" +
      encodeURIComponent(f.ownerLogin) +
      "/projects/" +
      String(f.number)
    );
  }
  url(): string {
    return this.ctx.origin + this.resourcePath();
  }
  owner(): PersonNode {
    const f = this.facts();
    return new PersonNode(this.ctx, {
      id: f.ownerId,
      login: f.ownerLogin,
      type: f.ownerType,
    });
  }
  async closedAt(): Promise<string | null> {
    return iso((await this.full()).closedAt);
  }
  async creator(): Promise<PersonNode> {
    return new PersonNode(this.ctx, (await this.full()).creator);
  }
  async viewerCanUpdate(): Promise<boolean> {
    return (await this.whole()).role !== "read";
  }
  async viewerCanClose(): Promise<boolean> {
    return (await this.whole()).role !== "read";
  }
  async viewerCanReopen(): Promise<boolean> {
    return (await this.whole()).role !== "read";
  }
  async field(a: { readonly name: string }): Promise<FieldNode | null> {
    const f = (await this.fieldList()).find((x) => x.name === a.name);
    return f === undefined ? null : new FieldNode(this, f);
  }
  /** Its fields in order; `first: 0` (a count alone) from its counts, with no read. */
  async fields(a: PageArgs) {
    if (given(a.first) === 0 && this.counts !== undefined) {
      const none = listConnection<FieldNode>([], a);
      return {
        ...none,
        totalCount: this.counts.fields,
        pageInfo: { ...none.pageInfo, hasNextPage: this.counts.fields > 0 },
      };
    }
    const all = (await this.fieldList()).map((f) => new FieldNode(this, f));
    return listConnection(all, a);
  }
  /** Its views (one read, every view): `orderBy` POSITION (GitHub's default), CREATED_AT or NAME. */
  async views(
    a: PageArgs & {
      readonly orderBy:
        | { readonly field: string; readonly direction: string }
        | null
        | undefined;
    },
  ) {
    const got = await this.ctx.projects.viewList(this.projectId);
    const order = given(a.orderBy) ?? { field: "POSITION", direction: "ASC" };
    const nodes = got.views.map((v) => new ViewNode(this, got.fields, v));
    const key = (n: ViewNode): number | string =>
      order.field === "NAME"
        ? n.name().toLowerCase()
        : order.field === "CREATED_AT"
          ? n.created
          : n.position;
    nodes.sort((x, y) => {
      const kx = key(x);
      const ky = key(y);
      const c = kx < ky ? -1 : kx > ky ? 1 : x.number() - y.number();
      return order.direction === "DESC" ? -c : c;
    });
    return listConnection(nodes, a);
  }
  /** One view by its number, from the same read as `views`. */
  async view(a: { readonly number: number }): Promise<ViewNode | null> {
    const got = await this.ctx.projects.viewList(this.projectId);
    const v = got.views.find((x) => x.number === a.number);
    return v === undefined ? null : new ViewNode(this, got.fields, v);
  }
  /** Its workflows (one read, every one), by name as GitHub lists them, or as `orderBy` asks. */
  async workflows(
    a: PageArgs & {
      readonly orderBy:
        | { readonly field: string; readonly direction: string }
        | null
        | undefined;
    },
  ) {
    const order = given(a.orderBy) ?? { field: "NAME", direction: "ASC" };
    const nodes = WorkflowNode.allOf(
      this.ctx,
      await this.ctx.projects.workflowList(this.projectId),
    );
    const key = (n: WorkflowNode): number | string =>
      order.field === "NAME"
        ? n.name().toLowerCase()
        : order.field === "CREATED_AT"
          ? n.created
          : order.field === "UPDATED_AT"
            ? n.updated
            : n.number();
    nodes.sort((x, y) => {
      const kx = key(x);
      const ky = key(y);
      const c = kx < ky ? -1 : kx > ky ? 1 : x.number() - y.number();
      return order.direction === "DESC" ? -c : c;
    });
    return listConnection(nodes, a);
  }
  /** One workflow by its number, from the same read as `workflows`. */
  async workflow(a: { readonly number: number }): Promise<WorkflowNode | null> {
    const all = WorkflowNode.allOf(
      this.ctx,
      await this.ctx.projects.workflowList(this.projectId),
    );
    return all.find((w) => w.number() === a.number) ?? null;
  }
  /** A page of its status updates, newest first: one read, at most MAX_STATUS_UPDATES_PAGE a page. */
  async statusUpdates(
    a: PageArgs & {
      readonly orderBy: { readonly direction: string } | null | undefined;
    },
  ) {
    if (
      given(a.before) !== undefined ||
      (given(a.last) !== undefined && given(a.first) === undefined) ||
      given(a.orderBy)?.direction === "ASC"
    )
      throw unprocessable(
        "A Project's status updates page from the newest here: use first and after.",
      );
    const first = Math.max(
      0,
      Math.min(Projects.MAX_STATUS_UPDATES_PAGE, given(a.first) ?? 30),
    );
    const after = given(a.after);
    // A count alone still reads one: the Project's page holds at least one.
    const got = await this.ctx.projects.statusUpdates(this.projectId, {
      first: Math.max(1, first),
      after: after === undefined || after === "" ? null : after,
    });
    const edges = got.updates.slice(0, first).map((u) => ({
      node: new StatusUpdateNode(this.ctx, this.projectId, u),
      cursor: String(u.id),
    }));
    return {
      nodes: edges.map((e) => e.node),
      edges,
      totalCount: got.total,
      pageInfo: {
        hasNextPage: got.after !== null || got.updates.length > first,
        hasPreviousPage: after !== undefined && after !== "",
        startCursor: edges[0]?.cursor ?? null,
        endCursor: edges.at(-1)?.cursor ?? null,
      },
    };
  }
  /** A page of items, in order: one read; `first: 0` (a count alone) from its counts. */
  async items(
    a: PageArgs & {
      readonly archivedStates: readonly string[] | null | undefined;
      readonly query: string | null | undefined;
    },
  ) {
    if (
      given(a.before) !== undefined ||
      (given(a.last) !== undefined && given(a.first) === undefined)
    )
      throw unprocessable(
        "A Project's items page forward here: use first and after.",
      );
    // GitHub's Projects filter, as a view's (Projects.archivedOf): is:archived in it reads the
    // archived items, as archivedStates does.
    const { archived: inQuery, rest: query } = Projects.archivedOf(
      given(a.query) ?? "",
    );
    const states = given(a.archivedStates) ?? ["NOT_ARCHIVED"];
    const archived: Projects.Archived =
      inQuery === "yes"
        ? "yes"
        : states.includes("ARCHIVED") && states.includes("NOT_ARCHIVED")
          ? "all"
          : states.includes("ARCHIVED")
            ? "yes"
            : "no";
    const first = Math.max(0, Math.min(100, given(a.first) ?? 30));
    const after = given(a.after);
    if (
      first === 0 &&
      archived === "no" &&
      query === "" &&
      after === undefined &&
      this.counts !== undefined
    )
      return {
        nodes: [],
        edges: [],
        totalCount: this.counts.items,
        pageInfo: {
          hasNextPage: this.counts.items > 0,
          hasPreviousPage: false,
          startCursor: null,
          endCursor: null,
        },
      };
    const got = await this.ctx.projects.items(this.projectId, {
      archived,
      first,
      after: after === "" ? undefined : after,
      query,
    });
    const project = ProjectNode.ofFramed(this.ctx, got);
    const texts = new ItemTexts(this.ctx, this.projectId, got.page.rows);
    const edges = got.page.rows.map((item) => ({
      node: new ItemNode(this.ctx, project, got.fields, item, texts),
      cursor: Projects.itemCursor(item),
    }));
    return {
      nodes: edges.map((e) => e.node),
      edges,
      totalCount: got.page.total,
      pageInfo: {
        hasNextPage: got.page.after !== null,
        hasPreviousPage: after !== undefined,
        startCursor: edges[0]?.cursor ?? null,
        // The page's own: a query's pages go on by place, not by item (projects-ops.ts queried).
        endCursor: got.page.after ?? edges.at(-1)?.cursor ?? null,
      },
    };
  }
}

const valueId = (projectId: number, itemId: number, fieldId: number): string =>
  "PVTFV_" +
  b64u(String(projectId) + ":" + String(itemId) + ":" + String(fieldId));

class ItemNode {
  readonly __typename = "ProjectV2Item";
  private readonly ctx: ProjectsContext;
  private readonly projectNode: ProjectNode;
  private readonly fieldVals: readonly Projects.FieldVal[];
  readonly item: Projects.ItemVal;
  /** Its page's bodies, read together; an item on its own reads its own. */
  private readonly texts: ItemTexts;
  constructor(
    ctx: ProjectsContext,
    project: ProjectNode,
    fields: readonly Projects.FieldVal[],
    item: Projects.ItemVal,
    texts?: ItemTexts,
  ) {
    this.ctx = ctx;
    this.projectNode = project;
    this.fieldVals = fields;
    this.item = item;
    this.texts = texts ?? new ItemTexts(ctx, project.projectId, [item]);
  }
  static ofFramed(ctx: ProjectsContext, f: Projects.FramedItem): ItemNode {
    return new ItemNode(ctx, ProjectNode.ofFramed(ctx, f), f.fields, f.item);
  }
  id(): string {
    return projectNodeId(
      "ProjectV2Item",
      this.projectNode.projectId,
      this.item.itemId,
    );
  }
  databaseId(): number {
    return this.item.itemId;
  }
  fullDatabaseId(): string {
    return String(this.item.itemId);
  }
  /** The item's content, or a failure when its repository's owner didn't answer: not REDACTED, which says no. */
  private checked(): Projects.ItemContent {
    const c = this.item.content;
    if (c.type === "Redacted" && c.unasked === true)
      throw new GqlFail(
        "INTERNAL",
        "Whether you can read this item's repository couldn't be checked just now: try again",
      );
    return c;
  }
  type(): string {
    const t = this.checked().type;
    return t === "DraftIssue"
      ? "DRAFT_ISSUE"
      : t === "Issue"
        ? "ISSUE"
        : t === "PullRequest"
          ? "PULL_REQUEST"
          : "REDACTED";
  }
  isArchived(): boolean {
    return this.item.archivedAt !== null;
  }
  createdAt(): string | null {
    return iso(this.item.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.item.updatedAt);
  }
  creator(): PersonNode {
    return new PersonNode(this.ctx, this.item.creator);
  }
  project(): ProjectNode {
    return this.projectNode;
  }
  /** null for a redacted item: its repository isn't the caller's to read (GitHub's REDACTED). */
  content(): ContentNode | DraftNode | null {
    const c = this.checked();
    if (c.type === "DraftIssue")
      return new DraftNode(
        this.ctx,
        this.projectNode.projectId,
        this.item,
        c.draft,
      );
    return c.type === "Redacted"
      ? null
      : new ContentNode(this.ctx, c.facts, this.item.itemId, this.texts);
  }
  /** Each field's value it has, in the fields' order: GitHub's built-ins from its facts, then its own. */
  fieldValues(a: PageArgs) {
    const all = this.fieldVals.flatMap((f) => {
      const v = this.valueFor(new FieldNode(this.projectNode, f), f);
      return v === null ? [] : [v];
    });
    return listConnection(all, a);
  }
  fieldValueByName(a: { readonly name: string }): object | null {
    const f =
      this.fieldVals.find((x) => x.name === a.name) ??
      this.fieldVals.find((x) => x.name.toLowerCase() === a.name.toLowerCase());
    return f === undefined
      ? null
      : this.valueFor(new FieldNode(this.projectNode, f), f);
  }

  /** One field's value on this item, in GitHub's shape for its kind; null for none. */
  valueFor(field: FieldNode, f: Projects.FieldVal): object | null {
    const c = this.item.content;
    const facts = Projects.contentFacts(c);
    const common = {
      id: valueId(this.projectNode.projectId, this.item.itemId, f.fieldId),
      field,
      item: this,
      createdAt: iso(this.item.createdAt),
      updatedAt: iso(this.item.updatedAt),
    };
    switch (f.dataType) {
      case "TITLE":
        return {
          __typename: "ProjectV2ItemFieldTextValue",
          ...common,
          text: c.type === "DraftIssue" ? c.draft.title : (facts?.title ?? ""),
        };
      case "ASSIGNEES": {
        const people =
          c.type === "DraftIssue"
            ? c.draft.assignees
            : (facts?.assignees ?? []);
        if (people.length === 0) return null;
        const users = people.map((p) => new PersonNode(this.ctx, p));
        return {
          __typename: "ProjectV2ItemFieldUserValue",
          field,
          users: (a: PageArgs) => listConnection(users, a),
        };
      }
      case "LABELS": {
        if (facts === undefined || facts.labels.length === 0) return null;
        const labels = labelsOf(facts);
        return {
          __typename: "ProjectV2ItemFieldLabelValue",
          field,
          labels: (a: PageArgs) => listConnection(labels, a),
        };
      }
      case "MILESTONE": {
        const m = facts === undefined ? null : milestoneOf(this.ctx, facts);
        return m === null
          ? null
          : {
              __typename: "ProjectV2ItemFieldMilestoneValue",
              field,
              milestone: m,
            };
      }
      case "REPOSITORY":
        return facts === undefined
          ? null
          : {
              __typename: "ProjectV2ItemFieldRepositoryValue",
              field,
              repository: (
                _a: unknown,
                _c: unknown,
                info: GraphQLResolveInfo,
              ) => itemRepository(this.ctx, repoRefOf(facts), info),
            };
      case "LINKED_PULL_REQUESTS": {
        const linked = facts?.linkedPulls ?? [];
        if (facts === undefined || linked.length === 0) return null;
        const pulls = linked.map((p) => new LinkedPullNode(this.ctx, facts, p));
        return {
          __typename: "ProjectV2ItemFieldPullRequestValue",
          field,
          pullRequests: (a: PageArgs) => listConnection(pulls, a),
        };
      }
      case "REVIEWERS": {
        const reviewers = facts?.reviewers ?? [];
        if (reviewers.length === 0) return null;
        const people = reviewers.map((r) => new PersonNode(this.ctx, r.person));
        return {
          __typename: "ProjectV2ItemFieldReviewerValue",
          field,
          reviewers: (a: PageArgs) => listConnection(people, a),
        };
      }
      default:
        break;
    }
    const v = this.item.values.find((x) => x.fieldId === f.fieldId);
    if (v === undefined) return null;
    switch (v.kind) {
      case "text":
        return {
          __typename: "ProjectV2ItemFieldTextValue",
          ...common,
          text: v.text,
        };
      case "number":
        return {
          __typename: "ProjectV2ItemFieldNumberValue",
          ...common,
          number: v.number,
        };
      case "date":
        return {
          __typename: "ProjectV2ItemFieldDateValue",
          ...common,
          date: v.date,
        };
      case "option": {
        const o = f.options.find((x) => x.id === v.optionId);
        if (o === undefined) return null;
        return {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          ...common,
          optionId: o.id,
          name: o.name,
          nameHTML: o.name,
          color: o.color,
          description: o.description,
          descriptionHTML: o.description,
        };
      }
      case "options": {
        const held = f.options.filter((o) => v.optionIds.includes(o.id));
        return held.length === 0
          ? null
          : {
              __typename: "ProjectV2ItemFieldMultiSelectValue",
              ...common,
              value: held.map((o) => o.name).join(", "),
              options: held.map(optionOf),
            };
      }
      case "iteration": {
        const it = f.iteration?.iterations.find((x) => x.id === v.iterationId);
        if (it === undefined) return null;
        return {
          __typename: "ProjectV2ItemFieldIterationValue",
          ...common,
          ...iterationOf(it),
          iterationId: it.id,
        };
      }
    }
  }
}

// ---- an issue's items: the Projects it's an item of ----

/**
 * An item as an issue's `projectItems` gives it: its id, its Project's directory row and its Status,
 * as the issue's Repo keeps them. Anything more is its Project's, which the plan refuses under a list
 * (graphql-sources.ts NEEDS "projectItem").
 */
class MemberItemNode {
  readonly __typename = "ProjectV2Item";
  private readonly ctx: ProjectsContext;
  private readonly listed: ProjectItemsClient.Listed;
  private readonly row: DirectoryProject;
  constructor(
    ctx: ProjectsContext,
    listed: ProjectItemsClient.Listed,
    row: DirectoryProject,
  ) {
    this.ctx = ctx;
    this.listed = listed;
    this.row = row;
  }
  id(): string {
    return projectNodeId(
      "ProjectV2Item",
      this.listed.projectId,
      this.listed.itemId,
    );
  }
  databaseId(): number {
    return this.listed.itemId;
  }
  fullDatabaseId(): string {
    return String(this.listed.itemId);
  }
  project(): ProjectNode {
    return new ProjectNode(this.ctx, { id: this.row.id, row: this.row });
  }
  /** Status alone, as the Repo keeps it (gh's `fieldValueByName(name: "Status")`). */
  fieldValueByName(a: { readonly name: string }): object | null {
    const s = this.listed.status;
    if (a.name.toLowerCase() !== "status" || s === null) return null;
    return {
      __typename: "ProjectV2ItemFieldSingleSelectValue",
      item: this,
      optionId: s.optionId,
      name: s.name,
      nameHTML: s.name,
    };
  }
}

/** Issue.projectItems / PullRequest.projectItems: a page by Project, forward (cursor "M<projectId>"). */
async function issueProjectItems(
  ctx: ProjectsContext,
  repo: { readonly id: number; readonly ownerId: number },
  number: number,
  a: PageArgs,
) {
  if (
    given(a.before) !== undefined ||
    (given(a.last) !== undefined && given(a.first) === undefined)
  )
    throw unprocessable(
      "projectItems pages forward here: use first and after.",
    );
  const raw = given(a.after);
  const after =
    raw === undefined
      ? 0
      : Number(/^M(\d{1,15})$/.exec(unb64u(raw) ?? "")?.[1]);
  if (!Number.isSafeInteger(after))
    throw unprocessable(
      "`" + String(raw) + "` does not appear to be a valid cursor.",
    );
  const first = Math.min(100, Math.max(1, given(a.first) ?? 100));
  const { page, shown } = await ctx.projects.issueItems(repo, number, {
    first,
    after,
  });
  const edges = shown.map((f) => ({
    node: new MemberItemNode(ctx, f.listed, f.row),
    cursor: b64u("M" + String(f.listed.projectId)),
  }));
  const hidden = page.rows.length - shown.length;
  return {
    nodes: edges.map((e) => e.node),
    edges,
    // What the caller can't see isn't counted: on a page that hides some, the page's own count.
    totalCount: hidden === 0 ? page.total : shown.length,
    pageInfo: {
      hasNextPage: page.after !== null,
      hasPreviousPage: after > 0,
      startCursor: edges[0]?.cursor ?? null,
      endCursor:
        page.after === null
          ? (edges.at(-1)?.cursor ?? null)
          : b64u("M" + String(page.after)),
    },
  };
}

// ---- owners: an account's Projects, one by number ----

/** The account a login names (user and organization), or null: one directory read. */
async function accountNamed(
  ctx: ProjectsContext,
  login: string,
  type: "User" | "Organization",
): Promise<DirectoryAccount> {
  const a = await ctx.projects.account(login);
  if (
    a === undefined ||
    (type === "Organization") !== (a.type === "Organization")
  )
    throw new GqlFail(
      "NOT_FOUND",
      (type === "User"
        ? "Could not resolve to a User with the login of '"
        : "Could not resolve to an Organization with the login of '") +
        login +
        "'.",
    );
  return a;
}

async function ownerProject(
  ctx: ProjectsContext,
  ownerLogin: string,
  number: number,
): Promise<ProjectNode> {
  const v = await ctx.projects.byNumber(ownerLogin, number);
  if (v === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to a ProjectV2 with the number " +
        String(number) +
        ".",
    );
  return ProjectNode.ofView(ctx, v);
}

/** GitHub's ProjectV2Order: by NUMBER, TITLE, CREATED_AT or UPDATED_AT, ASC or DESC. */
interface ProjectsOrder {
  readonly field: string;
  readonly direction: string;
}

interface ProjectsArgs extends PageArgs {
  readonly query: string | null | undefined;
  readonly orderBy?: ProjectsOrder | null | undefined;
}

/** A list's page as the directory reads it (listedProjects): `after` is the last row's id. */
interface ListArgs extends ListQuery {
  readonly sort: ListSort;
}

const ORDER_FIELDS: Readonly<Record<string, ListSort["by"]>> = {
  NUMBER: "number",
  TITLE: "title",
  CREATED_AT: "created",
  UPDATED_AT: "updated",
};

/** A page of Projects from the directory: those the caller may see, in `orderBy`'s order. */
function projectsConnection(
  ctx: ProjectsContext,
  page: ListPage,
  { closed }: ListArgs,
) {
  const edges = page.projects.map((p) => ({
    node: new ProjectNode(ctx, { id: p.id, row: p }),
    cursor: listCursor(p.id),
  }));
  return {
    nodes: edges.map((e) => e.node),
    edges,
    totalCount:
      (closed === true ? 0 : page.open) + (closed === false ? 0 : page.closed),
    pageInfo: {
      hasNextPage: page.next !== undefined,
      hasPreviousPage: false,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  };
}

function listQuery(a: ProjectsArgs): ListArgs {
  if (
    given(a.before) !== undefined ||
    (given(a.last) !== undefined && given(a.first) === undefined)
  )
    throw unprocessable("Projects page forward here: use first and after.");
  const raw = given(a.after);
  const after = raw === undefined || raw === "" ? undefined : listAfter(raw);
  if (after === "invalid")
    throw unprocessable(
      "`" + String(raw) + "` does not appear to be a valid cursor.",
    );
  const order = given(a.orderBy);
  const by = order === undefined ? undefined : ORDER_FIELDS[order.field];
  return {
    first: Math.max(0, Math.min(100, given(a.first) ?? 30)),
    after,
    // Open and closed together in one order, unless the query says which (gh's --project asks is:open).
    ...listSearchOf(given(a.query) ?? ""),
    // GitHub's default: NUMBER, DESC. The schema holds field and direction to its enums.
    sort:
      order === undefined || by === undefined
        ? NEWEST_NUMBER
        : { by, dir: order.direction === "ASC" ? "asc" : "desc" },
  };
}

async function ownerProjects(
  ctx: ProjectsContext,
  ownerId: number,
  a: ProjectsArgs,
) {
  const q = listQuery(a);
  return projectsConnection(
    ctx,
    await ctx.projects.list({ owner: ownerId }, ownerId, q),
    q,
  );
}

async function repoProjects(
  ctx: ProjectsContext,
  repo: { readonly id: number; readonly ownerId: number },
  a: ProjectsArgs,
) {
  const q = listQuery(a);
  return projectsConnection(
    ctx,
    await ctx.projects.list({ repo: repo.id }, repo.ownerId, q),
    q,
  );
}

// ---- ids ----

function idOf(
  id: string,
  types: readonly ProjectNodeType[],
): {
  readonly projectId: number;
  readonly key: number | undefined;
  readonly type: ProjectNodeType;
} {
  const n = parseProjectNodeId(id);
  if (n === undefined || !types.includes(n.type))
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to a node with the global id of '" + id + "'.",
    );
  return n;
}

const FIELD_TYPES: readonly ProjectNodeType[] = [
  "ProjectV2Field",
  "ProjectV2SingleSelectField",
  "ProjectV2MultiSelectField",
  "ProjectV2IterationField",
];

/** An item id (PVTI_) of `projectId`, as its item id there. */
function itemIdOf(projectId: number, id: string): number {
  const n = idOf(id, ["ProjectV2Item"]);
  if (n.projectId !== projectId || n.key === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "The item " + id + " isn't in this Project.",
    );
  return n.key;
}

function fieldIdOf(projectId: number, id: string): number {
  const n = idOf(id, FIELD_TYPES);
  if (n.projectId !== projectId || n.key === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "The field " + id + " isn't in this Project.",
    );
  return n.key;
}

/** The account an owner's node id (a User's or an Organization's) names: the directory (1). */
async function ownerOf(
  ctx: ProjectsContext,
  id: string,
): Promise<DirectoryAccount> {
  let decoded = "";
  try {
    decoded = atob(id);
  } catch {
    decoded = "";
  }
  const ownerId = Number(/^(?:U|O)_(\d{1,15})$/.exec(decoded)?.[1]);
  const owner = Number.isSafeInteger(ownerId)
    ? await ctx.projects.accountById(ownerId)
    : undefined;
  if (owner === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to an owner with the global id of '" + id + "'.",
    );
  return owner;
}

/** The repository a node id names, from the id alone. */
function repositoryOf(id: string): {
  readonly repoId: number;
  readonly owner: string;
  readonly name: string;
} {
  const r = parseNodeId(id);
  if (r === undefined || r.type !== "Repository")
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to a Repository with the global id of '" + id + "'.",
    );
  return r;
}

/** `node(id:)` for a Project's id or one of its parts': one read of it (the plan's projectNode). */
async function projectNode(
  ctx: ProjectsContext,
  id: string,
): Promise<
  | ProjectNode
  | ItemNode
  | DraftNode
  | FieldNode
  | ViewNode
  | WorkflowNode
  | StatusUpdateNode
> {
  const n = idOf(id, [
    "ProjectV2",
    "ProjectV2Item",
    "DraftIssue",
    "ProjectV2View",
    "ProjectV2Workflow",
    "ProjectV2StatusUpdate",
    ...FIELD_TYPES,
  ]);
  const access = ctx.projects.access;
  if (n.type === "ProjectV2")
    return ProjectNode.ofView(ctx, await ctx.projects.view(n.projectId));
  const key = n.key ?? 0;
  if (n.type === "ProjectV2View")
    return ViewNode.ofFramed(
      ctx,
      await failing(ProjectsClient.view(access, n.projectId, key)),
    );
  if (n.type === "ProjectV2Workflow") {
    const w = WorkflowNode.allOf(
      ctx,
      await ctx.projects.workflowList(n.projectId),
    ).find((x) => x.number() === key);
    if (w === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a node with the global id of '" + id + "'.",
      );
    return w;
  }
  if (n.type === "ProjectV2StatusUpdate") {
    // The newest of those before the next id: this one, unless it's gone.
    const { updates } = await ctx.projects.statusUpdates(n.projectId, {
      first: 1,
      after: String(key + 1),
    });
    const u = updates.find((x) => x.id === key);
    if (u === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a node with the global id of '" + id + "'.",
      );
    return new StatusUpdateNode(ctx, n.projectId, u);
  }
  if (n.type === "ProjectV2Item" || n.type === "DraftIssue") {
    const got = await failing(ProjectsClient.item(access, n.projectId, key));
    const item = ItemNode.ofFramed(ctx, got);
    if (n.type === "ProjectV2Item") return item;
    const c = got.item.content;
    if (c.type !== "DraftIssue")
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a DraftIssue with the global id of '" + id + "'.",
      );
    return new DraftNode(ctx, n.projectId, got.item, c.draft);
  }
  const got = await failing(ProjectsClient.field(access, n.projectId, key));
  return new FieldNode(ProjectNode.ofFramed(ctx, got), got.field);
}

/** Whether an id is a Project's or one of its parts' (graphql-resolvers.ts `node`). */
const isProjectId = (id: string): boolean =>
  parseProjectNodeId(id) !== undefined;

// ---- mutations: each one Project write (createProjectV2: the directory and the owner's Tenant) ----

const mutationId = (i: {
  readonly clientMutationId: string | null | undefined;
}) => i.clientMutationId ?? null;

/** What a status update says, as its mutations take it. */
interface StatusUpdateInput {
  readonly status: Projects.StatusUpdateStatus | null | undefined;
  readonly startDate: string | null | undefined;
  readonly targetDate: string | null | undefined;
  readonly body: string | null | undefined;
}

interface OptionInput {
  readonly name: string;
  readonly color: string;
  readonly description: string | null | undefined;
  readonly id: string | null | undefined;
}
interface IterationInput {
  readonly startDate: string;
  readonly duration: number;
  readonly iterations: readonly {
    readonly title: string;
    readonly startDate: string;
    readonly duration: number;
    readonly id: string | null | undefined;
  }[];
}

interface ViewConfigurationInput {
  readonly visibleFieldIds?: readonly string[] | null | undefined;
  readonly groupByFieldIds?: readonly string[] | null | undefined;
  readonly verticalGroupByFieldIds?: readonly string[] | null | undefined;
  readonly sortByFields?:
    | readonly { readonly fieldId: string; readonly direction: string }[]
    | null
    | undefined;
  readonly sliceByFieldId?: string | null | undefined;
  readonly fieldSums?:
    | { readonly fieldIds: readonly string[]; readonly count: boolean }
    | null
    | undefined;
  readonly roadmap?:
    | {
        readonly startFieldId?: string | null | undefined;
        readonly targetFieldId?: string | null | undefined;
        readonly zoom: string;
        readonly markers?:
          | readonly {
              readonly kind: string;
              readonly fieldId?: string | null | undefined;
            }[]
          | null
          | undefined;
      }
    | null
    | undefined;
  readonly columns?:
    | {
        readonly limits?:
          | readonly { readonly optionId: string; readonly limit: number }[]
          | null
          | undefined;
        readonly hidden?: readonly string[] | null | undefined;
      }
    | null
    | undefined;
}

/** A configuration's settings beside its visible fields, as a ViewPatch's: null leaves each. */
type ViewSettings = Pick<
  Projects.ViewPatch,
  | "groupBy"
  | "verticalGroupBy"
  | "sortBy"
  | "sliceBy"
  | "fieldSums"
  | "roadmap"
  | "columns"
>;

/** The rest of a configuration, field ids made `projectId`'s; each omitted (or null) leaves it. */
function settingsOf(
  projectId: number,
  c: ViewConfigurationInput | undefined,
): ViewSettings {
  const fid = (id: string) => fieldIdOf(projectId, id);
  const list = (ids: readonly string[] | null | undefined) => {
    const got = given(ids);
    return got === undefined ? null : got.map(fid);
  };
  const sorts = given(c?.sortByFields);
  const sums = given(c?.fieldSums);
  const r = given(c?.roadmap);
  const cols = given(c?.columns);
  const fieldOrNull = (id: string | null | undefined) => {
    const got = given(id);
    return got === undefined ? null : fid(got);
  };
  return {
    groupBy: list(c?.groupByFieldIds),
    verticalGroupBy: list(c?.verticalGroupByFieldIds),
    sortBy:
      sorts === undefined
        ? null
        : sorts.map((x) => ({
            fieldId: fid(x.fieldId),
            direction: x.direction === "DESC" ? "desc" : "asc",
          })),
    // Present and null clears the slice; omitted leaves it.
    sliceBy:
      c === undefined || !Object.hasOwn(c, "sliceByFieldId")
        ? null
        : { field: fieldOrNull(c.sliceByFieldId) },
    fieldSums:
      sums === undefined
        ? null
        : { fields: sums.fieldIds.map(fid), count: sums.count },
    roadmap:
      r === undefined
        ? null
        : {
            startField: fieldOrNull(r.startFieldId),
            targetField: fieldOrNull(r.targetFieldId),
            zoom: ZOOM_OF[r.zoom] ?? "month",
            markers: (given(r.markers) ?? []).map(
              (m): Projects.RoadmapMarker => {
                if (m.kind === "MILESTONE") return { kind: "milestone" };
                const id = given(m.fieldId);
                if (id === undefined)
                  throw unprocessable(
                    "An ITERATION or DATE marker names its fieldId.",
                  );
                return {
                  kind: m.kind === "DATE" ? "date" : "iteration",
                  fieldId: fid(id),
                };
              },
            ),
          },
    columns:
      cols === undefined
        ? null
        : {
            limits: Object.fromEntries(
              (given(cols.limits) ?? []).map((l) => [l.optionId, l.limit]),
            ),
            hidden: given(cols.hidden) ?? [],
          },
  };
}

const ZOOM_OF: Readonly<Record<string, Projects.RoadmapZoom>> = {
  MONTH: "month",
  QUARTER: "quarter",
  YEAR: "year",
};

const layoutInvalid = (): never => {
  throw unprocessable(
    "layout is one of TABLE_LAYOUT, BOARD_LAYOUT, ROADMAP_LAYOUT.",
  );
};

/** A configuration's visible fields, as field ids of `projectId`; null leaves them (or the default). */
function visibleOf(
  projectId: number,
  c: ViewConfigurationInput | undefined,
): number[] | null {
  const ids = given(c?.visibleFieldIds);
  return ids === undefined ? null : ids.map((id) => fieldIdOf(projectId, id));
}

const COLORS: ReadonlySet<string> = new Set(Projects.COLORS);

function optionsOf(os: readonly OptionInput[]): Projects.OptionSave[] {
  return os.map((o) => {
    const color = Projects.COLORS.find((c) => c === o.color);
    if (color === undefined || !COLORS.has(o.color))
      throw unprocessable(
        "An option's color is one of " + Projects.COLORS.join(", ") + ".",
      );
    return {
      id: given(o.id) ?? null,
      name: o.name,
      color,
      description: given(o.description) ?? "",
    };
  });
}

function iterationSaveOf(c: IterationInput): Projects.IterationSave {
  return {
    startDate: c.startDate,
    duration: c.duration,
    iterations: c.iterations.map((it) => ({
      id: given(it.id) ?? null,
      title: it.title,
      startDate: it.startDate,
      duration: it.duration,
    })),
  };
}

const CUSTOM: ReadonlySet<string> = new Set(Projects.CUSTOM_TYPES);

const NO_PATCH: Projects.ItemPatch = {
  values: [],
  named: [],
  archived: null,
  draft: null,
  position: null,
  expect: null,
};

/** A User's (or an agent's, answering as one) account id, from its global id; NOT_FOUND for any other. */
function accountOfNode(userId: string): number {
  let decoded = "";
  try {
    decoded = atob(userId);
  } catch {
    decoded = "";
  }
  const n = /^(?:U|BOT)_(\d{1,15})$/.exec(decoded)?.[1];
  if (n === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to a User with the global id of '" + userId + "'.",
    );
  return Number(n);
}

/**
 * People and agents by their global ids, as a Project names them (a draft's assignees): one batch of
 * the directory (1). A retired agent, an organization or an id that's no one is NOT_FOUND.
 */
async function peopleOf(
  ctx: ProjectsContext,
  userIds: readonly string[],
): Promise<Projects.ProjectPerson[]> {
  const asked = userIds.map((u) => ({ userId: u, id: accountOfNode(u) }));
  const named = await failing(
    namedByIds(
      ctx.projects.deps.directory,
      asked.map((a) => a.id),
    ),
  );
  return asked.map((a) => {
    const agent = named.agents.get(a.id);
    const account = named.accounts.get(a.id);
    const person: Projects.ProjectPerson | undefined =
      agent !== undefined && agent.retiredAt === undefined
        ? { id: agent.id, login: agent.login, type: "Bot" }
        : account !== undefined && account.type === "User" && a.id > 0
          ? { id: account.id, login: account.login, type: "User" }
          : undefined;
    if (person === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a User with the global id of '" + a.userId + "'.",
      );
    return person;
  });
}

async function patchItem(
  ctx: ProjectsContext,
  projectId: number,
  itemId: number,
  p: Partial<Projects.ItemPatch>,
): Promise<ItemNode> {
  const w = await failing(
    ProjectsClient.patchItem(ctx.projects.access, projectId, itemId, {
      ...NO_PATCH,
      ...p,
    }),
  );
  const changed = ProjectsClient.changed(w);
  ctx.projects.autoClosed = changed.autoClose ?? ctx.projects.autoClosed;
  return ItemNode.ofFramed(ctx, changed);
}

/** markProjectV2AsTemplate and its undoing: an organization's Project, by one of its admins. */
async function markTemplate(
  ctx: ProjectsContext,
  i: {
    readonly projectId: string;
    readonly clientMutationId: string | null | undefined;
  },
  template: boolean,
) {
  const { projectId } = idOf(i.projectId, ["ProjectV2"]);
  const made = await failing(
    ProjectsClient.patch(ctx.projects.access, projectId, {
      title: null,
      shortDescription: null,
      readme: null,
      public: null,
      closed: null,
      readmeWas: null,
      template,
    }),
  );
  return {
    clientMutationId: mutationId(i),
    projectV2: new ProjectNode(ctx, { id: projectId, val: made }),
  };
}

const projectMutations = {
  async createProjectV2(
    {
      input: i,
    }: Mutation<{
      readonly ownerId: string;
      readonly title: string;
      readonly repositoryId: string | null | undefined;
      readonly teamId: string | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    if (given(i.teamId) !== undefined)
      throw unprocessable(
        "Teams aren't served here: create the Project, then share it.",
      );
    const owner = await ownerOf(ctx, i.ownerId);
    const made = await failing(
      TenantClient.createProject(
        ctx.projects.deps.tenant,
        { tenantId: owner.id },
        { title: i.title, ownerLogin: owner.login },
      ),
    );
    const repositoryId = given(i.repositoryId);
    if (repositoryId !== undefined) {
      const r = repositoryOf(repositoryId);
      try {
        await failing(
          ProjectsClient.linkRepo(ctx.projects.access, made.id, r.repoId, true),
        );
      } catch (error) {
        // The Project is there: told only that this failed, the caller would make a second one.
        const why = error instanceof GqlFail ? error : undefined;
        console.error(
          failureLine("createProjectV2: made, but not linked", error),
        );
        throw new GqlFail(
          why?.type ?? "INTERNAL",
          `Made Project #${String(made.number)}, but it isn't linked to the repository` +
            (why === undefined ? "." : `: ${why.message}`) +
            " Link it with linkProjectV2ToRepository; creating it again makes a second one.",
        );
      }
    }
    return {
      clientMutationId: mutationId(i),
      projectV2: new ProjectNode(ctx, {
        id: made.id,
        val: made,
        // A new Project: no items, GitHub's built-in fields.
        counts: { items: 0, fields: 11 },
      }),
    };
  },

  async updateProjectV2(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly title: string | null | undefined;
      readonly shortDescription: string | null | undefined;
      readonly readme: string | null | undefined;
      readonly public: boolean | null | undefined;
      readonly closed: boolean | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const made = await failing(
      ProjectsClient.patch(ctx.projects.access, projectId, {
        title: given(i.title) ?? null,
        shortDescription: given(i.shortDescription) ?? null,
        readme: given(i.readme) ?? null,
        readmeWas: null,
        public: given(i.public) ?? null,
        closed: given(i.closed) ?? null,
        template: null,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2: new ProjectNode(ctx, { id: projectId, val: made }),
    };
  },

  /** The copy is made by its owner's Tenant, as the caller: what it takes is Projects.ProjectTemplate. */
  async copyProjectV2(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly ownerId: string;
      readonly title: string;
      readonly includeDraftIssues: boolean | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const owner = await ownerOf(ctx, i.ownerId);
    const made = await failing(
      ProjectsClient.copy(ctx.projects.access, projectId, {
        ownerId: owner.id,
        ownerLogin: owner.login,
        title: i.title,
        includeDrafts: given(i.includeDraftIssues) ?? false,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2: new ProjectNode(ctx, { id: made.id, val: made }),
    };
  },

  markProjectV2AsTemplate(
    { input: i }: Mutation<{ readonly projectId: string }>,
    ctx: ProjectsContext,
  ) {
    return markTemplate(ctx, i, true);
  },

  unmarkProjectV2AsTemplate(
    { input: i }: Mutation<{ readonly projectId: string }>,
    ctx: ProjectsContext,
  ) {
    return markTemplate(ctx, i, false);
  },

  /** The draft opens an issue there as the caller; its item keeps its id, place and values. */
  async convertProjectV2DraftIssueItemToIssue(
    {
      input: i,
    }: Mutation<{ readonly itemId: string; readonly repositoryId: string }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.itemId, ["ProjectV2Item"]);
    const r = repositoryOf(i.repositoryId);
    const got = await failing(
      ProjectsClient.convertDraft(
        ctx.projects.access,
        n.projectId,
        n.key ?? 0,
        { repoId: r.repoId, owner: r.owner, repo: r.name },
      ),
    );
    return {
      clientMutationId: mutationId(i),
      item: ItemNode.ofFramed(ctx, got),
    };
  },

  async deleteProjectV2(
    { input: i }: Mutation<{ readonly projectId: string }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const gone = await failing(
      ProjectsClient.remove(ctx.projects.access, projectId),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2: ProjectNode.ofView(ctx, gone),
    };
  },

  async createProjectV2Field(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly name: string;
      readonly dataType: string;
      readonly singleSelectOptions: readonly OptionInput[] | null | undefined;
      readonly multiSelectOptions: readonly OptionInput[] | null | undefined;
      readonly iterationConfiguration: IterationInput | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const dataType = Projects.CUSTOM_TYPES.find((t) => t === i.dataType);
    if (dataType === undefined || !CUSTOM.has(i.dataType))
      throw unprocessable(
        "dataType is one of " + Projects.CUSTOM_TYPES.join(", ") + ".",
      );
    const c = given(i.iterationConfiguration);
    const got = await failing(
      ProjectsClient.createField(ctx.projects.access, projectId, {
        name: i.name,
        dataType,
        options: optionsOf(
          given(
            dataType === "MULTI_SELECT"
              ? i.multiSelectOptions
              : i.singleSelectOptions,
          ) ?? [],
        ),
        iteration: c === undefined ? null : iterationSaveOf(c),
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2Field: new FieldNode(ProjectNode.ofFramed(ctx, got), got.field),
    };
  },

  async updateProjectV2Field(
    {
      input: i,
    }: Mutation<{
      readonly fieldId: string;
      readonly name: string | null | undefined;
      readonly singleSelectOptions: readonly OptionInput[] | null | undefined;
      readonly multiSelectOptions: readonly OptionInput[] | null | undefined;
      readonly iterationConfiguration: IterationInput | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.fieldId, FIELD_TYPES);
    const os =
      n.type === "ProjectV2MultiSelectField"
        ? given(i.multiSelectOptions)
        : given(i.singleSelectOptions);
    const c = given(i.iterationConfiguration);
    const got = await failing(
      ProjectsClient.patchField(ctx.projects.access, n.projectId, n.key ?? 0, {
        name: given(i.name) ?? null,
        options: os === undefined ? null : optionsOf(os),
        iteration: c === undefined ? null : iterationSaveOf(c),
        expectUpdatedAt: null,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2Field: new FieldNode(ProjectNode.ofFramed(ctx, got), got.field),
    };
  },

  async deleteProjectV2Field(
    { input: i }: Mutation<{ readonly fieldId: string }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.fieldId, FIELD_TYPES);
    const got = await failing(
      ProjectsClient.deleteField(ctx.projects.access, n.projectId, n.key ?? 0),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2Field: new FieldNode(ProjectNode.ofFramed(ctx, got), got.field),
    };
  },

  async createProjectV2View(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly name: string;
      readonly layout: string;
      readonly configuration: ViewConfigurationInput | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const layout = layoutOfEnum(i.layout) ?? layoutInvalid();
    const c = given(i.configuration);
    const set = settingsOf(projectId, c);
    const got = await failing(
      ProjectsClient.createView(ctx.projects.access, projectId, {
        name: i.name,
        layout,
        filter: null,
        visibleFields: visibleOf(projectId, c),
        sortBy: set.sortBy ?? [],
        groupBy: set.groupBy ?? [],
        verticalGroupBy: set.verticalGroupBy ?? [],
        sliceBy: set.sliceBy?.field ?? null,
        fieldSums: set.fieldSums,
        roadmap: set.roadmap,
        columns: set.columns,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2View: ViewNode.ofFramed(ctx, got),
    };
  },

  async updateProjectV2View(
    {
      input: i,
    }: Mutation<{
      readonly viewId: string;
      readonly name: string | null | undefined;
      readonly layout: string | null | undefined;
      readonly filter: string | null | undefined;
      readonly configuration: ViewConfigurationInput | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.viewId, ["ProjectV2View"]);
    const raw = given(i.layout);
    const got = await failing(
      ProjectsClient.patchView(ctx.projects.access, n.projectId, n.key ?? 0, {
        name: given(i.name) ?? null,
        layout:
          raw === undefined ? null : (layoutOfEnum(raw) ?? layoutInvalid()),
        filter: given(i.filter) ?? null,
        visibleFields: visibleOf(n.projectId, given(i.configuration)),
        ...settingsOf(n.projectId, given(i.configuration)),
        after: null,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2View: ViewNode.ofFramed(ctx, got),
    };
  },

  async updateProjectV2ViewPosition(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly viewId: string;
      readonly afterId: string | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const viewNumber = (id: string): number => {
      const n = idOf(id, ["ProjectV2View"]);
      if (n.projectId !== projectId || n.key === undefined)
        throw new GqlFail(
          "NOT_FOUND",
          "The view " + id + " isn't in this Project.",
        );
      return n.key;
    };
    const afterId = given(i.afterId);
    const got = await failing(
      ProjectsClient.patchView(
        ctx.projects.access,
        projectId,
        viewNumber(i.viewId),
        {
          name: null,
          layout: null,
          filter: null,
          visibleFields: null,
          sortBy: null,
          groupBy: null,
          verticalGroupBy: null,
          sliceBy: null,
          fieldSums: null,
          roadmap: null,
          columns: null,
          after: {
            viewNumber: afterId === undefined ? null : viewNumber(afterId),
          },
        },
      ),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2View: ViewNode.ofFramed(ctx, got),
    };
  },

  async deleteProjectV2View(
    { input: i }: Mutation<{ readonly viewId: string }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.viewId, ["ProjectV2View"]);
    const got = await failing(
      ProjectsClient.deleteView(ctx.projects.access, n.projectId, n.key ?? 0),
    );
    return {
      clientMutationId: mutationId(i),
      projectV2View: ViewNode.ofFramed(ctx, got),
    };
  },

  async createProjectV2StatusUpdate(
    { input: i }: Mutation<{ readonly projectId: string } & StatusUpdateInput>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const made = await failing(
      ProjectsClient.createStatusUpdate(ctx.projects.access, projectId, {
        status: given(i.status) ?? null,
        startDate: given(i.startDate) ?? null,
        targetDate: given(i.targetDate) ?? null,
        body: given(i.body) ?? "",
      }),
    );
    return {
      clientMutationId: mutationId(i),
      statusUpdate: new StatusUpdateNode(ctx, projectId, made),
    };
  },

  /** What's left out stays; null clears it. */
  async updateProjectV2StatusUpdate(
    {
      input: i,
    }: Mutation<{ readonly statusUpdateId: string } & StatusUpdateInput>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.statusUpdateId, ["ProjectV2StatusUpdate"]);
    const saved = await failing(
      ProjectsClient.patchStatusUpdate(
        ctx.projects.access,
        n.projectId,
        n.key ?? 0,
        {
          ...(i.status === undefined ? {} : { status: i.status }),
          ...(i.startDate === undefined ? {} : { startDate: i.startDate }),
          ...(i.targetDate === undefined ? {} : { targetDate: i.targetDate }),
          ...(i.body === undefined ? {} : { body: i.body ?? "" }),
        },
      ),
    );
    return {
      clientMutationId: mutationId(i),
      statusUpdate: new StatusUpdateNode(ctx, n.projectId, saved),
    };
  },

  async deleteProjectV2StatusUpdate(
    { input: i }: Mutation<{ readonly statusUpdateId: string }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.statusUpdateId, ["ProjectV2StatusUpdate"]);
    await failing(
      ProjectsClient.deleteStatusUpdate(
        ctx.projects.access,
        n.projectId,
        n.key ?? 0,
      ),
    );
    return {
      clientMutationId: mutationId(i),
      deletedStatusUpdateId: i.statusUpdateId,
      projectV2: async () =>
        ProjectNode.ofView(ctx, await ctx.projects.view(n.projectId)),
    };
  },

  /**
   * GitHub's collaborators: each person or agent by node id (`U_` or `BOT_`), looked up together in
   * the directory (1), then the Project's one write (1), an admin's. A team isn't one here yet.
   */
  async updateProjectV2Collaborators(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly collaborators: readonly {
        readonly userId: string | null | undefined;
        readonly teamId: string | null | undefined;
        readonly role: "ADMIN" | "NONE" | "READER" | "WRITER";
      }[];
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const asked = i.collaborators.map((c) => {
      if (given(c.teamId) !== undefined)
        throw unprocessable(
          "Teams aren't a Project's collaborators here yet: name each person or agent.",
        );
      const userId = given(c.userId);
      if (userId === undefined)
        throw unprocessable("A collaborator names a userId.");
      return { userId, role: c.role };
    });
    // People and owned agents together: one batch (1).
    const people = await peopleOf(
      ctx,
      asked.map((a) => a.userId),
    );
    const sets = asked.map((a, k): Projects.CollaboratorSet => {
      const person = people[k];
      if (person === undefined) throw new Error("a collaborator wasn't named");
      return {
        person,
        role:
          a.role === "ADMIN"
            ? "admin"
            : a.role === "WRITER"
              ? "write"
              : a.role === "READER"
                ? "read"
                : "none",
      };
    });
    const got = await failing(
      ProjectsClient.updateCollaborators(ctx.projects.access, projectId, sets),
    );
    // GitHub's ProjectV2Actor is User | Team: an agent answers as a User (githost/githost#535).
    const nodes = got.collaborators.map(
      (c) => new PersonNode(ctx, c.person, "User"),
    );
    const cursor = (n: number) => btoa("cursor:" + String(n));
    return {
      clientMutationId: mutationId(i),
      collaborators: {
        nodes,
        edges: nodes.map((node, n) => ({ cursor: cursor(n + 1), node })),
        totalCount: nodes.length,
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: nodes.length === 0 ? null : cursor(1),
          endCursor: nodes.length === 0 ? null : cursor(nodes.length),
        },
      },
    };
  },

  /** An issue or pull request by its node id; the Project reads it from its Repo on the caller's seal. */
  async addProjectV2ItemById(
    {
      input: i,
    }: Mutation<{ readonly projectId: string; readonly contentId: string }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const c = parseNodeId(i.contentId);
    if (c === undefined || (c.type !== "Issue" && c.type !== "PullRequest"))
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to an Issue or PullRequest with the global id of '" +
          i.contentId +
          "'.",
      );
    const number = Number(c.key);
    if (!Number.isSafeInteger(number) || number < 1)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a node with the global id of '" +
          i.contentId +
          "'.",
      );
    const got = await failing(
      ProjectsClient.addItem(ctx.projects.access, projectId, {
        repoId: c.repoId,
        owner: c.owner,
        repo: c.name,
        number,
      }),
    );
    return {
      clientMutationId: mutationId(i),
      item: ItemNode.ofFramed(ctx, got),
    };
  },

  async addProjectV2DraftIssue(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly title: string;
      readonly body: string | null | undefined;
      readonly assigneeIds: readonly string[] | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const asked = given(i.assigneeIds) ?? [];
    const got = await failing(
      ProjectsClient.addDraft(ctx.projects.access, projectId, {
        title: i.title,
        body: given(i.body) ?? "",
        assignees: asked.length === 0 ? [] : await peopleOf(ctx, asked),
      }),
    );
    return {
      clientMutationId: mutationId(i),
      projectItem: ItemNode.ofFramed(ctx, got),
    };
  },

  async updateProjectV2DraftIssue(
    {
      input: i,
    }: Mutation<{
      readonly draftIssueId: string;
      readonly title: string | null | undefined;
      readonly body: string | null | undefined;
      readonly assigneeIds: readonly string[] | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const n = idOf(i.draftIssueId, ["DraftIssue"]);
    const asked = given(i.assigneeIds);
    const item = await patchItem(ctx, n.projectId, n.key ?? 0, {
      draft: {
        title: given(i.title) ?? null,
        body: given(i.body) ?? null,
        // GitHub's assigneeIds are the whole set: [] takes everyone off.
        assignees:
          asked === undefined
            ? null
            : asked.length === 0
              ? []
              : await peopleOf(ctx, asked),
      },
    });
    const c = item.item.content;
    if (c.type !== "DraftIssue")
      throw unprocessable("That item isn't a draft.");
    return {
      clientMutationId: mutationId(i),
      draftIssue: new DraftNode(ctx, n.projectId, item.item, c.draft),
    };
  },

  /** GitHub's: one value at a time, for a text, number, date, single select or iteration field. */
  async updateProjectV2ItemFieldValue(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly itemId: string;
      readonly fieldId: string;
      readonly value: {
        readonly text: string | null | undefined;
        readonly number: number | null | undefined;
        readonly date: string | null | undefined;
        readonly singleSelectOptionId: string | null | undefined;
        readonly multiSelectOptionIds: readonly string[] | null | undefined;
        readonly iterationId: string | null | undefined;
      };
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const v = i.value;
    const text = given(v.text);
    const number = given(v.number);
    const date = given(v.date);
    const optionId = given(v.singleSelectOptionId);
    const optionIds = given(v.multiSelectOptionIds);
    const iterationId = given(v.iterationId);
    const set: Projects.ValueSet["value"][] = [
      ...(text === undefined ? [] : [{ text }]),
      ...(number === undefined ? [] : [{ number }]),
      ...(date === undefined ? [] : [{ date }]),
      ...(optionId === undefined ? [] : [{ optionId }]),
      ...(optionIds === undefined ? [] : [{ optionIds }]),
      ...(iterationId === undefined ? [] : [{ iterationId }]),
    ];
    const [value] = set;
    if (set.length !== 1 || value === undefined)
      throw unprocessable("Only 1 value can be updated at a time.");
    const item = await patchItem(
      ctx,
      projectId,
      itemIdOf(projectId, i.itemId),
      {
        values: [{ fieldId: fieldIdOf(projectId, i.fieldId), value }],
      },
    );
    return { clientMutationId: mutationId(i), projectV2Item: item };
  },

  async clearProjectV2ItemFieldValue(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly itemId: string;
      readonly fieldId: string;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const item = await patchItem(
      ctx,
      projectId,
      itemIdOf(projectId, i.itemId),
      {
        values: [{ fieldId: fieldIdOf(projectId, i.fieldId), value: null }],
      },
    );
    return { clientMutationId: mutationId(i), projectV2Item: item };
  },

  async updateProjectV2ItemPosition(
    {
      input: i,
    }: Mutation<{
      readonly projectId: string;
      readonly itemId: string;
      readonly afterId: string | null | undefined;
    }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const afterId = given(i.afterId);
    await failing(
      ProjectsClient.moveItem(
        ctx.projects.access,
        projectId,
        itemIdOf(projectId, i.itemId),
        {
          after: afterId === undefined ? null : itemIdOf(projectId, afterId),
          expect: null,
        },
      ),
    );
    const project = new ProjectNode(ctx, { id: projectId });
    return {
      clientMutationId: mutationId(i),
      items: (a: PageArgs) =>
        project.items({ ...a, archivedStates: null, query: null }),
    };
  },

  async deleteProjectV2Item(
    {
      input: i,
    }: Mutation<{ readonly projectId: string; readonly itemId: string }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    await failing(
      ProjectsClient.deleteItem(
        ctx.projects.access,
        projectId,
        itemIdOf(projectId, i.itemId),
      ),
    );
    return { clientMutationId: mutationId(i), deletedItemId: i.itemId };
  },

  async archiveProjectV2Item(
    {
      input: i,
    }: Mutation<{ readonly projectId: string; readonly itemId: string }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const item = await patchItem(
      ctx,
      projectId,
      itemIdOf(projectId, i.itemId),
      {
        archived: true,
      },
    );
    return { clientMutationId: mutationId(i), item };
  },

  async unarchiveProjectV2Item(
    {
      input: i,
    }: Mutation<{ readonly projectId: string; readonly itemId: string }>,
    ctx: ProjectsContext,
  ) {
    const { projectId } = idOf(i.projectId, ["ProjectV2"]);
    const item = await patchItem(
      ctx,
      projectId,
      itemIdOf(projectId, i.itemId),
      {
        archived: false,
      },
    );
    return { clientMutationId: mutationId(i), item };
  },
};

/** link/unlink: the repository is opened by the plan (its node id), so its node is the resolvers'. */
async function linkRepository(
  ctx: ProjectsContext,
  projectId: string,
  repoId: number,
  linked: boolean,
): Promise<void> {
  const { projectId: id } = idOf(projectId, ["ProjectV2"]);
  await failing(
    ProjectsClient.linkRepo(ctx.projects.access, id, repoId, linked),
  );
}

export type { ProjectsArgs, ProjectsContext };
export {
  FieldNode,
  ItemNode,
  ProjectData,
  ProjectNode,
  accountNamed,
  isProjectId,
  issueProjectItems,
  linkRepository,
  ownerProject,
  ownerProjects,
  projectMutations,
  projectNode,
  repoProjects,
};
