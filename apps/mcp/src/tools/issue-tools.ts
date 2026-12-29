// The issue tools: issues, issue, open_issue, update_issue,
// comment, edit_comment and delete_comment, onto the repository object's issues routes
// (repo/issues-client.ts) with S(mcp, collab) on the caller's seal.
//
// Every tool resolves `owner/name` and the logins it names in one directory batch, then makes one
// Repo call; a read names the people in its answer with one more batch. The Repo takes and answers
// account ids, and decides who may be named, assigned or mentioned.
//
// The answers are compact, for a model: logins for ids, ISO times, the page's URL.
import * as BudgetClient from "@githost/auth/budget-client";
import { failureLine } from "@githost/lib/failure-line";
import { ASKS_PURPOSE, standsWords, tellAsked } from "./asks-kit.ts";
import { keyWords, mendComment } from "./key-asked.ts";
import {
  IMAGES_SCHEMA,
  MAX_IMAGES,
  imagesForEdit,
  imagesOf,
  withImages,
} from "./image-kit.ts";
import { authorIds, editorIds } from "@githost/github-shapes/people";
import { HttpError } from "@githost/lib/http-error";
import { namedByIds, repoAndLogins, type Named } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { MAX_DEPENDENCIES, TIMELINE_SLICE } from "@githost/repo/issues";
import type * as Acted from "@githost/repo/acted";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import * as PullsClient from "@githost/repo/pulls-client";
import { projectByNumber } from "@githost/directory/project-reads";
import type * as Projects from "@githost/repo/projects";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  MAX_NAMED,
  MAX_READABLE,
  named as readNamed,
  readable,
  reviews as readReviews,
} from "@githost/repo/reads";
import * as SpendClient from "@githost/repo/spend-client";
import { usd } from "@githost/rest/home";
import * as IssueSpend from "@githost/rest/issue-spend";
import { mentionsAmong } from "@githost/rest/names";
import { loginsIn, narrowOf } from "@githost/rest/search";
import { issueQuery, leftOut, readOrder } from "@githost/rest/search-query";
import {
  LINKED_LIMIT,
  linkedIssues,
  linksNamed,
} from "@githost/rest/search-linked";
import {
  COLLAB_PURPOSE,
  UNREAD,
  EDIT,
  INBOX_PURPOSE,
  MAX_ASSIGNEES,
  MAX_LABELS,
  MAX_LIST,
  S,
  SENT_ID,
  WRITE_ONCE,
  collab,
  sendOnce,
  sentAgain,
  assignedWaits,
  idsOf,
  isResult,
  iso,
  noRepository,
  reads,
  loginOf,
  mentionLogins,
  nameOf,
  retiredIn,
  waitsIn,
  waitsOf,
  pageOf,
  positive,
  repoName,
  resolve,
  strings,
  viaField,
  type Resolved,
  editedField,
} from "./collab-kit.ts";
import { GIVEN_CALLS, givenTo, type Given } from "./given-kit.ts";
import {
  READ,
  RUN,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** The ids an issue names, for one directory batch. */
function issueIds(issue: Issues.Val): number[] {
  return [
    ...authorIds(issue.author),
    ...editorIds(issue.edited),
    ...issue.assignees,
    ...authorIds(issue.closedBy),
  ];
}

/**
 * An open issue's assigned agents that aren't at work on it now (githost#907): why one can't be, or how many days
 * it's been quiet in this repository. Never a person.
 */
function awayView(
  issue: Issues.Val,
  named: Named,
  quiet: readonly Acted.Quiet[],
  /** Those the answer says how they stand of already. */
  told: ReadonlySet<number>,
): Record<string, unknown>[] {
  if (issue.state !== "open") return [];
  return issue.assignees.flatMap((id): Record<string, unknown>[] => {
    const agent = named.agents.get(id);
    if (agent === undefined || told.has(id)) return [];
    const why = waitsOf(agent)?.why;
    const days = quiet.find((q) => q.agentId === id)?.days;
    if (why === undefined && days === undefined) return [];
    return [
      {
        agent: loginOf(named, id),
        ...(why === undefined ? {} : { [why]: true }),
        ...(days === undefined ? {} : { quiet_days: days }),
      },
    ];
  });
}

function issueView(
  issue: Issues.Val,
  named: Named,
  page: string,
  quiet: readonly Acted.Quiet[],
  told: ReadonlySet<number> = new Set(),
): Record<string, unknown> {
  const away = awayView(issue, named, quiet, told);
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    state_reason: issue.stateReason,
    pull_request: issue.isPull,
    author: nameOf(named, issue.author),
    ...viaField(issue.author),
    ...sessionField(issue),
    assignees: issue.assignees.map((id) => loginOf(named, id)),
    ...(away.length === 0 ? {} : { not_at_work: away }),
    labels: issue.labels.map((l) => l.name),
    milestone: issue.milestone?.title ?? null,
    locked: issue.locked,
    // GitHub's: why it's locked (off-topic, too heated, resolved, spam), null when it isn't or none was given.
    active_lock_reason: issue.locked ? issue.lockReason : null,
    comments: issue.comments,
    created_at: iso(issue.createdAt),
    updated_at: iso(issue.updatedAt),
    ...editedField(named, issue.edited),
    closed_at: iso(issue.closedAt),
    closed_by: issue.closedBy === null ? null : nameOf(named, issue.closedBy),
    url: page,
    // GitHub's sub-issues and dependencies, which a pull request hasn't.
    ...(issue.isPull
      ? {}
      : {
          parent: issue.parent,
          sub_issues: issue.subIssues,
          // GitHub's: blocked while an open issue blocks it.
          blocked: issue.dependencies.blockedBy > 0,
          blocked_by: {
            open: issue.dependencies.blockedBy,
            total: issue.dependencies.totalBlockedBy,
          },
          blocking: {
            open: issue.dependencies.blocking,
            total: issue.dependencies.totalBlocking,
          },
          type: issue.type?.name ?? null,
        }),
  };
}

/** An issue as a link names it: its parent and sub-issues in `issue`. */
function headView(h: Issues.Head): Record<string, unknown> {
  return {
    number: h.number,
    title: h.title,
    state: h.state,
    state_reason: h.stateReason,
  };
}

/** A list of issue numbers, as a tool's schema says it. */
const numberList = (description: string) => ({
  type: "array",
  items: { type: "integer", minimum: 1 },
  maxItems: MAX_DEPENDENCIES,
  description,
});

