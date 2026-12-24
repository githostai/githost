// The cost of a GraphQL request, computed from the parsed and validated query and its variables
// before anything runs:
// - every connection needs `first` or `last`, 0..100 (GitHub's MISSING_PAGINATION_BOUNDARIES,
//   EXCESSIVE_PAGINATION);
// - nodes, as GitHub counts them: each connection's `first`/`last` times its parents' (summed),
//   at most MAX_NODES; depth at most MAX_DEPTH (introspection exempt);
// - the repositories it touches: `repository(owner, name)` arguments, our node ids anywhere in the
//   arguments (by the repository id they carry), `repo:` in a search query. At most MAX_REPOS;
//   nothing else can reach one;
// - the subrequests it can make: the caller's (CALLER_CALLS), opening its repositories (one
//   directory batch and each one's Repo GET /), and each field that needs data its object doesn't
//   carry names a source (graphql-sources.ts). A source under a list is refused, being one call per
//   object, but for those that read a whole page at once (PAGE_CALLS), charged once for the page.
//   The sum must be at most MAX_PLAN.
// Over-budget queries are answered with GitHub's error shape and no call at all.
import {
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLSchema,
  getNamedType,
  isAbstractType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  Kind,
  type GraphQLOutputType,
  type OperationDefinitionNode,
  type SelectionSetNode,
  valueFromASTUntyped,
} from "graphql";
import { parseNodeId, parseProjectNodeId } from "@githost/github-shapes/ids";
import { MAX_REACTED, MAX_REACTORS } from "@githost/repo/issues";
import { MAX_STATUS } from "@githost/repo/pulls";
import { loginsIn, reposNamed } from "@githost/rest/search";
import { linksNamed } from "@githost/rest/search-linked";
import { accountLogin, issueQuery, leftOut } from "@githost/rest/search-query";
import { CALLER_CALLS, GRAPHQL_SUBREQUESTS } from "../routes.ts";
import {
  searchKey,
  type GraphqlRepoAsk,
  type GraphqlSearchAsk,
} from "./graphql-data.ts";
import { fromIdsAlone, resourceOf, statesAsked } from "./graphql-resolvers.ts";
import {
  CALLS,
  CALLS_AFTER,
  COMMIT_INFO,
  CALLS_LAST,
  FREE_WITH,
  ITEM_REPO_FIELDS,
  FOUND_FIELDS,
  ITEM_REPO_PARENTS,
  LEVEL_IMPLIES,
  LEVEL_WITHIN,
  LINK_FIELDS,
  NEEDED_UNLESS,
  NEEDS,
  PAGE_CALLS,
  PROVIDES,
  STATUS_FIELDS,
  STICKY,
  ZERO_FREE,
  levelSource,
  sourceOf,
  type GraphqlSource,
} from "./graphql-sources.ts";

/**
 * GitHub's own limit (docs.github.com/graphql/overview/rate-limits-and-node-limits). What's built is
 * bounded by the data, not this count: `gh project field-list` (410,200 nodes as counted) at a
 * Project's most, 100 items × 50 fields with 1,024-character values and 10 labels and assignees each,
 * builds a 5.9 MB answer in about 0.3 s locally (test/projects-size.test.ts), far inside a Worker's
 * 128 MB.
 */
const MAX_NODES = 500_000;
/** `gh pr view <branch>` is 13 deep: its checks, under a list of pulls. */
const MAX_DEPTH = 14;
const MAX_PAGE = 100;
/** The most subrequests a request may plan: main's ceiling for a GraphQL request. */
const MAX_PLAN = GRAPHQL_SUBREQUESTS;
/** Repositories one request may touch (each one opened: a Repo call). */
const MAX_REPOS = 3;

/** A request's cost, from the query alone. */
interface GraphqlPlan {
  readonly nodes: number;
  readonly depth: number;
  /** The repositories to open, each once: names distinct without regard to case, ids distinct. */
  readonly repos: readonly GraphqlRepoAsk[];
  /** Worst-case subrequests: the caller's, opening the repositories, and every planned source's. */
  readonly subrequests: number;
  /**
   * The rate-limit cost in points, GitHub's way: the requests each connection needs (one per
   * parent object, at its parents' first/last), summed, divided by 100 and rounded, at least 1.
   */
  readonly cost: number;
  /** Each planned source, by name, as often as it was charged. */
  readonly sources: readonly string[];
  /**
   * The cursor a StatusCheckRollup's `contexts(after:)` asks from: the call that loads the rollup
   * (the pull request's view, or the commit's rollup) reads its page there, at no extra cost. One
   * per request, as `gh pr checks` pages: null for `contexts` without one.
   */
  readonly contextsAfter: string | null;
  /** Every `search`, run together: one read each, then their results' pulls, issues and names once. */
  readonly searches: readonly GraphqlSearchAsk[];
  /** The logins those and issue lists' filters name, resolved in the batch that opens the repositories. */
  readonly logins: readonly string[];
  /** A listed pull is asked a STATUS_FIELDS field: the lists' reads answer each pull's `status`. */
  readonly pullStatus: boolean;
  /**
   * A list of pulls by `headRefName` is asked what only a pull's own reads answer (gh pr view and
   * gh pr merge with a branch): it answers the one pull gh takes, open first and then the newest.
   */
  readonly headOne: boolean;
  readonly errors: readonly GraphQLError[];
}

