// GitHub's Projects for agents (docs/api/projects-v2.md): find a Project, read a view of it, add
// work to it, set an item's fields, and save a view, each through the Project's own routes on
// S(mcp, projects) for the caller's seal, so the Project decides who may, as it does for api's
// GraphQL. Fields, options and iterations are named as people see them: a tool resolves the names
// against the Project's fields, read in the same call that reads or before the one that writes.
//
// Each call is a fixed number of subrequests, whatever the Project holds: the directory (one read,
// or a batch), and one or two calls to the Project. A view's items come a page at a time.
import {
  accountByLogin,
  accountsByLogins,
  agentsByLogins,
} from "@githost/directory/read";
import {
  listAfter,
  listCursor,
  listedProjects,
  MAX_PROJECTS_PAGE,
  NEWEST_NUMBER,
  projectByNumber,
  type DirectoryProject,
  type ListScope,
  type ProjectsSeen,
} from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import type * as Projects from "@githost/repo/projects";
import * as TenantClient from "@githost/repo/tenant";
import {
  COLLAB_PURPOSE,
  EDIT,
  WRITE_ONCE,
  noRepository,
  reads,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  READ,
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

const PROJECTS_PURPOSE = "projects";
/** A view's page of items: the Project's own most. */
const MAX_ITEMS = 100;
/** The most issues one add takes (the Project's MAX_BATCH_ADD, by type only). */
const MAX_BATCH: typeof Projects.MAX_BATCH_ADD = 50;

const S = {
  owner: {
    type: "string",
    description: "The Project's owner: a person's or an organization's login.",
  },
  number: {
    type: "integer",
    minimum: 1,
    description: "The Project's number under its owner (from `projects`).",
  },
  item: {
    type: "integer",
    minimum: 1,
    description: "The item's id in the Project (from `project_view`).",
  },
  field: {
    type: "string",
    description: "A field's name, as the Project shows it.",
  },
} as const;

const access = (ctx: ToolContext, token: string): Projects.ProjectAccess => ({
  ProjectDomain: ctx.bindings.ProjectDomain,
  token,
});

const notFound = (what: string): ToolResult =>
  toolResult(true, { status: 404, error: "Not Found" }, what);

/** The Project an owner's login and number name: one directory read. */
async function located(
  ctx: ToolContext,
  a: ToolArgs,
): Promise<DirectoryProject | ToolResult> {
  const owner = str(a, "owner");
  const number = int(a, "number", 1, Number.MAX_SAFE_INTEGER);
  if (owner === undefined || typeof number !== "number")
    return badArguments(
      typeof number === "string" ? number : "give owner and number",
    );
  const found = await projectByNumber(ctx.directory, owner, number);
  return (
    found ??
    notFound("no Project " + owner + "/" + String(number) + " you can see")
  );
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNames = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const isResult = (x: unknown): x is ToolResult => isObject(x) && "content" in x;

/** A draft's assignees, by login: people and agents (owner/name). */
const ASSIGNEES = {
  type: "array",
  items: { type: "string" },
  maxItems: 10,
  description:
    "A draft's assignees, by login (an agent's as owner/name), the whole set: [] takes everyone off.",
} as const;

/**
 * A draft's assignees by login, as a Project names them: the directory's people and agents, one read
 * each (2, together). A login that's no one, or an organization, is the caller's to fix.
 */
async function assigneesNamed(
  ctx: Parameters<Tool["handler"]>[1],
  logins: readonly string[],
): Promise<Projects.ProjectPerson[] | ToolResult> {
  if (logins.length === 0) return [];
  const [people, agents] = await Promise.all([
    accountsByLogins(
      ctx.directory,
      logins.filter((l) => !l.includes("/")),
    ),
    agentsByLogins(
      ctx.directory,
      logins.filter((l) => l.includes("/")),
    ),
  ]);
  const named: Projects.ProjectPerson[] = [];
  for (const login of logins) {
    const agent = agents.get(login.toLowerCase());
    const account = people.get(login.toLowerCase());
    if (agent !== undefined)
      named.push({ id: agent.id, login: agent.login, type: "Bot" });
    else if (account !== undefined && account.type === "User")
      named.push({ id: account.id, login: account.login, type: "User" });
    else return badArguments(login + " isn't a person or an agent here");
  }
  return named;
}

/** A Project's page, under its owner. */
const projectPage = (
  ctx: ToolContext,
  p: DirectoryProject | Projects.ProjectVal,
) =>
  ctx.links +
  (p.ownerType === "Organization" ? "/orgs/" : "/users/") +
  encodeURIComponent(p.ownerLogin) +
  "/projects/" +
  String(p.number);

// ---- fields by name ----

/** A field by its name, without regard to case: the field, or the message naming the Project's. */
function fieldNamed(
  fields: readonly Projects.FieldVal[],
  name: string,
): Projects.FieldVal | string {
  const f = fields.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return (
    f ??
    "no field " +
      JSON.stringify(name) +
      " in this Project: its fields are " +
      fields.map((x) => x.name).join(", ")
  );
}

/** A field as an agent reads it: its name and kind, and the names it takes. */
const fieldBrief = (f: Projects.FieldVal) => ({
  name: f.name,
  type: f.dataType,
  ...(f.options.length > 0 ? { options: f.options.map((o) => o.name) } : {}),
  ...(f.iteration === null
    ? {}
    : {
        iterations: f.iteration.iterations.map((i) => ({
          title: i.title,
          start: i.startDate,
          days: i.duration,
        })),
      }),
});

/** A value as project_view gives it: the item's own, or one a built-in field reads off its content. */
type ValueOut =
  | string
  | number
  | readonly string[]
  | readonly { readonly login: string; readonly review: string }[]
  | readonly { readonly number: number; readonly state: string }[]
  | { readonly completed: number; readonly total: number };

/**
 * An item's values by field name, options and iterations by theirs; and, for an issue or pull
 * request, what its built-in fields read off it (as GitHub's fieldValueByName gives them): a pull
 * request's Reviewers and an issue's Linked pull requests, its Milestone, Parent issue and Sub-issues
 * progress, each under the field's name on this Project. Title, Assignees, Labels and Repository are
 * the item's own keys already.
 */
function valuesOf(
  fields: readonly Projects.FieldVal[],
  item: Projects.ItemVal,
): Record<string, ValueOut> {
  const out: Record<string, ValueOut> = {};
  for (const v of item.values) {
    const f = fields.find((x) => x.fieldId === v.fieldId);
    if (f === undefined) continue;
    out[f.name] =
      v.kind === "text"
        ? v.text
        : v.kind === "number"
          ? v.number
          : v.kind === "date"
            ? v.date
            : v.kind === "option"
              ? (f.options.find((o) => o.id === v.optionId)?.name ?? v.optionId)
              : v.kind === "options"
                ? f.options
                    .filter((o) => v.optionIds.includes(o.id))
                    .map((o) => o.name)
                : (f.iteration?.iterations.find((i) => i.id === v.iterationId)
                    ?.title ?? v.iterationId);
  }
  const c = item.content;
  if (c.type !== "Issue" && c.type !== "PullRequest") return out;
  const facts = c.facts;
  for (const f of fields) {
    const v = builtIn(f.dataType, facts);
    if (v !== undefined) out[f.name] = v;
  }
  return out;
}

/** What a built-in field reads off an issue or pull request; undefined when it holds nothing. */
function builtIn(
  type: Projects.FieldVal["dataType"],
  facts: Projects.ContentFacts,
): ValueOut | undefined {
  switch (type) {
    case "REVIEWERS": {
      const people = facts.reviewers.map((r) => ({
        login: r.person.login,
        review: r.word,
      }));
      return people.length === 0 ? undefined : people;
    }
    case "LINKED_PULL_REQUESTS": {
      const pulls = facts.linkedPulls.map((p) => ({
        number: p.number,
        state: p.merged
          ? "merged"
          : p.draft && p.state === "open"
            ? "draft"
            : p.state,
      }));
      return pulls.length === 0 ? undefined : pulls;
    }
    case "MILESTONE":
      return facts.milestone?.title;
    case "PARENT_ISSUE":
      return facts.parent === null ? undefined : facts.parent;
    case "SUB_ISSUES_PROGRESS":
      return facts.subIssues.total === 0 ? undefined : facts.subIssues;
    default:
      return undefined;
  }
}

/** What a read says while some of the items' owners are left to check: no rows isn't no items. */
const STILL_CHECKING =
  "still checking which items you can read, so none are listed yet. This isn't an empty answer: call again with `after` set to `next`.";

/** An item as an agent reads it: what it is, its state and people, and its values. */
function itemBrief(fields: readonly Projects.FieldVal[], i: Projects.ItemVal) {
  const c = i.content;
  const what =
    c.type === "DraftIssue"
      ? { type: "draft", title: c.draft.title }
      : c.type === "Redacted"
        ? c.unasked === true
          ? {
              type: "unchecked",
              why: "whether you can read its repository couldn't be checked just now: read it again",
            }
          : { type: "redacted" }
        : {
            type: c.type === "PullRequest" ? "pull_request" : "issue",
            repo: c.facts.owner + "/" + c.facts.repo,
            number: c.facts.number,
            title: c.facts.title,
            state: c.facts.merged ? "merged" : c.facts.state,
            assignees: c.facts.assignees.map((p) => p.login),
            labels: c.facts.labels.map((l) => l.name),
          };
  return {
    item: i.itemId,
    ...what,
    ...(i.archivedAt === null ? {} : { archived: true }),
    values: valuesOf(fields, i),
  };
}

// ---- projects ----

const projects: Tool = {
  name: "projects",
  title: "Projects",
  description:
    "GitHub's Projects (the database kind: fields, items and views) that you can see, open and closed: an owner's (`owner`, a person's or an organization's login) or those linked to a repository (`repo`), newest first, with how many are open and closed. Each with its owner, number, title and counts; read one with project_view. `query` matches titles; `before` pages (the `next` of the page before).",
  inputSchema: object(
    {
      owner: S.owner,
      repo: { type: "string", description: 'A repository, "owner/name".' },
      query: { type: "string", description: "Words its title holds." },
      before: {
        type: "string",
        description: "The next page: the `next` of the one before.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_PROJECTS_PAGE },
    },
    [],
  ),
  annotations: { title: "Projects", ...READ },
  purpose: PROJECTS_PURPOSE,
  otherPurposes: [COLLAB_PURPOSE],
  // The owner or repository from the directory (1); whether the caller reads the repository (1);
  // the owner's Tenant for whether its private ones show (1), unless the caller is the owner; the
  // page with its counts from the directory (1).
  bound: 4,
  write: false,
  async handler(a, ctx) {
    const owner = str(a, "owner");
    const repo = a["repo"] === undefined ? undefined : repoName(a);
    if (typeof repo === "string") return badArguments(repo);
    if ((owner === undefined) === (repo === undefined))
      return badArguments("give owner or repo, one of them");
    const raw = str(a, "before");
    const before = raw === undefined ? undefined : listAfter(raw);
    // A number (a Project's) is refused too, never read as the first page.
    if (before === "invalid" || typeof a["before"] === "number")
      return badArguments("before must be the `next` of the page before");
    const limit = int(a, "limit", 1, MAX_PROJECTS_PAGE);
    if (typeof limit === "string") return badArguments(limit);
    let ownerId: number;
    let scope: ListScope;
    if (repo === undefined) {
      const account = await accountByLogin(ctx.directory, owner ?? "");
      if (account === undefined) return notFound("no account " + String(owner));
      ownerId = account.id;
      scope = { owner: ownerId };
    } else {
      const names = await resolve(ctx, repo.owner, repo.name, []);
      if (isResult(names)) return names;
      const r = names.repo;
      if (!(await reads(ctx, r.id)))
        return noRepository(repo.owner + "/" + repo.name);
      ownerId = r.ownerId;
      scope = { repo: r.id };
    }
    const page = await listedProjects(
      ctx.directory,
      scope,
      await seenBy(ctx, ownerId),
      {
        query: str(a, "query") ?? "",
        // Open and closed together, newest number first.
        closed: undefined,
        sort: NEWEST_NUMBER,
        first: limit ?? 30,
        after: before,
      },
    );
    const next = page.next === undefined ? null : listCursor(page.next);
    const shown = page.projects;
    return toolResult(
      false,
      {
        projects: shown.map((p) => ({
          owner: p.ownerLogin,
          number: p.number,
          title: p.title,
          ...(p.shortDescription === undefined
            ? {}
            : { description: p.shortDescription }),
          public: p.public,
          closed: p.closed,
          items: p.items,
          url: projectPage(ctx, p),
        })),
        open: page.open,
        closed: page.closed,
        next,
      },
      shown.length === 0
        ? "None you can see."
        : String(shown.length) +
            " of " +
            String(page.open + page.closed) +
            " Projects (" +
            String(page.open) +
            " open, " +
            String(page.closed) +
            " closed)" +
            (next === null ? "." : "; more with before: " + next + "."),
    );
  },
};

/**
 * Which private Projects a list shows the caller: the owner's when the caller isn't outside its
 * Tenant (one call on the caller's seal), and a person's own on a full credential without asking.
 * A fine-grained token stands outside its person's own Tenant, and an agent owns no Projects of its
 * own, so they ask. Another owner's private Project linked to a repository shows only to that owner.
 */
async function seenBy(
  ctx: ToolContext,
  ownerId: number,
): Promise<ProjectsSeen> {
  const p = ctx.principal;
  const viewerId = p.kind === "user" && p.token === null ? p.id : undefined;
  if (viewerId === ownerId) return { viewerId, insideOf: undefined };
  const { standing } = await ctx.call("repo", (token) =>
    TenantClient.standingWith(
      { TenantDomain: ctx.bindings.TenantDomain, token },
      { tenantId: ownerId },
      [],
    ),
  );
  return { viewerId, insideOf: standing === "outside" ? undefined : ownerId };
}

// ---- project_view ----

const projectView: Tool = {
  name: "project_view",
  title: "A Project's view",
  description:
    "Read a Project: its fields (with each single select's options and each iteration), its views, and a page of one view's items in that view's order with its filter applied, each with its values by field name. Archived items are in no view: project_archived lists them. `view` is a view's number (the first view when absent); `after` pages (the `next` of the page before): a page may hold fewer than `limit`, even none, so go on until `next` is null. `total` counts the view's items, or is null for a filtered view, whose pages count only what they hold. With `still_checking` there are no items yet, not none: call again with `next`. An item's `item` is what project_set_item takes.",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      view: {
        type: "integer",
        minimum: 1,
        description: "The view's number; absent: the first view.",
      },
      after: {
        type: "string",
        description: "The next page: the `next` of the one before.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_ITEMS },
    },
    ["owner", "number"],
  ),
  annotations: { title: "A Project's view", ...READ },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the view's page of items with its views and fields (1, and up to 2 more while
  // the items' owners are being checked).
  bound: 4,
  write: false,
  async handler(a, ctx) {
    const viewAsked = int(a, "view", 1, Number.MAX_SAFE_INTEGER);
    if (typeof viewAsked === "string") return badArguments(viewAsked);
    const limit = int(a, "limit", 1, MAX_ITEMS);
    if (typeof limit === "string") return badArguments(limit);
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    // View 0 is the Project's first view.
    const got = await ctx.call("repo", (token) =>
      ProjectsClient.viewItems(access(ctx, token), found.id, viewAsked ?? 0, {
        first: limit ?? 30,
        after: str(a, "after") ?? null,
        texts: false,
        whole: true,
      }),
    );
    const view = got.view;
    const name = (id: number) =>
      got.fields.find((f) => f.fieldId === id)?.name ?? String(id);
    const p = got.project;
    return toolResult(
      false,
      {
        project: {
          owner: p.ownerLogin,
          number: p.number,
          title: p.title,
          description: p.shortDescription,
          closed: p.closedAt !== null,
          url: projectPage(ctx, p),
        },
        fields: got.fields.map(fieldBrief),
        views: got.views.map((v) => ({
          number: v.number,
          name: v.name,
          layout: v.layout,
        })),
        view: {
          number: view.number,
          name: view.name,
          layout: view.layout,
          filter: view.filter,
          fields: view.visibleFields.map(name),
          group_by: view.groupBy.map(name)[0] ?? null,
          column_by: view.verticalGroupBy.map(name)[0] ?? null,
          sort: view.sortBy.map((s) => ({
            field: name(s.fieldId),
            direction: s.direction,
          })),
          slice_by: view.sliceBy === null ? null : name(view.sliceBy),
          sums: {
            fields: view.fieldSums.fields.map(name),
            count: view.fieldSums.count,
          },
          url: projectPage(ctx, p) + "/views/" + String(view.number),
        },
        items: got.page.rows.map((i) => itemBrief(got.fields, i)),
        // A filtered view's page holds what matched among the items it looked at: what matches past
        // it isn't counted (githost#715).
        total: got.unasked || !got.counted ? null : got.page.total,
        next: got.page.after,
        ...(got.unasked ? { still_checking: STILL_CHECKING } : {}),
      },
      p.title +
        " › " +
        view.name +
        ": " +
        (got.unasked
          ? STILL_CHECKING
          : got.counted
            ? String(got.page.rows.length) +
              " of " +
              String(got.page.total) +
              " items" +
              (got.page.after === null ? "." : "; more with after.")
            : String(got.page.rows.length) +
              (got.page.rows.length === 1 ? " item" : " items") +
              " matched on this page" +
              (got.page.after === null ? "." : "; more may match with after.")),
    );
  },
};

// ---- project_archived ----

const projectArchived: Tool = {
  name: "project_archived",
  title: "A Project's archived items",
  description:
    "The items archived on a Project, the latest archived first, each with its values by field name; project_set_item with `archived: false` brings one back to its views. `query` matches words of their titles; `after` pages (the `next` of the page before) until `next` is null. With `still_checking` there are no items yet, not none: call again with `next`. Without `query`, `total` counts every archived item, those in repositories you can't read too (shown as redacted); with it, only those you can read that match.",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      query: { type: "string", description: "Words their titles hold." },
      after: {
        type: "string",
        description: "The next page: the `next` of the one before.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_ITEMS },
    },
    ["owner", "number"],
  ),
  annotations: { title: "A Project's archived items", ...READ },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the page of archived items (1, and up to 2 more while a search's owners are
  // being checked).
  bound: 4,
  write: false,
  async handler(a, ctx) {
    const limit = int(a, "limit", 1, MAX_ITEMS);
    if (typeof limit === "string") return badArguments(limit);
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const got = await ctx.call("repo", (token) =>
      ProjectsClient.archive(access(ctx, token), found.id, {
        query: str(a, "query") ?? "",
        first: limit ?? 30,
        after: str(a, "after"),
        whole: true,
      }),
    );
    const p = got.project;
    return toolResult(
      false,
      {
        project: { owner: p.ownerLogin, number: p.number, title: p.title },
        items: got.page.rows.map((i) => itemBrief(got.fields, i)),
        total: got.unasked ? null : got.page.total,
        next: got.page.after,
        ...(got.unasked ? { still_checking: STILL_CHECKING } : {}),
        url: projectPage(ctx, p) + "/archive",
      },
      p.title +
        ": " +
        (got.unasked
          ? STILL_CHECKING
          : String(got.page.total) +
            " archived" +
            (got.page.after === null ? "." : "; more with after.")),
    );
  },
};

// ---- project_add_item ----

const projectAddItem: Tool = {
  name: "project_add_item",
  title: "Add to a Project",
  description:
    "Add an issue or pull request (`repo` and `issue`, its number) to a Project, or up to 50 of one repository's at once (`repo` and `issues`), or a draft (`title`, and `body` and `assignees`). Answers the item, whose `item` project_set_item takes to set its fields; an issue already in the Project answers the item it is. With `issues`, the items added, the numbers already there, and those that aren't there or you can't read.",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      repo: {
        type: "string",
        description: 'The issue\'s repository, "owner/name".',
      },
      issue: {
        type: "integer",
        minimum: 1,
        description: "The issue's or pull request's number.",
      },
      issues: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        minItems: 1,
        maxItems: MAX_BATCH,
        description: "Several of the repository's issues and pull requests.",
      },
      title: { type: "string", description: "A draft's title." },
      body: { type: "string", description: "A draft's text, in Markdown." },
      assignees: ASSIGNEES,
    },
    ["owner", "number"],
  ),
  annotations: { title: "Add to a Project", ...WRITE_ONCE },
  purpose: PROJECTS_PURPOSE,
  otherPurposes: [COLLAB_PURPOSE],
  // The directory: the issue's repository (1), or a draft's assignees (2), and the Project (1); the
  // Project's add (1).
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const title = str(a, "title");
    const issue = int(a, "issue", 1, Number.MAX_SAFE_INTEGER);
    if (typeof issue === "string") return badArguments(issue);
    const many = a["issues"];
    if (
      many !== undefined &&
      (!Array.isArray(many) ||
        many.length === 0 ||
        many.length > MAX_BATCH ||
        !many.every(
          (n): n is number =>
            typeof n === "number" && Number.isSafeInteger(n) && n > 0,
        ))
    )
      return badArguments(
        "issues is a list of 1 to " + String(MAX_BATCH) + " issue numbers",
      );
    if (many !== undefined && issue !== undefined)
      return badArguments("give issue or issues, not both");
    const draft = title !== undefined;
    if (
      draft ===
      (a["repo"] !== undefined || issue !== undefined || many !== undefined)
    )
      return badArguments(
        "give repo and issue (or issues) for issues and pull requests, or title for a draft",
      );
    const r = draft ? undefined : repoName(a);
    if (typeof r === "string") return badArguments(r);
    if (!draft && issue === undefined && many === undefined)
      return badArguments("give the issue's number");
    // The issue's repository first: whatever the Project says is answered to who reads it.
    const names =
      r === undefined ? undefined : await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    if (names !== undefined && many !== undefined) {
      const { repo } = names;
      const batch = await ctx.call("repo", (token) =>
        ProjectsClient.addItems(access(ctx, token), found.id, {
          repoId: repo.id,
          owner: repo.owner,
          repo: repo.name,
          numbers: many,
          values: [],
          named: [],
        }),
      );
      return toolResult(
        false,
        {
          added: batch.added.map((i) => itemBrief(batch.fields, i)),
          already: batch.already,
          unreadable: batch.unreadable,
          url: projectPage(ctx, batch.project),
        },
        String(batch.added.length) +
          " added to " +
          batch.project.title +
          (batch.already.length === 0
            ? ""
            : "; " + String(batch.already.length) + " already there") +
          (batch.unreadable.length === 0
            ? ""
            : "; " +
              String(batch.unreadable.length) +
              " not there or not yours to read") +
          ".",
      );
    }
    let got: Projects.FramedItem;
    if (names === undefined) {
      const asked = a["assignees"] ?? [];
      if (!isNames(asked)) return badArguments("assignees is a list of logins");
      const assignees = await assigneesNamed(ctx, asked);
      if (isResult(assignees)) return assignees;
      got = await ctx.call("repo", (token) =>
        ProjectsClient.addDraft(access(ctx, token), found.id, {
          title: title ?? "",
          body: str(a, "body") ?? "",
          assignees,
        }),
      );
    } else {
      const { repo } = names;
      got = await ctx.call("repo", (token) =>
        ProjectsClient.addItem(access(ctx, token), found.id, {
          repoId: repo.id,
          owner: repo.owner,
          repo: repo.name,
          number: issue ?? 0,
        }),
      );
    }
    const item = itemBrief(got.fields, got.item);
    return toolResult(
      false,
      { item, url: projectPage(ctx, got.project) },
      "Item " + String(got.item.itemId) + " in " + got.project.title + ".",
    );
  },
};