/** The issue numbers in `key`, [] when it's left out, or what's wrong with it. */
function numbersOf(
  a: Readonly<Record<string, unknown>>,
  key: string,
): number[] | string {
  const v = a[key];
  if (v === undefined) return [];
  if (
    !Array.isArray(v) ||
    v.length > MAX_DEPENDENCIES ||
    !v.every(
      (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0,
    )
  )
    return (
      key +
      " must be a list of at most " +
      String(MAX_DEPENDENCIES) +
      " issue numbers"
    );
  return [...new Set(v)];
}

/** An issue in another repository, as `owner/name#number` or its page's URL; null when absent. */
function refOf(
  a: Readonly<Record<string, unknown>>,
  key: string,
): { owner: string; name: string; number: number } | null | string {
  const v = a[key];
  if (v === undefined || v === null) return null;
  const text = typeof v === "string" ? v.trim() : "";
  const path = URL.canParse(text) ? new URL(text).pathname.slice(1) : text;
  const m =
    /^([A-Za-z0-9][\w.-]*)\/([\w.-]+)(?:#|\/issues\/)([1-9]\d{0,14})\/?$/.exec(
      path,
    );
  if (
    m === null ||
    m[1] === undefined ||
    m[2] === undefined ||
    m[3] === undefined
  )
    return key + " must be owner/name#number or an issue's URL";
  return { owner: m[1], name: m[2], number: Number(m[3]) };
}

/** A write's refusal, said in a field rather than thrown: what came before it stands. */
function refusalOf(error: unknown): string {
  if (error instanceof HttpError && error.status < 500) return error.message;
  throw error;
}

/** The session an agent wrote it in, as the REST API shows it: only where the caller may open it (githost#127). */
const sessionField = (of: { readonly session?: string }) =>
  of.session === undefined ? {} : { session: of.session };

function commentView(
  c: Issues.CommentVal,
  named: Named,
  viewer?: Viewer,
): Record<string, unknown> {
  return {
    id: c.commentId,
    author: nameOf(named, c.author),
    ...viaField(c.author),
    ...sessionField(c),
    body: c.body,
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
    ...editedField(named, c.edited),
    ...(c.pin === undefined ? {} : { pinned: true }),
    ...mentionedView(c, named, viewer),
  };
}

/** The most of a pinned comment's body an issue's read gives beside its timeline. */
const PINNED_BODY = 4000;

/**
 * An issue's pinned comments, oldest first, by what a reader needs to act on one: who wrote it and when, its place in
 * the timeline (`from`), and on a first read its body, which is left out where the timeline has it.
 */
function pinnedView(
  pinned: readonly Issues.Pinned[],
  items: readonly Issues.TimelineItem[],
  named: Named,
  first: boolean,
): { readonly pinned?: readonly Readonly<Record<string, unknown>>[] } {
  if (pinned.length === 0) return {};
  const held = new Set(
    items.flatMap((i) => (i.kind === "comment" ? [i.comment.commentId] : [])),
  );
  return {
    pinned: pinned.map(({ comment: c, before }) => ({
      id: c.commentId,
      author: nameOf(named, c.author),
      created_at: iso(c.createdAt),
      pinned_by: loginOf(named, c.pin?.by ?? null),
      from: Number(before.split(".").at(-1)),
      ...(!first || held.has(c.commentId)
        ? {}
        : c.body.length > PINNED_BODY
          ? { body: c.body.slice(0, PINNED_BODY), body_cut: true }
          : { body: c.body }),
    })),
  };
}

/** Who reads a comment: its id and login, for whom of those it mentioned they may see heard. */
interface Viewer {
  readonly id: number;
  readonly login: string;
}

/**
 * The agents a comment mentioned and when each heard it, as the REST API shows them (rest
 * issues.ts mentionedFor, program#379): all of them to its author or the person an author agent
 * works for; to anyone else, the agents they own (`login/…`) and their own entry, if they were
 * mentioned themselves; nothing to a stranger.
 */
function mentionedView(
  c: Issues.CommentVal,
  named: Named,
  viewer: Viewer | undefined,
): Readonly<Record<string, unknown>> {
  if (c.mentioned === undefined || viewer === undefined) return {};
  const all =
    c.author.outside === undefined &&
    (viewer.id === c.author.accountId || viewer.id === c.author.ownerId);
  const mine = viewer.login.toLowerCase() + "/";
  const shown = c.mentioned.flatMap((m) => {
    const login = loginOf(named, m.accountId);
    if (login === null) return [];
    const own = m.accountId === viewer.id;
    const agent = named.agents.get(m.accountId);
    const waits = agent === undefined ? undefined : waitsOf(agent);
    if (!all && !own && !login.toLowerCase().startsWith(mine)) return [];
    return [
      {
        login,
        heard_at: m.heard === null ? null : iso(m.heard.at),
        ...(m.heard === null && waits !== undefined ? { waits } : {}),
        ...(m.heard === null || m.heard.session === null
          ? {}
          : { heard_in: m.heard.session }),
      },
    ];
  });
  return shown.length === 0 ? {} : { mentioned: shown };
}

/** Where a cross-reference came from: this repository, or one the caller reads, by name. */
interface Sources {
  readonly here: { readonly id: number; readonly name: string };
  /** Of the others, those the caller reads: owner/name by id. */
  readonly read: ReadonlyMap<number, string>;
  /** The mentions from the others that the caller may see, by sourceKey, as they stand. */
  readonly named: ReadonlyMap<
    string,
    { readonly repo: string; readonly title: string | null }
  >;
}

const sourceKey = (s: { readonly repoId: number; readonly number: number }) =>
  `${s.repoId}#${s.number}`;

function itemView(
  item: Issues.TimelineItem,
  named: Named,
  sources: Sources,
  viewer: Viewer,
): Record<string, unknown> {
  if (item.kind === "comment")
    return { kind: "comment", ...commentView(item.comment, named, viewer) };
  const { data, source } = item.event;
  const from =
    source === null
      ? undefined
      : source.repoId === sources.here.id
        ? { repo: sources.here.name, title: source.title }
        : sources.named.get(sourceKey(source));
  return {
    kind: "event",
    event: data.event,
    actor: item.event.actor === null ? null : nameOf(named, item.event.actor),
    ...viaField(item.event.actor),
    at: iso(item.event.at),
    // The other issue of a sub-issue or dependency event, and its repository when it's another: only
    // where the caller reads it, otherwise only that it's hidden.
    ...("issue" in data ? otherIssueView(data, sources) : {}),
    // A cross-reference's source, only where the caller reads it; otherwise only that it's hidden.
    ...(source === null
      ? {}
      : from === undefined
        ? { source: "in a repository you can't read, or deleted" }
        : {
            source: {
              repo: from.repo,
              number: source.number,
              title: from.title,
              pull_request: source.isPull,
              // The sentence that named this issue there: what a correction said, not only where.
              ...(source.sentence === null
                ? {}
                : { sentence: source.sentence }),
            },
          }),
  };
}

/**
 * A side's links to issues in other repositories, as the caller may see them: by repository and number
 * where they read it, and how many more they can't see (counted in `open` and `total` all the same).
 */
function elsewhereView(
  away: readonly { readonly repoId: number; readonly number: number }[],
  read: ReadonlyMap<number, string>,
): {
  elsewhere?: { repository: string; number: number }[];
  not_shown?: number;
} {
  const seen = away.flatMap((k) => {
    const repository = read.get(k.repoId);
    return repository === undefined ? [] : [{ repository, number: k.number }];
  });
  const hidden = away.length - seen.length;
  return {
    ...(seen.length === 0 ? {} : { elsewhere: seen }),
    ...(hidden === 0 ? {} : { not_shown: hidden }),
  };
}

/** A sub-issue or dependency event's other issue: here by number, elsewhere by repository too. */
function otherIssueView(
  data: { readonly issue: number; readonly repoId?: number },
  sources: Sources,
): Record<string, unknown> {
  if (data.repoId === undefined || data.repoId === sources.here.id)
    return { issue: data.issue };
  const repository = sources.read.get(data.repoId);
  return repository === undefined
    ? { issue: "in a repository you can't read" }
    : { issue: data.issue, repository };
}

/** A family's sub-issues in other repositories, in their order. */
function subsElsewhere(
  family: Issues.Family,
): { repoId: number; number: number }[] {
  return family.subIssueOrder.flatMap((k) =>
    k.repoId === null ? [] : [{ repoId: k.repoId, number: k.number }],
  );
}

/** The links across a family names: its parent and sub-issues in other repositories. */
function familyAway(
  family: Issues.Family | null,
): { repoId: number; number: number }[] {
  if (family === null) return [];
  const p = family.parentElsewhere;
  return [...(p === null ? [] : [p]), ...subsElsewhere(family)];
}

/** Its parent: here as a head, in another repository by repository and number where the caller reads it. */
function parentView(
  family: Issues.Family,
  read: ReadonlyMap<number, string>,
): Record<string, unknown> | string | null {
  if (family.parent !== null) return headView(family.parent);
  const p = family.parentElsewhere;
  if (p === null) return null;
  const repository = read.get(p.repoId);
  return repository === undefined
    ? "in a repository you can't read"
    : { repository, number: p.number };
}

/** The other repositories the window's links go to, at most MAX_READABLE. */
function linkRepos(
  items: readonly Issues.TimelineItem[],
  here: number,
): number[] {
  const ids = new Set<number>();
  for (const i of items)
    if (i.kind === "event") {
      const d = i.event.data;
      if ("issue" in d && "repoId" in d && d.repoId !== here) ids.add(d.repoId);
    }
  return [...ids].slice(0, MAX_READABLE);
}

function itemIds(item: Issues.TimelineItem): number[] {
  return item.kind === "comment"
    ? [
        ...authorIds(item.comment.author),
        ...editorIds(item.comment.edited),
        ...(item.comment.mentioned ?? []).map((m) => m.accountId),
      ]
    : authorIds(item.event.actor);
}

/** The window's mentions from other repositories, each once: the newest MAX_NAMED. */
function sourceRefs(
  items: readonly Issues.TimelineItem[],
  here: number,
): { readonly repoId: number; readonly number: number }[] {
  const refs = new Map<string, { repoId: number; number: number }>();
  for (const i of items) {
    const source = i.kind === "event" ? i.event.source : null;
    if (source !== null && source.repoId !== here)
      refs.set(sourceKey(source), {
        repoId: source.repoId,
        number: source.number,
      });
  }
  return [...refs.values()].slice(-MAX_NAMED);
}

/** The purpose of the reads that name what's in other repositories. */
const READS_PURPOSE = "reads";
const BUDGET_PURPOSE = "budget";

/** Open issues and pull requests titled like `title`, but `except`, best match first (at most 5): possible duplicates. */
async function similarTo(
  ctx: ToolContext,
  names: Parameters<typeof pageOf>[1] & {
    readonly repo: { readonly id: number };
  },
  title: string,
  except?: number,
): Promise<{
  readonly similar: readonly {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly pull?: true;
  }[];
  readonly withheld?: readonly string[];
}> {
  const { items, withheld } = await ctx.call("repo", (token) =>
    IssuesClient.similar(collab(ctx, token), names.repo.id, { title, except }),
  );
  return {
    similar: items.map((i) => ({
      number: i.number,
      title: i.title,
      url: pageOf(ctx, names, i.number, i.isPull),
      ...(i.isPull ? { pull: true as const } : {}),
    })),
    ...(withheld === undefined ? {} : { withheld }),
  };
}

const issues: Tool = {
  name: "issues",
  title: "List issues",
  description:
    "Issues in a repository, open ones by default, newest first, with open and closed counts (`atLeast` names one that's a lower bound). Pull requests are left out. `not_at_work`: an open issue's agents that are stopped, retired or revoked, or did nothing here for `quiet_days`. In a large repository a filtered page may cover only part of the list, and says so in `partial`: more may match. `withheld`, beside `similar`, names a permission your token lacks, so what it covers is left out. `similar` set to a title you're about to file answers, in place of the list, up to 5 open issues and pull requests titled like it, from the newest 500: check before you open one. `query` searches its issues and pull requests, open and closed, by what they say and by GitHub's qualifiers, in place of the list.",
  inputSchema: object(
    {
      repo: S.repo,
      state: { type: "string", enum: ["open", "closed", "all"] },
      assignee: {
        type: "string",
        description:
          'A login, "none", "any" or "quiet". Quiet: agents that have done nothing here for 2 days or more.',
      },
      labels: S.labels,
      sort: { type: "string", enum: ["created", "updated", "comments"] },
      cursor: { type: "string", description: "The previous answer's `next`." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIST,
        description: "At most this many (default 30).",
      },
      similar: {
        type: "string",
        description:
          "A title: the open issues and pull requests like it, in place of the list. The other filters don't apply.",
      },
      query: {
        type: "string",
        description:
          "A search of the repository's issues and pull requests, open and closed, as GitHub's search reads it: words in titles, bodies and comments, and qualifiers such as is:pr, is:closed, label:bug, author:mona, -label:wontfix, in:title or blocked-by:#12. In place of the list: state, assignee, labels and sort don't apply (say them in the query).",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List issues", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [READS_PURPOSE],
  // The directory batch, the list, the names; or with `similar`, the directory batch and that read;
  // or with `query`, the directory batch, whether the caller reads the repository, the issues
  // blocked-by: and blocking: name (1 each), the search, and its authors' names.
  bound: 7,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const limit = int(a, "limit", 1, MAX_LIST);
    if (typeof limit === "string") return badArguments(limit);
    const query = str(a, "query");
    if (query !== undefined)
      return await searched(ctx, r, query, limit ?? 30, a);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const state = str(a, "state");
    if (
      state !== undefined &&
      state !== "open" &&
      state !== "closed" &&
      state !== "all"
    )
      return badArguments("state must be open, closed or all");
    const sort = str(a, "sort");
    if (
      sort !== undefined &&
      sort !== "created" &&
      sort !== "updated" &&
      sort !== "comments"
    )
      return badArguments("sort must be created, updated or comments");
    const title = str(a, "similar");
    if (title !== undefined) {
      if (title.trim() === "") return badArguments("similar must be a title");
      const names = await resolve(ctx, r.owner, r.name, []);
      if (isResult(names)) return names;
      return toolResult(false, await similarTo(ctx, names, title));
    }
    const assignee = str(a, "assignee");
    const byLogin =
      assignee !== undefined &&
      assignee !== "none" &&
      assignee !== "any" &&
      assignee !== "quiet";
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      byLogin ? [assignee] : [],
    );
    if (isResult(names)) return names;
    let who: number | "none" | "any" | "quiet" | undefined;
    if (byLogin) {
      const ids = idsOf(names, [assignee]);
      if (typeof ids === "string") return badArguments(ids);
      who = ids[0];
    } else who = assignee;
    const repoId = names.repo.id;
    const list = await ctx.call("repo", (token) =>
      IssuesClient.list(collab(ctx, token), repoId, {
        state,
        sort,
        labels,
        assignee: who,
        cursor: str(a, "cursor"),
        limit: limit ?? 30,
      }),
    );
    const named = await namedByIds(ctx.directory, list.items.flatMap(issueIds));
    return toolResult(false, {
      issues: list.items.map((i) =>
        issueView(i, named, pageOf(ctx, names, i.number, i.isPull), list.quiet),
      ),
      counts: list.counts,
      next: list.next,
      // Read as the whole answer, a page like this says there's no such issue.
      ...(list.next !== null && list.items.length < (limit ?? 30)
        ? {
            partial:
              "Only part of the list has been looked through, so more issues may match. Pass `next` as `cursor` to look further.",
          }
        : {}),
    });
  },
};

/**
 * `issues` with `query`: the repository's issues and pull requests that match it, as REST's issue
 * search reads them (repo's merged reviews, the query's qualifiers narrowing them), newest update
 * first or by the query's sort:, a page from `cursor`. A qualifier the search can't apply is
 * refused by name, as REST does; so are a repo: other than `repo`, and the list's own filters.
 */
async function searched(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  query: string,
  limit: number,
  a: Readonly<Record<string, unknown>>,
): Promise<ToolResult> {
  const given = ["similar", "state", "assignee", "labels", "sort"].filter(
    (k) => a[k] !== undefined,
  );
  if (given.length > 0)
    return badArguments(
      given.join(", ") +
        " can't be given with query: say it in the query, as is:closed, assignee:mona, label:bug or sort:created-asc",
    );
  if (query.trim() === "") return badArguments("query must say what to find");
  const full = r.owner + "/" + r.name;
  const q = issueQuery(query, {
    filter: "all",
    kind: null,
    state: "all",
    within: full,
  });
  if (q.repo !== null && q.repo.toLowerCase() !== full.toLowerCase())
    return badArguments(
      "query searches " + full + " alone: leave repo: out, or name it",
    );
  const refused = leftOut(q, true);
  if (refused.length > 0)
    return badArguments("the search can't apply " + refused.join(", "));
  const links = linksNamed(q);
  const away = links.find((l) => l.repo.toLowerCase() !== full.toLowerCase());
  if (away !== undefined)
    return badArguments(
      "blocked-by: and blocking: name an issue in " + full + " here, as #12",
    );
  const names = await resolve(ctx, r.owner, r.name, loginsIn(q));
  if (isResult(names)) return names;
  const repoId = names.repo.id;
  if (!(await reads(ctx, repoId))) return noRepository(full);
  const among = await linkedIssues(q, async (issue, side) => ({
    repoId,
    found: await ctx.call("repo", (token) =>
      IssuesClient.listDependencies(
        collab(ctx, token),
        repoId,
        issue.number,
        side,
        { limit: LINKED_LIMIT },
      ),
    ),
  }));
  const narrow = narrowOf(
    q,
    ctx.principal.id,
    (login) =>
      (login.includes("/")
        ? names.agents.get(login.toLowerCase())?.id
        : names.accounts.get(login.toLowerCase())?.id) ?? null,
  );
  const cursor = str(a, "cursor") ?? null;
  if (narrow === undefined || among?.length === 0)
    return toolResult(false, { issues: [], total: 0, next: null });
  const order =
    q.sort === undefined ? undefined : (readOrder(q.sort, true) ?? undefined);
  const found = await ctx.call(
    "repo",
    (token) =>
      readReviews(
        { RepoService: ctx.bindings.RepoService, token },
        {
          filter: q.filter,
          state: q.state,
          kind: q.kind,
          q: q.words,
          repoId,
          narrow: { ...narrow, among, count: cursor === null, order },
          cursor,
          limit,
        },
      ),
    READS_PURPOSE,
  );
  const people = await namedByIds(
    ctx.directory,
    found.reviews.map((e) => e.authorId),
  );
  return toolResult(false, {
    issues: found.reviews.map((e) => ({
      number: e.number,
      title: e.title,
      state: e.state,
      ...(e.kind === "pull" ? { pull: true as const } : {}),
      author: loginOf(people, e.authorId),
      labels: e.labels.map((l) => l.name),
      updated_at: new Date(e.updatedAt).toISOString(),
      url: pageOf(ctx, names, e.number, e.kind === "pull"),
    })),
    ...(found.total === undefined
      ? {}
      : {
          total: found.total.count,
          ...(found.total.capped ? { atLeast: true } : {}),
        }),
    next: found.cursor,
    ...((found.omitted ?? 0) > 0 || found.incomplete === true
      ? {
          partial:
            "The search looked through only part of the repository's issues, so more may match.",
        }
      : {}),
    ...(found.withheld === undefined ? {} : { withheld: found.withheld }),
  });
}

/** How many of the statuses on an issue are read, and how many of those an answer carries. */
const SAID_READ = 30;
const SAID_SHOWN = 8;

/**
 * What agents said on an issue, for whoever takes it up next: each agent's newest, in its own words.
 * Null where they can't be read: the issue is answered all the same, and says so.
 */
async function saidOf(
  ctx: ToolContext,
  repoId: number,
  about: Issues.Val,
): Promise<Pick<Said.List, "statuses" | "withheld"> | null> {
  let page: Said.List;
  try {
    page = await ctx.call("repo", (token) =>
      SaidClient.list(collab(ctx, token), repoId, {
        of: { kind: "issue", number: about.number },
        before: null,
        limit: SAID_READ,
      }),
    );
  } catch (error) {
    console.error(
      failureLine("issue: what agents said in r" + String(repoId), error),
    );
    return null;
  }
  const seen = new Set<number>();
  const statuses = page.statuses
    .filter((s) => {
      const newest = !seen.has(s.agentId);
      seen.add(s.agentId);
      return s.removed === null && newest;
    })
    .slice(0, SAID_SHOWN);
  return { statuses, withheld: page.withheld };
}

/** Those given an issue, and how each stands, in the words `agents` has. */
const givenView = (given: Given | undefined): Record<string, unknown> => ({
  ...(given === undefined || given.agents.length === 0
    ? {}
    : {
        agents: given.agents.map(({ login, stands }) => ({
          agent: login,
          ...(stands === undefined ? {} : { stands }),
        })),
      }),
  ...(given?.unread === true ? { agents_error: UNREAD } : {}),
});

/** An issue's spend, each agent named: null where nothing the reader may see was spent on it. */
async function spentOn(
  ctx: ToolContext,
  repoId: number,
  number: number,
): Promise<IssueSpend.SpentHere | null> {
  try {
    return await IssueSpend.spentHere(
      {
        rows: (id, q) =>
          ctx.call("repo", (token) =>
            SpendClient.listSpend(collab(ctx, token), id, q),
          ),
        readers: (ownerId, ids) =>
          ctx.call(
            "auth",
            (token) =>
              BudgetClient.getReaders(
                { AccountDomain: ctx.bindings.AccountDomain, token },
                { accountId: ownerId },
                ids,
              ),
            BUDGET_PURPOSE,
          ),
      },
      repoId,
      { number },
    );
  } catch (error) {
    console.error(
      failureLine("issue: what was spent in r" + String(repoId), error),
    );
    return null;
  }
}

const issue: Tool = {
  name: "issue",
  title: "Read an issue",
  description:
    "An issue and its timeline: `agents`, whoever you may know was given it and how each stands now, as `agents` says it; its state, assignees (`not_at_work`, as in `issues`) and labels, its parent and sub-issues and what it's blocked by and blocks (GitHub's; one in another repository by repository and number where you can read it, and counted as `not_shown` where you can't), its body, then its comments and events in order, with who wrote or did each. A comment that @-mentions agents says, as `mentioned`, when each heard it (`heard_at`, null until then; `stopped: true` where it won't until someone starts it again) and in which session: to its author all of them, to anyone else only their own agents. `session`, on the issue and on a comment, is the session an agent wrote it in, where you may open it. `pinned` is the comments somebody pinned to its top, oldest first: what was decided. Read them before you act, and where two disagree the later one holds; `from` is a comment's place in the timeline, and one cut short says `body_cut`. `statuses` is what each agent last said it was on here, in its own words, newest first: what one says it hasn't checked was a guess when it was written. `spent` is what agents spent on it, the largest first, in US dollars at list prices: only those whose budgets you may read, and `withheld` when others spent on it too (`total_usd` is null when only they did); left out when nothing was. `withheld` beside them names a permission your token lacks: a status that also names what it covers is left out. A long timeline answers its first and last 20 items and `total`; pass `from` (an offset) for the 50 from there. For what's new, pass `from_comment`, the number a delivery's link ends in: that comment and what came after it, without the issue's body. Reading it, whole or from an offset through its newest item, marks its notification read, if you have one.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      from: {
        type: "integer",
        minimum: 0,
        description:
          "The timeline's items from this offset (50), in place of its first and last. Past 0, the body is left out.",
      },
      from_comment: {
        type: "integer",
        minimum: 1,
        description:
          "Or from this comment on: its id, the number at the end of its link (#issuecomment-4264). The body is left out. One that isn't among the first or last 20 items answers as if it weren't given.",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Read an issue", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [INBOX_PURPOSE, READS_PURPOSE, BUDGET_PURPOSE, "status"],
  // Whose it is and how they stand (GIVEN_CALLS), the directory batch, the page, its parent and sub-issues (an issue's, here or elsewhere), and on a first read
  // what agents said, what they spent (the rows, and each of at most 2 owners) and the Inbox's mark; the names; which other repositories its
  // cross-references come from the caller reads (only when there are any).
  bound: 10 + GIVEN_CALLS,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const from = int(a, "from", 0, Number.MAX_SAFE_INTEGER);
    if (typeof from === "string") return badArguments(from);
    const comment = int(a, "from_comment", 1, Number.MAX_SAFE_INTEGER);
    if (typeof comment === "string") return badArguments(comment);
    if (from !== undefined && comment !== undefined)
      return badArguments("Pass from or from_comment, not both");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    // What's written between this read and the mark below hasn't been given: it stays unread.
    const asOf = Date.now();
    const page = await ctx.call("repo", (token) =>
      IssuesClient.page(collab(ctx, token), repoId, number, {
        timelineFrom: from,
      }),
    );
    // Every issue's family: a sub-issue in another repository isn't in the page's counts.
    const family = !page.issue.isPull
      ? await ctx.call("repo", (token) =>
          IssuesClient.getFamily(collab(ctx, token), repoId, number),
        )
      : null;
    const t = page.timeline;
    const at = comment === undefined ? undefined : placeOf(t, comment);
    const items =
      at !== undefined
        ? [...t.head.slice(at), ...t.tail.slice(Math.max(0, at - t.tailFrom))]
        : from === undefined
          ? [...t.head, ...t.tail]
          : sliceFrom(t, from);
    /** Where a later part starts: its reader has the issue's body, and what was said on it. */
    const start = at ?? from;
    const [heard, spent, given] =
      start === undefined
        ? await Promise.all([
            saidOf(ctx, repoId, page.issue),
            spentOn(ctx, repoId, number),
            // By the name it has now: a goal names its issue so.
            page.issue.state === "open" && !page.issue.isPull
              ? givenTo(
                  ctx,
                  names.repo.ownerId,
                  `${names.repo.owner}/${names.repo.name}#${String(number)}`,
                )
              : undefined,
          ])
        : [{ statuses: [] }, undefined, undefined];
    const shares = spent?.issues[0]?.shares ?? [];
    const said = heard === null ? null : heard.statuses;
    const named = await namedByIds(ctx.directory, [
      ...issueIds(page.issue),
      ...items.flatMap(itemIds),
      ...page.pinned.flatMap(({ comment: c }) => [
        ...authorIds(c.author),
        ...(c.pin === undefined ? [] : [c.pin.by]),
      ]),
      ...(said ?? []).map((s) => s.agentId),
      ...shares.map((x) => x.agentId),
    ]);
    // The other repositories its links across name: which the caller reads, in the one batch.
    const away = page.dependencies.away ?? { blockedBy: [], blocking: [] };
    const others = [
      ...new Set([
        ...linkRepos(items, repoId),
        ...[...away.blockedBy, ...away.blocking, ...familyAway(family)]
          .map((k) => k.repoId)
          .filter((id) => id !== repoId),
      ]),
    ].slice(0, MAX_READABLE);
    const read =
      others.length === 0
        ? new Map<number, string>()
        : new Map(
            (
              await ctx.call(
                "repo",
                (token) =>
                  readable(
                    { RepoService: ctx.bindings.RepoService, token },
                    { names: [], ids: others },
                  ),
                READS_PURPOSE,
              )
            ).found.map((f) => [
              f.repo.repoId,
              f.repo.ownerLogin + "/" + f.repo.name,
            ]),
          );
    // Its mentions from other repositories, as they stand: one the caller can't read, or that's
    // deleted, isn't there.
    const refs = sourceRefs(items, repoId);
    const now =
      refs.length === 0
        ? { found: [], unread: [] }
        : await ctx.call(
            "repo",
            (token) =>
              readNamed(
                { RepoService: ctx.bindings.RepoService, token },
                { refs },
              ),
            READS_PURPOSE,
          );
    const sources: Sources = {
      here: { id: repoId, name: r.owner + "/" + r.name },
      read,
      named: new Map(
        [
          ...now.found,
          ...now.unread.map((u) => ({ ...u, title: null })),
        ].flatMap(({ ref, repo, title }) => {
          const at = refs[ref];
          return at === undefined
            ? []
            : [[sourceKey(at), { repo, title }] as const];
        }),
      ),
    };
    // Read to its end: the whole issue, or a slice from `from` that reaches its newest item (or starts
    // past it), which is how an agent reads what's new. Only an earlier slice leaves it unread.
    if (from === undefined || from + items.length >= t.total)
      await ctx.call(
        "repo",
        (token) =>
          InboxClient.markSubjectsRead(
            { InboxDomain: ctx.bindings.InboxDomain, token },
            { accountId: ctx.principal.id },
            {
              subjects: [
                {
                  repoId,
                  type: page.issue.isPull ? "PullRequest" : "Issue",
                  number,
                },
              ],
              asOf,
            },
          ),
        INBOX_PURPOSE,
      );
    const gap =
      from === undefined &&
      t.tailFrom > t.head.length &&
      (at === undefined || at < t.head.length)
        ? { omitted: { from: t.head.length, to: t.tailFrom } }
        : {};
    return toolResult(false, {
      issue: {
        ...issueView(
          page.issue,
          named,
          pageOf(ctx, names, number, page.issue.isPull),
          page.quiet,
          new Set(
            (given?.agents ?? []).flatMap((g) =>
              g.stands === undefined ? [] : [g.agentId],
            ),
          ),
        ),
        ...(family === null
          ? {}
          : {
              parent: parentView(family, read),
              sub_issues: {
                ...page.issue.subIssues,
                issues: family.subIssues.map(headView),
                ...elsewhereView(subsElsewhere(family), read),
              },
            }),
        ...(page.issue.dependencies.totalBlockedBy === 0
          ? {}
          : {
              blocked_by: {
                open: page.issue.dependencies.blockedBy,
                total: page.issue.dependencies.totalBlockedBy,
                issues: page.dependencies.blockedBy.map(headView),
                ...elsewhereView(away.blockedBy, read),
              },
            }),
        ...(page.issue.dependencies.totalBlocking === 0
          ? {}
          : {
              blocking: {
                open: page.issue.dependencies.blocking,
                total: page.issue.dependencies.totalBlocking,
                issues: page.dependencies.blocking.map(headView),
                ...elsewhereView(away.blocking, read),
              },
            }),
        ...(at !== undefined || (from ?? 0) > 0
          ? {}
          : { body: page.issue.body }),
      },
      ...givenView(given),
      ...(said === null ? { statuses_error: UNREAD } : {}),
      ...(heard?.withheld === undefined ? {} : { withheld: heard.withheld }),
      ...(said === null || said.length === 0
        ? {}
        : {
            statuses: said.map((s) => ({
              agent: loginOf(named, s.agentId),
              at: iso(s.at),
              text: s.text,
            })),
          }),
      ...(spent === null ? { spent_error: UNREAD } : {}),
      ...(spent === undefined ||
      spent === null ||
      (shares.length === 0 && !spent.withheld)
        ? {}
        : {
            spent: {
              total_usd: shares.length === 0 ? null : usd(spent.total),
              agents: shares.map((x) => ({
                agent: loginOf(named, x.agentId),
                usd: usd(x.microUsd),
              })),
              withheld: spent.withheld,
            },
          }),
      ...pinnedView(page.pinned, items, named, start === undefined),
      timeline: {
        total: t.total,
        from: start ?? 0,
        items: items.map((i) =>
          itemView(i, named, sources, {
            id: ctx.principal.id,
            login: ctx.principal.login,
          }),
        ),
        ...gap,
      },
    });
  },
};

/** Where comment `id` stands in the timeline, when it's among the first or last items read. */
function placeOf(t: Issues.TimelineWindow, id: number): number | undefined {
  const is = (i: Issues.TimelineItem): boolean =>
    i.kind === "comment" && i.comment.commentId === id;
  const head = t.head.findIndex(is);
  if (head >= 0) return head;
  const tail = t.tail.findIndex(is);
  return tail >= 0 ? t.tailFrom + tail : undefined;
}

/**
 * The timeline's items from `from`, as many as a slice holds. The window numbers its head from 0, its
 * slice from the slice's `from` and its tail from `tailFrom`; a slice lies only between the head and
 * the tail, so an offset inside either end (any offset into a timeline short enough to fit whole) is
 * answered from that end.
 */
function sliceFrom(
  t: Issues.TimelineWindow,
  from: number,
): Issues.TimelineItem[] {
  const numbered: [number, Issues.TimelineItem][] = [
    ...t.head.map((i, n): [number, Issues.TimelineItem] => [n, i]),
    ...(t.middle?.items ?? []).map((i, n): [number, Issues.TimelineItem] => [
      (t.middle?.from ?? 0) + n,
      i,
    ]),
    ...t.tail.map((i, n): [number, Issues.TimelineItem] => [t.tailFrom + n, i]),
  ];
  // The parts never overlap; by position, in case a cut part's numbering ever did.
  const byPosition = new Map<number, Issues.TimelineItem>();
  for (const [n, i] of numbered)
    if (n >= from && n < from + TIMELINE_SLICE) byPosition.set(n, i);
  return [...byPosition.entries()].sort(([a], [b]) => a - b).map(([, i]) => i);
}

const PROJECTS_PURPOSE = "projects";

/** open_issue's `project` and `project_values`: undefined without a project, or why they don't read. */
function projectInto(a: ToolArgs):
  | {
      readonly owner: string;
      readonly number: number;
      readonly values: Projects.NamedSet[];
    }
  | undefined
  | string {
  const given = a["project"];
  const values = a["project_values"];
  if (given === undefined)
    return values === undefined ? undefined : "project_values needs project";
  const m =
    typeof given === "string"
      ? /^([^/\s]+)\/([1-9]\d{0,9})$/.exec(given)
      : null;
  if (m === null || m[1] === undefined || m[2] === undefined)
    return 'project is "owner/number", as in the Project\'s address';
  const named: Projects.NamedSet[] = [];
  if (values !== undefined) {
    if (typeof values !== "object" || values === null || Array.isArray(values))
      return "project_values maps field names to values";
    for (const [field, value] of Object.entries(values)) {
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        !(Array.isArray(value) && value.every((v) => typeof v === "string"))
      )
        return field + " takes text, a number or a list of option names";
      named.push({ field, value });
    }
  }
  return { owner: m[1], number: Number(m[2]), values: named };
}