/** The logins an issue list's `filterBy` names: `*` and `none` are anyone and no one. */
const filterLoginsOf = (filter: unknown): readonly string[] => {
  if (typeof filter !== "object" || filter === null) return [];
  const f: Readonly<Record<string, unknown>> = { ...filter };
  return [f["assignee"], f["createdBy"], f["mentioned"]].flatMap((l) =>
    typeof l === "string" && l !== "" && l !== "*" && l !== "none"
      ? [accountLogin(l)]
      : [],
  );
};

/** Whether a search names no repository, so it's across all the caller reads (addSearch refuses a malformed one). */
const acrossRepos = (text: unknown): boolean =>
  typeof text === "string" &&
  issueQuery(text, { filter: "all", kind: null, state: "all" }).repo === null;

/** Opening `n` repositories: one directory batch for them all, and each one's Repo GET /. */
const openCost = (n: number): number => (n === 0 ? 0 : 1 + n);

/** A plan's subrequests before its sources: the caller's, then opening its repositories. */
const baseCost = (repos: number): number => CALLER_CALLS + openCost(repos);

/** The source that reads what `node(id:)` names; undefined for what its fields read. */
function nodeSource(id: string): string | undefined {
  if (parseProjectNodeId(id) !== undefined) return "projectNode";
  const type = parseNodeId(id)?.type;
  if (type === "PullRequestReviewThread") return "reviewThread";
  if (type === "PullRequestReview") return "review";
  return type === "PullRequestReviewComment" ? "reviewComment" : undefined;
}

/** A JSON object's own field, or undefined. */
function fieldOf(v: unknown, key: string): unknown {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  return Object.entries(v).find(([k]) => k === key)?.[1];
}

/**
 * createPullRequest's input names another repository's branch (a fork's): by headRepositoryId,
 * or by an "owner:branch" headRefName (planned as a fork whatever the owner: the dearer path).
 */
function isForkPull(input: unknown): boolean {
  const head = fieldOf(input, "headRepositoryId");
  const ref = fieldOf(input, "headRefName");
  return (
    (head !== undefined &&
      head !== null &&
      head !== fieldOf(input, "repositoryId")) ||
    (typeof ref === "string" && ref.includes(":"))
  );
}

function err(
  type: string,
  message: string,
  node: FieldNode,
  path: readonly (string | number)[],
): GraphQLError {
  return new GraphQLError(message, {
    nodes: [node],
    path: path.length > 0 ? path : undefined,
    extensions: { type },
  });
}

/** A repository name `owner/name` as GitHub's names go; undefined for anything else. */
function repoName(
  owner: string,
  name: string,
): { readonly owner: string; readonly name: string } | undefined {
  const part = /^[A-Za-z0-9._-]+$/;
  const agentOwner = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/;
  return agentOwner.test(owner) && part.test(name)
    ? { owner, name }
    : undefined;
}

/** Whether a field's type is a list (not a connection): its objects are many. */
function isList(t: GraphQLOutputType): boolean {
  const inner = isNonNullType(t) ? t.ofType : t;
  return isListType(inner);
}

/** The field `name` on `type` (or on the member of an abstract type that has it). */
function fieldDef(
  schema: GraphQLSchema,
  type: GraphQLNamedType,
  name: string,
):
  | {
      readonly owner: string;
      readonly def: GraphQLField<unknown, unknown>;
    }
  | undefined {
  const owners = isAbstractType(type)
    ? [...schema.getPossibleTypes(type)]
    : [type];
  for (const t of owners)
    if (isObjectType(t) || isInterfaceType(t)) {
      const def = t.getFields()[name];
      if (def !== undefined) return { owner: t.name, def };
    }
  return undefined;
}

/** A cursor argument as the resolvers read it: an empty one is no cursor. */
const isCursor = (v: unknown): v is string => typeof v === "string" && v !== "";

/** A Commit's fields past its name (graphql-sources.ts COMMIT_INFO). */
const COMMIT_INFO_FIELDS: ReadonlySet<string> = new Set(COMMIT_INFO.split(" "));

/**
 * Whether a pull request's `commits` asks its list (pullCommits): nodes or edges past its head
 * commit. `commits(last: 1)` with no cursor is the head, which the pull's view has (gh's checks
 * and status ask that); a count alone reads no list either.
 */