// ---- project_set_item ----

const projectSetItem: Tool = {
  name: "project_set_item",
  title: "Set a Project item",
  description:
    'Set an item\'s fields on a Project: `values` maps a field\'s name to its value (an option\'s or iteration\'s name, a list of option names for a multi-select, a date YYYY-MM-DD, text or a number), null to clear it, e.g. {"Status": "In Progress", "Points": 3}. `archived` archives or restores it; `after` moves it after another item (0: to the top). A draft\'s `title`, `body` and `assignees` change it.',
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      item: S.item,
      values: {
        type: "object",
        additionalProperties: {
          type: ["string", "number", "array", "null"],
          items: { type: "string" },
        },
        description: "Field name → value, null to clear.",
      },
      archived: { type: "boolean" },
      after: {
        type: "integer",
        minimum: 0,
        description: "The item it goes after; 0 for the top.",
      },
      title: { type: "string", description: "A draft's new title." },
      body: { type: "string", description: "A draft's new text." },
      assignees: ASSIGNEES,
    },
    ["owner", "number", "item"],
  ),
  annotations: { title: "Set a Project item", ...EDIT },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), a draft's assignees (2), the Project's write, which reads the names itself (1).
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const itemId = int(a, "item", 1, Number.MAX_SAFE_INTEGER);
    if (typeof itemId !== "number")
      return badArguments(itemId ?? "give the item");
    const after = int(a, "after", 0, Number.MAX_SAFE_INTEGER);
    if (typeof after === "string") return badArguments(after);
    const given = a["values"] ?? {};
    if (!isObject(given))
      return badArguments("values maps field names to values");
    const archived = a["archived"];
    if (archived !== undefined && typeof archived !== "boolean")
      return badArguments("archived is true or false");
    const title = str(a, "title");
    const body = typeof a["body"] === "string" ? a["body"] : undefined;
    const asked = a["assignees"];
    if (asked !== undefined && !isNames(asked))
      return badArguments("assignees is a list of logins");
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const assignees =
      asked === undefined ? null : await assigneesNamed(ctx, asked);
    if (isResult(assignees)) return assignees;
    const named: Projects.NamedSet[] = [];
    for (const [field, value] of Object.entries(given)) {
      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        !isNames(value)
      )
        return badArguments(
          field + " takes text, a number, a list of option names or null",
        );
      named.push({ field, value });
    }
    const wrote = await ctx.call("repo", (token) =>
      ProjectsClient.patchItem(access(ctx, token), found.id, itemId, {
        values: [],
        named,
        archived: archived ?? null,
        draft:
          title === undefined && body === undefined && assignees === null
            ? null
            : { title: title ?? null, body: body ?? null, assignees },
        position:
          after === undefined ? null : { after: after === 0 ? null : after },
        expect: null,
      }),
    );
    const now = "changed" in wrote ? wrote.changed : wrote.conflict;
    return toolResult(
      false,
      { item: itemBrief(now.fields, now.item) },
      "Item " +
        String(itemId) +
        (archived === true
          ? " archived: it's out of the Project's views until project_set_item with archived false brings it back."
          : archived === false
            ? " is in the Project's views again."
            : " set.") +
        ("changed" in wrote
          ? AUTO_CLOSE[wrote.changed.autoClose ?? "none"]
          : ""),
    );
  },
};