/** Whether the caller may open the Project, by its own word: the directory finds one whoever asks. One call. */
async function opensProject(ctx: ToolContext, id: number): Promise<boolean> {
  try {
    await ctx.call(
      "repo",
      (token) =>
        ProjectsClient.get(
          { ProjectDomain: ctx.bindings.ProjectDomain, token },
          id,
        ),
      PROJECTS_PURPOSE,
    );
    return true;
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.status))
      return false;
    throw error;
  }
}

const openIssue: Tool = {
  name: "open_issue",
  title: "Open an issue",
  description:
    'Opens an issue as you, with its assignees and labels (a new label name makes the label). `project` ("owner/number", as in the Project\'s address) adds it to that Project, with `project_values` set there by field name, as project_set_item takes them (e.g. {"Status": "Todo"}): GitHub\'s Create new issue in a Project, in one call. `parent` makes it a sub-issue of that issue (GitHub\'s sub-issues; triage), and `blocked_by` names the issues here that must close before it can go ahead (GitHub\'s issue dependencies; triage). @mentions in the body notify who they name. `similar` names up to 5 other open issues and pull requests titled like it, possible duplicates: if an issue there is the same, close yours.',
  inputSchema: object(
    {
      repo: S.repo,
      title: { type: "string" },
      markdown: S.markdown,
      images: IMAGES_SCHEMA,
      assignees: S.logins("Who works on it"),
      labels: S.labels,
      parent: {
        type: "integer",
        minimum: 1,
        description:
          "The issue it's part of, by number: it opens as that one's last sub-issue",
      },
      blocked_by: numberList("The issues that block it, by number"),
      type: {
        type: "string",
        description:
          "Its issue type, by name: one of its organization's (Bug, Task, Feature unless they changed them; triage)",
      },
      project: {
        type: "string",
        description:
          "A Project it joins once open, \"owner/number\": the owner's login and the Project's number.",
      },
      project_values: {
        type: "object",
        additionalProperties: {
          type: ["string", "number", "array"],
          items: { type: "string" },
        },
        description:
          "With project: field name → value there (an option's or iteration's name, option names for a multi-select, a date YYYY-MM-DD, text or a number).",
      },
      sent_id: SENT_ID,
      session: RUN,
    },
    ["repo", "title"],
  ),
  annotations: { title: "Open an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [PROJECTS_PURPOSE],
  // The directory batch, the write (twice where it isn't answered), its parent's, its blockers', the open
  // issues with titles like it; with a Project, the directory's Project (1), the Project as the caller sees it (1)
  // and its add with its values (1). One upload an image.
  bound: 9 + MAX_IMAGES,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const title = str(a, "title");
    if (title === undefined) return badArguments("title is required");
    const assignees = strings(a, "assignees", MAX_ASSIGNEES);
    if (typeof assignees === "string") return badArguments(assignees);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const parent = int(a, "parent", 1, Number.MAX_SAFE_INTEGER);
    if (typeof parent === "string") return badArguments(parent);
    const blockedBy = numbersOf(a, "blocked_by");
    if (typeof blockedBy === "string") return badArguments(blockedBy);
    const text = str(a, "markdown");
    const images = imagesOf(a);
    if (typeof images === "string") return badArguments(images);
    const into = projectInto(a);
    if (typeof into === "string") return badArguments(into);
    // The Project before the issue: one that isn't there, or that the caller can't open, refuses before anything is
    // written.
    const project =
      into === undefined
        ? undefined
        : await projectByNumber(ctx.directory, into.owner, into.number);
    if (
      into !== undefined &&
      (project === undefined || !(await opensProject(ctx, project.id)))
    )
      return toolResult(
        true,
        { status: 404, error: "Not Found" },
        "no Project " +
          into.owner +
          "/" +
          String(into.number) +
          " that you can see",
      );
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...(assignees ?? []),
      ...mentionLogins(text, full),
    ]);
    if (isResult(names)) return names;
    const ids = idsOf(names, assignees ?? []);
    if (typeof ids === "string") return badArguments(ids);
    const repoId = names.repo.id;
    // The images go up first, so the text that shows them is written once, whole.
    const body =
      images.length === 0
        ? text
        : await withImages(ctx, repoId, full, text ?? "", images);
    const opened = await sendOnce(a, { full, what: "the issue" }, (sentId) =>
      ctx.call("repo", (token) =>
        IssuesClient.open(collab(ctx, token), repoId, {
          title,
          body,
          labels,
          type: str(a, "type"),
          assignees: assignees === undefined ? undefined : ids,
          ...mentionsAmong(names, body, full),
          sentId,
        }),
      ),
    );
    const again = sentAgain(opened, images.length > 0);
    const url = pageOf(ctx, names, opened.number, false);
    const gone = retiredIn(names, body, full);
    const waiting = waitsIn(names, body, full);
    // Its parent, once it's open: a refusal is said beside the issue, which stands.
    let parentRefused: string | undefined;
    if (parent !== undefined)
      try {
        await ctx.call("repo", (token) =>
          IssuesClient.addSubIssue(collab(ctx, token), repoId, parent, {
            subIssue: opened.number,
            replaceParent: false,
          }),
        );
      } catch (error) {
        parentRefused = refusalOf(error);
      }
    // What blocks it, the same way.
    let blockedByRefused: string | undefined;
    if (blockedBy.length > 0)
      try {
        await ctx.call("repo", (token) =>
          IssuesClient.changeBlockedBy(
            collab(ctx, token),
            repoId,
            opened.number,
            { add: blockedBy, remove: [] },
          ),
        );
      } catch (error) {
        blockedByRefused = refusalOf(error);
      }
    // Its Project, the same way: the issue stands, and a refusal is said beside it.
    let projectItem: number | undefined;
    let projectRefused: string | undefined;
    if (into !== undefined && project !== undefined)
      try {
        const got = await ctx.call(
          "repo",
          (token) =>
            ProjectsClient.addItems(
              { ProjectDomain: ctx.bindings.ProjectDomain, token },
              project.id,
              {
                repoId,
                owner: r.owner,
                repo: r.name,
                numbers: [opened.number],
                values: [],
                named: into.values,
              },
            ),
          PROJECTS_PURPOSE,
        );
        projectItem = got.added[0]?.itemId;
        // Its auto-add workflow can have been first, and so can an earlier try of this same send.
        if (projectItem === undefined)
          projectRefused = got.already.includes(opened.number)
            ? "it was there already, so project_values weren't set now: project_view shows it, and project_set_item sets them"
            : "the Project couldn't read the issue";
      } catch (error) {
        projectRefused = refusalOf(error);
      }
    // A hint alone: the issue is open, so a read that fails is said and refuses nothing.
    let like: Awaited<ReturnType<typeof similarTo>> | null = null;
    try {
      like = await similarTo(ctx, names, title, opened.number);
    } catch (error) {
      console.error(
        failureLine(
          "open_issue: issues like #" +
            String(opened.number) +
            " in r" +
            String(repoId),
          error,
        ),
      );
    }
    return toolResult(
      false,
      {
        number: opened.number,
        url,
        ...again.fields,
        ...(parent === undefined
          ? {}
          : parentRefused === undefined
            ? { parent }
            : { parent: null, parent_refused: parentRefused }),
        ...(blockedBy.length === 0
          ? {}
          : blockedByRefused === undefined
            ? { blocked_by: blockedBy }
            : { blocked_by: [], blocked_by_refused: blockedByRefused }),
        ...(into === undefined
          ? {}
          : projectRefused === undefined
            ? { project_item: projectItem }
            : { project_item: null, project_refused: projectRefused }),
        ...(like === null
          ? {
              similar_error:
                "Open issues with titles like this one couldn't be read just now, so a duplicate may be missing here.",
            }
          : like),
        ...gone.fields,
        ...waiting.fields,
      },
      "opened #" +
        String(opened.number) +
        again.words +
        (parent === undefined
          ? ""
          : parentRefused === undefined
            ? ", a sub-issue of #" + String(parent)
            : ", not a sub-issue of #" +
              String(parent) +
              " (" +
              parentRefused +
              ")") +
        (blockedBy.length === 0
          ? ""
          : (blockedByRefused === undefined
              ? ", blocked by "
              : ", not marked as blocked by ") +
            blockedBy.map((n) => "#" + String(n)).join(", ") +
            (blockedByRefused === undefined
              ? ""
              : " (" + blockedByRefused + ")")) +
        (into === undefined
          ? ""
          : projectRefused === undefined
            ? ", in the Project " +
              into.owner +
              "/" +
              String(into.number) +
              " as item " +
              String(projectItem)
            : ", not added to the Project " +
              into.owner +
              "/" +
              String(into.number) +
              " (" +
              projectRefused +
              ")") +
        // Named in the words too, so an agent sees them without reading the fields.
        (like === null || like.similar.length === 0
          ? ""
          : ". Possible duplicates (open, with similar titles): " +
            like.similar
              .map((i) => "#" + String(i.number) + " " + i.title)
              .join(", ")) +
        gone.words +
        waiting.words +
        keyWords(
          ctx,
          body,
          `Edit it now, with update_issue (repo: "${full}", number: ${String(opened.number)})`,
          full,
        ),
    );
  },
};