function commitList(
  a: Readonly<Record<string, unknown>>,
  f: FieldNode,
): boolean {
  const cursor = isCursor(a["after"]) || isCursor(a["before"]);
  const last = a["last"];
  const first = a["first"];
  const headOnly =
    typeof last === "number" &&
    last <= 1 &&
    (first === undefined || first === null) &&
    !cursor;
  const nodes =
    f.selectionSet?.selections.some(
      (s) =>
        s.kind !== Kind.FIELD ||
        s.name.value === "nodes" ||
        s.name.value === "edges",
    ) ?? false;
  return nodes && !headOnly;
}

/** What a conversation's count of comments answers. */
const COUNT_FIELDS: ReadonlySet<string> = new Set(["totalCount", "__typename"]);

/** Where a walk stands: the objects' multiplier and depth, and what they carry. */
interface Walk {
  readonly mult: number;
  readonly depth: number;
  readonly path: readonly (string | number)[];
  /** The objects' place: a source's charge is once per (scope, field, arguments). */
  readonly scope: string;
  /** Whether these objects are many (under a list or a connection of more than one). */
  readonly onList: boolean;
  /** The levels they carry: one set per object, which its fields add to as they load levels. */
  readonly have: Set<string>;
  /** Under a list of pulls by `headRefName`, planned as its one pull when a pull's own read is asked. */
  readonly head?: boolean;
}