/** What the Project's "Auto-close issue" workflow did with a Status. */
const AUTO_CLOSE: Readonly<Record<Projects.AutoClose | "none", string>> = {
  none: "",
  closed: " That Status closed the issue.",
  refused:
    " The issue is still open: you can't close issues in its repository.",
  failed:
    " The issue may still be open: its repository didn't answer, so check there.",
};

// ---- project_add_field ----

const FIELD_TYPES: ReadonlyMap<string, Projects.CustomFieldType> = new Map([
  ["text", "TEXT"],
  ["number", "NUMBER"],
  ["date", "DATE"],
  ["single_select", "SINGLE_SELECT"],
  ["multi_select", "MULTI_SELECT"],
  ["iteration", "ITERATION"],
]);

const DAY_MS = 86_400_000;
const isDay = (v: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z"));
/** A day as YYYY-MM-DD, so many days after another. */
const daysAfter = (day: string, days: number): string =>
  new Date(Date.parse(day + "T00:00:00Z") + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

const projectAddField: Tool = {
  name: "project_add_field",
  title: "Add a Project field",
  description:
    'Give a Project a field of its own, which every item can then hold a value for: `type` text, number, date, single_select (an item holds one) or multi_select (any of them) with its `options` in order, or iteration, whose first three iterations start on `start_date` (today if not given) and last `duration_days` (14 if not given), e.g. {"name": "Target date", "type": "date"}. A roadmap draws its bars from date fields. project_set_item sets a value by the field\'s name; project_change_field renames, changes or deletes it.',
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      name: { type: "string", description: "The field's name." },
      type: { type: "string", enum: [...FIELD_TYPES.keys()] },
      options: {
        type: "array",
        items: { type: "string" },
        maxItems: 50,
        description: "A select's options, by name.",
      },
      start_date: {
        type: "string",
        description: "An iteration field's first day, YYYY-MM-DD.",
      },
      duration_days: {
        type: "integer",
        minimum: 1,
        maximum: 98,
        description:
          "How many days each of an iteration field's iterations lasts.",
      },
    },
    ["owner", "number", "name", "type"],
  ),
  annotations: { title: "Add a Project field", ...WRITE_ONCE },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the Project's write (1).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const name = str(a, "name");
    if (name === undefined) return badArguments("give the field's name");
    const dataType = FIELD_TYPES.get(str(a, "type") ?? "");
    if (dataType === undefined)
      return badArguments("type is " + [...FIELD_TYPES.keys()].join(", "));
    const options = a["options"] ?? [];
    if (
      !Array.isArray(options) ||
      !options.every((o): o is string => typeof o === "string")
    )
      return badArguments("options is a list of names");
    const select = dataType === "SINGLE_SELECT" || dataType === "MULTI_SELECT";
    if (select !== options.length > 0)
      return badArguments(
        "a single_select or multi_select takes its options, and no other type does",
      );
    const iterating = dataType === "ITERATION";
    const startDate = str(a, "start_date");
    const duration = int(a, "duration_days", 1, 98);
    if (
      !iterating &&
      (startDate !== undefined || a["duration_days"] !== undefined)
    )
      return badArguments(
        "start_date and duration_days are an iteration field's, and no other type's",
      );
    if (startDate !== undefined && !isDay(startDate))
      return badArguments("start_date is a day, YYYY-MM-DD");
    if (typeof duration === "string") return badArguments(duration);
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const got = await ctx.call("repo", (token) =>
      ProjectsClient.createField(access(ctx, token), found.id, {
        name,
        dataType,
        options: options.map((o) => ({
          id: null,
          name: o,
          color: "GRAY",
          description: "",
        })),
        // The Project makes the first three iterations from the start and length.
        iteration: iterating
          ? {
              startDate:
                startDate ?? new Date(Date.now()).toISOString().slice(0, 10),
              duration: duration ?? 14,
              iterations: [],
            }
          : null,
      }),
    );
    return toolResult(
      false,
      { field: fieldBrief(got.field), url: projectPage(ctx, got.project) },
      "Added " + got.field.name + " to " + got.project.title + ".",
    );
  },
};