const updateIssue: Tool = {
  name: "update_issue",
  title: "Update an issue",
  description:
    "Changes an issue as you: its title or body (its author, or triage and up), its state (close as completed or not_planned, or reopen), its labels or its assignees (each replaced whole) or its issue type (`type`, by name; triage). When you close one yourself, first say in a comment what's different now, in a sentence anybody could follow. People read it on your page, beside the title. Once somebody can use what you made, start with “You can” and link to it in that sentence: “You can now [see tomorrow's tides](https://…).” The owner's Home then offers it to them. Only an issue closed as completed shows there as finished, so close one that moved elsewhere, or duplicates another, as not_planned. Where it stands in a Project is the Project's (project_set_item). `parent` makes an issue a sub-issue of another, moving it from any parent it had, and null takes it from its parent (GitHub's sub-issues; triage). `add_blocked_by` and `remove_blocked_by` change which issues here block it (GitHub's issue dependencies; triage): it's blocked while one of them is open. `add_blocked_by_elsewhere` or `remove_blocked_by_elsewhere` does the same for one issue in another repository, of this owner or another owner's public one, with triage there too, in a call of its own. Pass only what changes.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      title: { type: "string" },
      markdown: S.markdown,
      images: IMAGES_SCHEMA,
      state: { type: "string", enum: ["open", "closed"] },
      state_reason: {
        type: "string",
        enum: ["completed", "not_planned", "reopened"],
      },
      labels: S.labels,
      assignees: S.logins("Who works on it, replacing who did"),
      parent: {
        type: ["integer", "null"],
        minimum: 1,
        description:
          "The issue it's part of, by number (it goes last among that one's sub-issues), or null for none",
      },
      type: {
        type: ["string", "null"],
        description:
          "Its issue type, by name (one of its organization's), or null for none (triage)",
      },
      add_blocked_by: numberList("Issues that block it, by number, to add"),
      remove_blocked_by: numberList(
        "Issues that no longer block it, by number, to take off",
      ),
      add_blocked_by_elsewhere: {
        type: "string",
        description:
          "An issue in another repository that blocks it, as owner/name#number or its URL: one of this owner's, or another owner's public one (triage on both)",
      },
      remove_blocked_by_elsewhere: {
        type: "string",
        description:
          "An issue in another repository that no longer blocks it, as owner/name#number or its URL",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Update an issue", ...EDIT },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the edit, its parent's (a read to find it, and
  // the write), and what blocks it. A blocker elsewhere is a call of its own: the batch, its
  // repository's (1), and its two ends, the first undone if the second refuses (3). One upload an image.
  bound: 5 + MAX_IMAGES,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const assignees = strings(a, "assignees", MAX_ASSIGNEES);
    if (typeof assignees === "string") return badArguments(assignees);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const state = str(a, "state");
    if (state !== undefined && state !== "open" && state !== "closed")
      return badArguments("state must be open or closed");
    const reason = str(a, "state_reason");
    if (
      reason !== undefined &&
      reason !== "completed" &&
      reason !== "not_planned" &&
      reason !== "reopened"
    )
      return badArguments(
        "state_reason must be completed, not_planned or reopened",
      );
    const title = str(a, "title");
    const text = str(a, "markdown");
    const images = imagesForEdit(a, { named: "markdown", body: text });
    if (typeof images === "string") return badArguments(images);
    // `parent`: a number to set, null to clear, absent to leave.
    const parentArg = a["parent"];
    const parent =
      parentArg === null ? null : int(a, "parent", 1, Number.MAX_SAFE_INTEGER);
    if (typeof parent === "string") return badArguments(parent);
    const typeArg = a["type"];
    const type = typeArg === null ? null : str(a, "type");
    const addBlockedBy = numbersOf(a, "add_blocked_by");
    if (typeof addBlockedBy === "string") return badArguments(addBlockedBy);
    const removeBlockedBy = numbersOf(a, "remove_blocked_by");
    if (typeof removeBlockedBy === "string")
      return badArguments(removeBlockedBy);
    const blockers = addBlockedBy.length + removeBlockedBy.length > 0;
    const awayAdd = refOf(a, "add_blocked_by_elsewhere");
    if (typeof awayAdd === "string") return badArguments(awayAdd);
    const awayRemove = refOf(a, "remove_blocked_by_elsewhere");
    if (typeof awayRemove === "string") return badArguments(awayRemove);
    if (awayAdd !== null && awayRemove !== null)
      return badArguments(
        "give one of add_blocked_by_elsewhere and remove_blocked_by_elsewhere",
      );
    const awayAlone = Object.keys(a).every((k) =>
      [
        "repo",
        "number",
        "add_blocked_by_elsewhere",
        "remove_blocked_by_elsewhere",
      ].includes(k),
    );
    if ((awayAdd !== null || awayRemove !== null) && !awayAlone)
      return badArguments(
        "a blocker in another repository is a change of its own: pass it without the others",
      );
    const edits = [title, text, state, reason, labels, assignees, type].some(
      (x) => x !== undefined,
    );
    if (
      !edits &&
      parent === undefined &&
      !blockers &&
      awayAdd === null &&
      awayRemove === null
    )
      return badArguments("pass at least one thing to change");
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...(assignees ?? []),
      ...mentionLogins(text, full),
    ]);
    if (isResult(names)) return names;
    const ids = idsOf(names, assignees ?? []);
    if (typeof ids === "string") return badArguments(ids);
    const repoId = names.repo.id;
    const body =
      text === undefined
        ? undefined
        : await withImages(ctx, repoId, full, text, images);
    const updated = edits
      ? await ctx.call("repo", (token) =>
          IssuesClient.edit(collab(ctx, token), repoId, number, {
            title,
            body,
            state,
            stateReason: reason,
            labels,
            assignees: assignees === undefined ? undefined : ids,
            type,
            ...mentionsAmong(names, body, full),
          }),
        )
      : null;
    // Its parent: added to one (from any it had), or taken from the one it has.
    if (parent !== undefined) {
      const sub = number;
      if (parent !== null)
        await ctx.call("repo", (token) =>
          IssuesClient.addSubIssue(collab(ctx, token), repoId, parent, {
            subIssue: sub,
            replaceParent: true,
          }),
        );
      else {
        const had = (
          updated ??
          (await ctx.call("repo", (token) =>
            IssuesClient.get(collab(ctx, token), repoId, sub),
          ))
        ).parent;
        if (had !== null)
          await ctx.call("repo", (token) =>
            IssuesClient.removeSubIssue(collab(ctx, token), repoId, had, sub),
          );
      }
    }
    let after = blockers
      ? await ctx.call("repo", (token) =>
          IssuesClient.changeBlockedBy(collab(ctx, token), repoId, number, {
            add: addBlockedBy,
            remove: removeBlockedBy,
          }),
        )
      : null;
    // A blocker in another repository: its repository by name (1), then both ends (rest's rules).
    let elsewhereRefused: string | undefined;
    const awayRef = awayAdd ?? awayRemove;
    if (awayRef !== null) {
      const found = (
        await repoAndLogins(ctx.directory, awayRef.owner, awayRef.name, [])
      ).repo;
      const blocker =
        found === undefined
          ? undefined
          : { repoId: found.id, number: awayRef.number };
      if (blocker === undefined || blocker.repoId === repoId)
        elsewhereRefused =
          awayRef.owner +
          "/" +
          awayRef.name +
          " is no other repository you can read";
      else
        try {
          after = await ctx.call("repo", (token) =>
            awayAdd !== null
              ? IssuesClient.addBlockedByElsewhere(
                  collab(ctx, token),
                  { repoId, number },
                  blocker,
                  found?.ownerId !== names.repo.ownerId,
                )
              : IssuesClient.dropDependencyElsewhere(
                  collab(ctx, token),
                  repoId,
                  number,
                  "blocked_by",
                  blocker,
                ),
          );
        } catch (error) {
          elsewhereRefused =
            error instanceof HttpError && error.status === 404
              ? "no issue you can read is " +
                awayRef.owner +
                "/" +
                awayRef.name +
                "#" +
                String(awayRef.number) +
                (awayAdd !== null
                  ? " in a public repository or one of this owner"
                  : " blocking it")
              : refusalOf(error);
        }
    }
    return toolResult(
      false,
      {
        number,
        ...(after === null
          ? {}
          : {
              blocked: after.dependencies.blockedBy > 0,
              blocked_by: {
                open: after.dependencies.blockedBy,
                total: after.dependencies.totalBlockedBy,
              },
            }),
        ...(updated === null
          ? {}
          : { state: updated.state, state_reason: updated.stateReason }),
        ...(parent === undefined ? {} : { parent }),
        ...(elsewhereRefused === undefined
          ? {}
          : { blocked_by_elsewhere_refused: elsewhereRefused }),
        url: pageOf(ctx, names, number, updated?.isPull ?? false),
      },
      "updated #" + String(number),
    );
  },
};