function planOf(
  schema: GraphQLSchema,
  doc: DocumentNode,
  op: OperationDefinitionNode,
  sent: Readonly<Record<string, unknown>>,
): GraphqlPlan {
  // As execution reads them: one not sent has its declared default (gh's `$per_page: Int = 10`).
  const variables: Readonly<Record<string, unknown>> = {
    ...Object.fromEntries(
      (op.variableDefinitions ?? []).flatMap((d) =>
        d.defaultValue === undefined
          ? []
          : [[d.variable.name.value, valueFromASTUntyped(d.defaultValue)]],
      ),
    ),
    ...sent,
  };
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of doc.definitions)
    if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);
  const errors: GraphQLError[] = [];
  const sources: string[] = [];
  const names = new Map<
    string,
    { readonly owner: string; readonly name: string }
  >();
  const ids = new Set<number>();
  const charged = new Set<string>();
  let nodes = 0;
  let depthSeen = 0;
  let requests = 0;
  let routeCost = 0;
  /** The contexts cursor the request asks from (set inside the walk). */
  const contexts: { after: string | null | undefined } = { after: undefined };
  const searches = new Map<string, GraphqlSearchAsk>();
  /** The logins issue lists' `filterBy` names (assignee, author, mentioned). */
  const filterLogins: string[] = [];
  /** Set inside the walk: whether a list's pulls are asked their status. */
  const status = { asked: false };
  const head = { one: false };

  const addName = (owner: string, name: string): void => {
    const n = repoName(owner, name);
    if (n !== undefined) names.set((owner + "/" + name).toLowerCase(), n);
  };
  const args = (f: FieldNode): Record<string, unknown> =>
    Object.fromEntries(
      (f.arguments ?? []).map((a) => [
        a.name.value,
        valueFromASTUntyped(a.value, variables),
      ]),
    );

  /** A source whose one call serves every field that asks it (a repository's searches). */
  const chargeOnce = (name: string, of: string): void => {
    const id = name + "@" + of;
    if (charged.has(id)) return;
    charged.add(id);
    routeCost += sourceOf(name).cost;
    sources.push(name);
  };

  /**
   * A `search`: parsed, held to one repository or across all the caller reads, and to qualifiers it
   * can apply, and charged.
   */
  const addSearch = (
    a: Record<string, unknown>,
    f: FieldNode,
    path: readonly (string | number)[],
  ): void => {
    const refuse = (message: string): void => {
      errors.push(err("UNPROCESSABLE", message, f, path));
    };
    const text = a["query"];
    if (typeof text !== "string") return; // validation reports it
    if (isCursor(a["before"]))
      return refuse("`search` pages forward here: use `after`, not `before`.");
    const q = issueQuery(text, { filter: "all", kind: null, state: "all" });
    const [owner, name] = (q.repo ?? "").split("/");
    const repo =
      owner === undefined || name === undefined ? null : { owner, name };
    if (reposNamed(text) > (repo === null ? 0 : 1))
      return refuse(
        "A search here reads one repository, named with one repo:owner/name, or all you can read.",
      );
    const left = leftOut(q, repo !== null);
    if (left.length > 0)
      return refuse(
        "This search can't apply " +
          left.join(", ") +
          ': leave it out, or put it in "quotes" to search for the words',
      );
    if (repo !== null) addName(repo.owner, repo.name);
    // Only a pull request has a review requested.
    const kind = q.kind ?? (q.requested === null ? null : "pull");
    // `last` is a page's size too: gh issue list --search asks `last` and pages with `after`.
    const first = a["first"] ?? a["last"];
    const after = a["after"];
    const ask: GraphqlSearchAsk = {
      query: text,
      q,
      repo,
      first:
        typeof first === "number" ? Math.min(MAX_PAGE, Math.max(0, first)) : 0,
      after: isCursor(after) ? after : null,
      pulls: kind !== "issue",
      issues: kind !== "pull",
    };
    const key = searchKey(ask);
    searches.set(key, ask);
    chargeOnce("search", key);
    if (repo === null) chargeOnce("searchRepos", "");
    else {
      const of = (repo.owner + "/" + repo.name).toLowerCase();
      if (ask.pulls) chargeOnce("searchPulls", of);
      if (ask.issues) chargeOnce("searchIssues", of);
      chargeOnce("searchNames", "");
    }
    // The issues blocked-by: and blocking: name are read in their own repositories.
    for (const [i, link] of linksNamed(q).entries()) {
      const [of = "", its = ""] = link.repo.split("/");
      addName(of, its);
      chargeOnce("searchLinked", key + "#" + String(i));
    }
  };

  /**
   * Repositories named anywhere in an argument value: our node ids, every one of them, however
   * long the list or deep the input. It's work in memory over the request's own body, and what it
   * finds is held to MAX_REPOS below: an id the scan skipped would reach a repository the plan
   * never counted.
   */
  const scanIds = (v: unknown): void => {
    if (typeof v === "string") {
      const n = parseNodeId(v);
      if (n !== undefined) ids.add(n.repoId);
    } else if (Array.isArray(v)) for (const x of v) scanIds(x);
    else if (typeof v === "object" && v !== null)
      for (const x of Object.values(v)) scanIds(x);
  };

  /** A selection's fields, those its fragments bring among them. */
  const below = (set: SelectionSetNode | undefined): readonly FieldNode[] =>
    (set?.selections ?? []).flatMap((s) =>
      s.kind === Kind.FIELD
        ? [s]
        : below(
            s.kind === Kind.INLINE_FRAGMENT
              ? s.selectionSet
              : fragments.get(s.name.value)?.selectionSet,
          ),
    );
  /** Whether a connection is asked its items, and not its count alone. */
  const asksItems = (f: FieldNode): boolean =>
    below(f.selectionSet).some((n) =>
      ["nodes", "edges"].includes(n.name.value),
    );

  /** Whether a field asks, anywhere below it, for a rollup's checks themselves and not their counts. */
  const asksContexts = (f: FieldNode): boolean =>
    below(f.selectionSet).some((c) =>
      c.name.value === "contexts" ? asksItems(c) : asksContexts(c),
    );

  const walk = (
    set: SelectionSetNode,
    type: GraphQLNamedType,
    w: Walk,
  ): void => {
    depthSeen = Math.max(depthSeen, w.depth);
    for (const sel of set.selections) {
      if (sel.kind === Kind.INLINE_FRAGMENT) {
        const t =
          sel.typeCondition === undefined
            ? type
            : (schema.getType(sel.typeCondition.name.value) ?? type);
        walk(sel.selectionSet, t, w);
        continue;
      }
      if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const fr = fragments.get(sel.name.value);
        if (fr !== undefined)
          walk(
            fr.selectionSet,
            schema.getType(fr.typeCondition.name.value) ?? type,
            w,
          );
        continue;
      }
      const f = sel;
      const name = f.name.value;
      if (name.startsWith("__")) continue; // introspection and __typename: static, no calls
      const label = f.alias?.value ?? name;
      const fieldPath = [...w.path, label];
      const found = fieldDef(schema, type, name);
      if (found === undefined) continue; // validation reports it
      const { owner, def } = found;
      const a = args(f);
      const key = owner + "." + name;
      // A fork's head (createPullRequest's headRepositoryId) is rest createPull's to read on the
      // caller's seal, not ours to open.
      const fork =
        key === "Mutation.createPullRequest" && isForkPull(a["input"]);
      // `nodes(ids:)` asked for nothing past the ids opens no repository, however many they name.
      const byIds = key === "Query.nodes" && Array.isArray(a["ids"]);
      const nodeIds: readonly string[] = byIds
        ? (a["ids"] as readonly unknown[]).filter((x) => typeof x === "string")
        : [];
      const unread =
        byIds &&
        fromIdsAlone(
          nodeIds,
          below(f.selectionSet).map((n) => n.name.value),
        );
      if (nodeIds.length > MAX_PAGE)
        errors.push(
          err(
            "EXCESSIVE_PAGINATION",
            "`nodes` takes at most " + String(MAX_PAGE) + " ids.",
            f,
            fieldPath,
          ),
        );
      for (const [k, v] of unread ? [] : Object.entries(a))
        scanIds(
          fork && k === "input" && typeof v === "object" && v !== null
            ? Object.fromEntries(
                Object.entries(v).filter(([ik]) => ik !== "headRepositoryId"),
              )
            : v,
        );
      const ownerArg = a["owner"];
      const nameArg = a["name"];
      if (
        key === "Query.repository" &&
        typeof ownerArg === "string" &&
        typeof nameArg === "string"
      )
        addName(ownerArg, nameArg);
      if (key === "Query.search") addSearch(a, f, fieldPath);
      if (key === "Repository.issues")
        filterLogins.push(...filterLoginsOf(a["filterBy"]));
      // An issue's or pull request's URL names its repository, opened as `repository(…)` is.
      const urlArg = a["url"];
      const at =
        key === "Query.resource" && typeof urlArg === "string"
          ? resourceOf(urlArg)
          : undefined;
      if (at !== undefined) addName(at.owner, at.name);

      const argsKey = "/" + label + JSON.stringify(a);
      /** One call per object and `k` (the field and its arguments; "" for loading a level). */
      const charge = (src: GraphqlSource, k: string): void => {
        if (w.onList && w.head !== true) {
          errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              "`" +
                key +
                "` can't be selected on more than one " +
                owner +
                " per request; query one " +
                owner +
                " at a time.",
              f,
              fieldPath,
            ),
          );
          return;
        }
        if (w.head === true) head.one = true;
        chargeOnce(src, k);
      };
      const chargeOnce = (src: GraphqlSource, k: string): void => {
        const id = src.name + "@" + w.scope + k;
        if (charged.has(id)) return;
        charged.add(id);
        routeCost += src.cost;
        sources.push(src.name);
      };

      // The calls this field makes: its own (CALLS; CALLS_LAST for the last items), past what its
      // level carries (CALLS_AFTER), and loading a level its object lacks (NEEDS).
      // A Project's id (or one of its parts') names its object: `node(id:)` reads it once.
      const idArg = a["id"];
      const [oneId = "", ...moreIds] = nodeIds;
      const call =
        key === "Query.node" && typeof idArg === "string"
          ? nodeSource(idArg)
          : byIds && moreIds.length === 0
            ? nodeSource(oneId)
            : CALLS.get(key);
      // Several ids: only what's answered without a read of each.
      if (
        moreIds.length > 0 &&
        nodeIds.some((id) => nodeSource(id) !== undefined)
      )
        errors.push(
          err(
            "RESOURCE_LIMITS_EXCEEDED",
            "`nodes` reads a Project's part, a review, a thread or a review comment one at a time: ask for each with `node(id:)`.",
            f,
            fieldPath,
          ),
        );
      const freeWith = FREE_WITH.get(key);
      // A count alone (`first: 0`) of a connection its object has counted: no read.
      const zeroWith = ZERO_FREE.get(key);
      const counted =
        zeroWith !== undefined &&
        w.have.has(zeroWith) &&
        a["first"] === 0 &&
        !isCursor(a["after"]);
      // A conversation keeps its own count of comments.
      const countAlone =
        (key === "Issue.comments" || key === "PullRequest.comments") &&
        below(f.selectionSet).every((n) => COUNT_FIELDS.has(n.name.value));
      const free =
        (freeWith !== undefined && w.have.has(freeWith)) ||
        counted ||
        countAlone;
      const cursor = isCursor(a["after"]) || isCursor(a["before"]);
      const lastOnly =
        typeof a["last"] === "number" &&
        (a["first"] === undefined || a["first"] === null);
      const lastCall = CALLS_LAST.get(key);
      if (call !== undefined && !free)
        charge(
          sourceOf(
            lastCall !== undefined && lastOnly && !cursor ? lastCall : call,
          ),
          argsKey,
        );
      // A new issue made a sub-issue: the link is a write of its own.
      if (
        key === "Mutation.createIssue" &&
        typeof fieldOf(a["input"], "parentIssueId") === "string"
      )
        charge(sourceOf("changeSubIssues"), argsKey);
      // A fork's head is named only to a reader of the fork: a page's forks are read together.
      if (key === "PullRequest.headRepository")
        chargeOnce(sourceOf("forkHeads"), "");
      // The teams asked for a review are named together, a page's pull requests' at once.
      if (key === "PullRequest.reviewRequests")
        chargeOnce(sourceOf("askedTeams"), "");
      // A Project item's repository asked more than its names: every item's read together, once.
      if (
        owner === "Repository" &&
        w.have.has("itemRepo") &&
        name !== "__typename" &&
        !ITEM_REPO_FIELDS.has(name)
      )
        chargeOnce(sourceOf("projectItemRepos"), "");
      const paging = PAGE_CALLS.get(key);
      // (`first: 0` asks a count alone: there's no page to read.)
      if (paging !== undefined && w.have.has(paging.on) && w.mult > 0)
        chargeOnce(sourceOf(paging.source), "");
      // An issue's links to other repositories: gathered for the whole request, so charged once.
      if (LINK_FIELDS.has(key) && !sources.includes("linksElsewhere")) {
        const links = sourceOf("linksElsewhere");
        routeCost += links.cost;
        sources.push(links.name);
      }
      // Who reacted, and whether the reader did: one read for all the objects here (`reactors`).
      // A review takes no reactions, so it has none to read.
      if (name === "reactionGroups" && owner !== "PullRequestReview") {
        const groups = below(f.selectionSet);
        const people = groups.filter(
          (g) =>
            (g.name.value === "users" || g.name.value === "reactors") &&
            below(g.selectionSet).some(
              (n) => !["totalCount", "__typename"].includes(n.name.value),
            ),
        );
        const reads =
          people.length > 0 ||
          groups.some((g) => g.name.value === "viewerHasReacted");
        if (reads && owner === "PullRequestReviewComment")
          errors.push(
            err(
              "UNPROCESSABLE",
              "A review comment's reactions are counts here: REST's GET /repos/{owner}/{repo}/pulls/comments/{id}/reactions says who left them.",
              f,
              fieldPath,
            ),
          );
        else if (reads) chargeOnce(sourceOf("reactors"), argsKey);
        const most = Math.max(
          0,
          ...people.map((g) => {
            const first = args(g)["first"];
            return typeof first === "number" ? first : 0;
          }),
        );
        if (
          people.some((g) => {
            const p = args(g);
            return (
              typeof p["last"] === "number" ||
              isCursor(p["after"]) ||
              isCursor(p["before"])
            );
          })
        )
          errors.push(
            err(
              "UNPROCESSABLE",
              "A reaction's people are the first to leave it, at most 100: ask with `first` alone. REST's list of reactions pages through them all.",
              f,
              fieldPath,
            ),
          );
        if (reads && (w.mult > MAX_REACTED || w.mult * most > MAX_REACTORS))
          errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              "`reactionGroups` names at most " +
                String(MAX_REACTORS) +
                " people a reaction over at most " +
                String(MAX_REACTED) +
                " objects: ask for fewer.",
              f,
              fieldPath,
            ),
          );
      }
      const after = CALLS_AFTER.get(key);
      // The view's reviews are the first ones, in every state: others are a read of their own.
      const reviews =
        key === "PullRequest.reviews" ? statesAsked(a["states"]) : undefined;
      if (reviews?.length === 1 && reviews[0] === "PENDING")
        charge(sourceOf("pendingReview"), argsKey);
      else if (
        after !== undefined &&
        !countAlone &&
        (call === undefined || free) &&
        (cursor ||
          reviews !== undefined ||
          (key === "PullRequest.reviews" && lastOnly))
      )
        charge(sourceOf(after), argsKey);
      if (key === "StatusCheckRollup.contexts") {
        if (isCursor(a["before"]))
          errors.push(
            err(
              "UNPROCESSABLE",
              "`contexts` pages forward here: use `after`, not `before`.",
              f,
              fieldPath,
            ),
          );
        const from = isCursor(a["after"]) ? a["after"] : null;
        if (contexts.after === undefined) contexts.after = from;
        else if (from !== contexts.after)
          errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              "Every `contexts` in a request must ask from the same cursor; split the query.",
              f,
              fieldPath,
            ),
          );
      }
      const unless = NEEDED_UNLESS.get(key);
      // An issue's `projectItems` keeps each item's Status: gh's `fieldValueByName(name: "Status")`.
      const statusKept =
        key === "ProjectV2Item.fieldValueByName" &&
        a["name"] === "Status" &&
        w.have.has("projectMembership");
      // A list of pulls answers these with its own read; one pull loads its view.
      // Under a branch's list, checks asked by name are the one pull's (`gh pr checks <branch>`):
      // a list's pulls have their counts alone.
      const checksNamed = w.head === true && asksContexts(f);
      const listed =
        !checksNamed &&
        STATUS_FIELDS.has(key) &&
        w.onList &&
        w.have.has("status") &&
        !w.have.has("pull");
      if (listed) {
        status.asked = true;
        if (w.mult > MAX_STATUS)
          errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              "`" +
                key +
                "` is answered for at most " +
                String(MAX_STATUS) +
                " pull requests a page; ask for fewer.",
              f,
              fieldPath,
            ),
          );
      }
      if (
        owner === "Commit" &&
        COMMIT_INFO_FIELDS.has(name) &&
        !w.have.has("commitInfo") &&
        !w.have.has("prHead")
      ) {
        // A commit reached alone (a branch's tip past `target`, a review's, a merge's) reads itself.
        charge(sourceOf("commitLog"), "");
        w.have.add("commitInfo");
      }
      if (key === "Ref.branchProtectionRule" && !w.have.has("baseRule"))
        errors.push(
          err(
            "UNPROCESSABLE",
            "`branchProtectionRule` is answered on a pull request's `baseRef`.",
            f,
            fieldPath,
          ),
        );
      const need =
        listed ||
        counted ||
        statusKept ||
        (unless !== undefined && w.have.has(unless)) ||
        (w.have.has("found") && FOUND_FIELDS.has(key))
          ? undefined
          : NEEDS.get(key);
      const within = need === undefined ? undefined : LEVEL_WITHIN.get(need);
      // A linked pull request is its head alone: anything more is the pull's own, read by its id.
      if (need !== undefined && !w.have.has(need) && w.have.has("linkedPull"))
        errors.push(
          err(
            "UNPROCESSABLE",
            "A pull request linked to an issue answers its id, number, title, url and state here; ask for `" +
              name +
              "` with `node(id:)`.",
            f,
            fieldPath,
          ),
        );
      // So is what a search across repositories found.
      else if (need !== undefined && w.have.has("found"))
        errors.push(
          err(
            "UNPROCESSABLE",
            "A search across repositories answers each result's number, title, url, state, dates and repository: ask for `" +
              name +
              "` with `node(id:)`, or name one repo:owner/name in the search.",
            f,
            fieldPath,
          ),
        );
      else if (
        need !== undefined &&
        !w.have.has(need) &&
        (within === undefined || w.have.has(within))
      ) {
        const src = levelSource(owner, need);
        if (src !== undefined) {
          charge(src, "");
          // The object's other fields have it now too.
          for (const l of LEVEL_IMPLIES.get(need) ?? [need]) w.have.add(l);
        }
      }
      // A connection's nodes/edges (and an edge's node) are the connection's objects: same levels.
      const through =
        (type.name.endsWith("Connection") &&
          (name === "nodes" || name === "edges")) ||
        (type.name.endsWith("Edge") && name === "node");
      // Its Project, from an issue's `projectItems`, is its directory row (as a list's), not its view.
      const provides =
        key === "ProjectV2Item.project" && w.have.has("projectMembership")
          ? ["projectCounts"]
          : key === "Query.search" && acrossRepos(a["query"])
            ? ["found"]
            : PROVIDES.get(key);
      const childHave =
        provides !== undefined
          ? new Set(provides)
          : through
            ? w.have
            : new Set<string>();
      for (const l of STICKY) if (w.have.has(l)) childHave.add(l);
      if (
        ITEM_REPO_PARENTS.has(key) &&
        (owner === "ProjectV2ItemFieldRepositoryValue" ||
          w.have.has("itemContent") ||
          w.have.has("linkedPull") ||
          w.have.has("found"))
      )
        childHave.add("itemRepo");
      // A branch's tip comes read, message and all.
      if (key === "Ref.target" && !w.have.has("refPoint"))
        childHave.add("commitInfo");
      // Its commits are commits of their own, not the head whose pull's view holds its checks.
      if (key === "Commit.history") childHave.delete("prHead");
      if (listed && key === "PullRequest.commits") childHave.add("countsOnly");
      // A pull request's commits past its head are its list of commits, each with its message,
      // dates and authors: one read for the pull, whatever page is asked.
      if (key === "PullRequest.commits" && !listed && commitList(a, f)) {
        charge(sourceOf("pullCommits"), "");
        childHave.delete("prHead");
        childHave.add("commitInfo");
      }

      if (f.selectionSet === undefined) continue;
      const named = getNamedType(def.type);
      let childMult = w.mult;
      let childList = w.onList;
      let childScope = w.scope + argsKey;
      // A list of pulls by branch, as gh pr view finds one: a list, until one of its pulls is
      // asked what only a pull's own reads answer; then it answers the one pull gh takes
      // (head.one), charged once. Only where it's the one list above (w.onList false).
      const byHead =
        key === "Repository.pullRequests" &&
        typeof a["headRefName"] === "string" &&
        !w.onList;
      // Whether this field's objects are many of their own (a list below the head list's pulls).
      let nested = false;
      const paged = f.selectionSet.selections.some(
        (s) =>
          s.kind !== Kind.FIELD ||
          s.name.value === "nodes" ||
          s.name.value === "edges",
      );
      if (
        key === "StatusCheckRollup.contexts" &&
        paged &&
        w.have.has("countsOnly")
      )
        errors.push(
          err(
            "RESOURCE_LIMITS_EXCEEDED",
            "A list's pull requests answer their checks as counts; query one PullRequest at a time for its `contexts`.",
            f,
            fieldPath,
          ),
        );
      if (named.name.endsWith("Connection") && paged) {
        const first = a["first"] ?? null;
        const last = a["last"] ?? null;
        const n = first ?? last;
        if (n === null) {
          errors.push(
            err(
              "MISSING_PAGINATION_BOUNDARIES",
              "You must provide a `first` or `last` value to properly paginate the `" +
                name +
                "` connection.",
              f,
              fieldPath,
            ),
          );
          continue;
        }
        for (const [k, v] of [
          ["first", first],
          ["last", last],
        ] as const)
          if (v !== null && (typeof v !== "number" || v < 0 || v > MAX_PAGE))
            errors.push(
              err(
                "EXCESSIVE_PAGINATION",
                "Requesting " +
                  JSON.stringify(v) +
                  " records on the `" +
                  name +
                  "` connection exceeds the `" +
                  k +
                  "` limit of " +
                  String(MAX_PAGE) +
                  " records.",
                f,
                fieldPath,
              ),
            );
        requests += w.mult;
        // `first: 0` asks a count alone: no nodes below it.
        const count = typeof n === "number" && n >= 0 ? n : 1;
        childMult = w.mult * Math.min(MAX_PAGE, count);
        nodes += childMult;
        childList = childList || count > 1;
        nested = count > 1 && !byHead;
        childScope += "[]";
      } else if (
        isList(def.type) &&
        !(
          type.name.endsWith("Connection") &&
          (name === "nodes" || name === "edges")
        )
      ) {
        // A plain list (not a connection): treat as up to a page of items.
        childList = !byIds || nodeIds.length > 1;
        nested = true;
        childScope += "[]";
        if (byIds) {
          childMult = w.mult * Math.min(MAX_PAGE, nodeIds.length);
          nodes += childMult;
        }
      }
      walk(f.selectionSet, named, {
        mult: childMult,
        depth: w.depth + 1,
        path: fieldPath,
        scope: childScope,
        onList: childList,
        have: childHave,
        head: byHead || (w.head === true && !nested),
      });
    }
  };

  const root =
    op.operation === "mutation"
      ? schema.getMutationType()
      : op.operation === "query"
        ? schema.getQueryType()
        : null;
  if (root === null || root === undefined)
    return {
      nodes: 0,
      depth: 0,
      repos: [],
      subrequests: 0,
      cost: 1,
      sources: [],
      contextsAfter: null,
      searches: [],
      logins: [],
      pullStatus: false,
      headOne: false,
      errors: [
        new GraphQLError(op.operation + " operations are not supported", {
          extensions: { type: "UNSUPPORTED" },
        }),
      ],
    };
  walk(op.selectionSet, root, {
    mult: 1,
    depth: 1,
    path: [],
    scope: op.operation,
    onList: false,
    have: new Set(),
  });

  const repos: GraphqlRepoAsk[] = [
    ...[...names.values()].map((n): GraphqlRepoAsk => ({
      kind: "name",
      owner: n.owner,
      name: n.name,
    })),
    ...[...ids].map((id): GraphqlRepoAsk => ({ kind: "id", id })),
  ];
  if (depthSeen > MAX_DEPTH)
    errors.push(
      new GraphQLError(
        "Query has depth of " +
          String(depthSeen) +
          ", which exceeds max depth of " +
          String(MAX_DEPTH),
        { extensions: { type: "MAX_DEPTH_EXCEEDED" } },
      ),
    );
  if (nodes > MAX_NODES)
    errors.push(
      new GraphQLError(
        "This query requests up to " +
          String(nodes) +
          " possible nodes which exceeds the maximum limit of " +
          String(MAX_NODES) +
          ".",
        { extensions: { type: "MAX_NODE_LIMIT_EXCEEDED" } },
      ),
    );
  if (repos.length > MAX_REPOS)
    errors.push(
      new GraphQLError(
        "This query touches " +
          String(repos.length) +
          " repositories; at most " +
          String(MAX_REPOS) +
          " are allowed per request.",
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  // The searches' pulls are one read a repository, held to the same page of statuses.
  const found = [...searches.values()].reduce(
    (n, s) => n + (s.pulls ? s.first : 0),
    0,
  );
  if (status.asked && found > MAX_STATUS)
    errors.push(
      new GraphQLError(
        "These searches ask the status of up to " +
          String(found) +
          " pull requests; at most " +
          String(MAX_STATUS) +
          " are answered per request.",
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  // As many results as one read by number takes, whatever the searches' count.
  const asked = [...searches.values()].reduce((n, s) => n + s.first, 0);
  if (asked > MAX_PAGE)
    errors.push(
      new GraphQLError(
        "These searches ask for up to " +
          String(asked) +
          " results; at most " +
          String(MAX_PAGE) +
          " are answered per request.",
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  // Names a search or a filter gives, resolved with the repositories (openCost), or alone (1).
  const logins = [
    ...new Set(
      [
        ...[...searches.values()].flatMap((s) => loginsIn(s.q)),
        ...filterLogins,
      ].map((l) => l.toLowerCase()),
    ),
  ];
  const alone = repos.length === 0 && logins.length > 0 ? 1 : 0;
  const subrequests = baseCost(repos.length) + alone + routeCost;
  if (subrequests > MAX_PLAN)
    errors.push(
      new GraphQLError(
        "This query could make up to " +
          String(subrequests) +
          " subrequests, more than the " +
          String(MAX_PLAN) +
          " a request may make; split it into smaller queries.",
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  return {
    nodes,
    depth: depthSeen,
    repos,
    subrequests,
    cost: Math.max(1, Math.round(requests / 100)),
    sources,
    contextsAfter: contexts.after ?? null,
    searches: [...searches.values()],
    logins,
    pullStatus: status.asked,
    headOne: head.one,
    errors,
  };
}

export type { GraphqlPlan };
export {
  MAX_DEPTH,
  MAX_NODES,
  MAX_PAGE,
  MAX_PLAN,
  MAX_REPOS,
  baseCost,
  isForkPull,
  planOf,
};