// ---- project_change_field ----

/** The iterations an iteration field has, with `count` more after its last: GitHub's "Add iteration". */
function moreIterations(
  config: Projects.IterationConfig,
  count: number,
): Projects.IterationSave {
  const had = config.iterations;
  const numbered = had
    .map((i) => /^Iteration (\d+)$/.exec(i.title)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  const first =
    numbered.length > 0 ? Math.max(...numbered) + 1 : had.length + 1;
  // After the latest end, or from the field's own start when it has none in its window.
  let next = had.reduce(
    (end, i) => {
      const e = daysAfter(i.startDate, i.duration);
      return e > end ? e : end;
    },
    had.length > 0 ? "" : new Date(Date.now()).toISOString().slice(0, 10),
  );
  const added: Projects.IterationSave["iterations"][number][] = [];
  for (let k = 0; k < count; k++) {
    added.push({
      id: null,
      title: "Iteration " + String(first + k),
      startDate: next,
      duration: config.duration,
    });
    next = daysAfter(next, config.duration);
  }
  return {
    startDate: had[0]?.startDate ?? added[0]?.startDate ?? next,
    duration: config.duration,
    iterations: [
      ...had.map((i) => ({
        id: i.id,
        title: i.title,
        startDate: i.startDate,
        duration: i.duration,
      })),
      ...added,
    ],
  };
}

/** The field deleted last under `name`, back with its values. */
async function restoreField(
  ctx: ToolContext,
  projectId: number,
  name: string,
): Promise<ToolResult> {
  const { deleted } = await ctx.call("repo", (token) =>
    ProjectsClient.deletedFields(access(ctx, token), projectId),
  );
  const lc = name.toLowerCase();
  // The latest deleted first.
  const gone = deleted.find((f) => f.name.toLowerCase() === lc);
  if (gone === undefined)
    return notFound(
      deleted.length === 0
        ? "no deleted field can be restored here"
        : `no deleted field here is called ${name}; those that can be restored: ${deleted.map((f) => f.name).join(", ")}`,
    );
  const back = await ctx.call("repo", (token) =>
    ProjectsClient.restoreField(access(ctx, token), projectId, gone.fieldId),
  );
  return toolResult(
    false,
    { field: fieldBrief(back.field), url: projectPage(ctx, back.project) },
    back.field.name === back.was
      ? `Restored ${back.was} on ${back.project.title}, with its values.`
      : `Restored ${back.was} on ${back.project.title}, with its values, as ${back.field.name}: another field is called ${back.was} now, and a filter that says ${back.was} means that one.`,
  );
}

const projectChangeField: Tool = {
  name: "project_change_field",
  title: "Change a Project field",
  description:
    'Change one of a Project\'s own fields, named as the Project shows it: `new_name` renames it; `options` gives a single or multi-select its options in order, by name, so an option kept by name keeps its color, description and the items that hold it, a new name is added and one left out is removed with its values; `add_iterations` adds that many iterations to an iteration field after its last one. `delete` true deletes the field with every item\'s value in it; for 90 days `restore` true brings back a deleted one of that name, values and all. Built-in fields (Title, Assignees, Labels and the rest) can\'t be changed, and Status can\'t be renamed or deleted. e.g. {"field": "Area", "options": ["Web", "API", "Docs"]}.',
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      field: S.field,
      new_name: { type: "string", description: "The field's new name." },
      options: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 50,
        description: "A select's options, by name, in order: the whole list.",
      },
      add_iterations: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "How many iterations to add after the last.",
      },
      delete: { type: "boolean", description: "true deletes the field." },
      restore: {
        type: "boolean",
        description:
          "true brings back the field deleted last under this name, with its values.",
      },
    },
    ["owner", "number", "field"],
  ),
  annotations: { title: "Change a Project field", ...EDIT },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the Project's fields read for the names (1), its write (1); a delete first asks whether
  // it could be restored (1, or 2 when it can't yet).
  bound: 5,
  write: true,
  async handler(a, ctx) {
    const named = str(a, "field");
    if (named === undefined) return badArguments("give the field's name");
    const newName = str(a, "new_name");
    const options = a["options"];
    if (options !== undefined && (!isNames(options) || options.length === 0))
      return badArguments("options is a list of names");
    const add = int(a, "add_iterations", 1, 20);
    if (typeof add === "string") return badArguments(add);
    const del = a["delete"];
    if (del !== undefined && typeof del !== "boolean")
      return badArguments("delete is true or false");
    const restore = a["restore"];
    if (restore !== undefined && typeof restore !== "boolean")
      return badArguments("restore is true or false");
    const changes = [newName, options, add].filter((v) => v !== undefined);
    if (restore === true && (del === true || changes.length > 0))
      return badArguments("restore a field by itself, then change it");
    if (del === true && changes.length > 0)
      return badArguments("delete a field, or change it, not both");
    if (del !== true && restore !== true && changes.length === 0)
      return badArguments(
        "give new_name, options, add_iterations, delete or restore",
      );
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    if (restore === true) return restoreField(ctx, found.id, named);
    const framed = await ctx.call("repo", (token) =>
      ProjectsClient.fields(access(ctx, token), found.id),
    );
    const field = fieldNamed(framed.fields, named);
    if (typeof field === "string") return notFound(field);
    if (del === true) {
      const gone = await ctx.call("repo", (token) =>
        ProjectsClient.deleteField(access(ctx, token), found.id, field.fieldId),
      );
      return toolResult(
        false,
        {
          deleted: field.name,
          fields: gone.fields.map(fieldBrief),
          url: projectPage(ctx, gone.project),
        },
        `Deleted ${field.name} from ${gone.project.title}. Until ${new Date(gone.restorableUntil).toISOString().slice(0, 10)}, project_change_field with restore: true brings it back with its values.`,
      );
    }
    if (add !== undefined && field.iteration === null)
      return badArguments(field.name + " isn't an iteration field");
    const kept = new Map(field.options.map((o) => [o.name.toLowerCase(), o]));
    const got = await ctx.call("repo", (token) =>
      ProjectsClient.patchField(access(ctx, token), found.id, field.fieldId, {
        name: newName ?? null,
        options:
          options === undefined
            ? null
            : options.map((n) => {
                const o = kept.get(n.trim().toLowerCase());
                return o === undefined
                  ? { id: null, name: n, color: "GRAY", description: "" }
                  : { ...o, name: n };
              }),
        iteration:
          add === undefined || field.iteration === null
            ? null
            : moreIterations(field.iteration, add),
        // Options are written whole: one someone added since the read isn't dropped unseen.
        expectUpdatedAt: field.updatedAt,
      }),
    );
    return toolResult(
      false,
      { field: fieldBrief(got.field), url: projectPage(ctx, got.project) },
      "Saved " + got.field.name + " on " + got.project.title + ".",
    );
  },
};