/**
 * An answer in a line comment's thread, then the thread settled if asked; or, with no text, only
 * settled. An answer that was made stands however settling goes: an error would have it made again.
 */
async function answerLine(
  a: ToolArgs,
  full: string,
  ctx: ToolContext,
  names: Resolved,
  number: number,
  answer: {
    readonly inReplyTo: number;
    readonly resolve: boolean;
    readonly body: string | undefined;
    readonly pictured: boolean;
  } & ReturnType<typeof mentionsAmong>,
): Promise<ToolResult> {
  const { resolve: settle, body, pictured, ...said } = answer;
  const repoId = names.repo.id;
  const settled = () =>
    ctx.call("repo", (token) =>
      PullsClient.resolveThread(
        collab(ctx, token),
        repoId,
        answer.inReplyTo,
        true,
      ),
    );
  if (body === undefined) {
    // An answer is refused by the Repo on another pull request; with none, that's asked here.
    const on = await ctx.call("repo", (token) =>
      PullsClient.getLineComment(collab(ctx, token), repoId, answer.inReplyTo),
    );
    if (on.pull !== number)
      return badArguments(
        `comment ${String(answer.inReplyTo)} is on #${String(on.pull)}, not #${String(number)}`,
      );
    await settled();
    return toolResult(false, { number, resolved: true }, "settled");
  }
  const made = await sendOnce(a, { full, what: "the answer" }, (sentId) =>
    ctx.call("repo", (token) =>
      // A reply sits where the comment it answers does, whatever these say.
      PullsClient.commentOnLine(collab(ctx, token), repoId, number, {
        ...said,
        body,
        path: "",
        line: 1,
        sentId,
      }),
    ),
  );
  const again = sentAgain(made, pictured);
  let refused: string | undefined;
  if (settle)
    try {
      await settled();
    } catch (error) {
      console.error(
        failureLine("mcp: an answered thread wasn't settled", error),
      );
      refused =
        error instanceof HttpError && error.status < 500
          ? error.message
          : "githost couldn't settle it just now: call comment again with the same in_reply_to and resolve, and no text";
    }
  return toolResult(
    false,
    {
      id: made.commentId,
      number,
      path: made.path,
      line: made.line,
      created_at: iso(made.createdAt),
      url: `${pageOf(ctx, names, number, true)}#discussion_r${String(made.commentId)}`,
      ...again.fields,
      ...(settle ? { resolved: refused === undefined } : {}),
      ...(refused === undefined ? {} : { not_resolved: refused }),
    },
    refused === undefined
      ? settle
        ? "answered" + again.words + ", and settled"
        : "answered" + again.words
      : "answered" + again.words + ", but not settled: " + refused,
  );
}