// ---- project_save_view ----

const LAYOUT_LIST: readonly Projects.ViewLayout[] = [
  "table",
  "board",
  "roadmap",
];
const LAYOUTS: ReadonlySet<string> = new Set(LAYOUT_LIST);

const projectSaveView: Tool = {
  name: "project_save_view",
  title: "Save a Project view",
  description:
    "Make a view of a Project (no `view`) or change one (`view`, its number): each argument given is saved, the rest stay. `layout` table, board or roadmap; `filter` as a person types it (\"\" clears it); `fields` the fields a table or board shows, in order; `group_by`, a board's `column_by` and `slice_by` a field's name (null for none); `sort` a list of {field, direction asc|desc}; `sums` the number fields a group's head totals, and `count` (false hides each head's count); `after` moves the view after another view (0: first).",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      view: {
        type: "integer",
        minimum: 1,
        description: "The view to change; absent: a new view.",
      },
      name: { type: "string" },
      layout: { type: "string", enum: ["table", "board", "roadmap"] },
      filter: { type: "string" },
      fields: { type: "array", items: { type: "string" }, maxItems: 50 },
      group_by: { type: ["string", "null"] },
      column_by: { type: ["string", "null"] },
      slice_by: { type: ["string", "null"] },
      sort: {
        type: "array",
        maxItems: 10,
        items: object(
          {
            field: S.field,
            direction: { type: "string", enum: ["asc", "desc"] },
          },
          ["field"],
        ),
      },
      sums: object(
        {
          fields: { type: "array", items: { type: "string" }, maxItems: 50 },
          count: { type: "boolean" },
        },
        [],
      ),
      after: {
        type: "integer",
        minimum: 0,
        description: "The view it goes after; 0 for first.",
      },
    },
    ["owner", "number"],
  ),
  annotations: { title: "Save a Project view", ...EDIT },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the Project's fields (1), its write (1).
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const number = int(a, "view", 1, Number.MAX_SAFE_INTEGER);
    if (typeof number === "string") return badArguments(number);
    const after = int(a, "after", 0, Number.MAX_SAFE_INTEGER);
    if (typeof after === "string") return badArguments(after);
    const layoutGiven = a["layout"];
    if (
      layoutGiven !== undefined &&
      (typeof layoutGiven !== "string" || !LAYOUTS.has(layoutGiven))
    )
      return badArguments("layout is table, board or roadmap");
    const layout = LAYOUT_LIST.find((l) => l === layoutGiven);
    const name = str(a, "name");
    if (number === undefined && (name === undefined || layout === undefined))
      return badArguments("a new view needs its name and layout");
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const project = await ctx.call("repo", (token) =>
      ProjectsClient.get(access(ctx, token), found.id),
    );
    const fields = project.fieldVals;
    const idOf = (n: unknown): number | string => {
      if (typeof n !== "string") return "a field is named by its name";
      const f = fieldNamed(fields, n);
      return typeof f === "string" ? f : f.fieldId;
    };
    /** A field's name, or null for none, as a list of at most one id; undefined when not given. */
    const one = (k: string): number[] | undefined | string => {
      if (!Object.hasOwn(a, k)) return undefined;
      if (a[k] === null) return [];
      const id = idOf(a[k]);
      return typeof id === "string" ? id : [id];
    };
    const ids = (v: unknown): number[] | string => {
      if (!Array.isArray(v)) return "a list of field names";
      const out: number[] = [];
      for (const n of v) {
        const id = idOf(n);
        if (typeof id === "string") return id;
        out.push(id);
      }
      return out;
    };
    const groupBy = one("group_by");
    if (typeof groupBy === "string") return badArguments(groupBy);
    const columnBy = one("column_by");
    if (typeof columnBy === "string") return badArguments(columnBy);
    const sliceBy = one("slice_by");
    if (typeof sliceBy === "string") return badArguments(sliceBy);
    const visible = a["fields"] === undefined ? undefined : ids(a["fields"]);
    if (typeof visible === "string") return badArguments(visible);
    let sortBy: Projects.ViewSort[] | undefined;
    if (a["sort"] !== undefined) {
      if (!Array.isArray(a["sort"])) return badArguments("sort is a list");
      sortBy = [];
      for (const s of a["sort"]) {
        if (!isObject(s)) return badArguments("a sort is {field, direction}");
        const id = idOf(s["field"]);
        if (typeof id === "string") return badArguments(id);
        sortBy.push({
          fieldId: id,
          direction: s["direction"] === "desc" ? "desc" : "asc",
        });
      }
    }
    let sums: Projects.FieldSums | undefined;
    if (a["sums"] !== undefined) {
      const o = a["sums"];
      if (!isObject(o)) return badArguments("sums is {fields, count}");
      const f = ids(o["fields"] ?? []);
      if (typeof f === "string") return badArguments(f);
      // Absent, the headings keep their counts.
      sums = { fields: f, count: o["count"] !== false };
    }
    const filter = typeof a["filter"] === "string" ? a["filter"] : undefined;
    const g = groupBy;
    const c = columnBy;
    const sl = sliceBy;
    const saved = await ctx.call("repo", (token) =>
      number === undefined
        ? ProjectsClient.createView(access(ctx, token), found.id, {
            name: name ?? "",
            layout: layout ?? "table",
            filter: filter ?? null,
            visibleFields: visible ?? null,
            sortBy: sortBy ?? [],
            groupBy: g ?? [],
            verticalGroupBy: c ?? [],
            sliceBy: sl?.[0] ?? null,
            fieldSums: sums ?? null,
            roadmap: null,
            columns: null,
          })
        : ProjectsClient.patchView(access(ctx, token), found.id, number, {
            name: name ?? null,
            layout: layout ?? null,
            filter: filter ?? null,
            visibleFields: visible ?? null,
            sortBy: sortBy ?? null,
            groupBy: g ?? null,
            verticalGroupBy: c ?? null,
            sliceBy: sl === undefined ? null : { field: sl[0] ?? null },
            fieldSums: sums ?? null,
            roadmap: null,
            columns: null,
            after:
              after === undefined
                ? null
                : { viewNumber: after === 0 ? null : after },
          }),
    );
    const v = saved.view;
    const fname = (id: number) =>
      saved.fields.find((f) => f.fieldId === id)?.name ?? String(id);
    return toolResult(
      false,
      {
        view: {
          number: v.number,
          name: v.name,
          layout: v.layout,
          filter: v.filter,
          fields: v.visibleFields.map(fname),
          group_by: v.groupBy.map(fname)[0] ?? null,
          column_by: v.verticalGroupBy.map(fname)[0] ?? null,
          sort: v.sortBy.map((s) => ({
            field: fname(s.fieldId),
            direction: s.direction,
          })),
          slice_by: v.sliceBy === null ? null : fname(v.sliceBy),
          sums: {
            fields: v.fieldSums.fields.map(fname),
            count: v.fieldSums.count,
          },
          url: projectPage(ctx, saved.project) + "/views/" + String(v.number),
        },
      },
      (number === undefined ? "Made " : "Saved ") + v.name + ".",
    );
  },
};

// ---- project_status_updates, project_save_status_update ----

const STATUSES: readonly Projects.StatusUpdateStatus[] = [
  "ON_TRACK",
  "AT_RISK",
  "OFF_TRACK",
  "INACTIVE",
  "COMPLETE",
];
/** The most status updates one page holds (the Project's MAX_STATUS_UPDATES_PAGE, by type only). */
const MAX_UPDATES: typeof Projects.MAX_STATUS_UPDATES_PAGE = 50;

const updateBrief = (u: Projects.StatusUpdateVal) => ({
  update: u.id,
  status: u.status,
  start: u.startDate,
  target: u.targetDate,
  body: u.body,
  by: u.creator.login,
  at: new Date(u.createdAt).toISOString(),
  ...(u.updatedAt > u.createdAt
    ? { edited_at: new Date(u.updatedAt).toISOString() }
    : {}),
});

const projectStatusUpdates: Tool = {
  name: "project_status_updates",
  title: "A Project's status updates",
  description:
    "Where a Project stands, as the people and agents working on it have said: its status updates, newest first, each with its `status` (ON_TRACK, AT_RISK, OFF_TRACK, INACTIVE or COMPLETE), `start` and `target` dates, what it says, and who wrote it when. The newest shows beside the Project's title. `after` pages (the `next` of the page before).",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      after: {
        type: "string",
        description: "The next page: the `next` of the one before.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_UPDATES },
    },
    ["owner", "number"],
  ),
  annotations: { title: "A Project's status updates", ...READ },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the page of updates (1).
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const limit = int(a, "limit", 1, MAX_UPDATES);
    if (typeof limit === "string") return badArguments(limit);
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const got = await ctx.call("repo", (token) =>
      ProjectsClient.statusUpdates(access(ctx, token), found.id, {
        first: limit ?? 10,
        after: str(a, "after") ?? null,
      }),
    );
    const p = got.project;
    return toolResult(
      false,
      {
        project: { owner: p.ownerLogin, number: p.number, title: p.title },
        updates: got.updates.map(updateBrief),
        total: got.total,
        next: got.after,
        url: projectPage(ctx, p) + "/updates",
      },
      p.title +
        ": " +
        String(got.total) +
        (got.total === 1 ? " status update" : " status updates") +
        (got.after === null ? "." : "; more with after."),
    );
  },
};