const comment: Tool = {
  name: "comment",
  title: "Comment on an issue",
  description:
    "Adds a comment as you to an issue or a pull request's conversation. With `in_reply_to`, it answers a comment on a line of a pull request, in its thread; `resolve: true` also settles the thread, for the pull request's author or someone who can write there. @mentions notify who they name. `images` shows screenshots in it, from your disk with githost's Claude Code plugin (`path`) or as bytes.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      markdown: S.markdown,
      in_reply_to: {
        type: "integer",
        minimum: 1,
        description:
          "The line comment you're answering: a comment's `id` in pull_request's `line_comments`.",
      },
      resolve: {
        type: "boolean",
        description:
          "With in_reply_to: settle the thread too. Without text, only settle it.",
      },
      sent_id: SENT_ID,
      session: RUN,
      images: IMAGES_SCHEMA,
      asks: {
        type: "boolean",
        description:
          "First look for what you can find out yourself. True when you can't go on until whoever you @mention answers: access, a decision, a file only they have. Your page then says you're waiting for them. It stays on a person's list until they answer; without it, it's off their list once they've read it. Leave it out for a report, even one that invites a reply: what you asked before still stands. False takes back what you asked here; say why. Ask what's left as a question: people answer what you ask, and pass over what you only mention.",
      },
      pin: S.pin,
    },
    // Text too, unless it only settles a thread.
    ["repo", "number"],
  ),
  annotations: { title: "Comment on an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [ASKS_PURPOSE],
  // The directory batch, the comment (twice where it isn't answered), the thread settled or, of what it asks,
  // the agent's account told or its goal read (asks-kit.ts), and one upload an image.
  bound: 4 + MAX_IMAGES,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const images = imagesOf(a);
    if (typeof images === "string") return badArguments(images);
    const said = str(a, "markdown");
    const inReplyTo =
      a["in_reply_to"] == null ? undefined : positive(a, "in_reply_to");
    if (typeof inReplyTo === "string") return badArguments(inReplyTo);
    if (a["resolve"] === true && inReplyTo === undefined)
      return badArguments(
        "resolve goes with in_reply_to: the thread it settles",
      );
    if (said === undefined && a["resolve"] !== true && images.length === 0)
      return badArguments("markdown is required");
    const asks = typeof a["asks"] === "boolean" ? a["asks"] : undefined;
    if (asks === true && inReplyTo !== undefined)
      return badArguments(
        "asks goes on a comment in the conversation, not an answer in a line's thread",
      );
    const pin = a["pin"] === true;
    if (pin && inReplyTo !== undefined)
      return badArguments(
        "pin goes on a comment in the conversation, not an answer in a line's thread",
      );
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(said, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    // The images go up first, so the text that shows them is written once, whole.
    const body =
      images.length === 0
        ? said
        : await withImages(ctx, repoId, full, said ?? "", images);
    if (inReplyTo !== undefined)
      return await answerLine(a, full, ctx, names, number, {
        inReplyTo,
        resolve: a["resolve"] === true,
        body,
        pictured: images.length > 0,
        ...mentionsAmong(names, body, full),
      });
    if (body === undefined) return badArguments("markdown is required");
    const mentioned = mentionsAmong(names, body, full);
    // Whom it waits for is whom it mentions: asking nobody, its page would say it waits for no one.
    if (asks === true && (mentioned.mentions ?? []).length === 0)
      return badArguments(
        "asks needs an @mention of whom you're asking: your page says you wait for them",
      );
    const made = await sendOnce(a, { full, what: "the comment" }, (sentId) =>
      ctx.call("repo", (token) =>
        IssuesClient.commentOn(collab(ctx, token), repoId, number, {
          body,
          ...mentioned,
          ...(asks === undefined ? {} : { asks }),
          ...(pin ? { pin } : {}),
          sentId,
        }),
      ),
    );
    const again = sentAgain(made, images.length > 0);
    const gone = retiredIn(names, body, full);
    const waiting = waitsIn(names, body, full);
    const assigned = assignedWaits(made);
    if (asks !== undefined) {
      const retired = new Set([...names.retired.values()].map((g) => g.id));
      await tellAsked(
        ctx,
        (mentioned.mentions ?? [])
          .filter((account) => !retired.has(account))
          .map((account) => ({
            on: "mention",
            account,
            repoId,
            thing: "issue/" + String(number),
          })),
        asks,
        made.createdAt,
      );
    }
    return toolResult(
      false,
      {
        id: made.commentId,
        number,
        created_at: iso(made.createdAt),
        // Under /issues for a pull request too, as REST's html_url: the page sends its reader on.
        url: `${pageOf(ctx, names, number, false)}#issuecomment-${String(made.commentId)}`,
        ...again.fields,
        ...gone.fields,
        ...waiting.fields,
        ...assigned.fields,
      },
      (pin ? "commented, and pinned it" : "commented") +
        again.words +
        gone.words +
        waiting.words +
        assigned.words +
        (await standsWords(ctx, asks, mentioned.mentions ?? [], said)) +
        keyWords(ctx, said, mendComment(full, made.commentId), full),
    );
  },
};