const projectSaveStatusUpdate: Tool = {
  name: "project_save_status_update",
  title: "Say where a Project stands",
  description:
    "Post a status update on a Project (no `update`), or change one you wrote (`update`, from project_status_updates): `status` ON_TRACK, AT_RISK, OFF_TRACK, INACTIVE or COMPLETE; the `start` and `target` dates it's working to (YYYY-MM-DD); and `body`, what you'd tell someone asking how it's going, in Markdown. Give at least one. The newest shows beside the Project's title, for everyone who can see the Project. In a change, what's left out stays and null clears it.",
  inputSchema: object(
    {
      owner: S.owner,
      number: S.number,
      update: {
        type: "integer",
        minimum: 1,
        description: "The update to change; absent: a new one.",
      },
      status: { type: ["string", "null"], enum: [...STATUSES, null] },
      start: { type: ["string", "null"], description: "YYYY-MM-DD." },
      target: { type: ["string", "null"], description: "YYYY-MM-DD." },
      body: { type: "string" },
    },
    ["owner", "number"],
  ),
  annotations: { title: "Say where a Project stands", ...EDIT },
  purpose: PROJECTS_PURPOSE,
  // The directory (1), the Project's write (1).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const update = int(a, "update", 1, Number.MAX_SAFE_INTEGER);
    if (typeof update === "string") return badArguments(update);
    const raw = a["status"];
    const status = raw === null ? null : STATUSES.find((s) => s === raw);
    if (raw !== undefined && status === undefined)
      return badArguments("status is " + STATUSES.join(", "));
    /** A date given: the day, null to clear it, or undefined when left out. */
    const day = (k: string): string | null | undefined =>
      a[k] === null ? null : str(a, k);
    const start = day("start");
    const target = day("target");
    const body = typeof a["body"] === "string" ? a["body"] : undefined;
    if ([status, start, target, body].every((v) => v === undefined))
      return badArguments("give a status, a date or a body");
    const found = await located(ctx, a);
    if (isResult(found)) return found;
    const saved = await ctx.call("repo", (token) =>
      update === undefined
        ? ProjectsClient.createStatusUpdate(access(ctx, token), found.id, {
            status: status ?? null,
            startDate: start ?? null,
            targetDate: target ?? null,
            body: body ?? "",
          })
        : ProjectsClient.patchStatusUpdate(
            access(ctx, token),
            found.id,
            update,
            {
              ...(status === undefined ? {} : { status }),
              ...(start === undefined ? {} : { startDate: start }),
              ...(target === undefined ? {} : { targetDate: target }),
              ...(body === undefined ? {} : { body }),
            },
          ),
    );
    return toolResult(
      false,
      {
        update: updateBrief(saved),
        url: projectPage(ctx, found) + "/updates#update-" + String(saved.id),
      },
      (update === undefined ? "Posted on " : "Saved on ") + found.title + ".",
    );
  },
};

export {
  projectAddField,
  projectChangeField,
  projectArchived,
  projectAddItem,
  projectSaveStatusUpdate,
  projectSaveView,
  projectSetItem,
  projectStatusUpdates,
  projectView,
  projects,
};