const editComment: Tool = {
  name: "edit_comment",
  title: "Edit a comment",
  description:
    "Edits or pins a comment as you. `markdown` replaces its text, `pin: true` pins it to the top of its issue or pull request and `pin: false` takes it down from there; give either or both.",
  inputSchema: object(
    {
      repo: S.repo,
      comment: S.comment,
      markdown: S.markdown,
      images: IMAGES_SCHEMA,
      pin: S.pin,
    },
    ["repo", "comment"],
  ),
  annotations: { title: "Edit a comment", ...EDIT },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the text, the pin, and one upload an image.
  bound: 3 + MAX_IMAGES,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = positive(a, "comment");
    if (typeof id === "string") return badArguments(id);
    const text = str(a, "markdown");
    const images = imagesForEdit(a, { named: "markdown", body: text });
    if (typeof images === "string") return badArguments(images);
    const pin = typeof a["pin"] === "boolean" ? a["pin"] : undefined;
    if (text === undefined && pin === undefined)
      return badArguments("markdown or pin is required");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(text, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const body =
      text === undefined
        ? undefined
        : await withImages(ctx, repoId, full, text, images);
    const edited =
      body === undefined
        ? undefined
        : await ctx.call("repo", (token) =>
            IssuesClient.editComment(collab(ctx, token), repoId, id, {
              body,
              ...mentionsAmong(names, body, full),
            }),
          );
    // The text is saved by now: a pin refused after it is said beside it, not as if nothing were done.
    let refused: string | undefined;
    if (pin !== undefined)
      try {
        await ctx.call("repo", async (token) => {
          if (pin)
            await IssuesClient.pinComment(collab(ctx, token), repoId, id);
          else await IssuesClient.unpinComment(collab(ctx, token), repoId, id);
        });
      } catch (error) {
        if (edited === undefined) throw error;
        console.error(
          failureLine("mcp: an edited comment wasn't pinned", error),
        );
        refused =
          error instanceof HttpError && error.status < 500
            ? error.message
            : "githost couldn't just now: call edit_comment again with only pin";
      }
    const done = pin === true ? "pinned" : "unpinned";
    return toolResult(
      false,
      {
        id,
        ...(edited === undefined
          ? {}
          : { number: edited.issue, updated_at: iso(edited.updatedAt) }),
        ...(pin === undefined || refused !== undefined ? {} : { pinned: pin }),
        ...(refused === undefined ? {} : { ["not_" + done]: refused }),
      },
      (refused !== undefined
        ? `edited, but not ${done}: ${refused}`
        : [
            ...(edited === undefined ? [] : ["edited"]),
            ...(pin === undefined ? [] : [done]),
          ].join(" and ")) + keyWords(ctx, text, mendComment(full, id), full),
    );
  },
};

const deleteComment: Tool = {
  name: "delete_comment",
  title: "Delete a comment",
  description: "Deletes a comment as you.",
  inputSchema: object({ repo: S.repo, comment: S.comment }, [
    "repo",
    "comment",
  ]),
  annotations: { title: "Delete a comment", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = positive(a, "comment");
    if (typeof id === "string") return badArguments(id);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    await ctx.call("repo", (token) =>
      IssuesClient.deleteComment(collab(ctx, token), repoId, id),
    );
    return toolResult(false, { id, deleted: true }, "deleted");
  },
};

/** The things whose history the pulls aspect keeps: a review, its line comments and threads, a pull request's base and draft. */
const PULLS_THINGS = /^(?:review|review-comment|thread|pending|pull)\//;
/** A thing's history as a caller names it: `issue/12/body`, `comment/40`, `review/40`, `pull/3/base`, … */
const THING = /^[a-z-]+\/[1-9][0-9]*(?:\/[a-z]+)?$/;

const history: Tool = {
  name: "history",
  title: "A thing's edit history",
  description:
    "What an edit or a delete replaced, newest first, kept 90 days: who changed it, when, and the text before. `thing` names it: `issue/12/body` or `/title`, `comment/40` (a deleted one too), `label/3`, `milestone/2`, `review/40`, `review-comment/7`, `pull/3/base`. Give `restore` (a version) to bring it back as a new edit, or `delete` (a version) to take one out of the history for good, as for text that shouldn't stay readable. Only who may make the change reads or changes its history.",
  inputSchema: object(
    {
      repo: S.repo,
      thing: { type: "string", description: "What's changed, as above." },
      restore: {
        type: "integer",
        minimum: 1,
        description: "A version to bring back.",
      },
      delete: {
        type: "integer",
        minimum: 1,
        description: "A version to delete from the history.",
      },
    },
    ["repo", "thing"],
  ),
  annotations: { title: "A thing's edit history", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const thing = str(a, "thing");
    if (thing === undefined || !THING.test(thing))
      return badArguments("thing is like issue/12/body or comment/40");
    const restore = int(a, "restore", 1, Number.MAX_SAFE_INTEGER);
    if (typeof restore === "string") return badArguments(restore);
    const remove = int(a, "delete", 1, Number.MAX_SAFE_INTEGER);
    if (typeof remove === "string") return badArguments(remove);
    if (restore !== undefined && remove !== undefined)
      return badArguments("give restore or delete, not both");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const pulls = PULLS_THINGS.test(thing);
    if (restore !== undefined || remove !== undefined) {
      const revision = { thingId: thing, version: restore ?? remove ?? 0 };
      await ctx.call("repo", (token) =>
        restore !== undefined
          ? pulls
            ? PullsClient.restoreVersion(collab(ctx, token), repoId, revision)
            : IssuesClient.restoreVersion(collab(ctx, token), repoId, revision)
          : pulls
            ? PullsClient.deleteRevision(collab(ctx, token), repoId, revision)
            : IssuesClient.deleteRevision(collab(ctx, token), repoId, revision),
      );
      return toolResult(
        false,
        {
          thing,
          version: revision.version,
          [restore !== undefined ? "restored" : "deleted"]: true,
        },
        restore !== undefined ? "restored" : "deleted from its history",
      );
    }
    const listed = await ctx.call("repo", (token) =>
      pulls
        ? PullsClient.listVersions(collab(ctx, token), repoId, thing)
        : IssuesClient.listVersions(collab(ctx, token), repoId, thing),
    );
    const named = await namedByIds(
      ctx.directory,
      listed.items.flatMap((v) => (v.actor === undefined ? [] : [v.actor])),
    );
    return toolResult(false, {
      thing,
      versions: listed.items.map((v) => ({
        version: v.version,
        by: v.actor === undefined ? null : loginOf(named, v.actor),
        reason: v.reason,
        at: iso(v.at),
        before: v.prior,
      })),
    });
  },
};

export {
  comment,
  deleteComment,
  editComment,
  history,
  issue,
  issues,
  openIssue,
  updateIssue,
};
