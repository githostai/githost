// POST /api/graphql through api, against the fakes (test/fakes.ts): every gh text plans within
// the route's bound; what a query makes is counted (the fakes' calls and the limiters' charges) and
// held at or under its plan (x-githost-graphql-plan) and the route's bound; and what's refused is
// refused before any call. What each Domain answers is its own, tested in repo.
import { describe, expect, it } from "vitest";
import { getOperationAST, isScalarType, parse } from "graphql";
import {
  issueTypeNodeId,
  nodeId,
  projectNodeId,
} from "@githost/github-shapes/ids";
import { accountNodeId } from "@githost/github-shapes/users";
import * as RestCollaborators from "@githost/rest/collaborators";
import * as RestPulls from "@githost/rest/pulls";
import * as RestRepos from "@githost/rest/repos";
import type * as Ci from "@githost/repo/ci";
import type * as Issues from "@githost/repo/issues";
import type * as Projects from "@githost/repo/projects";
import type * as Protection from "@githost/repo/protection";
import * as Pulls from "@githost/repo/pulls";
import type * as Reads from "@githost/repo/reads";
import type * as Repo from "@githost/repo/repo";
import catalog from "../../../tests/gh/catalog.json";
import githubMcp from "../../../tests/gh/github-mcp.json";
import { COLLAB_FIXTURES } from "../../repo/test/fixtures/collab.ts";
import { MAX_QUERY_BYTES, PLAN_HEADER } from "../src/graphql/graphql-ops.ts";
import { planOf } from "../src/graphql/graphql-plan.ts";
import { LINKS_ELSEWHERE, sourceOf } from "../src/graphql/graphql-sources.ts";
import { schema } from "../src/graphql/graphql-schema.ts";
import { CALLER_CALLS, GRAPHQL_SUBREQUESTS } from "../src/routes.ts";
import {
  REPO_VIEW,
  fakeWorld,
  type Answer,
  type FakeWorld,
  type Sent,
} from "./fakes.ts";
import { call } from "./http.ts";

// ---- the repository's data: acceptance/pin (501), its people mona (101) ----

const PIN = { id: 501, owner: "acceptance", name: "pin" };
const RULE: Protection.Rule = {
  reviews: null,
  checks: null,
  enforceAdmins: false,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  blockCreations: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
  exclude: [],
  checksOnCreate: true,
  name: null,
  off: null,
};
const RULES: Protection.Rules = {
  rules: [
    {
      pattern: "refs/heads/main",
      number: 1,
      rule: RULE,
      migrated: false,
      updatedBy: 101,
      updatedAt: 0,
      createdAt: 0,
    },
    {
      pattern: "refs/heads/release/*",
      number: 3,
      rule: { ...RULE, forcePushes: true },
      migrated: false,
      updatedBy: 101,
      updatedAt: 0,
      createdAt: 0,
    },
    {
      pattern: "refs/tags/v*",
      number: 4,
      rule: RULE,
      migrated: false,
      updatedBy: 101,
      updatedAt: 0,
      createdAt: 0,
    },
  ],
  actors: false,
};
const MONA: Repo.Actor = { accountId: 101, ownerId: null };
const HEAD = "e".repeat(40);

const ISSUE: Issues.Val = {
  ...COLLAB_FIXTURES.aPersonOpensAnIssue.answer,
  repoId: PIN.id,
  author: MONA,
  comments: 1,
};
const COMMENT: Issues.CommentVal = {
  ...COLLAB_FIXTURES.anAgentComments.answer,
  repoId: PIN.id,
  author: MONA,
};
const stored = COLLAB_FIXTURES.anAgentOpensAPull.answer;
const PULL: Pulls.Stored = {
  ...stored,
  repoId: PIN.id,
  head: { ...stored.head, repoId: PIN.id, oid: HEAD },
  base: { ...stored.base, repoId: PIN.id },
  issue: { ...stored.issue, repoId: PIN.id, author: MONA, comments: 1 },
};
const PULL_VAL: Pulls.Val = {
  ...PULL,
  autoMerge: null,
  queue: null,
  queueEntry: null,
  queueRequired: false,
};
const REVIEW: Pulls.ReviewVal = {
  ...COLLAB_FIXTURES.theOwnerApproves.answer,
  repoId: PIN.id,
  pull: PULL.issue.number,
  author: MONA,
};
const CHECK: Ci.CheckVal = {
  repoId: PIN.id,
  checkId: 3,
  version: "1",
  kind: "check",
  runId: 9,
  attempt: 1,
  suiteId: 2,
  key: null,
  needs: [],
  headOid: HEAD,
  headBranch: "trim-footer",
  name: "build",
  status: "completed",
  conclusion: "failure",
  steps: [],
  startedAt: 0,
  completedAt: 1,
  creator: MONA,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  },
  log: "none",
  annotationsExpiredAt: null,
  logExpiresAt: null,
  logParts: 0,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  ranOn: null,
  environment: null,
  createdAt: 0,
  updatedAt: 0,
};
const ROLLUP: Ci.Rollup = {
  oid: HEAD,
  checkRunsTotal: 1,
  statusesTotal: 0,
  checkCounts: [{ status: "completed", conclusion: "failure", count: 1 }],
  statusCounts: [],
  checks: [CHECK],
  statuses: [],
  next: null,
};
const LABEL: Issues.LabelVal = {
  repoId: PIN.id,
  labelId: 4,
  name: "bug",
  color: "ff0000",
  description: null,
  isDefault: false,
};
const MILESTONE: Issues.MilestoneVal = {
  repoId: PIN.id,
  number: 1,
  title: "m1",
  description: null,
  dueOn: null,
  state: "open",
  creator: MONA,
  openIssues: 0,
  closedIssues: 0,
  createdAt: 0,
  updatedAt: 0,
  closedAt: null,
};
const VIEW: Pulls.View = {
  pull: PULL_VAL,
  reviews: { items: [REVIEW], next: null },
  comments: { items: [COMMENT], next: null },
  commentsLast: [COMMENT],
  rollup: ROLLUP,
  required: ["build"],
  standing: {
    mergeableState: "clean",
    decision: "review_required",
    rule: { strict: true, approvals: 1 },
  },
};
/** The pull's status as a list answers it: its checks as counts, its one review standing. */
const STATUS: Pulls.ListedStatus = {
  ...VIEW.standing,
  autoMerge: null,
  rollup: { ...ROLLUP, checks: [], statuses: [] },
  verdicts: { items: [{ ...REVIEW, state: "APPROVED" }], total: 1 },
};

/** A sent body's field, or undefined where it has none. */
function fieldOf(body: unknown, k: string): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  return Object.entries(body).find(([key]) => key === k)?.[1];
}

/** The Repo's answers GraphQL reads, beside the shared fakes'. */
function graphqlRepo(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0] ?? "";
  const pull = "/pulls/" + String(PULL.issue.number);
  if (s.method === "GET" && path === "/issues")
    return {
      status: 200,
      body: { items: [ISSUE], next: null, counts: { open: 1, closed: 0 } },
    };
  if (s.method === "GET" && path === "/issues/1")
    return { status: 200, body: ISSUE };
  // The Projects it's an item of: mona's Project 7, its item 1 Done.
  if (s.method === "GET" && /^\/project-items\/\d+$/.test(path))
    return {
      status: 200,
      body: {
        rows: [
          { projectId: 7, itemId: 1, status: { optionId: "d0", name: "Done" } },
        ],
        total: 1,
        after: null,
      },
    };
  if (s.method === "GET" && /^\/issues\/\d+\/closing$/.test(path)) {
    const pull = { title: "Fix it", draft: false, author: MONA };
    const closing: Issues.Closing = {
      issues: [
        { number: 8, title: "Broken", state: "open", stateReason: null },
      ],
      pulls: [
        { ...pull, number: 12, state: "open", merged: false },
        { ...pull, number: 11, state: "closed", merged: false },
        { ...pull, number: 10, state: "closed", merged: true },
      ],
    };
    return { status: 200, body: closing };
  }
  if (s.method === "GET" && /^\/issues\/\d+\/family$/.test(path)) {
    const link = (number: number, state: "open" | "closed", at: number) => ({
      repoId: 1,
      number,
      title: "Blocker " + String(number),
      state,
      stateReason: state === "closed" ? ("completed" as const) : null,
      createdAt: 1000 - at,
      addedAt: at,
    });
    const family: Issues.Family = {
      parent: {
        number: 7,
        title: "The epic",
        state: "open",
        stateReason: null,
      },
      parentElsewhere: null,
      subIssueOrder: [
        { repoId: null, number: 8 },
        { repoId: null, number: 9 },
      ],
      subIssues: [
        {
          number: 8,
          title: "One part",
          state: "closed",
          stateReason: "completed",
        },
        { number: 9, title: "Another", state: "open", stateReason: null },
      ],
      blockedBy: [link(8, "open", 20), link(9, "closed", 10)],
      blocking: [],
    };
    return { status: 200, body: family };
  }
  if (s.method === "GET" && path === "/releases")
    return {
      status: 200,
      body: {
        items: [release(2, "v2", true), release(1, "v1", false)],
        next: null,
        latest: 1,
      },
    };
  if (s.method === "GET" && path === "/releases/tags/v1")
    return { status: 200, body: release(1, "v1", false) };
  if (s.method === "GET" && path === "/releases/latest")
    return { status: 200, body: release(1, "v1", false) };
  if (s.method === "GET" && path.startsWith("/releases/tags/"))
    return { status: 404, body: { message: "release not found" } };
  if (s.method === "GET" && path === "/rules")
    return { status: 200, body: RULES };
  // A page, or with `q` the picker and its total.
  const picker = new URLSearchParams(s.path.split("?")[1] ?? "").has("q");
  if (s.method === "GET" && path === "/labels")
    return {
      status: 200,
      body: picker
        ? { items: [LABEL], total: 1 }
        : { items: [LABEL], next: null },
    };
  if (s.method === "GET" && path === "/milestones")
    return {
      status: 200,
      body: picker
        ? { items: [MILESTONE], total: 1 }
        : { items: [MILESTONE], next: null },
    };
  if (s.method === "PATCH" && /^\/issues\/\d+$/.test(path)) {
    const title = fieldOf(s.body, "title");
    const assignees = fieldOf(s.body, "assignees");
    const milestone = fieldOf(s.body, "milestone");
    const type = fieldOf(s.body, "type");
    const issue: Issues.Val = {
      ...ISSUE,
      type:
        typeof type === "number"
          ? {
              typeId: type,
              name: "Bug",
              description: null,
              color: "red",
              isEnabled: true,
              createdAt: 0,
              updatedAt: 0,
            }
          : null,
      title: typeof title === "string" ? title : ISSUE.title,
      labels: fieldOf(s.body, "labels") === undefined ? ISSUE.labels : [LABEL],
      assignees: Array.isArray(assignees)
        ? assignees.filter((a) => typeof a === "number")
        : ISSUE.assignees,
      milestone:
        milestone === undefined
          ? ISSUE.milestone
          : milestone === null
            ? null
            : MILESTONE,
    };
    return { status: 200, body: issue };
  }
  if (s.method === "POST" && /^\/issues\/\d+\/labels$/.test(path))
    return { status: 200, body: { ...ISSUE, labels: [LABEL] } };
  if (s.method === "PATCH" && path === "/issues/comments/" + COMMENT.commentId)
    return {
      status: 200,
      body: { ...COMMENT, body: String(fieldOf(s.body, "body")) },
    };
  if (s.method === "DELETE" && path === "/issues/comments/" + COMMENT.commentId)
    return { status: 204, body: null };
  if (s.method === "GET" && /^\/issues\/\d+\/comments$/.test(path))
    return { status: 200, body: { items: [COMMENT], next: null } };
  if (s.method === "GET" && path === pull + "/view")
    return { status: 200, body: VIEW };
  if (s.method === "GET" && path === pull + "/reviews")
    return { status: 200, body: { items: [REVIEW], next: null } };
  if (s.method === "GET" && path === "/ci/commits/" + HEAD + "/rollup")
    return { status: 200, body: ROLLUP };
  if (s.method === "GET" && path === "/pulls")
    return {
      status: 200,
      body: {
        items: [
          new URLSearchParams(s.path.split("?")[1] ?? "").get("status") ===
          "true"
            ? { ...PULL, status: STATUS }
            : PULL,
        ],
        next: null,
        counts: { open: 1, closed: 0 },
      },
    };
  // The pull as read: one reviewer already asked (an agent), to be withdrawn by a replace.
  if (s.method === "GET" && path === pull)
    return {
      status: 200,
      body: { ...PULL_VAL, requestedReviewers: [ASKED] },
    };
  if (s.method === "PATCH" && path === pull) {
    const state = fieldOf(s.body, "state");
    const draft = fieldOf(s.body, "draft");
    return {
      status: 200,
      body: {
        ...PULL_VAL,
        draft: typeof draft === "boolean" ? draft : PULL_VAL.draft,
        issue: {
          ...PULL.issue,
          state: state === "open" ? "open" : "closed",
        },
      },
    };
  }
  if (path === pull + "/requested_reviewers") {
    const asked = fieldOf(s.body, "reviewers");
    const ids = Array.isArray(asked)
      ? asked.filter((a) => typeof a === "number")
      : [];
    return {
      status: 200,
      body: {
        ...PULL_VAL,
        requestedReviewers: s.method === "DELETE" ? [] : ids,
      },
    };
  }
  if (s.method === "PUT" && path === pull + "/auto-merge") {
    const am: Pulls.AutoMerge = {
      enabledBy: MONA,
      enabledAt: 1,
      method: "merge",
      commitTitle: null,
      commitMessage: null,
    };
    return { status: 200, body: am };
  }
  if (
    s.method === "DELETE" &&
    (path === pull + "/auto-merge" || path === pull + "/queue")
  )
    return { status: 204, body: null };
  return undefined;
}

// ---- mona's Project 7 (number 1): a Status field, a text field, an issue's item and a draft ----

const MONA_PERSON: Projects.ProjectPerson = {
  id: 101,
  login: "mona",
  type: "User",
};
const PROJECT: Projects.ProjectVal = {
  id: 7,
  ownerId: 101,
  ownerLogin: "mona",
  ownerType: "User",
  number: 1,
  title: "Board",
  shortDescription: null,
  readme: null,
  public: true,
  closedAt: null,
  creator: MONA_PERSON,
  baseRole: "none",
  template: false,
  status: null,
  createdAt: 1,
  updatedAt: 1,
};
const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
  options: readonly Projects.FieldOption[] = [],
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options,
  iteration: null,
  createdAt: 1,
  updatedAt: 1,
});
const FIELDS: readonly Projects.FieldVal[] = [
  field(1, "Title", "TITLE"),
  field(3, "Status", "SINGLE_SELECT", [
    { id: "f75ad846", name: "Todo", color: "GREEN", description: "" },
  ]),
  field(12, "Note", "TEXT"),
];
const ITEM: Projects.ItemVal = {
  itemId: 1,
  content: {
    type: "Issue",
    facts: {
      repoId: PIN.id,
      owner: PIN.owner,
      repo: PIN.name,
      number: 1,
      isPull: false,
      title: "An issue",
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: MONA_PERSON,
      assignees: [MONA_PERSON],
      labels: [{ name: "bug", color: "d73a4a", description: null }],
      milestone: null,
      parent: null,
      parentTitle: null,
      draft: false,
      linkedPulls: [],
      reviewers: [],
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    },
  },
  creator: MONA_PERSON,
  position: 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  movedAt: null,
  values: [{ fieldId: 3, kind: "option", optionId: "f75ad846" }],
};
const DRAFT: Projects.ItemVal = {
  ...ITEM,
  itemId: 2,
  position: 2,
  content: {
    type: "DraftIssue",
    draft: { title: "A draft", body: "", assignees: [] },
  },
  values: [],
};
const FRAMED: Projects.Framed = { project: PROJECT, fields: FIELDS };
const PROJECT_VIEW: Projects.ProjectView = {
  project: PROJECT,
  role: "admin",
  items: 2,
  fields: FIELDS.length,
  fieldVals: FIELDS,
};

/** The Project's answers, whichever id gh's recorded text names. */
function graphqlProject(s: Sent): Answer | undefined {
  const path = s.path.replace(/\?.*$/, "");
  const item = /^\/items\/(\d+)/.exec(path)?.[1] === "2" ? DRAFT : ITEM;
  const ok = (body: unknown, status = 200): Answer => ({ status, body });
  // What auto-close did with a Status set to its "failing" option.
  const changed = {
    ...FRAMED,
    item,
    before: { values: [], after: null },
    autoClose: JSON.stringify(s.body).includes("failing") ? "failed" : null,
  };
  if (path === "/")
    return s.method === "PATCH" ? ok(PROJECT) : ok(PROJECT_VIEW);
  if (path === "/fields")
    return s.method === "POST"
      ? ok({ ...FRAMED, field: FIELDS[2] }, 201)
      : ok(FRAMED);
  if (path.startsWith("/fields/")) return ok({ ...FRAMED, field: FIELDS[2] });
  if (path === "/items" && s.method === "GET")
    return ok({
      ...FRAMED,
      page: { rows: [ITEM, DRAFT], total: 2, after: null },
    });
  if (path === "/items") return ok({ ...FRAMED, item: ITEM }, 201);
  if (path === "/drafts") return ok({ ...FRAMED, item: DRAFT }, 201);
  if (path === "/copy") return ok(PROJECT, 201);
  if (path === "/workflows")
    return ok({
      ...FRAMED,
      role: "admin",
      workflows: [
        {
          number: 3,
          kind: "item_closed",
          name: "Item closed",
          enabled: true,
          optionId: null,
          filter: null,
          builtIn: true,
          updatedAt: null,
        },
      ],
      autoArchive: { enabled: false, filter: "", updatedAt: null },
      autoArchivePaused: null,
      autoAdds: [],
    } satisfies Projects.FramedWorkflows);
  if (path.endsWith("/convert")) return ok({ ...FRAMED, item: ITEM }, 201);
  if (path.startsWith("/links/")) return { status: 204, body: null };
  if (path === "/items/texts")
    return ok({ texts: [{ itemId: ITEM.itemId, body: "What it says now" }] });
  if (path.startsWith("/items/") && s.method === "DELETE")
    return { status: 204, body: null };
  if (path.startsWith("/items/"))
    return s.method === "GET" ? ok({ ...FRAMED, item }) : ok(changed);
  return undefined;
}

/** acceptance/pin as its owner's Tenant lists it. */
const PIN_ENTRY = {
  repoId: PIN.id,
  name: PIN.name,
  ownerId: 1,
  ownerLogin: PIN.owner,
  visibility: "private",
  createdAt: 1,
  description: "The pin",
  topics: ["git"],
  archived: true,
  hasWiki: true,
  hasIssues: false,
  isTemplate: false,
  defaultBranch: "main",
  parentId: null,
  updatedAt: 2,
  pushedAt: 3,
  lastPush: null,
  refs: 1,
  openPulls: 0,
  role: "write",
} as const;

/** v1, the latest, and a draft v2 the caller may see. */
const release = (releaseId: number, tag: string, draft: boolean) => ({
  repoId: PIN.id,
  releaseId,
  version: "1",
  tag,
  target: "main",
  name: tag,
  body: null,
  draft,
  prerelease: false,
  author: MONA,
  assets: [],
  createdAt: releaseId,
  publishedAt: draft ? null : releaseId,
});

/** The owner's Tenant on Projects: mona is inside; it makes Project 7. */
function graphqlTenant(s: Sent): Answer | undefined {
  if (s.path.split("?")[0] === "/reach/people") {
    const person = { sources: [], refs: null, paths: null, limitedBy: null };
    return {
      status: 200,
      body: {
        people: [
          { accountId: 101, role: "write", ...person },
          { accountId: 102, role: "read", ...person },
        ],
        shutOut: [],
        next: "102.olga",
        trimmed: false,
      },
    };
  }
  if (s.path.split("?")[0] === "/directory/repos")
    return {
      status: 200,
      body: { repos: [PIN_ENTRY], next: null, count: { n: 1, of: "all" } },
    };
  if (s.path === "/issue-types")
    return {
      status: 200,
      body: ["Task", "Bug", "Feature"].map((name, i) => ({
        typeId: i + 1,
        name,
        description: null,
        color: i === 1 ? "red" : null,
        isEnabled: true,
        createdAt: i + 1,
        updatedAt: i + 1,
      })),
    };
  if (s.path === "/projects/standing")
    return { status: 200, body: { standing: "owner" } };
  if (s.path === "/projects" && s.method === "POST")
    return { status: 201, body: PROJECT };
  return undefined;
}

const world = (): FakeWorld =>
  fakeWorld({
    repo: graphqlRepo,
    project: graphqlProject,
    tenant: graphqlTenant,
  });

interface Gql {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  /** The subrequests the request made: the fakes' calls and the limiters' charges. */
  readonly measured: number;
  /** x-githost-graphql-plan, the plan's own count. */
  readonly planned: number;
}

async function gql(
  w: FakeWorld,
  query: string,
  variables: Record<string, unknown> = {},
  as: { readonly auth: string | undefined } = {
    auth: "Bearer " + w.accounts.admin.token,
  },
): Promise<Gql> {
  const before = w.subrequests();
  const r = await call(w, "POST", "/api/graphql", {
    auth: as.auth,
    body: { query, variables },
  });
  return {
    ...r,
    measured: w.subrequests() - before,
    planned: Number(r.headers.get(PLAN_HEADER) ?? "NaN"),
  };
}

/** What an answer's `data` holds, and its errors' types and messages. */
function answerOf(r: Gql): { data: unknown; errors: unknown[] } {
  const b = r.body;
  if (typeof b !== "object" || b === null)
    return { data: undefined, errors: [] };
  const data: unknown = "data" in b ? b.data : undefined;
  const errors: unknown = "errors" in b ? b.errors : [];
  return { data, errors: Array.isArray(errors) ? errors : [] };
}

/** Held at the plan and the route's bound, whatever the query answered. */
function bounded(r: Gql): void {
  expect(r.measured).toBeLessThanOrEqual(r.planned);
  expect(r.planned).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
}

const PR_ID = nodeId("PullRequest", PIN, PULL.issue.number);
/** The reviewer the fake pull has asked: the directory's agent acceptance-agents/r. */
const ASKED = 2 ** 40 + 2;
const ISSUE_ID = nodeId("Issue", PIN, 1);
const MONA_ID = btoa("U_101").replace(/=+$/, "");

/** A gh text's variable, pointed at acceptance/pin: its node ids, at any depth. */
function pinned(x: unknown): unknown {
  if (typeof x === "string") {
    if (/^PR_/.test(x)) return PR_ID;
    if (/^I_/.test(x)) return ISSUE_ID;
    if (/^R_/.test(x)) return nodeId("Repository", PIN);
    if (/^IC_/.test(x)) return nodeId("IssueComment", PIN, COMMENT.commentId);
    if (/^LA_/.test(x)) return nodeId("Label", PIN, LABEL.name);
    if (/^U_/.test(x)) return MONA_ID;
    if (/^MI_/.test(x)) return nodeId("Milestone", PIN, MILESTONE.number);
    // The repository a search names is the one the text opens.
    return x.replace(/\brepo:\S+/g, `repo:${PIN.owner}/${PIN.name}`);
  }
  if (Array.isArray(x)) return x.map(pinned);
  if (typeof x === "object" && x !== null)
    return Object.fromEntries(
      Object.entries(x).map(([k, v]) => [
        k,
        // An owner by the id REST gave gh there: mona's here.
        k === "ownerId"
          ? btoa("U_101")
          : // Logins gh resolved on the host it ran against: mona here, and an agent for a slug.
            (k === "actorLogins" || k === "userLogins") && Array.isArray(v)
            ? v.map(() => "mona")
            : (k === "teamSlugs" || k === "botLogins") && Array.isArray(v)
              ? v.map(() => "acceptance-agents/w")
              : // A team by its id: core here.
                k === "teamIds" && Array.isArray(v)
                ? v.map(() => btoa("T_7"))
                : pinned(v),
      ]),
    );
  return x;
}

/** A gh text's variables, pointed at acceptance/pin: its repository names and node ids. */
function onPin(
  query: string,
  v: Record<string, unknown>,
): Record<string, unknown> {
  // A text that asks an organization alone asks acceptance; mona is a person.
  const login =
    query.includes("organization(login:") && !query.includes("user(login:")
      ? PIN.owner
      : "mona";
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "owner") out[k] = PIN.owner;
    else if (k === "repo" || k === "name") out[k] = PIN.name;
    else if (k === "pr_number" || k === "number" || k === "pullRequestNumber")
      out[k] = PULL.issue.number;
    // The branch gh compares with the pull's base: the fake's pulls come from topic.
    else if (k === "headRef") out[k] = "topic";
    // gh project's owner, and an issue's URL (resource), on acceptance/pin's host.
    else if (k === "login") out[k] = login;
    else if (k === "url")
      out[k] = "http://localhost:7800/acceptance/pin/issues/1";
    else out[k] = pinned(x);
  }
  return out;
}

describe("gh's recorded GraphQL texts", () => {
  it("are there to check", () => {
    expect(catalog.graphql.length).toBeGreaterThan(0);
  });
  for (const g of catalog.graphql)
    it(`${g.operation ?? "(anonymous)"} ${g.sha256} plans within the bound, keeps to its plan, and answers`, async () => {
      const doc = parse(g.query);
      const op = getOperationAST(doc) ?? undefined;
      expect(op).toBeDefined();
      if (op === undefined) return;
      const p = planOf(schema, doc, op, g.variables);
      expect(p.errors.map((e) => e.message)).toEqual([]);
      expect(p.subrequests).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
      const w = world();
      // gh writes a repository's name into the text that looks up its id.
      const query = g.query.replace(
        /owner: "gwen", name: "more-\{R\}"/g,
        `owner: "${PIN.owner}", name: "${PIN.name}"`,
      );
      const r = await gql(w, query, onPin(query, g.variables));
      expect(r.status).toBe(200);
      bounded(r);
      // Answered on acceptance/pin's data, with nothing refused; gh asks a login as a user and as
      // an organization at once, and one of them is NOT_FOUND, as on GitHub.
      expect(answerOf(r).errors).toEqual(
        g.operation === "UserOrgOwner"
          ? [
              expect.objectContaining({
                type: "NOT_FOUND",
                path: ["organization"],
              }),
            ]
          : [],
      );
    });
});

describe("a Project's items whose repositories' owners weren't all asked", () => {
  const unasked: Projects.ItemVal = {
    ...ITEM,
    content: { type: "Redacted", unasked: true },
    values: [],
  };
  const answering = (body: object) =>
    fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) =>
        /^\/(views\/\d+\/)?items(\/1)?(\?|$)/.test(s.path)
          ? { status: 200, body: { ...FRAMED, ...body } }
          : graphqlProject(s),
    });
  const rest = (w: ReturnType<typeof answering>, path: string) =>
    call(w, "GET", "/api/v3/users/mona/projectsV2/1" + path, {
      auth: "Bearer " + w.accounts.admin.token,
    });

  it("GraphQL fails such an item, to be tried again, and never calls it REDACTED", async () => {
    const r = await gql(
      answering({ page: { rows: [unasked], total: 1, after: null } }),
      'query{user(login:"mona"){projectV2(number:1){items(first:5){nodes{type content{__typename}}}}}}',
    );
    const a = answerOf(r);
    expect(JSON.stringify(a.errors)).toContain("try again");
    expect(JSON.stringify(a.data)).not.toContain("REDACTED");
  });

  it("REST asks for a whole view three times at most, then says 202 with a Link that goes on", async () => {
    const w = answering({
      page: { rows: [], total: 0, after: "Qz" },
      unasked: true,
    });
    const r = await rest(w, "/views/1/items?per_page=5");
    expect(r.status).toBe(202);
    expect(r.body).toEqual([]);
    expect(r.headers.get("Link")).toMatch(/after=Qz.*rel="next"/);
    expect(
      w.sent
        .filter((s) => s.path.startsWith("/views/1/items"))
        .map((s) => s.path),
    ).toEqual([
      "/views/1/items?first=5&texts=1&whole=1",
      "/views/1/items?first=5&after=Qz&texts=1&whole=1",
      "/views/1/items?first=5&after=Qz&texts=1&whole=1",
    ]);
  });

  it("REST answers 503 for one item whose owner didn't answer, not an item without content", async () => {
    const r = await rest(answering({ item: unasked }), "/items/1");
    expect(r.status).toBe(503);
  });
});

describe("a Project item's repository", () => {
  // The Repository fields GitHub never answers null that its owner's Tenant knows; the rest are the
  // repository's own settings, refused by name (the #204 tests at the end).
  const WHOLE =
    "id name nameWithOwner owner{login} url sshUrl isPrivate isFork isArchived visibility hasIssuesEnabled hasWikiEnabled createdAt updatedAt viewerCanAdminister isInOrganization isTemplate isMirror hasDiscussionsEnabled stargazerCount viewerHasStarred";

  it("answers every non-null field through an item's content and its Repository value, reading every item's together once", async () => {
    const fields = [...FIELDS, field(22, "Repository", "REPOSITORY")];
    const second: Projects.ItemVal = { ...ITEM, itemId: 2, position: 2 };
    const w = fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) => {
        const framed = { project: PROJECT, fields };
        if (s.path === "/")
          return {
            status: 200,
            body: { ...PROJECT_VIEW, fieldVals: fields, fields: fields.length },
          };
        if (s.path.split("?")[0] === "/items" && s.method === "GET")
          return {
            status: 200,
            body: {
              ...framed,
              page: { rows: [ITEM, second, DRAFT], total: 3, after: null },
            },
          };
        return graphqlProject(s);
      },
    });
    const r = await gql(
      w,
      'query{user(login:"mona"){projectV2(number:1){items(first:5){nodes{content{__typename ... on Issue{repository{' +
        WHOLE +
        "}}} fieldValues(first:20){nodes{__typename ... on ProjectV2ItemFieldRepositoryValue{repository{" +
        WHOLE +
        "}}}}}}}}}",
    );
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    type Repo = Record<string, unknown>;
    const items = (
      a.data as {
        user: {
          projectV2: {
            items: {
              nodes: {
                content: { __typename: string; repository?: Repo };
                fieldValues: {
                  nodes: { __typename: string; repository?: Repo }[];
                };
              }[];
            };
          };
        };
      }
    ).user.projectV2.items.nodes;
    const whole = {
      id: expect.any(String) as string,
      name: PIN.name,
      nameWithOwner: PIN.owner + "/" + PIN.name,
      owner: { login: PIN.owner },
      url: expect.stringMatching(/\/acceptance\/pin$/) as string,
      sshUrl: expect.any(String) as string,
      isPrivate: false,
      isFork: false,
      isArchived: false,
      visibility: "PUBLIC",
      hasIssuesEnabled: expect.any(Boolean) as boolean,
      hasWikiEnabled: true,
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
      viewerCanAdminister: false,
      isInOrganization: true,
      isTemplate: false,
      isMirror: false,
      hasDiscussionsEnabled: false,
      stargazerCount: 0,
      viewerHasStarred: false,
    };
    for (const n of [0, 1]) {
      expect(items[n]?.content.repository).toEqual(whole);
      expect(
        items[n]?.fieldValues.nodes.find(
          (v) => v.__typename === "ProjectV2ItemFieldRepositoryValue",
        )?.repository,
      ).toEqual(whole);
    }
    expect(items[2]?.content.__typename).toBe("DraftIssue");
    // Both items' repositories, in both places, in one read.
    expect(w.sent.filter((s) => s.path === "/reads/readable")).toHaveLength(1);
  });

  it("reads nothing more for an item's repository's names", async () => {
    const w = fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: graphqlProject,
    });
    const r = await gql(
      w,
      'query{user(login:"mona"){projectV2(number:1){items(first:5){nodes{content{... on Issue{repository{id name nameWithOwner url}}}}}}}}',
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(w.sent.filter((s) => s.path === "/reads/readable")).toHaveLength(0);
  });
});

describe("a Project's collaborators (GitHub's ProjectV2Actor)", () => {
  // GitHub's ProjectV2Actor is User | Team, so a client asks `... on User`: an agent given a role
  // answers as one, with its own id (githost/githost#535).
  it("answers an agent collaborator as a User", async () => {
    const scout = 2 ** 40 + 1025;
    const w = fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) =>
        s.path === "/collaborators" && s.method === "PUT"
          ? {
              status: 200,
              body: {
                ...FRAMED,
                collaborators: [
                  {
                    person: { id: scout, login: "mona/scout", type: "Bot" },
                    role: "write",
                  },
                ],
                teams: [],
              } satisfies Projects.FramedCollaborators,
            }
          : graphqlProject(s),
    });
    const r = await gql(
      w,
      `mutation{updateProjectV2Collaborators(input:{projectId:"${projectNodeId("ProjectV2", PROJECT.id)}",collaborators:[{userId:"${btoa("BOT_" + String(scout))}",role:WRITER}]}){collaborators(first:10){totalCount nodes{__typename ... on User{login id databaseId}}}}}`,
    );
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      data: {
        updateProjectV2Collaborators: {
          collaborators: {
            totalCount: 1,
            nodes: [
              {
                __typename: "User",
                login: "mona/scout",
                id: accountNodeId("Bot", scout),
                // Made before agents' ids were kept under 2^31: past GraphQL's Int, so null.
                databaseId: null,
              },
            ],
          },
        },
      },
    });
  });
});

describe("a Project's status updates (GitHub's ProjectV2StatusUpdate)", () => {
  const UPDATE: Projects.StatusUpdateVal = {
    id: 4,
    status: "AT_RISK",
    startDate: null,
    targetDate: "2027-01-15",
    body: "The ferry slip is **late**.",
    creator: MONA_PERSON,
    createdAt: 1_797_000_000_000,
    updatedAt: 1_797_000_000_000,
  };
  const world = () =>
    fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) => {
        if (!s.path.startsWith("/status-updates")) return graphqlProject(s);
        if (s.method === "GET")
          return {
            status: 200,
            body: {
              project: PROJECT,
              role: "write",
              updates: [UPDATE],
              total: 3,
              after: "4",
            } satisfies Projects.FramedStatusUpdates,
          };
        if (s.method === "DELETE") return { status: 204, body: undefined };
        return { status: s.method === "POST" ? 201 : 200, body: UPDATE };
      },
    });
  const ID = projectNodeId("ProjectV2StatusUpdate", PROJECT.id, 4);
  const ALL =
    "id databaseId status startDate targetDate body bodyHTML creator{login} createdAt updatedAt";
  const shown = {
    id: ID,
    databaseId: 4,
    status: "AT_RISK",
    startDate: null,
    targetDate: "2027-01-15",
    body: "The ferry slip is **late**.",
    bodyHTML: "<p>The ferry slip is <strong>late</strong>.</p>\n",
    creator: { login: "mona" },
    createdAt: expect.any(String) as string,
    updatedAt: expect.any(String) as string,
  };
  const asked = (w: ReturnType<typeof world>) =>
    w.sent.filter(
      (s) => s.to === "project" && s.path.startsWith("/status-updates"),
    );

  it("lists them newest first, a page in one read, and finds one by its id", async () => {
    const w = world();
    const r = await gql(
      w,
      `query{user(login:"mona"){projectV2(number:1){statusUpdates(first:1){totalCount pageInfo{hasNextPage endCursor} nodes{${ALL}}}}}}`,
    );
    bounded(r);
    expect(answerOf(r)).toMatchObject({
      errors: [],
      data: {
        user: {
          projectV2: {
            statusUpdates: {
              totalCount: 3,
              pageInfo: { hasNextPage: true, endCursor: "4" },
              nodes: [shown],
            },
          },
        },
      },
    });
    expect(asked(w).map((s) => s.path)).toEqual(["/status-updates?first=1"]);
    const one = world();
    const n = await gql(
      one,
      `query{node(id:"${ID}"){... on ProjectV2StatusUpdate{${ALL} project{title}}}}`,
    );
    bounded(n);
    expect(answerOf(n)).toMatchObject({
      errors: [],
      data: { node: { ...shown, project: { title: PROJECT.title } } },
    });
    // One that's gone: the page before the next id holds another.
    const gone = await gql(
      world(),
      `query{node(id:"${projectNodeId("ProjectV2StatusUpdate", PROJECT.id, 9)}"){id}}`,
    );
    expect(answerOf(gone).errors).toHaveLength(1);
  });

  it("posts, changes only what's given, clears with null, and deletes", async () => {
    const w = world();
    const made = await gql(
      w,
      `mutation{createProjectV2StatusUpdate(input:{projectId:"${projectNodeId("ProjectV2", PROJECT.id)}",status:AT_RISK,targetDate:"2027-01-15",body:"Late"}){statusUpdate{${ALL}}}}`,
    );
    bounded(made);
    expect(answerOf(made)).toMatchObject({
      errors: [],
      data: { createProjectV2StatusUpdate: { statusUpdate: shown } },
    });
    const changed = await gql(
      w,
      `mutation{updateProjectV2StatusUpdate(input:{statusUpdateId:"${ID}",status:COMPLETE,targetDate:null}){statusUpdate{id}}}`,
    );
    bounded(changed);
    expect(answerOf(changed).errors).toEqual([]);
    const deleted = await gql(
      w,
      `mutation{deleteProjectV2StatusUpdate(input:{statusUpdateId:"${ID}"}){deletedStatusUpdateId projectV2{title}}}`,
    );
    bounded(deleted);
    expect(answerOf(deleted)).toMatchObject({
      errors: [],
      data: {
        deleteProjectV2StatusUpdate: {
          deletedStatusUpdateId: ID,
          projectV2: { title: PROJECT.title },
        },
      },
    });
    expect(asked(w).map((s) => [s.method, s.path, s.body ?? null])).toEqual([
      [
        "POST",
        "/status-updates",
        {
          status: "AT_RISK",
          startDate: null,
          targetDate: "2027-01-15",
          body: "Late",
        },
      ],
      ["PATCH", "/status-updates/4", { status: "COMPLETE", targetDate: null }],
      ["DELETE", "/status-updates/4", null],
    ]);
  });
});

describe("a Project's multi-select field (GitHub's ProjectV2MultiSelectField)", () => {
  const option = (id: string, name: string): Projects.FieldOption => ({
    id,
    name,
    color: "BLUE",
    description: "",
  });
  const AREAS = field(23, "Areas", "MULTI_SELECT", [
    option("w", "Web"),
    option("a", "API"),
    option("d", "Docs"),
  ]);
  const world = () => {
    const fields = [...FIELDS, AREAS];
    const framed = { project: PROJECT, fields };
    // Chosen in another order than the field's.
    const item: Projects.ItemVal = {
      ...ITEM,
      values: [{ fieldId: 23, kind: "options", optionIds: ["a", "w"] }],
    };
    return fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) => {
        if (s.path === "/")
          return {
            status: 200,
            body: { ...PROJECT_VIEW, fieldVals: fields, fields: fields.length },
          };
        if (s.path === "/fields" && s.method === "POST")
          return { status: 201, body: { ...framed, field: AREAS } };
        if (s.path.split("?")[0] === "/items" && s.method === "GET")
          return {
            status: 200,
            body: {
              ...framed,
              page: { rows: [item, DRAFT], total: 2, after: null },
            },
          };
        return graphqlProject(s);
      },
    });
  };

  it("answers its options, and what an item holds in the field's order, nothing where it holds none", async () => {
    const r = await gql(
      world(),
      'query{user(login:"mona"){projectV2(number:1){field(name:"Areas"){... on ProjectV2MultiSelectField{name dataType multiSelectOptions(names:["web","DOCS"]){id name color}}} items(first:5){nodes{fieldValueByName(name:"Areas"){... on ProjectV2ItemFieldMultiSelectValue{value options{id name} field{... on ProjectV2MultiSelectField{name}}}}}}}}}',
    );
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    expect(a.data).toEqual({
      user: {
        projectV2: {
          field: {
            name: "Areas",
            dataType: "MULTI_SELECT",
            multiSelectOptions: [
              { id: "w", name: "Web", color: "BLUE" },
              { id: "d", name: "Docs", color: "BLUE" },
            ],
          },
          items: {
            nodes: [
              {
                fieldValueByName: {
                  value: "Web, API",
                  options: [
                    { id: "w", name: "Web" },
                    { id: "a", name: "API" },
                  ],
                  field: { name: "Areas" },
                },
              },
              { fieldValueByName: null },
            ],
          },
        },
      },
    });
  });

  it("is made with its options, and sets every option an item holds in one value", async () => {
    const w = world();
    const project = projectNodeId("ProjectV2", PROJECT.id);
    const made = await gql(
      w,
      `mutation{createProjectV2Field(input:{projectId:"${project}",name:"Areas",dataType:MULTI_SELECT,multiSelectOptions:[{name:"Web",color:BLUE,description:""}]}){projectV2Field{... on ProjectV2MultiSelectField{id name}}}}`,
    );
    expect(answerOf(made).errors).toEqual([]);
    expect(w.sent.find((s) => s.path === "/fields")?.body).toMatchObject({
      dataType: "MULTI_SELECT",
      options: [{ id: null, name: "Web", color: "BLUE", description: "" }],
    });
    const fieldId = projectNodeId("ProjectV2MultiSelectField", PROJECT.id, 23);
    const itemId = projectNodeId("ProjectV2Item", PROJECT.id, 1);
    await gql(
      w,
      `mutation{updateProjectV2ItemFieldValue(input:{projectId:"${project}",itemId:"${itemId}",fieldId:"${fieldId}",value:{multiSelectOptionIds:["w","d"]}}){projectV2Item{id}}}`,
    );
    expect(
      w.sent.find((s) => s.method === "PATCH" && s.path.startsWith("/items/"))
        ?.body,
    ).toMatchObject({
      values: [{ fieldId: 23, value: { optionIds: ["w", "d"] } }],
    });
    // An issue its Status should have closed, and may not have: the answer's header says so.
    const set = async (value: string) =>
      (
        await gql(
          w,
          `mutation{updateProjectV2ItemFieldValue(input:{projectId:"${project}",itemId:"${itemId}",fieldId:"${projectNodeId("ProjectV2SingleSelectField", PROJECT.id, 3)}",value:{singleSelectOptionId:"${value}"}}){projectV2Item{id}}}`,
        )
      ).headers.get("x-githost-auto-close");
    expect(await set("failing")).toBe("failed");
    expect(await set("todo")).toBeNull();
  });
});

describe("a Project item's Reviewers and Linked pull requests (GitHub's field values)", () => {
  it("answers them from what the item's Repo last told, and nothing where there's none", async () => {
    const fields = [
      ...FIELDS,
      field(20, "Linked pull requests", "LINKED_PULL_REQUESTS"),
      field(21, "Reviewers", "REVIEWERS"),
    ];
    const facts =
      ITEM.content.type === "Issue" ? ITEM.content.facts : undefined;
    if (facts === undefined) throw new Error("ITEM is an issue");
    const item: Projects.ItemVal = {
      ...ITEM,
      content: {
        type: "Issue",
        facts: {
          ...facts,
          linkedPulls: [
            {
              number: 9,
              title: "Fix it",
              state: "open",
              merged: false,
              draft: true,
            },
          ],
          reviewers: [{ person: MONA_PERSON, word: "approved" }],
        },
      },
    };
    const w = fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) => {
        const framed = { project: PROJECT, fields };
        if (s.path === "/")
          return {
            status: 200,
            body: { ...PROJECT_VIEW, fieldVals: fields, fields: fields.length },
          };
        if (s.path.split("?")[0] === "/items" && s.method === "GET")
          return {
            status: 200,
            body: {
              ...framed,
              page: { rows: [item, DRAFT], total: 2, after: null },
            },
          };
        return graphqlProject(s);
      },
    });
    const r = await gql(
      w,
      'query{user(login:"mona"){projectV2(number:1){items(first:5){nodes{fieldValues(first:20){nodes{__typename ... on ProjectV2ItemFieldPullRequestValue{field{... on ProjectV2Field{name}} pullRequests(first:10){totalCount nodes{number title url state isDraft merged repository{nameWithOwner}}}} ... on ProjectV2ItemFieldReviewerValue{field{... on ProjectV2Field{name}} reviewers(first:10){totalCount nodes{__typename ... on User{login}}}}}}}}}}}',
    );
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    const items = (
      a.data as {
        user: {
          projectV2: {
            items: {
              nodes: { fieldValues: { nodes: { __typename: string }[] } }[];
            };
          };
        };
      }
    ).user.projectV2.items.nodes;
    const kinds = (n: number) =>
      items[n]?.fieldValues.nodes.map((v) => v.__typename) ?? [];
    expect(items[0]?.fieldValues.nodes).toEqual(
      expect.arrayContaining([
        {
          __typename: "ProjectV2ItemFieldPullRequestValue",
          field: { name: "Linked pull requests" },
          pullRequests: {
            totalCount: 1,
            nodes: [
              {
                number: 9,
                title: "Fix it",
                url: expect.stringMatching(
                  /\/acceptance\/pin\/pull\/9$/,
                ) as string,
                state: "OPEN",
                isDraft: true,
                merged: false,
                repository: { nameWithOwner: "acceptance/pin" },
              },
            ],
          },
        },
        {
          __typename: "ProjectV2ItemFieldReviewerValue",
          field: { name: "Reviewers" },
          reviewers: {
            totalCount: 1,
            nodes: [{ __typename: "User", login: MONA_PERSON.login }],
          },
        },
      ]),
    );
    // A draft has neither: GitHub leaves an empty field out of fieldValues.
    expect(kinds(1)).not.toContain("ProjectV2ItemFieldPullRequestValue");
    expect(kinds(1)).not.toContain("ProjectV2ItemFieldReviewerValue");
  });
});

describe("gh on an Enterprise host and from a branch", () => {
  it("answers assignableUsers as gh asks it there: people and agents with triage or more, paged", async () => {
    const w = world();
    // api/queries_repo.go RepoAssignableUsers, as gh 2.107 sends it.
    const r = await gql(
      w,
      "query RepositoryAssignableUsers($endCursor:String$name:String!$owner:String!){repository(owner: $owner, name: $name){assignableUsers(first: 100, after: $endCursor){nodes{id,login,name},pageInfo{hasNextPage,endCursor}}}}",
      { owner: PIN.owner, name: PIN.name, endCursor: null },
    );
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    const got = (
      a.data as {
        repository: {
          assignableUsers: {
            nodes: { id: string; login: string }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      }
    ).repository.assignableUsers;
    expect(got.nodes.map((n) => n.login)).toEqual(["mona"]);
    expect(got.nodes[0]?.id).toMatch(/^VV8xMDE/);
    // The Tenant's window has more past it: gh follows the cursor.
    expect(got.pageInfo.hasNextPage).toBe(true);
    expect(got.pageInfo.endCursor).not.toBeNull();
  });

  it("finds a branch's pull as gh pr view does, answering the open one with what only its own reads have", async () => {
    const closed = {
      ...PULL,
      issue: { ...PULL.issue, number: 99, state: "closed" as const },
    };
    const heads: string[] = [];
    const w = fakeWorld({
      repo: (s) => {
        const [path = "", query = ""] = s.path.split("?");
        if (s.method === "GET" && path === "/pulls") {
          heads.push(new URLSearchParams(query).get("head") ?? "");
          return {
            status: 200,
            body: {
              items: [closed, PULL],
              next: null,
              counts: { open: 1, closed: 1 },
            },
          };
        }
        return graphqlRepo(s);
      },
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    // As gh 2.107 sends it for gh pr view <branch>.
    const text =
      "query PullRequestForBranch($owner: String!, $repo: String!, $headRefName: String!, $states: [PullRequestState!]) { repository(owner: $owner, name: $repo) { pullRequests(headRefName: $headRefName, states: $states, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {url,number,title,state,body,author{login,...on User{id,name}},autoMergeRequest {authorEmail,commitBody,commitHeadline,mergeMethod,enabledAt,enabledBy{login,...on User{id,name}}},isDraft,maintainerCanModify,mergeable,additions,deletions,commits{totalCount},baseRefName,headRefName,headRepositoryOwner{id,login,...on User{name}},headRepository{id,name,nameWithOwner},isCrossRepository,reviewRequests(first: 100) {nodes {requestedReviewer {__typename,...on User{login,name},...on Bot{login},...on Team{organization{login}name,slug}}}},reviews(first: 100) {nodes {id,author{login},authorAssociation,submittedAt,body,state,commit{oid},reactionGroups{content,users{totalCount}}}pageInfo{hasNextPage,endCursor}totalCount},assignees(first:100){nodes{id,login,name,databaseId},totalCount},labels(first:100){nodes{id,name,description,color},totalCount},milestone{number,title,description,dueOn},comments(first: 100) {nodes {id,author{login,...on User{id,name}},authorAssociation,body,createdAt,includesCreatedEdit,isMinimized,minimizedReason,reactionGroups{content,users{totalCount}},url,viewerDidAuthor},pageInfo{hasNextPage,endCursor},totalCount},reactionGroups{content,users{totalCount}},createdAt,statusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100) {nodes {__typename...on StatusContext {context,state,targetUrl,createdAt,description},...on CheckRun {name,checkSuite{workflowRun{workflow{name}}},status,conclusion,startedAt,completedAt,detailsUrl}},pageInfo{hasNextPage,endCursor}}}}}},id} } defaultBranchRef { name } } }";
    const doc = parse(text);
    const op = getOperationAST(doc) ?? undefined;
    if (op === undefined) throw new Error("no operation");
    const vars = {
      owner: PIN.owner,
      repo: PIN.name,
      headRefName: "feature",
      states: null,
    };
    const plan = planOf(schema, doc, op, vars);
    expect(plan.errors.map((e) => e.message)).toEqual([]);
    expect(plan.headOne).toBe(true);
    const r = await gql(w, text, vars);
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    const nodes = (
      a.data as {
        repository: {
          pullRequests: { nodes: { number: number; state: string }[] };
        };
      }
    ).repository.pullRequests.nodes;
    // The open one, though the closed one is newer: gh takes an open pull first.
    expect(nodes.map((n) => [n.number, n.state])).toEqual([
      [PULL.issue.number, "OPEN"],
    ]);
    expect(heads.length).toBeGreaterThan(0);
    // gh pr checks <branch> asks its checks by name alone.
    const checks = await gql(
      w,
      "query PullRequestForBranch($owner:String!,$repo:String!,$headRefName:String!,$states:[PullRequestState!]){repository(owner:$owner,name:$repo){pullRequests(headRefName:$headRefName,states:$states,first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number,state,baseRefName,headRefName,isCrossRepository,headRepositoryOwner{id,login,...on User{name}},statusCheckRollup:commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ...on CheckRun{name,status,conclusion}},pageInfo{hasNextPage,endCursor}}}}}}}}defaultBranchRef{name}}}",
      vars,
    );
    expect(answerOf(checks).errors).toEqual([]);
    bounded(checks);
    // Its heads alone stay a list: gh pr list --head.
    const listDoc = parse(
      'query{repository(owner:"acceptance",name:"pin"){pullRequests(headRefName:"feature",first:30){nodes{number state headRefName baseRefName}}}}',
    );
    const listOp = getOperationAST(listDoc) ?? undefined;
    if (listOp === undefined) throw new Error("no operation");
    const listPlan = planOf(schema, listDoc, listOp, {});
    expect(listPlan.errors).toEqual([]);
    expect(listPlan.headOne).toBe(false);
  });
});

describe("the plan's sources", () => {
  it("charge what the rest functions they call may make (their BOUNDS)", () => {
    expect([
      sourceOf("createPullRequest").cost,
      sourceOf("createRepository").cost,
      sourceOf("cloneTemplateRepository").cost,
      sourceOf("assignableUsers").cost,
    ]).toEqual([
      RestPulls.BOUNDS.openStoredPull,
      // An organization's, its directory row read first: the dearer of the two.
      RestRepos.BOUNDS.createOrgRepo,
      RestRepos.BOUNDS.cloneTemplateRepo,
      RestCollaborators.BOUNDS.listCollaborators,
    ]);
  });
});

describe("POST /api/graphql", () => {
  it("answers the viewer from its seal: the caller's calls and nothing more", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login __typename } }");
    expect(answerOf(r)).toEqual({
      data: { viewer: { login: "mona", __typename: "User" } },
      errors: [],
    });
    expect(r.planned).toBe(CALLER_CALLS);
    bounded(r);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("takes a fine-grained token, and creates a repository with one only where REST would", async () => {
    const w = world();
    const narrow = { auth: "Bearer " + w.accounts.narrow.token };
    expect(
      answerOf(await gql(w, "{ viewer { login } }", {}, narrow)),
    ).toMatchObject({ data: { viewer: {} }, errors: [] });
    const create =
      'mutation { createRepository(input: {name: "n", visibility: PRIVATE}) { repository { name } } }';
    const created = (): number =>
      w.sent.filter((s) => s.to === "repo-service" && s.path === "/repos")
        .length;
    const refused = answerOf(await gql(w, create, {}, narrow));
    expect(refused.errors).toMatchObject([
      {
        message: expect.stringContaining(
          "fine-grained tokens can't create repositories",
        ) as unknown,
      },
    ]);
    expect(created()).toBe(0);
    await gql(w, create, {}, { auth: "Bearer " + w.accounts.wide.token });
    expect(created()).toBe(1);
    // gh repo create --homepage --disable-wiki --disable-issues: all of it reaches the create.
    await gql(
      w,
      'mutation { createRepository(input: {name: "n", visibility: PRIVATE, homepageUrl: "https://n.test", hasWikiEnabled: false, hasIssuesEnabled: false}) { repository { name } } }',
    );
    expect(
      w.sent.findLast((s) => s.to === "repo-service" && s.path === "/repos")
        ?.body,
    ).toMatchObject({
      homepage: "https://n.test",
      settings: { hasWiki: false, hasIssues: false },
    });
    const team = answerOf(
      await gql(
        w,
        'mutation { createRepository(input: {name: "n", visibility: PRIVATE, teamId: "T_1"}) { repository { name } } }',
      ),
    );
    expect(team.errors).toMatchObject([
      { message: expect.stringContaining("teamId") as unknown },
    ]);
    expect(created()).toBe(2);
    // gh repo create --template owner/name: gh's own mutation, by the template's and the owner's ids.
    const ids = answerOf(
      await gql(
        w,
        '{ viewer { id } repository(owner: "acceptance", name: "pin") { id databaseId isTemplate } }',
      ),
    ).data as {
      viewer: { id: string };
      repository: { id: string; databaseId: number; isTemplate: boolean };
    };
    expect(ids.repository.isTemplate).toBe(false);
    const clone = await gql(
      w,
      "mutation CloneTemplateRepository($input: CloneTemplateRepositoryInput!) { cloneTemplateRepository(input: $input) { repository { id name owner { login } url } } }",
      {
        input: {
          repositoryId: ids.repository.id,
          ownerId: ids.viewer.id,
          name: "n",
          visibility: "PUBLIC",
          includeAllBranches: true,
        },
      },
    );
    expect(answerOf(clone).errors).toEqual([]);
    bounded(clone);
    expect(
      w.sent.findLast((s) => s.to === "repo-service" && s.path === "/repos")
        ?.body,
    ).toMatchObject({
      name: "n",
      visibility: "public",
      template: {
        id: ids.repository.databaseId,
        name: "acceptance/pin",
        everyBranch: true,
      },
    });
  });

  it("charges the plan's points to the graphql bucket, and says so in the headers", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login } }");
    const meters = w.sent.flatMap((s) => {
      const b = s.body;
      return typeof b === "object" && b !== null && "meter" in b
        ? [b.meter]
        : [];
    });
    expect(meters).toEqual([
      { resource: "graphql", cost: 1, write: false, conditional: false },
    ]);
    expect(r.headers.get("x-ratelimit-resource")).toBe("graphql");
  });

  it("reads a repository and its issue, every call on the caller's seal", async () => {
    const w = world();
    const r = await gql(
      w,
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ nameWithOwner isPrivate issue(number:1){ title state author{ login } comments(last:1){ totalCount nodes{ body } } } } }",
      { o: "acceptance", n: "pin" },
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          nameWithOwner: "acceptance/pin",
          isPrivate: false,
          issue: {
            title: ISSUE.title,
            state: "OPEN",
            author: { login: "mona" },
            comments: { totalCount: 1, nodes: [{ body: COMMENT.body }] },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    for (const s of w.sent.filter((x) => x.to === "repo"))
      expect(s.authorization).toMatch(/^Bearer \S+$/);
  });

  it("lists a body's edits newest first, each with the text it left, the created text last (githost#416)", async () => {
    // Two edits kept: version 1 replaced "first", version 2 replaced "second"; the body now is ISSUE's.
    const kept = (thing: string) => ({
      status: 200,
      body: {
        items:
          thing === "issue/1/body"
            ? [
                {
                  version: 2,
                  actor: 101,
                  reason: "edit",
                  at: 3000,
                  bytes: 8,
                  prior: '"second"',
                },
                {
                  version: 1,
                  actor: 101,
                  reason: "edit",
                  at: 2000,
                  bytes: 7,
                  prior: '"first"',
                },
              ]
            : [],
      },
    });
    const query =
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ issue(number:1){ userContentEdits(first:10){ totalCount nodes{ editor{ login } diff } } } } }";
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.split("?")[0] === "/issues/versions"
          ? kept(new URL("http://x" + s.path).searchParams.get("thing") ?? "")
          : graphqlRepo(s),
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    const r = await gql(w, query, { o: "acceptance", n: "pin" });
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            userContentEdits: {
              totalCount: 3,
              nodes: [
                { editor: { login: "mona" }, diff: ISSUE.body },
                { editor: { login: "mona" }, diff: "second" },
                { editor: { login: "mona" }, diff: "first" },
              ],
            },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    // Who may not see the history (the Repo's 404) reads none.
    const hidden = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.split("?")[0] === "/issues/versions"
          ? { status: 404, body: { type: "not-found", message: "Not Found" } }
          : graphqlRepo(s),
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    expect(
      answerOf(await gql(hidden, query, { o: "acceptance", n: "pin" })),
    ).toEqual({
      data: { repository: { issue: { userContentEdits: null } } },
      errors: [],
    });
  });

  it("says who reacted and whether the reader did, a page of comments in one read (githost#614)", async () => {
    const hearts = (n: number): Issues.ReactionCounts => ({
      total: n,
      counts: { ...COMMENT.reactions.counts, heart: n },
    });
    const asked: string[] = [];
    const w = fakeWorld({
      repo: (s) => {
        const path = s.path.split("?")[0];
        if (s.method !== "GET") return graphqlRepo(s);
        if (path === "/issues/1")
          return { status: 200, body: { ...ISSUE, reactions: hearts(3) } };
        if (path === "/issues/1/comments")
          return {
            status: 200,
            body: {
              items: [
                { ...COMMENT, commentId: 1, reactions: hearts(1) },
                { ...COMMENT, commentId: 2, reactions: hearts(1) },
                { ...COMMENT, commentId: 3, reactions: hearts(0) },
              ],
              next: null,
            } satisfies Repo.Page<Issues.CommentVal>,
          };
        if (path !== "/issues/reactors") return graphqlRepo(s);
        asked.push(new URL("http://x" + s.path).search);
        const people = [{ account: 101, at: 1_700_000_000_000 }];
        return {
          status: 200,
          body: {
            items: [
              { subject: "issue", subjectId: 1, content: "heart", people },
              {
                subject: "issue-comment",
                subjectId: 2,
                content: "heart",
                people,
              },
            ],
            mine: [
              { subject: "issue-comment", subjectId: 2, content: "heart" },
            ],
          } satisfies Issues.Reactors,
        };
      },
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    const r = await gql(
      w,
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ issue(number:1){ " +
        "reactionGroups{ content users(first:1){ totalCount nodes{ login } } reactors(first:2){ edges{ reactedAt node{ ... on User{ login } } } pageInfo{ hasNextPage } } } " +
        "comments(first:10){ nodes{ reactionGroups{ content viewerHasReacted } } } } } }",
      { o: "acceptance", n: "pin" },
    );
    bounded(r);
    const { data, errors } = answerOf(r) as {
      data: {
        repository: {
          issue: {
            reactionGroups: { content: string }[];
            comments: {
              nodes: {
                reactionGroups: {
                  content: string;
                  viewerHasReacted: boolean;
                }[];
              }[];
            };
          };
        };
      };
      errors: unknown[];
    };
    expect(errors).toEqual([]);
    const { issue } = data.repository;
    expect(issue.reactionGroups.find((g) => g.content === "HEART")).toEqual({
      content: "HEART",
      users: { totalCount: 3, nodes: [{ login: "mona" }] },
      reactors: {
        edges: [{ reactedAt: "2023-11-14T22:13:20Z", node: { login: "mona" } }],
        pageInfo: { hasNextPage: true },
      },
    });
    expect(
      issue.comments.nodes.map((c) =>
        c.reactionGroups.flatMap((g) =>
          g.viewerHasReacted ? [g.content] : [],
        ),
      ),
    ).toEqual([[], ["HEART"], []]);
    // The issue's own, and its comments' together: the one no one reacted to isn't asked about.
    expect(asked.toSorted()).toEqual([
      "?comments=1%2C2&most=0",
      "?issues=1&most=2",
    ]);
  });

  it("answers an assignee's databaseId as GraphQL's Int, null for an agent's id past it (gh issue view)", async () => {
    // mona/scout, an agent made before ids were kept under 2^31: its id fails Int, so it answers null
    // and the rest of the answer stands, instead of the whole query failing as gh saw it.
    const assigned = { ...ISSUE, assignees: [101, 2 ** 40 + 1025] };
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.split("?")[0] === "/issues/1"
          ? { status: 200, body: assigned }
          : graphqlRepo(s),
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    const r = await gql(
      w,
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ issue(number:1){ assignees(first:10){ nodes{ login databaseId } } } } }",
      { o: "acceptance", n: "pin" },
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            assignees: {
              nodes: [
                { login: "mona", databaseId: 101 },
                { login: "mona/scout", databaseId: null },
              ],
            },
          },
        },
      },
      errors: [],
    });
  });

  it("reads a pull request's view in one call: reviews, comments, checks and what's required", async () => {
    const w = world();
    const r = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on PullRequest{ number reviews(first:10){ nodes{ state } } comments(first:10){ totalCount } commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts(first:100){ nodes{ ...on CheckRun{ name conclusion isRequired(pullRequestId:$id) } } } } } } } } } }",
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: {
        node: {
          number: PULL.issue.number,
          reviews: { nodes: [{ state: "APPROVED" }] },
          comments: { totalCount: 1 },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      nodes: [
                        {
                          name: "build",
                          conclusion: "FAILURE",
                          isRequired: true,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.includes("/view")),
    ).toHaveLength(1);
  });

  it("lists issues and pages them with a cursor that reads back", async () => {
    const w = world();
    const q =
      'query($a:String){ repository(owner:"acceptance",name:"pin"){ issues(first:1,after:$a){ totalCount nodes{ number } pageInfo{ hasNextPage endCursor } } } }';
    const r = await gql(w, q, { a: null });
    const page = answerOf(r);
    expect(page.errors).toEqual([]);
    bounded(r);
    const bad = await gql(w, q, { a: "nope" });
    expect(JSON.stringify(answerOf(bad).errors)).toContain(
      "does not appear to be a valid cursor",
    );
  });

  it("says where to go on from after a page with no issues that has more to look through", async () => {
    const asked: string[] = [];
    const w = fakeWorld({
      repo: (s) => {
        if (s.method !== "GET" || !s.path.startsWith("/issues?"))
          return graphqlRepo(s);
        const cursor = new URLSearchParams(s.path.split("?")[1]).get("cursor");
        asked.push(cursor ?? "");
        const counts = { open: 1, closed: 0, atLeast: ["open"] };
        return {
          status: 200,
          body:
            cursor === null
              ? { items: [], next: "9.9", counts }
              : { items: [ISSUE], next: null, counts },
        };
      },
    });
    const q =
      'query($a:String){ repository(owner:"acceptance",name:"pin"){ issues(first:1,after:$a){ nodes{ number } pageInfo{ hasNextPage endCursor } } } }';
    const issuesOf = async (a: string | null) => {
      const { data } = answerOf(await gql(w, q, { a })) as {
        readonly data: {
          readonly repository: {
            readonly issues: {
              readonly nodes: readonly { readonly number: number }[];
              readonly pageInfo: {
                readonly hasNextPage: boolean;
                readonly endCursor: string | null;
              };
            };
          };
        };
      };
      return data.repository.issues;
    };
    const first = await issuesOf(null);
    expect(first.nodes).toEqual([]);
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(first.pageInfo.endCursor).not.toBeNull();
    const second = await issuesOf(first.pageInfo.endCursor);
    expect(second.nodes).toEqual([{ number: ISSUE.number }]);
    expect(second.pageInfo.hasNextPage).toBe(false);
    expect(asked).toEqual(["", "9.9"]);
  });

  it("makes a mutation one Domain write: closing a pull request", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($id:ID!){ closePullRequest(input:{pullRequestId:$id}){ pullRequest{ state } } }",
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: { closePullRequest: { pullRequest: { state: "CLOSED" } } },
      errors: [],
    });
    bounded(r);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toHaveLength(1);
  });

  it("answers a repository the Repo hides as one that doesn't exist", async () => {
    const w = fakeWorld({ repo: graphqlRepo, hidden: true });
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ issue(number:1){ title } } }',
    );
    const a = answerOf(r);
    expect(a.data).toEqual({ repository: null });
    expect(JSON.stringify(a.errors)).toContain("NOT_FOUND");
    bounded(r);
  });

  it("answers a node id by its repository's id, so a renamed repository's ids still resolve", async () => {
    const w = world();
    const stale = nodeId("Issue", { ...PIN, name: "old-name" }, 1);
    const r = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on Issue{ title } } }",
      { id: stale },
    );
    expect(answerOf(r)).toEqual({
      data: { node: { title: ISSUE.title } },
      errors: [],
    });
    bounded(r);
  });
});

describe("a fork head's repository", () => {
  const FORK = { id: 502, owner_id: 101, name: "pin" };
  const FORK_PULL: Pulls.Val = {
    ...PULL_VAL,
    head: { ...PULL_VAL.head, repoId: FORK.id },
  };
  const FORK_VIEW: Repo.View = {
    ...REPO_VIEW,
    repo: {
      ...REPO_VIEW.repo,
      repoId: FORK.id,
      ownerId: 101,
      parentId: PIN.id,
      description: "mona's fork",
    },
  };
  const FORK_ENTRY: Reads.ReadableAnswer["found"][number]["repo"] = {
    repoId: FORK.id,
    name: "pin",
    ownerId: 101,
    ownerLogin: "mona",
    visibility: "public",
    archived: false,
    hasWiki: true,
    hasIssues: true,
    isTemplate: false,
    createdAt: 1,
    description: "mona's fork",
    topics: [],
    defaultBranch: "main",
    parentId: PIN.id,
    updatedAt: 2,
    pushedAt: null,
    lastPush: null,
    refs: 1,
    openPulls: 0,
    role: "read",
  };
  /** The base's pull from mona/pin; the fork as `fork` says, to its own GET / and to a read by id. */
  const forkWorld = (
    fork: "seen" | "hidden",
    base: "public" | "private" = "public",
    name = FORK.name,
  ): FakeWorld =>
    fakeWorld({
      repos: [{ ...FORK, name }],
      repo: (s) => {
        if (
          s.name === "r" + String(FORK.id) &&
          s.method === "GET" &&
          s.path === "/"
        )
          return fork === "seen"
            ? { status: 200, body: FORK_VIEW }
            : { status: 404, body: { message: "Not Found" } };
        if (
          base !== "public" &&
          s.name === "r" + String(PIN.id) &&
          s.method === "GET" &&
          s.path === "/"
        )
          return {
            status: 200,
            body: {
              ...REPO_VIEW,
              repo: { ...REPO_VIEW.repo, visibility: base },
            },
          };
        if (
          s.method === "GET" &&
          (s.path.split("?")[0] ?? "").endsWith("/view")
        )
          return { status: 200, body: { ...VIEW, pull: FORK_PULL } };
        return graphqlRepo(s);
      },
      service: (s) =>
        s.path === "/reads/readable" && JSON.stringify(s.body).includes("502")
          ? {
              status: 200,
              body: {
                asOf: 0,
                unread: { names: [], ids: [] },
                found:
                  fork === "seen" ? [{ asked: "502", repo: FORK_ENTRY }] : [],
              } satisfies Reads.ReadableAnswer,
            }
          : undefined,
    });
  const readsOf = (w: FakeWorld): number =>
    w.sent.filter((s) => s.path === "/reads/readable").length;
  const forkReads = (w: FakeWorld): readonly Sent[] =>
    w.sent.filter((s) => s.to === "repo" && s.name === "r" + String(FORK.id));
  const q = (fields: string): string =>
    "query($id:ID!){ node(id:$id){ ...on PullRequest{ isCrossRepository headRepository{ " +
    fields +
    " } } } }";

  it("is compared with the pull's base by its owner, as gh pr update-branch asks, whatever its own name", async () => {
    for (const name of ["pin", "pin-of-mona"]) {
      const w = forkWorld("seen", "public", name);
      const r = await gql(
        w,
        "query($id:ID!,$h:String!){ node(id:$id){ ...on PullRequest{ baseRef{ compare(headRef:$h){ aheadBy, behindBy, status } } } } }",
        { id: PR_ID, h: "mona:topic" },
      );
      expect(answerOf(r)).toEqual({
        data: {
          node: {
            baseRef: {
              compare: { aheadBy: 2, behindBy: 0, status: "AHEAD" },
            },
          },
        },
        errors: [],
      });
      bounded(r);
      const [asked] = w.sent.filter((s) => s.path === "/code/compare");
      expect(asked?.body).toMatchObject({
        repo: { owner: "acceptance", name: "pin" },
        headRepo: { owner: "mona", name },
        params: { head: "topic" },
      });
    }
  });

  it("answers its visibility and description from its own view, read on the caller's seal", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      q("nameWithOwner isPrivate visibility description"),
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: {
        node: {
          isCrossRepository: true,
          headRepository: {
            nameWithOwner: "mona/pin",
            isPrivate: false,
            visibility: "PUBLIC",
            description: "mona's fork",
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(forkReads(w)).toHaveLength(1);
    expect(forkReads(w)[0]?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("reads whether the caller can open it for its names alone, as gh asks them, once and never its own Repo", async () => {
    const w = forkWorld("seen");
    const r = await gql(w, q("name nameWithOwner owner { login }"), {
      id: PR_ID,
    });
    expect(answerOf(r).data).toEqual({
      node: {
        isCrossRepository: true,
        headRepository: {
          name: "pin",
          nameWithOwner: "mona/pin",
          owner: { login: "mona" },
        },
      },
    });
    bounded(r);
    expect(forkReads(w)).toEqual([]);
    expect(readsOf(w)).toBe(1);
  });

  it("answers null for a fork the caller can't see", async () => {
    const w = forkWorld("hidden");
    for (const fields of ["nameWithOwner isPrivate", "nameWithOwner", "id"]) {
      const r = await gql(w, q(fields), { id: PR_ID });
      expect(answerOf(r)).toEqual({
        data: { node: { isCrossRepository: true, headRepository: null } },
        errors: [],
      });
      bounded(r);
    }
  });

  it("answers null for a fork that was never here, a pull request's copied from GitHub, alone and in a list (githost#605)", async () => {
    const copied = {
      ...PULL_VAL,
      head: { ...PULL_VAL.head, repoId: Pulls.NEVER_HERE, goneAt: 1 },
    };
    const w = fakeWorld({
      repo: (s) => {
        const path = s.path.split("?")[0] ?? "";
        if (s.method === "GET" && path.endsWith("/view"))
          return { status: 200, body: { ...VIEW, pull: copied } };
        if (s.method === "GET" && path === "/pulls")
          return {
            status: 200,
            body: {
              items: [{ ...copied, queue: null, checks: null }],
              next: null,
              counts: { open: 1, closed: 0 },
            } satisfies Issues.List<Pulls.Listed>,
          };
        return graphqlRepo(s);
      },
    });
    const asked =
      "number isCrossRepository headRefName headRepository{ nameWithOwner } headRepositoryOwner{ login }";
    const shown = {
      number: PULL_VAL.number,
      isCrossRepository: true,
      headRefName: PULL_VAL.head.ref,
      headRepository: null,
      headRepositoryOwner: null,
    };
    const one = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on PullRequest{ " + asked + " } } }",
      { id: PR_ID },
    );
    expect(answerOf(one)).toEqual({ data: { node: shown }, errors: [] });
    bounded(one);
    // As `gh pr list` asks.
    const list = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ pullRequests(first:5){ nodes{ ' +
        asked +
        " } } } }",
    );
    expect(answerOf(list)).toEqual({
      data: { repository: { pullRequests: { nodes: [shown] } } },
      errors: [],
    });
    bounded(list);
  });

  it("names a private base's fork to whoever reads the base, private, as GitHub's private forks take on its access", async () => {
    const w = forkWorld("hidden", "private");
    for (const fields of [
      "nameWithOwner isPrivate",
      "nameWithOwner isPrivate description",
    ]) {
      const r = await gql(w, q(fields), { id: PR_ID });
      expect(answerOf(r).data).toEqual({
        node: {
          isCrossRepository: true,
          headRepository: {
            nameWithOwner: "mona/pin",
            isPrivate: true,
            ...(fields.includes("description") ? { description: null } : {}),
          },
        },
      });
      bounded(r);
    }
  });

  it("is a fork, and names its parent as the caller reads it", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      '{ repository(owner:"mona",name:"pin"){ isFork parent{ nameWithOwner isPrivate description viewerPermission owner{ login } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          isFork: true,
          parent: {
            nameWithOwner: "acceptance/pin",
            isPrivate: false,
            description: "The pin",
            viewerPermission: "WRITE",
            owner: { login: "acceptance" },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(w.sent.filter((s) => s.path === "/reads/readable")).toHaveLength(1);
  });

  it("answers no parent for one the caller can't read", async () => {
    const w = fakeWorld({
      repos: [FORK],
      repo: (s) =>
        s.name === "r" + String(FORK.id) && s.method === "GET" && s.path === "/"
          ? {
              status: 200,
              body: {
                ...FORK_VIEW,
                repo: { ...FORK_VIEW.repo, parentId: 999 },
              },
            }
          : undefined,
    });
    const r = await gql(
      w,
      '{ repository(owner:"mona",name:"pin"){ isFork parent{ nameWithOwner } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { repository: { isFork: true, parent: null } },
      errors: [],
    });
    bounded(r);
  });

  it("is refused under a list, where its reads would grow with the list", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ pullRequests(first:5){ nodes{ headRepository{ isPrivate } } } } }',
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(r.measured).toBe(0);
  });
});

describe("gh repo list, release list and view, pr view --json files, repo create in an org", () => {
  it("lists an owner's repositories as gh repo list asks: one Tenant read", async () => {
    const w = world();
    const LIST =
      "query RepositoryList($perPage:Int!,$endCursor:String,$privacy:RepositoryPrivacy,$fork:Boolean,$owner:String!) { repositoryOwner(login: $owner) { login repositories(first: $perPage, after: $endCursor, privacy: $privacy, isFork: $fork, ownerAffiliations: OWNER, orderBy: { field: PUSHED_AT, direction: DESC }) { nodes{nameWithOwner,description,isPrivate,isFork,isArchived,createdAt,pushedAt,visibility} totalCount pageInfo{hasNextPage,endCursor} } } }";
    const r = await gql(w, LIST, {
      owner: "acceptance",
      perPage: 30,
      privacy: "PRIVATE",
    });
    expect(answerOf(r)).toEqual({
      data: {
        repositoryOwner: {
          login: "acceptance",
          repositories: {
            nodes: [
              {
                nameWithOwner: "acceptance/pin",
                description: "The pin",
                isPrivate: true,
                isFork: false,
                isArchived: true,
                createdAt: "1970-01-01T00:00:00Z",
                pushedAt: "1970-01-01T00:00:00Z",
                visibility: "PRIVATE",
              },
            ],
            totalCount: 1,
            pageInfo: {
              hasNextPage: false,
              endCursor: expect.any(String) as unknown,
            },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    const listed = w.sent.filter(
      (s) => s.to === "tenant" && s.path.startsWith("/directory/repos"),
    );
    expect(listed.map((s) => s.path)).toEqual([
      "/directory/repos?sort=pushed&direction=desc&ownerId=1&limit=30&privacy=private",
    ]);
    // The viewer's own (gh repo list with no owner), and an unknown login.
    bounded(
      await gql(
        w,
        LIST.replace(
          "repositoryOwner(login: $owner)",
          "repositoryOwner: viewer",
        ).replace(",$owner:String!", ""),
        { perPage: 30 },
      ),
    );
    const none = answerOf(await gql(w, LIST, { owner: "nobody", perPage: 30 }));
    expect(none.errors).toMatchObject([{ type: "NOT_FOUND" }]);
  });

  it("lists releases newest first, says which is the latest, and finds one by its tag", async () => {
    const w = world();
    const r = await gql(
      w,
      "query RepositoryReleaseList($direction:OrderDirection!$endCursor:String$name:String!$owner:String!$perPage:Int!){repository(owner: $owner, name: $name){releases(first: $perPage, orderBy: {field: CREATED_AT, direction: $direction}, after: $endCursor){nodes{name,tagName,isDraft,isLatest,isPrerelease,createdAt,publishedAt},pageInfo{hasNextPage,endCursor}}}}",
      { direction: "DESC", owner: "acceptance", name: "pin", perPage: 30 },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(answerOf(r).data).toMatchObject({
      repository: {
        releases: {
          nodes: [
            {
              tagName: "v2",
              isDraft: true,
              isLatest: false,
              publishedAt: null,
            },
            { tagName: "v1", isDraft: false, isLatest: true },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    });
    bounded(r);
    const one = await gql(
      w,
      "query RepositoryReleaseByTag($name:String!$owner:String!$tagName:String!){repository(owner: $owner, name: $name){release(tagName: $tagName){databaseId,isDraft,isLatest}}}",
      { owner: "acceptance", name: "pin", tagName: "v1" },
    );
    expect(answerOf(one).data).toEqual({
      repository: {
        release: { databaseId: 1, isDraft: false, isLatest: true },
      },
    });
    bounded(one);
    const missing = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ release(tagName:"v9"){ databaseId } } }',
    );
    expect(answerOf(missing)).toEqual({
      data: { repository: { release: null } },
      errors: [],
    });
    const asc = answerOf(
      await gql(
        w,
        '{ repository(owner:"acceptance",name:"pin"){ releases(first:1, orderBy:{field:CREATED_AT,direction:ASC}){ nodes{ tagName } } } }',
      ),
    );
    expect(JSON.stringify(asc.errors)).toContain("newest first");
  });

  it("gives a pull request's files a page at a time, as gh pr view --json files asks", async () => {
    const w = world();
    const r = await gql(
      w,
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {files(first: 100) {totalCount nodes {additions,deletions,path,changeType} pageInfo{hasNextPage}},id,number} } }",
      { owner: "acceptance", repo: "pin", pr_number: PULL.issue.number },
    );
    expect(answerOf(r).errors).toEqual([]);
    const files = (
      answerOf(r).data as {
        repository: {
          pullRequest: {
            files: {
              totalCount: number;
              nodes: { path: string; changeType: string }[];
              pageInfo: { hasNextPage: boolean };
            };
          };
        };
      }
    ).repository.pullRequest.files;
    expect(files.totalCount).toBe(31);
    expect(files.nodes).toHaveLength(31);
    expect(files.nodes[0]).toEqual({
      path: "f00",
      additions: 1,
      deletions: 1,
      changeType: "MODIFIED",
    });
    expect(files.pageInfo.hasNextPage).toBe(false);
    bounded(r);
  });

  it("answers a pull request whose commits aren't here, as gh pr view asks one, without them (githost#605)", async () => {
    const refused = {
      status: 410,
      body: {
        message: "this pull request was copied from GitHub without its commits",
      },
    };
    const asked =
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) { number commits(first: 100) {totalCount nodes {commit {messageHeadline,oid}}} statusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100) {nodes {__typename}}}}}} files(first: 100) {nodes {path}} } } }";
    const on = {
      owner: "acceptance",
      repo: "pin",
      pr_number: PULL.issue.number,
    };
    const answered = (pull: Pulls.Val) =>
      gql(
        fakeWorld({
          repo: (s) =>
            s.method === "GET" && (s.path.split("?")[0] ?? "").endsWith("/view")
              ? { status: 200, body: { ...VIEW, pull } }
              : graphqlRepo(s),
          service: (s) => (s.path.startsWith("/code/") ? refused : undefined),
        }),
        asked,
        on,
      );
    const copied = await answered({ ...PULL_VAL, commitsGone: "copied" });
    expect(answerOf(copied)).toEqual({
      data: {
        repository: {
          pullRequest: {
            number: PULL_VAL.number,
            commits: { totalCount: null, nodes: [] },
            statusCheckRollup: { nodes: [] },
            files: null,
          },
        },
      },
      errors: [],
    });
    bounded(copied);
    // Refused for one whose commits are here, it's said.
    expect(answerOf(await answered(PULL_VAL)).errors).not.toEqual([]);
  });

  it("lists a pull request's commits with their messages and authors, as gh pr view --json commits asks", async () => {
    const w = world();
    // gh 2.107's prCommits, as `gh pr view --json commits` sends it.
    const r = await gql(
      w,
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {commits(first: 100) {nodes {commit {authors(first:100) {nodes {name,email,user{id,login}}},messageHeadline,messageBody,oid,committedDate,authoredDate}}},id,number} } }",
      { owner: "acceptance", repo: "pin", pr_number: PULL.issue.number },
    );
    expect(answerOf(r).errors).toEqual([]);
    const nodes = (
      answerOf(r).data as {
        repository: {
          pullRequest: {
            commits: {
              nodes: {
                commit: {
                  oid: string;
                  messageHeadline: string;
                  messageBody: string;
                  committedDate: string;
                  authoredDate: string;
                  authors: { nodes: { name: string; email: string }[] };
                };
              }[];
            };
          };
        };
      }
    ).repository.pullRequest.commits.nodes.map((n) => n.commit);
    expect(nodes.map((c) => c.oid)).toEqual(["b".repeat(40), "c".repeat(40)]);
    // The fake's commits are at 1,700,000,000 ms, as the engine gives a time.
    expect(nodes[0]).toMatchObject({
      messageHeadline: "Pins b",
      messageBody: "",
      committedDate: "1970-01-20T16:13:20Z",
      authoredDate: "1970-01-20T16:13:20Z",
    });
    expect(nodes[1]?.messageHeadline).toBe("Pins c");
    expect(nodes[1]?.messageBody).toBe(
      "So the version holds.\n\nCo-authored-by: Hubot <hubot@example.com>",
    );
    const authors = nodes[1]?.authors.nodes ?? [];
    expect(authors.map((a) => [a.name, a.email])).toEqual([
      ["Mona", "mona@example.com"],
      ["Hubot", "hubot@example.com"],
    ]);
    // One read of the list, whatever the page.
    const compares = w.sent.filter((s) => s.path === "/code/compare");
    expect(compares.map((s) => s.body)).toMatchObject([
      { pull: PULL.issue.number, params: { perPage: 250 } },
    ]);
    bounded(r);

    // The head alone stays the pull's view's: gh's checks and status read no list.
    const head = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        String(PULL.issue.number) +
        "){ commits(last:1){ totalCount nodes{ commit{ oid } } } } } }",
    );
    expect(answerOf(head).errors).toEqual([]);
    expect(w.sent.filter((s) => s.path === "/code/compare")).toHaveLength(1);
    bounded(head);
  });

  it("answers a pull request's commits and files together, as gh pr view --json commits,files asks", async () => {
    const w = world();
    const r = await gql(
      w,
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {commits(first: 100) {nodes {commit {authors(first:100) {nodes {name,email,user{id,login}}},messageHeadline,messageBody,oid,committedDate,authoredDate}}},files(first: 100) {nodes {additions,deletions,path,changeType}},id,number} } }",
      { owner: "acceptance", repo: "pin", pr_number: PULL.issue.number },
    );
    expect(answerOf(r).errors).toEqual([]);
    const pull = (
      answerOf(r).data as {
        repository: {
          pullRequest: {
            commits: { nodes: unknown[] };
            files: { nodes: unknown[] };
          };
        };
      }
    ).repository.pullRequest;
    expect(pull.commits.nodes).toHaveLength(2);
    expect(pull.files.nodes).toHaveLength(31);
    bounded(r);
  });

  it("creates in an organization gh names by its node id, and refuses another person's account", async () => {
    const w = world();
    const create = (ownerId: string) =>
      gql(
        w,
        "mutation RepositoryCreate($input: CreateRepositoryInput!) { createRepository(input: $input) { repository { id name owner { login } url } } }",
        { input: { name: "n", visibility: "PRIVATE", ownerId } },
      );
    const org = await create(btoa("O_1").replace(/=+$/, ""));
    bounded(org);
    expect(
      w.sent.findLast((s) => s.to === "repo-service" && s.path === "/repos")
        ?.body,
    ).toMatchObject({ owner: { id: 1 } });
    const other = answerOf(await create(btoa("U_2").replace(/=+$/, "")));
    expect(JSON.stringify(other.errors)).toContain("in an organization");
  });
});

describe("rulesets (gh ruleset list)", () => {
  // gh 2.107's RepoRulesetList, as it sends it.
  const LIST =
    "query RepoRulesetList($limit: Int!, $endCursor: String, $includeParents: Boolean, $owner: String!, $repo: String!) { level: repository(owner: $owner, name: $repo) { rulesets(first: $limit, after: $endCursor, includeParents: $includeParents) { totalCount nodes { databaseId name target enforcement source { __typename ... on Repository { owner: nameWithOwner } ... on Organization { owner: login } } rules { totalCount } } pageInfo { hasNextPage endCursor } } } }";
  const vars = { owner: "acceptance", repo: "pin", includeParents: true };
  const ruleset = (number: number, name: string, rules: number) => ({
    databaseId: 501 * 2 ** 22 + number,
    name,
    target: "BRANCH",
    enforcement: "ACTIVE",
    source: { __typename: "Repository", owner: "acceptance/pin" },
    rules: { totalCount: rules },
  });

  it("lists each protected pattern as a ruleset, with REST's ids, from one read", async () => {
    const w = world();
    const r = await gql(w, LIST, { ...vars, limit: 30 });
    expect(answerOf(r)).toMatchObject({
      data: {
        level: {
          rulesets: {
            totalCount: 3,
            nodes: [
              ruleset(1, "main", 2),
              ruleset(3, "release/*", 1),
              { ...ruleset(4, "refs/tags/v*", 2), target: "TAG" },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
      errors: [],
    });
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path !== "/")
        .map((s) => s.path),
    ).toEqual(["/rules"]);
    bounded(r);
  });

  it("pages them by cursor", async () => {
    const w = world();
    const first = answerOf(await gql(w, LIST, { ...vars, limit: 1 })).data as {
      level: { rulesets: { pageInfo: { endCursor: string } } };
    };
    expect(first).toMatchObject({
      level: {
        rulesets: {
          totalCount: 3,
          nodes: [ruleset(1, "main", 2)],
          pageInfo: { hasNextPage: true },
        },
      },
    });
    const next = await gql(w, LIST, {
      ...vars,
      limit: 1,
      endCursor: first.level.rulesets.pageInfo.endCursor,
    });
    expect(answerOf(next).data).toMatchObject({
      level: {
        rulesets: {
          nodes: [ruleset(3, "release/*", 1)],
          pageInfo: { hasNextPage: true },
        },
      },
    });
  });

  it("answers an id past 32 bits as a number, as gh reads it", () => {
    const type = schema.getType("LargeInt");
    expect(isScalarType(type) && type.serialize(24_000 * 2 ** 22 + 1)).toBe(
      24_000 * 2 ** 22 + 1,
    );
  });
});

describe("labels, milestones and assignees (gh issue create and edit)", () => {
  const LABEL_ID = nodeId("Label", PIN, LABEL.name);
  const MILESTONE_ID = nodeId("Milestone", PIN, MILESTONE.number);
  const repoCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => s.method + " " + s.path);

  it("lists a repository's labels and milestones, one read each when the page is the whole list", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ labels(first:100,orderBy:{field:NAME,direction:ASC}){ totalCount nodes{ id name } pageInfo{ hasNextPage } } milestones(states:[OPEN],first:100){ totalCount nodes{ id title } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          labels: {
            totalCount: 1,
            nodes: [{ id: LABEL_ID, name: "bug" }],
            pageInfo: { hasNextPage: false },
          },
          milestones: {
            totalCount: 1,
            nodes: [{ id: MILESTONE_ID, title: "m1" }],
          },
        },
      },
      errors: [],
    });
    expect(repoCalls(w)).toEqual([
      "GET /labels?limit=100",
      "GET /milestones?state=open&limit=100",
    ]);
    bounded(r);
  });

  it("reads the total from the picker past the first page, and only when asked", async () => {
    const w = world();
    const after = await gql(
      w,
      'query($a:String){ repository(owner:"acceptance",name:"pin"){ labels(first:10,after:$a){ totalCount } } }',
      { a: btoa("L0:bug").replace(/=+$/, "") },
    );
    expect(answerOf(after).data).toEqual({
      repository: { labels: { totalCount: 1 } },
    });
    expect(repoCalls(w)).toEqual([
      "GET /labels?cursor=bug&limit=10",
      "GET /labels?q=&limit=1",
    ]);
    bounded(after);
  });

  it("answers gh label list: by when made, either way up, and by query with the count", async () => {
    // gh 2.107's LabelList, as it sends it (--sort created --order asc is its default).
    const LIST =
      "fragment label on Label{color,description,name} query LabelList($owner: String!, $repo: String!, $limit: Int!, $endCursor: String, $query: String, $orderBy: LabelOrder) { repository(owner: $owner, name: $repo) { labels(first: $limit, after: $endCursor, query: $query, orderBy: $orderBy) { totalCount, nodes { ...label } pageInfo { hasNextPage endCursor } } } }";
    const vars = (v: Record<string, unknown>) => ({
      owner: "acceptance",
      repo: "pin",
      limit: 30,
      ...v,
    });
    const w = world();
    const r = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "CREATED_AT", direction: "ASC" }, query: null }),
    );
    expect(answerOf(r).data).toEqual({
      repository: {
        labels: {
          totalCount: 1,
          nodes: [
            { color: LABEL.color, description: LABEL.description, name: "bug" },
          ],
          pageInfo: {
            hasNextPage: false,
            endCursor: expect.any(String) as unknown,
          },
        },
      },
    });
    bounded(r);
    const desc = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "NAME", direction: "DESC" } }),
    );
    bounded(desc);
    const found = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "CREATED_AT", direction: "ASC" }, query: "bu" }),
    );
    expect(answerOf(found).data).toMatchObject({
      repository: { labels: { totalCount: 1, nodes: [{ name: "bug" }] } },
    });
    bounded(found);
    expect(repoCalls(w)).toEqual([
      "GET /labels?limit=30&sort=created&direction=asc",
      "GET /labels?limit=30&sort=name&direction=desc",
      "GET /labels?q=bu&limit=30",
    ]);
  });

  it("updates an issue in one PATCH: labels by name, assignees by account, the milestone by number", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdateIssueInput!){ updateIssue(input:$i){ issue{ title labels(first:10){ nodes{ name } } assignedActors(first:10){ nodes{ __typename ...on User{ login } } } milestone{ title } } } }",
      {
        i: {
          id: ISSUE_ID,
          title: "T2",
          labelIds: [LABEL_ID],
          assigneeIds: [MONA_ID],
          milestoneId: MILESTONE_ID,
        },
      },
    );
    expect(answerOf(r)).toEqual({
      data: {
        updateIssue: {
          issue: {
            title: "T2",
            labels: { nodes: [{ name: "bug" }] },
            assignedActors: { nodes: [{ __typename: "User", login: "mona" }] },
            milestone: { title: "m1" },
          },
        },
      },
      errors: [],
    });
    const patches = w.sent.filter(
      (s) => s.to === "repo" && s.method === "PATCH",
    );
    expect(patches.map((s) => s.body)).toEqual([
      { title: "T2", labels: ["bug"], assignees: [101], milestone: 1 },
    ]);
    bounded(r);
  });

  it("clears the milestone for a null milestoneId, and leaves out what isn't given", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($id:ID!){ updateIssue(input:{id:$id,milestoneId:null}){ issue{ milestone{ title } } } }",
      { id: ISSUE_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ milestone: null }]);
    bounded(r);
  });

  it("sets an issue's type by its node id, and takes it off with null, one PATCH each (updateIssueIssueType)", async () => {
    const w = world();
    const q =
      "mutation($i:UpdateIssueIssueTypeInput!){ updateIssueIssueType(input:$i){ issue{ issueType{ id name color isEnabled } } } }";
    const set = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: issueTypeNodeId("acceptance", 2) },
    });
    expect(answerOf(set)).toEqual({
      data: {
        updateIssueIssueType: {
          issue: {
            issueType: {
              id: issueTypeNodeId("acceptance", 2),
              name: "Bug",
              color: "RED",
              isEnabled: true,
            },
          },
        },
      },
      errors: [],
    });
    bounded(set);
    const off = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: null },
    });
    expect(answerOf(off).errors).toEqual([]);
    const other = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: issueTypeNodeId("elsewhere", 2) },
    });
    expect(JSON.stringify(answerOf(other).errors)).toContain("NOT_FOUND");
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ type: 2 }, { type: null }]);
  });

  it("refuses a label or a milestone of another repository the viewer reads, before any write", async () => {
    const other = { id: 777, owner_id: 1, name: "other" };
    const at = { ...PIN, id: other.id, name: other.name };
    for (const i of [
      { id: ISSUE_ID, labelIds: [nodeId("Label", at, LABEL.name)] },
      { id: ISSUE_ID, milestoneId: nodeId("Milestone", at, MILESTONE.number) },
    ]) {
      const w = fakeWorld({ repo: graphqlRepo, repos: [other] });
      const r = await gql(
        w,
        "mutation($i:UpdateIssueInput!){ updateIssue(input:$i){ clientMutationId } }",
        { i },
      );
      expect(JSON.stringify(answerOf(r).errors)).toContain("NOT_FOUND");
      expect(
        w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
      ).toEqual([]);
    }
  });

  it("refuses another repository's label, and an id that names no account, before any write", async () => {
    const w = world();
    const other = nodeId("Label", { ...PIN, id: 777, name: "other" }, "bug");
    for (const i of [
      { id: ISSUE_ID, labelIds: [other] },
      { id: ISSUE_ID, assigneeIds: ["nope"] },
    ]) {
      const r = await gql(
        w,
        "mutation($i:UpdateIssueInput!){ updateIssue(input:$i){ clientMutationId } }",
        { i },
      );
      expect(JSON.stringify(answerOf(r).errors)).toContain("NOT_FOUND");
    }
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toEqual([]);
  });

  it("edits and deletes a comment by its node id, one write each", async () => {
    const w = world();
    const id = nodeId("IssueComment", PIN, COMMENT.commentId);
    const edit = await gql(
      w,
      'mutation($id:ID!){ updateIssueComment(input:{id:$id,body:"edited"}){ issueComment{ body url } } }',
      { id },
    );
    expect(answerOf(edit).data).toEqual({
      updateIssueComment: {
        issueComment: {
          body: "edited",
          url:
            "http://localhost:7800/acceptance/pin/issues/" +
            String(COMMENT.issue) +
            "#issuecomment-" +
            String(COMMENT.commentId),
        },
      },
    });
    bounded(edit);
    const del = await gql(
      w,
      'mutation($id:ID!){ deleteIssueComment(input:{id:$id,clientMutationId:"x"}){ clientMutationId } }',
      { id },
    );
    expect(answerOf(del)).toEqual({
      data: { deleteIssueComment: { clientMutationId: "x" } },
      errors: [],
    });
    bounded(del);
    expect(repoCalls(w)).toEqual([
      "PATCH /issues/comments/" + String(COMMENT.commentId),
      "DELETE /issues/comments/" + String(COMMENT.commentId),
    ]);
  });

  it("reads a pull request's review threads, replies in one and resolves it, as agents do (githost#614)", async () => {
    const w = world();
    const read = await gql(
      w,
      "query($o:String!,$n:String!,$p:Int!){ repository(owner:$o,name:$n){ pullRequest(number:$p){ reviewThreads(first:100){ totalCount pageInfo{ hasNextPage endCursor } nodes{ id isResolved isOutdated path line resolvedBy{ login } comments(first:50){ totalCount nodes{ id databaseId body author{ login } diffHunk url replyTo{ id } } } } } } } }",
      { o: "acceptance", n: "pin", p: PULL.issue.number },
    );
    bounded(read);
    const got = answerOf(read);
    expect(got.errors).toEqual([]);
    const thread = nodeId(
      "PullRequestReviewThread",
      PIN,
      String(PULL.issue.number) + "/7",
    );
    expect(got.data).toMatchObject({
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: thread,
                isResolved: false,
                isOutdated: false,
                path: "a",
                line: 1,
                resolvedBy: null,
                comments: {
                  totalCount: 1,
                  nodes: [
                    {
                      id: nodeId("PullRequestReviewComment", PIN, 7),
                      databaseId: 7,
                      body: "Why?",
                      author: { login: "mona" },
                      replyTo: null,
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const before = repoCalls(w).length;
    const reply = await gql(
      w,
      'mutation($t:ID!){ addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:"Because."}){ comment{ id url } } }',
      { t: thread },
    );
    expect(answerOf(reply).errors).toEqual([]);
    bounded(reply);
    const said = w.sent.find(
      (s) =>
        s.to === "repo" && s.method === "POST" && s.path.endsWith("/comments"),
    );
    expect(said?.body).toMatchObject({ body: "Because.", inReplyTo: 7 });
    for (const [field, resolved] of [
      ["resolveReviewThread", true],
      ["unresolveReviewThread", false],
    ] as const) {
      const r = await gql(
        w,
        "mutation($t:ID!){ " +
          field +
          "(input:{threadId:$t}){ thread{ id isResolved } } }",
        { t: thread },
      );
      expect(answerOf(r).errors).toEqual([]);
      expect(answerOf(r).data).toMatchObject({
        [field]: { thread: { id: thread } },
      });
      bounded(r);
      expect(
        w.sent.findLast((s) => s.to === "repo" && s.method === "PUT"),
      ).toMatchObject({
        path: "/pulls/comments/7/resolution",
        body: { resolved },
      });
    }
    expect(repoCalls(w).length).toBeGreaterThan(before);
    // Another pull request's thread is none of this one's: nothing is written.
    const writes = () => w.sent.filter((s) => s.method === "PUT").length;
    const held = writes();
    const other = await gql(
      w,
      "mutation($t:ID!){ resolveReviewThread(input:{threadId:$t}){ thread{ id } } }",
      {
        t: nodeId(
          "PullRequestReviewThread",
          PIN,
          String(PULL.issue.number) + "/8",
        ),
      },
    );
    expect(answerOf(other).errors).toHaveLength(1);
    expect(writes()).toBe(held);
  });

  it("answers the review queries GitHub's own clients send: gh-pr-review and GitHub's MCP server (githost#614)", async () => {
    const w = world();
    const thread = nodeId(
      "PullRequestReviewThread",
      PIN,
      String(PULL.issue.number) + "/7",
    );
    const comment = nodeId("PullRequestReviewComment", PIN, 7);
    const ask = async (query: string, variables: Record<string, unknown>) => {
      const r = await gql(w, query, variables);
      expect(answerOf(r).errors).toEqual([]);
      bounded(r);
      return answerOf(r).data;
    };
    // gh-pr-review (agynio/gh-pr-review), as it sends them.
    expect(
      await ask(
        "query Threads($id: ID!, $after: String) { node(id: $id) { ... on PullRequest { reviewThreads(first: 100, after: $after) { nodes { id isResolved isOutdated path line viewerCanResolve viewerCanUnresolve resolvedBy { login } comments(first: 100) { nodes { databaseId viewerDidAuthor updatedAt } } } pageInfo { hasNextPage endCursor } } } } }",
        { id: PR_ID },
      ),
    ).toMatchObject({
      node: {
        reviewThreads: {
          nodes: [
            { id: thread, viewerCanResolve: true, viewerCanUnresolve: false },
          ],
        },
      },
    });
    expect(
      await ask(
        "query PullRequestReviewCommentDetails($id: ID!) { node(id: $id) { ... on PullRequestReviewComment { id databaseId body diffHunk path url createdAt updatedAt author { login } pullRequestReview { id databaseId state } replyTo { id } } } }",
        { id: comment },
      ),
    ).toMatchObject({ node: { id: comment, pullRequestReview: null } });
    expect(
      await ask(
        "mutation AddPullRequestReviewThreadReply($input: AddPullRequestReviewThreadReplyInput!) { addPullRequestReviewThreadReply(input: $input) { comment { id body publishedAt author { login } } } }",
        { input: { pullRequestReviewThreadId: thread, body: "Done." } },
      ),
    ).toMatchObject({
      addPullRequestReviewThreadReply: {
        comment: { publishedAt: expect.any(String) as unknown },
      },
    });
    // GitHub's MCP server's pull_request_read (get_review_comments).
    await ask(
      "query($owner:String!$repo:String!$prNum:Int!$first:Int!$after:String$commentsPerThread:Int!){ repository(owner: $owner, name: $repo){ pullRequest(number: $prNum){ reviewThreads(first: $first, after: $after){ nodes{ id isResolved isOutdated isCollapsed comments(first: $commentsPerThread){ nodes{ id body path line originalLine startLine originalStartLine author{ login } createdAt updatedAt url } totalCount } } pageInfo{ hasNextPage hasPreviousPage startCursor endCursor } totalCount } } } }",
      {
        owner: "acceptance",
        repo: "pin",
        prNum: PULL.issue.number,
        first: 20,
        after: null,
        commentsPerThread: 10,
      },
    );
  });

  it("drafts, comments on, submits and discards a review as GitHub's MCP server does (githost#614)", async () => {
    const n = String(PULL.issue.number);
    const pending = "/pulls/" + n + "/reviews/pending";
    const draft = nodeId("PullRequestReview", PIN, n + "/4");
    const none = {
      status: 404,
      body: { type: "not-found", message: "you have no pending review" },
    };
    // `begun`: whether the caller has a pending review to start with.
    const draftWorld = (begun: boolean) => {
      let has = begun;
      return fakeWorld({
        repo: (s) => {
          if (s.method === "POST" && s.path === "/pulls/" + n + "/reviews")
            has = true;
          if (s.method === "GET" && s.path === pending && !has) return none;
          return graphqlRepo(s);
        },
        project: graphqlProject,
        tenant: graphqlTenant,
      });
    };
    const ask = async (
      w: FakeWorld,
      query: string,
      variables: Record<string, unknown>,
    ) => {
      const before = w.sent.length;
      const r = await gql(w, query, variables);
      bounded(r);
      return {
        data: answerOf(r).data,
        errors: answerOf(r).errors.map((e) => fieldOf(e, "message")),
        wrote: w.sent
          .slice(before)
          .filter((s) => s.to === "repo" && s.method !== "GET"),
      };
    };
    const find =
      "query($after:String$name:String!$owner:String!$prNum:Int!$states:[PullRequestReviewState!]!){repository(owner: $owner, name: $name){pullRequest(number: $prNum){reviews(first: 100, after: $after, states: $states){nodes{id,author{... on Bot{botId: id},... on EnterpriseUserAccount{enterpriseUserAccountId: id},... on Mannequin{mannequinId: id},... on Organization{organizationId: id},... on User{userId: id}}},pageInfo{hasNextPage,endCursor}}}}}";
    const named = {
      owner: "acceptance",
      name: "pin",
      prNum: PULL.issue.number,
      after: null,
      states: ["PENDING"],
    };
    const w = draftWorld(true);
    // The draft is the viewer's when its author's id is the viewer's.
    const viewer = await ask(w, "query{viewer{id}}", {});
    const found = await ask(w, find, named);
    expect(found).toMatchObject({
      errors: [],
      data: {
        repository: {
          pullRequest: {
            reviews: {
              nodes: [
                {
                  id: draft,
                  author: {
                    userId: fieldOf(fieldOf(viewer.data, "viewer"), "id"),
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    });
    expect(await ask(draftWorld(false), find, named)).toMatchObject({
      errors: [],
      data: { repository: { pullRequest: { reviews: { nodes: [] } } } },
    });

    const add =
      "mutation($input:AddPullRequestReviewThreadInput!){addPullRequestReviewThread(input: $input){thread{id}}}";
    const comment = {
      path: "a",
      body: "Why?",
      subjectType: "LINE",
      line: 3,
      side: "RIGHT",
    };
    const thread = nodeId("PullRequestReviewThread", PIN, n + "/7");
    const added = await ask(w, add, {
      input: { ...comment, pullRequestReviewId: draft },
    });
    expect(added).toMatchObject({
      errors: [],
      data: { addPullRequestReviewThread: { thread: { id: thread } } },
      wrote: [
        {
          path: pending + "/comments",
          body: {
            review: 4,
            comments: [{ path: "a", line: 3, side: "RIGHT", body: "Why?" }],
          },
        },
      ],
    });
    // On the whole file: no line, whatever side it says.
    expect(
      await ask(w, add, {
        input: {
          path: "a",
          body: "Move this?",
          subjectType: "FILE",
          side: "RIGHT",
          pullRequestReviewId: draft,
        },
      }),
    ).toMatchObject({
      errors: [],
      wrote: [
        {
          path: pending + "/comments",
          body: {
            review: 4,
            comments: [{ path: "a", line: null, body: "Move this?" }],
          },
        },
      ],
    });
    // By the pull request: the review they have, or one begun with the comment in it.
    const byPull = { input: { ...comment, pullRequestId: PR_ID } };
    expect(await ask(w, add, byPull)).toMatchObject({
      errors: [],
      wrote: [{ path: pending + "/comments" }],
    });
    const begun = await ask(draftWorld(false), add, byPull);
    expect(begun).toMatchObject({
      errors: [],
      data: { addPullRequestReviewThread: { thread: { id: thread } } },
      wrote: [{ path: "/pulls/" + n + "/reviews" }],
    });
    expect(fieldOf(begun.wrote[0]?.body, "event")).toBeUndefined();
    for (const input of [
      { path: "a", body: "Why?", pullRequestReviewId: draft },
      comment,
    ]) {
      const refused = await ask(w, add, { input });
      expect(refused.errors).toHaveLength(1);
      expect(refused.wrote).toEqual([]);
    }

    // A reply held in the draft, too.
    expect(
      await ask(
        w,
        "mutation($i:AddPullRequestReviewThreadReplyInput!){addPullRequestReviewThreadReply(input:$i){comment{id}}}",
        {
          i: {
            pullRequestReviewThreadId: thread,
            pullRequestReviewId: draft,
            body: "Agreed",
          },
        },
      ),
    ).toMatchObject({
      errors: [],
      wrote: [
        {
          path: pending + "/comments",
          body: { review: 4, comments: [{ inReplyTo: 7, body: "Agreed" }] },
        },
      ],
    });

    const submit =
      "mutation($input:SubmitPullRequestReviewInput!){submitPullRequestReview(input: $input){pullRequestReview{id}}}";
    // The server sends "" for a body it wasn't given: the draft's own stands.
    const sent = await ask(w, submit, {
      input: { pullRequestReviewId: draft, event: "COMMENT", body: "" },
    });
    expect(sent).toMatchObject({
      errors: [],
      data: { submitPullRequestReview: { pullRequestReview: { id: draft } } },
      wrote: [{ path: pending + "/events", body: { event: "COMMENT" } }],
    });
    expect(fieldOf(sent.wrote[0]?.body, "body")).toBeUndefined();
    // The whole review tells whom it names, once: its summary and its drafts.
    expect(
      fieldOf(
        (
          await ask(w, submit, {
            input: {
              pullRequestId: PR_ID,
              event: "REQUEST_CHANGES",
              body: "@mona see below",
            },
          })
        ).wrote[0]?.body,
        "mentions",
      ),
    ).toEqual([101]);

    const discard =
      "mutation($input:DeletePullRequestReviewInput!){deletePullRequestReview(input: $input){pullRequestReview{id}}}";
    expect(
      await ask(w, discard, { input: { pullRequestReviewId: draft } }),
    ).toMatchObject({
      errors: [],
      data: { deletePullRequestReview: { pullRequestReview: { id: draft } } },
      wrote: [{ method: "DELETE", path: pending }],
    });
    // A review that isn't the caller's pending one is neither sent nor discarded.
    const other = nodeId("PullRequestReview", PIN, n + "/3");
    for (const [query, input] of [
      [submit, { pullRequestReviewId: other, event: "APPROVE" }],
      [discard, { pullRequestReviewId: other }],
    ] as const) {
      const refused = await ask(w, query, { input });
      expect(refused.errors).toEqual([
        expect.stringContaining("isn't your pending review"),
      ]);
      expect(refused.wrote).toEqual([]);
    }
  });

  it("reads reviews by state, and the last ones, from the Repo's own list (githost#614)", async () => {
    const asked = async (args: string) => {
      const w = world();
      const r = await gql(
        w,
        "query($id:ID!){node(id:$id){... on PullRequest{reviews(" +
          args +
          "){nodes{id state} pageInfo{hasNextPage hasPreviousPage}}}}}",
        { id: PR_ID },
      );
      bounded(r);
      const reads = w.sent
        .filter((s) => s.to === "repo" && s.path.includes("/reviews"))
        .map((s) => new URLSearchParams(s.path.split("?")[1] ?? ""))
        .map((q) => [q.get("states"), q.get("order"), q.get("limit")]);
      return { reads, errors: answerOf(r).errors.length };
    };
    expect(await asked("first: 100")).toEqual({ reads: [], errors: 0 });
    expect(
      await asked("first: 20, states: [APPROVED, CHANGES_REQUESTED]"),
    ).toEqual({
      reads: [["APPROVED,CHANGES_REQUESTED", null, "20"]],
      errors: 0,
    });
    expect(await asked("last: 5")).toEqual({
      reads: [[null, "desc", "5"]],
      errors: 0,
    });
    expect(await asked("last: 1, states: APPROVED")).toEqual({
      reads: [["APPROVED", "desc", "1"]],
      errors: 0,
    });
    // A draft isn't in that list.
    expect(await asked("first: 5, states: [PENDING, APPROVED]")).toEqual({
      reads: [],
      errors: 1,
    });
  });

  it("answers node(id:) for a review (githost#614)", async () => {
    const id = nodeId(
      "PullRequestReview",
      PIN,
      String(PULL.issue.number) + "/3",
    );
    const r = await gql(
      world(),
      "query($id:ID!){node(id:$id){id ... on PullRequestReview{state author{login}}}}",
      { id },
    );
    bounded(r);
    expect(answerOf(r)).toMatchObject({
      errors: [],
      data: { node: { id, author: { login: "mona" } } },
    });
  });

  it("names a review comment's review for free, and reads it once when more is asked (githost#614)", async () => {
    const line: Pulls.ReviewCommentVal = {
      repoId: PIN.id,
      commentId: 7,
      pull: PULL.issue.number,
      threadResolved: false,
      reviewId: 3,
      author: MONA,
      authorRelation: "owner",
      body: "Why?",
      path: "a",
      line: 1,
      side: "RIGHT",
      startLine: null,
      startSide: null,
      commitOid: HEAD,
      originalCommitOid: HEAD,
      originalLine: 1,
      subject: "line",
      outdated: false,
      originalStartLine: null,
      diffHunk: "",
      inReplyTo: null,
      reactions: COMMENT.reactions,
      createdAt: 0,
      updatedAt: null,
      version: "1",
    };
    const ask = async (fields: string) => {
      const w = fakeWorld({
        repo: (s) =>
          s.method === "GET" && s.path === "/pulls/comments/7"
            ? { status: 200, body: line }
            : graphqlRepo(s),
        project: graphqlProject,
        tenant: graphqlTenant,
      });
      const r = await gql(
        w,
        "query($id:ID!){ node(id:$id){ ... on PullRequestReviewComment{ pullRequestReview{ " +
          fields +
          " } } } }",
        { id: nodeId("PullRequestReviewComment", PIN, 7) },
      );
      expect(answerOf(r).errors).toEqual([]);
      bounded(r);
      return {
        data: answerOf(r).data,
        reads: repoCalls(w).filter((c) => c.includes("/reviews/")),
      };
    };
    const id = nodeId(
      "PullRequestReview",
      PIN,
      String(PULL.issue.number) + "/3",
    );
    expect(await ask("id databaseId")).toEqual({
      data: { node: { pullRequestReview: { id, databaseId: 3 } } },
      reads: [],
    });
    const more = await ask("id state body author{ login }");
    expect(more.data).toMatchObject({
      node: { pullRequestReview: { id, state: expect.any(String) as unknown } },
    });
    expect(more.reads).toEqual([
      "GET /pulls/" + String(PULL.issue.number) + "/reviews/3",
    ]);
  });

  it("answers node(id:) for a review thread and a review comment (githost#614)", async () => {
    const w = world();
    for (const [id, type] of [
      [
        nodeId(
          "PullRequestReviewThread",
          PIN,
          String(PULL.issue.number) + "/7",
        ),
        "PullRequestReviewThread",
      ],
      [nodeId("PullRequestReviewComment", PIN, 7), "PullRequestReviewComment"],
    ]) {
      const r = await gql(
        w,
        "query($id:ID!){ node(id:$id){ __typename id ... on PullRequestReviewThread{ path } ... on PullRequestReviewComment{ body replyTo{ id } } } }",
        { id },
      );
      expect(answerOf(r).errors).toEqual([]);
      expect(answerOf(r).data).toMatchObject({
        node: { __typename: type, id },
      });
      bounded(r);
    }
  });

  it("deletes an issue by its node id, as GitHub's deleteIssue, and answers its repository", async () => {
    const w = world();
    const del = await gql(
      w,
      'mutation($id:ID!){ deleteIssue(input:{issueId:$id,clientMutationId:"x"}){ clientMutationId repository{ nameWithOwner } } }',
      { id: ISSUE_ID },
    );
    expect(answerOf(del)).toEqual({
      data: {
        deleteIssue: {
          clientMutationId: "x",
          repository: { nameWithOwner: "acceptance/pin" },
        },
      },
      errors: [],
    });
    bounded(del);
    expect(repoCalls(w).filter((c) => c.startsWith("DELETE"))).toEqual([
      "DELETE /issues/" + String(ISSUE.number),
    ]);
  });

  it("locks with a reason and unlocks as gh does, the record's locked and activeLockReason after; a reason GitHub lacks is refused unwritten", async () => {
    const w = world();
    const lock = await gql(
      w,
      "mutation($input:LockLockableInput!){ lockLockable(input:$input){ lockedRecord{ locked activeLockReason } } }",
      { input: { lockableId: ISSUE_ID, lockReason: "SPAM" } },
    );
    expect(answerOf(lock).errors).toEqual([]);
    bounded(lock);
    const unlock = await gql(
      w,
      "mutation($input:UnlockLockableInput!){ unlockLockable(input:$input){ unlockedRecord{ locked } } }",
      { input: { lockableId: ISSUE_ID } },
    );
    expect(answerOf(unlock).errors).toEqual([]);
    bounded(unlock);
    const read = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on Issue{ locked activeLockReason } } }",
      { id: ISSUE_ID },
    );
    expect(answerOf(read).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path === "/issues/1/lock")
        .map((s) => [s.method, s.body]),
    ).toEqual([
      ["PUT", { reason: "spam" }],
      ["DELETE", null],
    ]);
    const before = repoCalls(w).length;
    const odd = await gql(
      w,
      "mutation($input:LockLockableInput!){ lockLockable(input:$input){ clientMutationId } }",
      { input: { lockableId: ISSUE_ID, lockReason: "BORING" } },
    );
    expect(answerOf(odd).errors.length).toBe(1);
    expect(repoCalls(w).slice(before)).toEqual([]);
  });

  it("adds labels in one write, and removes them by reading and replacing, one write however many", async () => {
    const w = world();
    const add = await gql(
      w,
      "mutation($id:ID!,$l:[ID!]!){ addLabelsToLabelable(input:{labelableId:$id,labelIds:$l}){ labelable{ __typename ...on Issue{ labels(first:10){ nodes{ name } } } } } }",
      { id: ISSUE_ID, l: [LABEL_ID] },
    );
    expect(answerOf(add)).toEqual({
      data: {
        addLabelsToLabelable: {
          labelable: {
            __typename: "Issue",
            labels: { nodes: [{ name: "bug" }] },
          },
        },
      },
      errors: [],
    });
    bounded(add);
    const remove = await gql(
      w,
      "mutation($id:ID!,$l:[ID!]!){ removeLabelsFromLabelable(input:{labelableId:$id,labelIds:$l}){ __typename } }",
      { id: ISSUE_ID, l: [LABEL_ID] },
    );
    expect(answerOf(remove).errors).toEqual([]);
    bounded(remove);
    expect(repoCalls(w)).toEqual([
      "POST /issues/1/labels",
      "GET /issues/1",
      "PATCH /issues/1",
    ]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([
      { labels: ISSUE.labels.map((l) => l.name).filter((n) => n !== "bug") },
    ]);
  });

  it("replaces the assignees by login, a person's or an agent's owner/name, one directory batch and one write; refuses a login nobody has", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ replaceActorsForAssignable(input:{assignableId:$id,actorLogins:["mona","Acceptance-Agents/w"]}){ __typename } }',
      { id: ISSUE_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ assignees: [101, 2 ** 40 + 1] }]);
    const none = await gql(
      w,
      'mutation($id:ID!){ replaceActorsForAssignable(input:{assignableId:$id,actorLogins:["nobody-here"]}){ __typename } }',
      { id: ISSUE_ID },
    );
    expect(JSON.stringify(answerOf(none).errors)).toContain("nobody-here");
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toHaveLength(1);
  });

  it("sends whom a body mentions, people as ids and the owner's teams by slug", async () => {
    const w = world();
    const said = "@mona and @acceptance/core, look";
    const r = await gql(
      w,
      "mutation($i:CreateIssueInput!){ createIssue(input:$i){ issue{ number } } }",
      {
        i: {
          repositoryId: nodeId("Repository", PIN),
          title: "meta",
          body: said,
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const c = await gql(
      w,
      "mutation($i:AddCommentInput!){ addComment(input:$i){ clientMutationId } }",
      { i: { subjectId: ISSUE_ID, body: said } },
    );
    expect(answerOf(c).errors).toEqual([]);
    bounded(c);
    const told = { body: said, mentions: [101], mentionedTeams: ["core"] };
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "POST")
        .map((s) => s.body),
    ).toMatchObject([told, told]);
  });

  it("says a write was made when the directory stops answering right after it (#858)", async () => {
    const wrote = (s: Sent): boolean => s.to === "repo" && s.method === "POST";
    for (const [mutation, input] of [
      [
        "mutation($i:CreateIssueInput!){ createIssue(input:$i){ issue{ number } } }",
        { repositoryId: nodeId("Repository", PIN), title: "meta" },
      ],
      [
        "mutation($i:AddCommentInput!){ addComment(input:$i){ commentEdge{ node{ body } } } }",
        { subjectId: ISSUE_ID, body: "Hello" },
      ],
      [
        "mutation($i:AddPullRequestReviewInput!){ addPullRequestReview(input:$i){ pullRequestReview{ state } } }",
        { pullRequestId: PR_ID, event: "COMMENT", body: "Hello" },
      ],
    ] as const) {
      const w = fakeWorld({
        repo: graphqlRepo,
        tenant: graphqlTenant,
        directoryDown: (sent) => sent.some(wrote),
      });
      const r = await gql(w, mutation, { i: input });
      expect(answerOf(r).errors).toEqual([]);
      expect(w.sent.filter(wrote)).toHaveLength(1);
      // The names were asked for after the write, and failed.
      expect(w.sent.at(-1)?.to).toBe("directory");
    }
  });

  it("names the Project it made when linking it fails, so nobody makes a second (#858)", async () => {
    const w = fakeWorld({
      repo: graphqlRepo,
      tenant: graphqlTenant,
      project: (s) =>
        s.method === "PUT"
          ? { status: 403, body: { error: { message: "not yours" } } }
          : graphqlProject(s),
    });
    const r = await gql(
      w,
      "mutation($i:CreateProjectV2Input!){ createProjectV2(input:$i){ projectV2{ number } } }",
      {
        i: {
          ownerId: MONA_ID,
          title: "Roadmap",
          repositoryId: nodeId("Repository", PIN),
        },
      },
    );
    expect(JSON.stringify(answerOf(r).errors)).toMatch(
      /Made Project #\d+, but it isn't linked to the repository.*creating it again makes a second one/,
    );
  });

  it("creates an issue with its assignees, labels and milestone in the one POST", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:CreateIssueInput!){ createIssue(input:$i){ issue{ number } } }",
      {
        i: {
          repositoryId: nodeId("Repository", PIN),
          title: "meta",
          labelIds: [LABEL_ID],
          assigneeIds: [MONA_ID],
          milestoneId: MILESTONE_ID,
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "POST")
        .map((s) => s.body),
    ).toEqual([
      {
        title: "meta",
        body: "",
        labels: ["bug"],
        assignees: [101],
        milestone: 1,
      },
    ]);
    bounded(r);
  });
});

describe("a pull request's state, draft, fields and reviewers (gh pr ready, reopen, edit)", () => {
  const pullCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => [s.method + " " + s.path, s.body]);
  const n = String(PULL.issue.number);

  it("reopens, converts to a draft and marks ready, one PATCH each", async () => {
    const w = world();
    for (const [m, want] of [
      ["reopenPullRequest", { state: "OPEN", isDraft: false }],
      ["convertPullRequestToDraft", { state: "CLOSED", isDraft: true }],
      ["markPullRequestReadyForReview", { state: "CLOSED", isDraft: false }],
    ] as const) {
      const r = await gql(
        w,
        "mutation($id:ID!){ " +
          m +
          "(input:{pullRequestId:$id}){ pullRequest{ state isDraft } } }",
        { id: PR_ID },
      );
      expect(answerOf(r)).toEqual({
        data: { [m]: { pullRequest: want } },
        errors: [],
      });
      bounded(r);
    }
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { state: "open" }],
      ["PATCH /pulls/" + n, { draft: true }],
      ["PATCH /pulls/" + n, { draft: false }],
    ]);
  });

  it("updates the base through the pull, then title and body through the issue part, and answers with both", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ pullRequest{ title } } }",
      {
        i: {
          pullRequestId: PR_ID,
          baseRefName: "main",
          title: "T2",
          body: "b2",
        },
      },
    );
    expect(answerOf(r)).toEqual({
      data: { updatePullRequest: { pullRequest: { title: "T2" } } },
      errors: [],
    });
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { base: { ref: "main", repoId: PIN.id } }],
      ["PATCH /issues/" + n, { title: "T2", body: "b2" }],
    ]);
  });

  it("writes nothing else when the repository refuses the base", async () => {
    const w = fakeWorld({
      repo: (sent) =>
        sent.method === "PATCH" && sent.path === "/pulls/" + n
          ? {
              status: 422,
              body: {
                type: "validation",
                message: "base branch nope doesn't exist",
              },
            }
          : graphqlRepo(sent),
    });
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ clientMutationId } }",
      { i: { pullRequestId: PR_ID, baseRefName: "nope", title: "T2" } },
    );
    expect(JSON.stringify(answerOf(r).errors)).toContain("doesn't exist");
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { base: { ref: "nope", repoId: PIN.id } }],
    ]);
  });

  it("sets labels after create in one write (gh pr create --label), and state through the pull", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ pullRequest{ state } } }",
      {
        i: {
          pullRequestId: PR_ID,
          labelIds: [nodeId("Label", PIN, LABEL.name)],
          state: "CLOSED",
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { state: "closed" }],
      ["PATCH /issues/" + n, { labels: ["bug"] }],
    ]);
  });

  it("answers mergeStateStatus, reviewDecision and the base's rule from the pull's one view", async () => {
    const w = world();
    const r = await gql(
      w,
      'query{ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        n +
        "){ mergeStateStatus reviewDecision baseRef{ name branchProtectionRule{ requiresStrictStatusChecks requiredApprovingReviewCount } } } } }",
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toEqual({
      repository: {
        pullRequest: {
          mergeStateStatus: "CLEAN",
          reviewDecision: "REVIEW_REQUIRED",
          baseRef: {
            name: "main",
            branchProtectionRule: {
              requiresStrictStatusChecks: true,
              requiredApprovingReviewCount: 1,
            },
          },
        },
      },
    });
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path.startsWith("/pulls"))
        .map((s) => s.path),
    ).toEqual(["/pulls/" + n + "/view"]);
  });

  it("updates a pull's branch as gh pr update-branch does: how far behind its base it is, then the update", async () => {
    const w = world();
    const asked = await gql(
      w,
      'query($h:String!){ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        n +
        "){ baseRef{ compare(headRef:$h){ aheadBy, behindBy, status } } } } }",
      { h: "topic" },
    );
    expect(answerOf(asked).errors).toEqual([]);
    bounded(asked);
    expect(JSON.stringify(answerOf(asked).data)).toContain(
      '"compare":{"aheadBy":2,"behindBy":0,"status":"AHEAD"}',
    );
    const r = await gql(
      w,
      "mutation($input:UpdatePullRequestBranchInput!){ updatePullRequestBranch(input:$input){ pullRequest{ id } } }",
      {
        input: {
          pullRequestId: PR_ID,
          expectedHeadOid: "e".repeat(40),
          updateMethod: "REBASE",
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toContainEqual([
      "PUT /pulls/" + n + "/update-branch",
      { method: "rebase", expected: "e".repeat(40) },
    ]);
  });

  it("replaces the requested reviewers by login: withdraws who goes, asks who's new", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,userLogins:["mona"],botLogins:[],teamSlugs:[],union:false}){ clientMutationId } }',
      { id: PR_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["GET /pulls/" + n, null],
      ["POST /pulls/" + n + "/requested_reviewers", { reviewers: [101] }],
      ["DELETE /pulls/" + n + "/requested_reviewers", { reviewers: [ASKED] }],
    ]);
  });

  it("leaves who was asked alone when the new reviewers are refused (#858)", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "POST" && s.path.endsWith("/requested_reviewers")
          ? { status: 422, body: { error: { message: "refused" } } }
          : graphqlRepo(s),
      tenant: graphqlTenant,
    });
    const r = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,userLogins:["mona"],botLogins:[],teamSlugs:[],union:false}){ clientMutationId } }',
      { id: PR_ID },
    );
    expect(answerOf(r).errors).toHaveLength(1);
    expect(pullCalls(w).map(([call]) => call)).toEqual([
      "GET /pulls/" + n,
      "POST /pulls/" + n + "/requested_reviewers",
    ]);
  });

  // What gh pr create --reviewer sends on any host but GitHub's own: the ids it read first.
  it("asks a person and a team by id, as gh pr create --reviewer does (#1035)", async () => {
    const w = world();
    const listed = await gql(
      w,
      "query OrganizationTeamList($owner:String!,$endCursor:String){ organization(login:$owner){ teams(first:100, orderBy:{field:NAME,direction:ASC}, after:$endCursor){ totalCount nodes{ id slug organization{ login } } pageInfo{ hasNextPage endCursor } } } }",
      { owner: "acceptance", endCursor: null },
    );
    bounded(listed);
    expect(answerOf(listed)).toMatchObject({
      data: {
        organization: {
          teams: {
            totalCount: 1,
            nodes: [{ slug: "core", organization: { login: "acceptance" } }],
            pageInfo: { hasNextPage: false },
          },
        },
      },
      errors: [],
    });
    const r = await gql(
      w,
      "mutation PullRequestCreateRequestReviews($input:RequestReviewsInput!){ requestReviews(input:$input){ clientMutationId } }",
      {
        input: {
          pullRequestId: PR_ID,
          userIds: [accountNodeId("User", 101)],
          teamIds: [btoa("T_7")],
          union: true,
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      [
        "POST /pulls/" + n + "/requested_reviewers",
        { reviewers: [101], teams: [7] },
      ],
    ]);
  });

  it("refuses a team by id that can't open the repository, and an id of something else, before any write", async () => {
    for (const input of [
      { teamIds: [btoa("T_8")] },
      { userIds: [btoa("T_7")] },
      { teamIds: [accountNodeId("User", 101)] },
    ]) {
      const w = world();
      const r = await gql(
        w,
        "mutation($input:RequestReviewsInput!){ requestReviews(input:$input){ clientMutationId } }",
        { input: { pullRequestId: PR_ID, union: true, ...input } },
      );
      expect(answerOf(r).errors).toMatchObject([{ type: "NOT_FOUND" }]);
      expect(pullCalls(w)).toEqual([]);
    }
  });

  it("adds reviewers with union, an agent by owner/name even as gh sends it (a team slug), and a team by its slug (#614)", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,teamSlugs:["acceptance-agents/w"],union:true}){ pullRequest{ number } } }',
      { id: PR_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      [
        "POST /pulls/" + n + "/requested_reviewers",
        { reviewers: [2 ** 40 + 1] },
      ],
    ]);
    // gh pr edit --add-reviewer acceptance/core, and a bare slug as GitHub takes one.
    for (const slug of ["acceptance/core", "core"]) {
      const w2 = world();
      const team = await gql(
        w2,
        `mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,teamSlugs:["${slug}"],union:true}){ clientMutationId } }`,
        { id: PR_ID },
      );
      expect(answerOf(team).errors).toEqual([]);
      bounded(team);
      expect(pullCalls(w2)).toEqual([
        ["POST /pulls/" + n + "/requested_reviewers", { teams: [7] }],
      ]);
    }
    const none = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,userLogins:["mona"],teamSlugs:["nobody"],union:true}){ clientMutationId } }',
      { id: PR_ID },
    );
    expect(answerOf(none).errors).toMatchObject([
      { type: "NOT_FOUND", message: expect.stringContaining("Team") as string },
    ]);
    expect(pullCalls(w)).toHaveLength(1);
  });
});

describe("POST /api/graphql refuses before any call", () => {
  const refusedBeforeCalls = async (
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Gql> => {
    const w = world();
    const r = await gql(w, query, variables);
    expect(r.measured).toBe(0);
    return r;
  };

  it("a caller without a credential: 401", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login } }", {}, { auth: undefined });
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain(
      "requires you to be authenticated",
    );
    expect(r.measured).toBe(0);
  });

  it("a bad credential: 401 Bad credentials", async () => {
    const w = world();
    const r = await gql(
      w,
      "{ viewer { login } }",
      {},
      { auth: "Bearer ghp_nope" },
    );
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain("Bad credentials");
  });

  it("a credential longer than any token: 401 Bad credentials, and auth isn't asked", async () => {
    const w = world();
    const r = await gql(
      w,
      "{ viewer { login } }",
      {},
      { auth: "Bearer ghp_" + "x".repeat(300) },
    );
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain("Bad credentials");
    expect(w.sent.filter((s) => s.to === "auth")).toEqual([]);
  });

  it("a query too deep, too wide, or paging past 100", async () => {
    const deep =
      '{ repository(owner:"a",name:"b"){' +
      " issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ name } } } } } } } } } } } } } } } } } }";
    expect(JSON.stringify((await refusedBeforeCalls(deep)).body)).toContain(
      "MAX_DEPTH_EXCEEDED",
    );
    const wide =
      '{ repository(owner:"a",name:"b"){ issues(first:100){ nodes{ labels(first:100){ nodes{ name } } assignees(first:100){ nodes{ login } } comments(first:100){ nodes{ body } } } } } }';
    expect(JSON.stringify((await refusedBeforeCalls(wide)).body)).toMatch(
      /MAX_NODE_LIMIT_EXCEEDED|RESOURCE_LIMITS_EXCEEDED/,
    );
    const far =
      '{ repository(owner:"a",name:"b"){ issues(first:101){ nodes{ number } } } }';
    expect(JSON.stringify((await refusedBeforeCalls(far)).body)).toContain(
      "101",
    );
  });

  it("more than three repositories, or more calls than the bound", async () => {
    const four = ["a", "b", "c", "d"]
      .map((n) => `${n}: repository(owner:"o",name:"${n}"){ name }`)
      .join(" ");
    expect(
      JSON.stringify((await refusedBeforeCalls("{ " + four + " }")).body),
    ).toContain("RESOURCE_LIMITS_EXCEEDED");
    const many = [1, 2, 3, 4, 5, 6, 7, 8]
      .map((n) => `i${String(n)}: issue(number:${String(n)}){ title }`)
      .join(" ");
    const r = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ ' + many + " } }",
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(r.planned).toBeGreaterThan(GRAPHQL_SUBREQUESTS);
  });

  it("a body's edits under a list, one history read each (githost#416)", async () => {
    const r = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ issues(first:5){ nodes{ userContentEdits(first:5){ totalCount } } } } }',
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
  });

  it("more people behind a reaction than one read names, or a page past the first (githost#614)", async () => {
    const many = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ issue(number:1){ comments(first:100){ nodes{ reactionGroups{ reactors(first:11){ nodes{ __typename } } } } } } } }',
    );
    expect(JSON.stringify(many.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
    const later = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ issue(number:1){ reactionGroups{ users(first:5, after:"eA"){ nodes{ login } } } } } }',
    );
    expect(JSON.stringify(later.body)).toContain("ask with `first` alone");
  });

  it("a source under a list, which would grow with the list", async () => {
    const r = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ pullRequests(first:5){ nodes{ reviews(first:1){ nodes{ state } } } } } }',
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
  });

  it("a body past 64 KiB: 413", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.admin.token,
      raw: JSON.stringify({
        query: "{ viewer { login } }",
        pad: "x".repeat(MAX_QUERY_BYTES),
      }),
    });
    expect(r.status).toBe(413);
    expect(w.subrequests()).toBe(0);
  });

  it("an invalid query or JSON", async () => {
    const invalid = await refusedBeforeCalls("{ viewer { nope } }");
    expect(JSON.stringify(invalid.body)).toContain("nope");
    const w = world();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.admin.token,
      raw: "{",
    });
    expect(r.status).toBe(400);
    expect(w.subrequests()).toBe(0);
  });
});

describe("who a write @mentions", () => {
  const AGENT_W = 2 ** 40 + 1;
  const n = String(PULL.issue.number);
  const comment = "/issues/comments/" + String(COMMENT.commentId);
  const text = "@mona and @acceptance-agents/w, not @nobody";
  const REPO_ID = nodeId("Repository", PIN);
  const COMMENT_ID = nodeId("IssueComment", PIN, COMMENT.commentId);
  /** Each mutation that writes a text: its input around `body`, and the Repo's write it makes. */
  const writes: readonly [string, string, (body: string) => object, string][] =
    [
      [
        "createIssue",
        "CreateIssueInput",
        (body) => ({ repositoryId: REPO_ID, title: "t", body }),
        "POST /issues",
      ],
      [
        "addComment",
        "AddCommentInput",
        (body) => ({ subjectId: ISSUE_ID, body }),
        "POST /issues/1/comments",
      ],
      [
        "updateIssue",
        "UpdateIssueInput",
        (body) => ({ id: ISSUE_ID, body }),
        "PATCH /issues/1",
      ],
      [
        "updateIssueComment",
        "UpdateIssueCommentInput",
        (body) => ({ id: COMMENT_ID, body }),
        "PATCH " + comment,
      ],
      [
        "updatePullRequest",
        "UpdatePullRequestInput",
        (body) => ({ pullRequestId: PR_ID, body }),
        "PATCH /issues/" + n,
      ],
      [
        "addPullRequestReviewThreadReply",
        "AddPullRequestReviewThreadReplyInput",
        (body) => ({
          pullRequestReviewThreadId: nodeId(
            "PullRequestReviewThread",
            PIN,
            n + "/7",
          ),
          body,
        }),
        "POST /pulls/" + n + "/comments",
      ],
      [
        "addPullRequestReview",
        "AddPullRequestReviewInput",
        (body) => ({ pullRequestId: PR_ID, event: "COMMENT", body }),
        "POST /pulls/" + n + "/reviews",
      ],
    ];

  it.each(writes)(
    "%s tells the Repo their ids, for one more call than a text naming no one",
    async (mutation, input, of, call) => {
      const sent = async (body: string) => {
        const w = world();
        const r = await gql(
          w,
          `mutation($i:${input}!){ ${mutation}(input:$i){ clientMutationId } }`,
          { i: of(body) },
        );
        expect(answerOf(r).errors).toEqual([]);
        bounded(r);
        const wrote = w.sent.filter(
          (s) => s.to === "repo" && s.method + " " + s.path === call,
        );
        expect(wrote).toHaveLength(1);
        return {
          mentions: fieldOf(wrote[0]?.body, "mentions"),
          subrequests: r.measured,
        };
      };
      const named = await sent(text);
      expect(named.mentions).toEqual([101, AGENT_W]);
      const plain = await sent("no one here");
      expect(plain.mentions).toBeUndefined();
      expect(named.subrequests).toBe(plain.subrequests + 1);
    },
  );

  it("a review's line comments each tell theirs, in the review's one call", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:AddPullRequestReviewInput!){ addPullRequestReview(input:$i){ clientMutationId } }",
      {
        i: {
          pullRequestId: PR_ID,
          event: "COMMENT",
          body: "See below",
          threads: [
            { path: "a", line: 1, body: "@mona?" },
            { path: "a", line: 2, body: "fine" },
            { path: "a", line: 3, body: "@acceptance-agents/w please" },
          ],
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const review = w.sent.find(
      (s) => s.to === "repo" && s.path === "/pulls/" + n + "/reviews",
    );
    expect(fieldOf(review?.body, "mentions")).toBeUndefined();
    const comments = fieldOf(review?.body, "comments");
    expect(
      Array.isArray(comments)
        ? comments.map((c: unknown) => fieldOf(c, "mentions"))
        : comments,
    ).toEqual([[101], undefined, [AGENT_W]]);
  });
});

describe("issue dependencies", () => {
  it("answers what blocks an issue from one read, latest linked first or as orderBy says", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { blockedBy(first: 1) { totalCount nodes { number title state } } byAge: blockedBy(first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number } } blocking(first: 10) { totalCount } issueDependenciesSummary { blockedBy blocking totalBlockedBy totalBlocking } } } }',
    );
    bounded(r);
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            blockedBy: {
              totalCount: 2,
              nodes: [{ number: 8, title: "Blocker 8", state: "OPEN" }],
            },
            byAge: { nodes: [{ number: 9 }, { number: 8 }] },
            blocking: { totalCount: 0 },
            issueDependenciesSummary: {
              blockedBy: 0,
              blocking: 0,
              totalBlockedBy: 0,
              totalBlocking: 0,
            },
          },
        },
      },
      errors: [],
    });
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.endsWith("/family")),
    ).toHaveLength(1);
  });
});

describe("links to issues in other repositories", () => {
  /** acceptance's six other repositories: `o602` is one the caller can't open. */
  const OTHERS = [601, 602, 603, 604, 605, 606];
  const HIDDEN = 602;
  const NO_LINKS: Issues.Family = {
    parent: null,
    parentElsewhere: null,
    subIssues: [],
    subIssueOrder: [],
    blockedBy: [],
    blocking: [],
    away: { blockedBy: [], blocking: [] },
  };
  /** Issues by `repository#number`: their families, and the parents those elsewhere name. */
  const linkWorld = (
    families: Readonly<Record<string, Partial<Issues.Family>>>,
    parents: Readonly<Record<string, Issues.Elsewhere>> = {},
    /** Those that don't answer. */
    silent: readonly number[] = [],
  ): FakeWorld =>
    fakeWorld({
      repos: OTHERS.map((id) => ({
        id,
        owner_id: 1,
        name: "o" + String(id),
      })),
      service: (s) => {
        if (s.path !== "/reads/readable") return undefined;
        const ids = fieldOf(s.body, "ids");
        return {
          status: 200,
          body: {
            asOf: 0,
            unread: { names: [], ids: [] },
            found: OTHERS.filter(
              (id) => id !== HIDDEN && Array.isArray(ids) && ids.includes(id),
            ).map((id) => ({
              asked: "acceptance/o" + String(id),
              repo: {
                repoId: id,
                name: "o" + String(id),
                ownerId: 1,
                ownerLogin: "acceptance",
                visibility: "private",
                createdAt: 1,
                archived: false,
                hasWiki: true,
                hasIssues: true,
                isTemplate: false,
                description: null,
                topics: [],
                defaultBranch: "main",
                parentId: null,
                updatedAt: 2,
                pushedAt: null,
                lastPush: null,
                refs: 1,
                openPulls: 0,
                role: "read",
              },
            })),
          } satisfies Reads.ReadableAnswer,
        };
      },
      repo: (s) => {
        const repoId = Number(s.name.replace(/^\D+/, ""));
        if (silent.includes(repoId)) throw new Error("Durable Object reset");
        if (repoId === HIDDEN)
          return { status: 404, body: { message: "Not Found" } };
        const url = new URL(s.path, "http://repo");
        const issue = (number: number): Issues.Val => ({
          ...ISSUE,
          repoId,
          number,
          title: String(repoId) + "#" + String(number),
          createdAt: number,
          parentElsewhere:
            parents[String(repoId) + "#" + String(number)] ?? null,
        });
        const n = Number(/^\/issues\/(\d+)/.exec(url.pathname)?.[1]);
        if (url.pathname.endsWith("/family"))
          return {
            status: 200,
            body: {
              ...NO_LINKS,
              ...families[String(repoId) + "#" + String(n)],
            },
          };
        if (url.pathname.endsWith("/sub-issue-of")) {
          const order =
            families[String(repoId) + "#" + String(n)]?.subIssueOrder ?? [];
          return order.some(
            (k) =>
              String(k.repoId) === url.searchParams.get("repo_id") &&
              String(k.number) === url.searchParams.get("number"),
          )
            ? { status: 200, body: issue(n) }
            : { status: 404, body: { message: "no such sub-issue" } };
        }
        if (url.pathname === "/issues" && url.searchParams.has("numbers"))
          return {
            status: 200,
            body: {
              items: (url.searchParams.get("numbers") ?? "")
                .split(",")
                .map((x) => issue(Number(x))),
              next: null,
              counts: { open: 1, closed: 0 },
            },
          };
        return graphqlRepo(s);
      },
    });
  /** What a request read in other repositories, and its names and entries for them. */
  const linkCalls = (w: FakeWorld) => {
    const there = w.sent.filter(
      (s) => s.to === "repo" && !s.name.endsWith("501"),
    );
    return {
      reads: there.filter((s) => !s.path.endsWith("/family")),
      repos: new Set(there.map((s) => s.name)),
      entries: w.sent.filter((s) => s.path === "/reads/readable"),
    };
  };
  const at = (repoId: number, number: number, addedAt: number) => ({
    repoId,
    number,
    addedAt,
  });
  const link = (number: number, addedAt: number): Issues.Dependency => ({
    repoId: PIN.id,
    number,
    title: "Here " + String(number),
    state: "open",
    stateReason: null,
    createdAt: number,
    addedAt,
  });

  it("answers for the issue when a linked one's repository doesn't, and says nothing of one the caller can't open (githost#787)", async () => {
    const asked = async (repoId: number, silent: readonly number[]) => {
      const r = await gql(
        linkWorld(
          {
            "501#1": { away: { blockedBy: [at(repoId, 3, 30)], blocking: [] } },
          },
          {},
          silent,
        ),
        '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { number blockedBy(first: 10) { nodes { title } } } } }',
      );
      expect(r.status).toBe(200);
      return JSON.stringify(answerOf(r));
    };
    const quiet = await asked(601, [601]);
    expect(quiet).toContain('"number":1');
    expect(quiet).not.toContain("isn't answering");
    expect(await asked(HIDDEN, [HIDDEN])).toBe(await asked(HIDDEN, []));
    const parent = async (repoId: number) =>
      JSON.stringify(
        answerOf(
          await gql(
            linkWorld(
              { "501#1": { parentElsewhere: { repoId, number: 9 } } },
              {},
              [repoId],
            ),
            '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { number parent { title } } } }',
          ),
        ),
      );
    expect(await parent(601)).toContain(
      "#1's parent is in another repository, which isn't answering just now",
    );
    expect(await parent(HIDDEN)).not.toContain("another repository");
  });

  it("shows each in its place, with its repository, and leaves out one the caller can't open or whose own end disagrees", async () => {
    const w = linkWorld(
      {
        "501#1": {
          parentElsewhere: { repoId: 601, number: 9 },
          subIssues: [
            { number: 8, title: "Part", state: "open", stateReason: null },
          ],
          subIssueOrder: [
            { repoId: 601, number: 3 },
            { repoId: HIDDEN, number: 4 },
            { repoId: null, number: 8 },
            { repoId: 601, number: 5 },
          ],
          blockedBy: [link(8, 20)],
          away: {
            blockedBy: [at(601, 3, 30), at(HIDDEN, 4, 10)],
            blocking: [at(HIDDEN, 6, 10)],
          },
        },
        "601#9": { subIssueOrder: [{ repoId: PIN.id, number: 1 }] },
      },
      // #5 there names another parent, so it isn't this one's.
      {
        "601#3": { repoId: PIN.id, number: 1 },
        "601#5": { repoId: PIN.id, number: 2 },
      },
    );
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { number title url repository { nameWithOwner isPrivate } } subIssues(first: 10) { totalCount nodes { title } } blockedBy(first: 10) { totalCount nodes { title state repository { name } } } oldest: blockedBy(first: 10, orderBy: {field: DEPENDENCY_ADDED_AT, direction: ASC}) { nodes { title } } blocking(first: 10) { totalCount nodes { title } } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            parent: {
              number: 9,
              title: "601#9",
              url: expect.stringMatching(
                /\/acceptance\/o601\/issues\/9$/,
              ) as unknown,
              repository: { nameWithOwner: "acceptance/o601", isPrivate: true },
            },
            subIssues: {
              totalCount: 2,
              nodes: [{ title: "601#3" }, { title: "Part" }],
            },
            blockedBy: {
              totalCount: 3,
              nodes: [
                { title: "601#3", state: "OPEN", repository: { name: "o601" } },
                { title: "Here 8", state: "OPEN", repository: { name: "pin" } },
              ],
            },
            oldest: { nodes: [{ title: "Here 8" }, { title: "601#3" }] },
            blocking: { totalCount: 1, nodes: [] },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    // Both repositories' issues in one list each, the parent asked of its own end, one batch.
    expect(linkCalls(w).reads).toHaveLength(3);
    expect(linkCalls(w).entries).toHaveLength(1);
  });

  it("shows no parent whose own end doesn't list the issue", async () => {
    const w = linkWorld({
      "501#1": { parentElsewhere: { repoId: 601, number: 9 } },
    });
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { number } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { repository: { issue: { parent: null } } },
      errors: [],
    });
  });

  it("makes no call for links an issue doesn't have", async () => {
    const w = linkWorld({});
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { number } blocking(first: 10) { totalCount } } } }',
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(linkCalls(w).reads).toEqual([]);
    expect(linkCalls(w).entries).toEqual([]);
  });

  it("answers what it could read of links to more repositories than one request reads, and counts the rest", async () => {
    const many = [601, 603, 604, 605, 606];
    const links = many.map((id, i) => at(id, 1, 100 - i));
    const w = linkWorld(
      {
        "501#1": {
          subIssueOrder: many.map((repoId) => ({ repoId, number: 1 })),
          away: { blockedBy: links, blocking: [] },
        },
      },
      Object.fromEntries(
        many.map((id) => [String(id) + "#1", { repoId: PIN.id, number: 1 }]),
      ),
    );
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { title subIssues(first: 10) { totalCount nodes { title } } blockedBy(first: 10) { totalCount nodes { title } } } } }',
    );
    const read = {
      totalCount: 5,
      nodes: [601, 603, 604, 605].map((id) => ({ title: String(id) + "#1" })),
    };
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: { title: ISSUE.title, subIssues: read, blockedBy: read },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(linkCalls(w).repos.size).toBe(4);
  });

  it("fails only the parent past what the request reads, and says so", async () => {
    const many = [603, 604, 605, 606];
    const w = linkWorld({
      "501#1": {
        parentElsewhere: { repoId: 601, number: 9 },
        away: {
          blockedBy: many.map((id) => at(id, 1, 1)),
          blocking: [],
        },
      },
      "601#9": {
        subIssueOrder: [{ repoId: PIN.id, number: 1 }],
        parentElsewhere: { repoId: 606, number: 9 },
      },
    });
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { blockedBy(first: 10) { totalCount } parent { title parent { title } } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            blockedBy: { totalCount: 4 },
            parent: { title: "601#9", parent: null },
          },
        },
      },
      errors: [
        expect.objectContaining({
          type: "UNPROCESSABLE",
          message: expect.stringContaining("ask for it by itself") as unknown,
        }),
      ],
    });
    bounded(r);
  });

  it("reads 100 links into a repository in one list, and three levels of links within the request's calls, in at most 4 other repositories", async () => {
    const up = (repoId: number, number: number) => ({ repoId, number });
    const w = linkWorld(
      {
        "501#1": {
          parentElsewhere: up(601, 9),
          subIssueOrder: Array.from({ length: 99 }, (_, i) => up(601, 100 + i)),
          away: { blockedBy: [at(603, 1, 1)], blocking: [at(601, 2, 1)] },
        },
        "601#9": {
          subIssueOrder: [up(PIN.id, 1)],
          parentElsewhere: up(604, 9),
          away: {
            blockedBy: [at(PIN.id, 7, 1), at(603, 7, 1)],
            blocking: [at(605, 1, 1), at(606, 1, 1)],
          },
        },
        "604#9": {
          subIssueOrder: [up(601, 9)],
          away: {
            blockedBy: [at(605, 3, 1), at(606, 3, 1)],
            blocking: [at(603, 9, 1)],
          },
        },
      },
      Object.fromEntries(
        Array.from({ length: 99 }, (_, i) => [
          "601#" + String(100 + i),
          up(PIN.id, 1),
        ]),
      ),
    );
    const links =
      "blockedBy(first: 50) { totalCount nodes { title } } blocking(first: 50) { nodes { title } }";
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { subIssues(first: 100) { totalCount } ' +
        links +
        " parent { title " +
        links +
        " parent { title " +
        links +
        " } } } } }",
    );
    const { data, errors } = answerOf(r);
    expect(errors).toEqual([]);
    const issue = fieldOf(fieldOf(data, "repository"), "issue");
    expect(fieldOf(fieldOf(issue, "subIssues"), "totalCount")).toBe(99);
    const parent = fieldOf(issue, "parent");
    expect(fieldOf(parent, "title")).toBe("601#9");
    // A link back to the repository the request opened is read there, not counted as another.
    expect(
      JSON.stringify(fieldOf(fieldOf(parent, "blockedBy"), "nodes")),
    ).toContain("501#7");
    expect(fieldOf(fieldOf(parent, "parent"), "title")).toBe("604#9");
    bounded(r);
    const calls = linkCalls(w);
    expect(calls.repos.size).toBeLessThanOrEqual(4);
    const home = w.sent.filter(
      (s) =>
        s.to === "repo" &&
        s.name.endsWith("501") &&
        s.path.includes("numbers="),
    );
    // Each batch's entries come with one batch of names.
    expect(
      calls.reads.length + home.length + 2 * calls.entries.length,
    ).toBeLessThanOrEqual(LINKS_ELSEWHERE);
  });
});

describe("sub-issues (gh issue view)", () => {
  it("answers an issue's parent and sub-issues from one family read, and loads a sub-issue only for more", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { number title state } subIssues(first: 10) { totalCount nodes { number title state stateReason } } subIssuesSummary { total completed percentCompleted } } } }',
    );
    bounded(r);
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            parent: { number: 7, title: "The epic", state: "OPEN" },
            subIssues: {
              totalCount: 2,
              nodes: [
                {
                  number: 8,
                  title: "One part",
                  state: "CLOSED",
                  stateReason: "COMPLETED",
                },
                {
                  number: 9,
                  title: "Another",
                  state: "OPEN",
                  stateReason: null,
                },
              ],
            },
            subIssuesSummary: { total: 2, completed: 1, percentCompleted: 50 },
          },
        },
      },
      errors: [],
    });
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.endsWith("/family")),
    ).toHaveLength(1);
    // The parent's body isn't in its link: it loads the parent itself.
    const more = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { body } } } }',
    );
    bounded(more);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path === "/issues/7"),
    ).toHaveLength(1);
  });
});

describe("sub-issue mutations", () => {
  const sub = (n: number): string => nodeId("Issue", PIN, n);
  const add =
    "mutation($i:AddSubIssueInput!){ addSubIssue(input:$i){ clientMutationId issue{ number subIssuesSummary{ total } } subIssue{ id } } }";
  const writes = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.method !== "GET")
      .map((s) => [s.method, s.path, s.body]);

  it("adds a sub-issue by its id or its URL, one write on the parent each", async () => {
    const w = world();
    const byId = await gql(w, add, {
      i: { issueId: ISSUE_ID, subIssueId: sub(8), clientMutationId: "c" },
    });
    bounded(byId);
    expect(answerOf(byId).errors).toEqual([]);
    expect(answerOf(byId).data).toMatchObject({
      addSubIssue: {
        clientMutationId: "c",
        issue: { number: 1 },
        subIssue: { id: sub(8) },
      },
    });
    const byUrl = await gql(w, add, {
      i: {
        issueId: ISSUE_ID,
        subIssueUrl: "https://githost.test/Acceptance/pin/issues/9",
        replaceParent: true,
      },
    });
    bounded(byUrl);
    expect(answerOf(byUrl).errors).toEqual([]);
    expect(writes(w)).toEqual([
      [
        "POST",
        "/issues/1/sub_issues",
        { sub_issue_id: 8, replace_parent: false },
      ],
      [
        "POST",
        "/issues/1/sub_issues",
        { sub_issue_id: 9, replace_parent: true },
      ],
    ]);
  });

  it("removes a sub-issue, and moves one beside a sibling", async () => {
    const w = world();
    const gone = await gql(
      w,
      "mutation($i:RemoveSubIssueInput!){ removeSubIssue(input:$i){ issue{ number } subIssue{ id } } }",
      { i: { issueId: ISSUE_ID, subIssueId: sub(8) } },
    );
    bounded(gone);
    expect(answerOf(gone)).toEqual({
      data: {
        removeSubIssue: { issue: { number: 1 }, subIssue: { id: sub(8) } },
      },
      errors: [],
    });
    const move =
      "mutation($i:ReprioritizeSubIssueInput!){ reprioritizeSubIssue(input:$i){ issue{ number } } }";
    const moved = await gql(w, move, {
      i: { issueId: ISSUE_ID, subIssueId: sub(8), afterId: sub(9) },
    });
    bounded(moved);
    expect(answerOf(moved).errors).toEqual([]);
    expect(writes(w)).toEqual([
      ["DELETE", "/issues/1/sub_issue", { sub_issue_id: 8 }],
      [
        "PATCH",
        "/issues/1/sub_issues/priority",
        { sub_issue_id: 8, after_id: 9 },
      ],
    ]);
  });

  it("refuses another repository's issue, and an input that doesn't say which, before any write", async () => {
    const w = world();
    const move =
      "mutation($i:ReprioritizeSubIssueInput!){ reprioritizeSubIssue(input:$i){ clientMutationId } }";
    for (const [q, i, says] of [
      [
        add,
        {
          issueId: ISSUE_ID,
          subIssueUrl: "https://githost.test/acceptance/other/issues/8",
        },
        "parent's repository only",
      ],
      [
        add,
        { issueId: ISSUE_ID, subIssueUrl: "https://githost.test/acceptance" },
        "isn't an issue's URL",
      ],
      [add, { issueId: ISSUE_ID }, "one of subIssueId and subIssueUrl"],
      [
        move,
        { issueId: ISSUE_ID, subIssueId: sub(8) },
        "one of afterId and beforeId",
      ],
    ] as const) {
      const r = await gql(w, q, { i });
      expect(JSON.stringify(answerOf(r).errors)).toContain(says);
    }
    expect(writes(w)).toEqual([]);
  });
});

describe("gh issue status", () => {
  it("answers its three lists in one query, the viewer's login read with the repository", async () => {
    const w = world();
    const r = await gql(
      w,
      `fragment issue on Issue{number,title,url,state,updatedAt,labels(first: 100) {nodes {id,name,description,color},totalCount}}
      query IssueStatus($owner: String!, $repo: String!, $viewer: String!, $per_page: Int = 10) {
        repository(owner: $owner, name: $repo) {
          hasIssuesEnabled
          assigned: issues(filterBy: {assignee: $viewer, states: OPEN}, first: $per_page, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes { ...issue } }
          mentioned: issues(filterBy: {mentioned: $viewer, states: OPEN}, first: $per_page, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes { ...issue } }
          authored: issues(filterBy: {createdBy: $viewer, states: OPEN}, first: $per_page, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes { ...issue } }
        }
      }`,
      { owner: "acceptance", repo: "pin", viewer: "Mona" },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const asked = w.sent
      .filter((s) => s.path.startsWith("/issues?"))
      .map((s) => new URLSearchParams(s.path.slice("/issues?".length)));
    expect(
      ["assignee", "mentioned", "author"].map((k) =>
        asked.flatMap((q) => q.get(k) ?? []),
      ),
    ).toEqual([["101"], ["101"], ["101"]]);
    expect(asked.map((q) => q.get("state"))).toEqual(["open", "open", "open"]);
  });

  it("takes an agent by the login gh prints for it, an app's (`gh issue list -A app/owner/name`)", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ issues(first:10,filterBy:{createdBy:"app/acceptance-agents/w"}){ totalCount } } }',
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const asked = w.sent
      .filter((s) => s.path.startsWith("/issues?"))
      .map((s) => new URLSearchParams(s.path.slice("/issues?".length)));
    expect(asked.map((q) => q.get("author"))).toEqual([String(2 ** 40 + 1)]);
  });

  it("answers no issues for a login nobody has, and asks for none", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ issues(first:10,filterBy:{assignee:"nobody-here"}){ totalCount nodes{ number } } } }',
    );
    expect(answerOf(r).data).toEqual({
      repository: { issues: { totalCount: 0, nodes: [] } },
    });
    expect(w.sent.filter((s) => s.path.startsWith("/issues?"))).toEqual([]);
  });
});

describe("search, and gh pr status", () => {
  const n = PULL.issue.number;
  const entry = (kind: "issue" | "pull", number: number) => ({
    repoId: PIN.id,
    kind,
    number,
  });
  /** A world whose merged reviews find pull `n` (and issue 1 when the search isn't for pulls alone). */
  const finding = (more: Record<string, unknown> = {}): FakeWorld =>
    fakeWorld({
      repo: graphqlRepo,
      service: (s) => {
        if (!s.path.startsWith("/reads/reviews?")) return undefined;
        const pulls = s.path.includes("kind=pull");
        const reviews = pulls
          ? [entry("pull", n)]
          : [entry("issue", 1), entry("pull", n)];
        return {
          status: 200,
          body: {
            reviews,
            cursor: null,
            total: { count: reviews.length, capped: false },
            ...more,
          },
        };
      },
      project: graphqlProject,
      tenant: graphqlTenant,
    });
  const reads = (w: FakeWorld, start: string): string[] =>
    w.sent.filter((s) => s.path.startsWith(start)).map((s) => s.path);
  const PR = `fragment pr on PullRequest{number title state url isDraft isCrossRepository headRefName headRepositoryOwner{id login ...on User{name}} mergeStateStatus baseRef{branchProtectionRule{requiresStrictStatusChecks}} autoMergeRequest{mergeMethod enabledBy{login}} statusCheckRollup: commits(last: 1){nodes{commit{statusCheckRollup{contexts{checkRunCount checkRunCountsByState{state count} statusContextCount statusContextCountsByState{state count}}}}}}}
    fragment prWithReviews on PullRequest{...pr reviewDecision latestReviews(first: 100){nodes{author{login} authorAssociation submittedAt body state}}}`;
  const SEARCHES = `viewerCreated: search(query: $mine, type: ISSUE, first: $per_page){ totalCount: issueCount edges{ node{ ...prWithReviews } } }
    reviewRequested: search(query: $asked, type: ISSUE, first: $per_page){ totalCount: issueCount edges{ node{ ...pr } } }`;
  const vars = {
    mine: "repo:acceptance/pin state:open is:pr author:mona",
    asked: "repo:acceptance/pin state:open review-requested:mona",
  };

  it("gh pr status, its branch's pulls by name: each list's pulls with their status, in one read a list", async () => {
    const w = finding();
    const r = await gql(
      w,
      PR +
        ` query PullRequestStatus($mine: String!, $asked: String!, $per_page: Int = 10){
          repository(owner: "acceptance", name: "pin"){ defaultBranchRef{ name }
            pullRequests(headRefName: "feature", first: $per_page, orderBy: {field: CREATED_AT, direction: DESC}){ totalCount edges{ node{ ...prWithReviews } } } } ` +
        SEARCHES +
        " }",
      vars,
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const node = {
      number: n,
      mergeStateStatus: "CLEAN",
      baseRef: { branchProtectionRule: { requiresStrictStatusChecks: true } },
      statusCheckRollup: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  checkRunCount: 1,
                  checkRunCountsByState: [{ state: "FAILURE", count: 1 }],
                },
              },
            },
          },
        ],
      },
    };
    const reviewed = {
      ...node,
      reviewDecision: "REVIEW_REQUIRED",
      latestReviews: { nodes: [{ state: "APPROVED" }] },
    };
    expect(answerOf(r).data).toMatchObject({
      repository: { pullRequests: { edges: [{ node: reviewed }] } },
      viewerCreated: { totalCount: 1, edges: [{ node: reviewed }] },
      reviewRequested: { totalCount: 1, edges: [{ node }] },
    });
    // The branch's list, and both searches' pulls together; no view, no merge box.
    expect(reads(w, "/pulls")).toHaveLength(2);
    expect(reads(w, "/pulls").every((p) => p.includes("status=true"))).toBe(
      true,
    );
  });

  it("gh pr status on a branch that tracks a pull by number stays within the bound", async () => {
    const w = finding();
    const r = await gql(
      w,
      PR +
        ` query PullRequestStatus($mine: String!, $asked: String!, $per_page: Int = 10){
          repository(owner: "acceptance", name: "pin"){ defaultBranchRef{ name }
            pullRequest(number: ${String(n)}){ ...prWithReviews baseRef{ branchProtectionRule{ requiredApprovingReviewCount } } } } ` +
        SEARCHES +
        " }",
      vars,
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toMatchObject({
      repository: {
        pullRequest: {
          number: n,
          baseRef: {
            branchProtectionRule: {
              requiresStrictStatusChecks: true,
              requiredApprovingReviewCount: 1,
            },
          },
        },
      },
    });
  });

  it("gh issue list and gh pr list --search: what a search finds, and the cursor of what's next", async () => {
    const w = finding({ cursor: "c1", total: { count: 7, capped: false } });
    const q =
      "query($q: String!, $after: String){ search(query: $q, type: ISSUE, last: 30, after: $after){ issueCount nodes{ __typename ... on Issue{ number title } ... on PullRequest{ number headRefName } } pageInfo{ hasNextPage endCursor } } }";
    const r = await gql(w, q, { q: "repo:acceptance/pin state:open words" });
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toMatchObject({
      search: {
        issueCount: 7,
        nodes: [
          { __typename: "Issue", number: 1 },
          { __typename: "PullRequest", number: n },
        ],
        pageInfo: { hasNextPage: true, endCursor: "S7:c1" },
      },
    });
    const next = finding({ total: undefined });
    const r2 = await gql(next, q, {
      q: "repo:acceptance/pin state:open words",
      after: "S7:c1",
    });
    expect(answerOf(r2).errors).toEqual([]);
    expect(answerOf(r2).data).toMatchObject({ search: { issueCount: 7 } });
    expect(reads(next, "/reads/reviews")[0]).toContain("cursor=c1");
    const oldest = finding();
    const r3 = await gql(oldest, q, {
      q: "repo:acceptance/pin no:assignee sort:created-asc",
    });
    expect(answerOf(r3).errors).toEqual([]);
    expect(reads(oldest, "/reads/reviews")[0]).toContain("order=created-asc");
  });

  it("gh issue list --search blocked-by: reads what the issue blocks, and holds the search to it", async () => {
    const w = finding();
    const r = await gql(
      w,
      '{ search(query: "repo:acceptance/pin is:blocked blocked-by:#1", type: ISSUE, first: 10){ issueCount } }',
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const asked = new URL(reads(w, "/reads/reviews")[0] ?? "", "http://x")
      .searchParams;
    expect(asked.get("blocked")).toBe("true");
    expect(asked.get("among")).toMatch(/^\[\[\d+,\d+\]/);
  });

  it("gh status: what's assigned and to review across an organization, with no repository opened", async () => {
    const when = { createdAt: 1000, updatedAt: 2000, closedAt: null };
    const w = finding({
      reviews: [
        { ...entry("issue", 1), ...when, title: "Broken", state: "open" },
        {
          ...entry("pull", n),
          ...when,
          title: "Fix it",
          state: "merged",
          mergedAt: 2000,
          pull: { draft: false },
        },
      ],
    });
    const r = await gql(
      w,
      `fragment issue on Issue { __typename updatedAt title number repository { nameWithOwner } }
       fragment pr on PullRequest { __typename updatedAt title number repository { nameWithOwner } }
       query AssignedSearch($searchAssigns: String!, $searchReviews: String!, $limit: Int = 25) {
         assignments: search(first: $limit, type: ISSUE, query: $searchAssigns) { nodes { ...issue ...pr } }
         reviewRequested: search(first: $limit, type: ISSUE, query: $searchReviews) { nodes { ...pr ... on PullRequest { state merged url } } }
       }`,
      {
        searchAssigns: "assignee:@me state:open archived:false org:acceptance",
        searchReviews:
          "review-requested:@me state:open archived:false org:acceptance",
      },
    );
    bounded(r);
    const { data, errors } = answerOf(r);
    expect(errors).toEqual([]);
    const repository = { nameWithOwner: "acceptance/pin" };
    const updatedAt = "1970-01-01T00:00:02Z";
    expect(data).toMatchObject({
      assignments: {
        nodes: [
          {
            __typename: "Issue",
            updatedAt,
            title: "Broken",
            number: 1,
            repository,
          },
          {
            __typename: "PullRequest",
            updatedAt,
            title: "Fix it",
            number: n,
            repository,
          },
        ],
      },
      reviewRequested: {
        nodes: [{}, { state: "MERGED", merged: true, repository }],
      },
    });
    const asked = reads(w, "/reads/reviews").map(
      (p) => new URL(p, "http://x").searchParams,
    );
    expect(asked.map((p) => p.get("repo"))).toEqual([null, null]);
    // The owner's name is an id by then, or the search would be of everything the caller reads.
    for (const p of asked) expect(p.get("ownerId")).toMatch(/^\d+$/);
    // Every repository found is named by one read, and none is opened.
    expect(reads(w, "/reads/readable")).toHaveLength(1);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("finds nothing for a login nobody has, with no search made", async () => {
    const w = finding();
    const r = await gql(
      w,
      '{ search(query: "repo:acceptance/pin author:nobody-here", type: ISSUE, first: 10){ issueCount nodes{ __typename } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { search: { issueCount: 0, nodes: [] } },
      errors: [],
    });
    expect(reads(w, "/reads/reviews")).toEqual([]);
  });

  it("says when the token can't read what was searched, not that there's none", async () => {
    const r = await gql(
      finding({ withheld: ["issues"] }),
      '{ search(query: "repo:acceptance/pin x", type: ISSUE, first: 10){ issueCount } }',
    );
    expect(answerOf(r).errors).toEqual([
      expect.objectContaining({ type: "FORBIDDEN" }),
    ]);
  });

  it.each([
    [
      "more than a search across repositories has in hand",
      '{ search(query: "x", type: ISSUE, first: 5){ nodes{ ... on Issue{ title body } } } }',
      "`body`",
    ],
    [
      "an order across repositories it can't read in",
      '{ search(query: "org:a sort:created", type: ISSUE, first: 5){ issueCount } }',
      "sort:created",
    ],
    [
      "two repositories",
      '{ search(query: "repo:a/b repo:a/c", type: ISSUE, first: 5){ issueCount } }',
      "one repository",
    ],
    [
      "a qualifier it can't apply",
      '{ search(query: "repo:a/b reason:completed", type: ISSUE, first: 5){ issueCount } }',
      "reason:completed",
    ],
    [
      "an order it can't read in",
      '{ search(query: "repo:a/b sort:comments", type: ISSUE, first: 5){ issueCount } }',
      "sort:comments",
    ],
    [
      "the status of more than 30 pulls",
      '{ repository(owner:"a",name:"b"){ pullRequests(first: 31){ nodes{ mergeStateStatus } } } }',
      "at most 30",
    ],
    [
      "each listed pull's contexts",
      '{ repository(owner:"a",name:"b"){ pullRequests(first: 5){ nodes{ commits(last: 1){ nodes{ commit{ statusCheckRollup{ contexts(first: 5){ nodes{ __typename } } } } } } } } } }',
      "counts",
    ],
    [
      "the default branch's rule",
      '{ repository(owner:"a",name:"b"){ defaultBranchRef{ branchProtectionRule{ requiresStrictStatusChecks } } } }',
      "baseRef",
    ],
  ])("refuses %s before any call", async (_what, query, says) => {
    const w = finding();
    const r = await gql(w, query);
    expect(r.measured).toBe(0);
    expect(JSON.stringify(answerOf(r).errors)).toContain(says);
  });
});

describe("projectsV2: an owner's and a repository's Projects (listedProjects)", () => {
  // mona's Projects in the fake directory: 1 Board, 2 Secret plans (private, linked to
  // acceptance/pin), 3 Old road (closed), 4 Alpha. acceptance's 1 is linked to pin too.
  const outside = (): FakeWorld =>
    fakeWorld({
      repo: graphqlRepo,
      project: graphqlProject,
      tenant: (s) =>
        s.path === "/projects/standing"
          ? { status: 200, body: { standing: "outside" } }
          : graphqlTenant(s),
    });
  const hubot = (w: FakeWorld) => ({
    auth: "Bearer " + w.accounts.person.token,
  });
  const listed = async (
    w: FakeWorld,
    args: string,
    as?: { readonly auth: string },
  ) => {
    const r = await gql(
      w,
      `{ user(login:"mona"){ projectsV2(${args}){ totalCount nodes{ number closed } pageInfo{ hasNextPage endCursor } } } }`,
      {},
      as,
    );
    bounded(r);
    const { data, errors } = answerOf(r);
    expect(errors).toEqual([]);
    const c = (
      data as {
        user: {
          projectsV2: {
            totalCount: number;
            nodes: { number: number; closed: boolean }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      }
    ).user.projectsV2;
    return {
      numbers: c.nodes.map((n) => n.number),
      closed: c.nodes.filter((n) => n.closed).map((n) => n.number),
      total: c.totalCount,
      page: c.pageInfo,
    };
  };

  it("lists open and closed together, newest number first by default, as GitHub does", async () => {
    const w = world();
    const got = await listed(w, "first: 10");
    expect(got.numbers).toEqual([4, 3, 2, 1]);
    expect(got.closed).toEqual([3]);
    expect(got.total).toBe(4);
    // The owner asking: its own Projects, no Tenant asked.
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });

  it.each([
    ["NUMBER", "ASC", [1, 2, 3, 4]],
    ["NUMBER", "DESC", [4, 3, 2, 1]],
    // Alpha, Board, Old road, Secret plans.
    ["TITLE", "ASC", [4, 1, 3, 2]],
    ["TITLE", "DESC", [2, 3, 1, 4]],
    ["UPDATED_AT", "DESC", [2, 4, 3, 1]],
    ["CREATED_AT", "ASC", [1, 2, 3, 4]],
  ] as const)("honors orderBy %s %s", async (field, direction, numbers) => {
    const got = await listed(
      world(),
      `first: 10, orderBy: {field: ${field}, direction: ${direction}}`,
    );
    expect(got.numbers).toEqual(numbers);
  });

  it.each([
    // What gh's --project sends, for a Project's name to be found among the open ones (#204).
    ["is:open", [4, 2, 1]],
    ["is:closed", [3]],
    ["is:open board", [1]],
    ["road IS:CLOSED", [3]],
    ["road is:open", []],
    ["is:private", [2]],
  ] as const)("reads query %s as GitHub does", async (query, numbers) => {
    const got = await listed(world(), `first: 10, query: "${query}"`);
    expect(got.numbers).toEqual(numbers);
    expect(got.total).toBe(numbers.length);
  });

  it("pages forward with no Project repeated or lost, in any order", async () => {
    for (const [order, all] of [
      ["", [4, 3, 2, 1]],
      [", orderBy: {field: TITLE, direction: ASC}", [4, 1, 3, 2]],
    ] as const) {
      const w = world();
      const one = await listed(w, "first: 3" + order);
      expect(one.page.hasNextPage).toBe(true);
      const two = await listed(
        w,
        `first: 3, after: "${String(one.page.endCursor)}"` + order,
      );
      expect(two.page.hasNextPage).toBe(false);
      expect([...one.numbers, ...two.numbers]).toEqual(all);
    }
  });

  it("refuses what isn't a cursor, rather than answer another page", async () => {
    const w = world();
    const r = await gql(
      w,
      `{ user(login:"mona"){ projectsV2(first: 2, after: "3"){ nodes{ number } } } }`,
    );
    expect(JSON.stringify(answerOf(r).errors)).toContain(
      "`3` does not appear to be a valid cursor.",
    );
  });

  it("hides a private Project from a stranger, and shows it to its owner", async () => {
    const w = outside();
    const stranger = await listed(w, "first: 10", hubot(w));
    expect(stranger.numbers).toEqual([4, 3, 1]);
    expect(stranger.total).toBe(3);
    // hubot asked mona's Tenant, which said outside.
    expect(w.sent.filter((s) => s.to === "tenant").length).toBe(1);
    expect((await listed(w, "first: 10")).numbers).toEqual([4, 3, 2, 1]);
  });

  it("answers an agent's own as none, so gh's --project goes on to the repository's and organization's (#204)", async () => {
    const w = world();
    const r = await gql(
      w,
      "{ viewer{ projectsV2(first: 100, orderBy: {field: TITLE, direction: ASC}){ totalCount nodes{ id title } pageInfo{ hasNextPage endCursor } } } }",
      {},
      { auth: "Bearer " + w.accounts.agent.token },
    );
    bounded(r);
    expect(answerOf(r)).toEqual({
      data: {
        viewer: {
          projectsV2: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
      errors: [],
    });
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });

  it("lists a repository's linked Projects: another owner's private one to that owner alone", async () => {
    const repoList = async (w: FakeWorld, as?: { readonly auth: string }) => {
      const r = await gql(
        w,
        '{ repository(owner:"acceptance",name:"pin"){ projectsV2(first: 10){ totalCount nodes{ title } } } }',
        {},
        as,
      );
      bounded(r);
      expect(answerOf(r).errors).toEqual([]);
      return JSON.stringify(answerOf(r).data);
    };
    const w = outside();
    // mona isn't inside acceptance here, but Secret plans is her own.
    expect(await repoList(w)).toContain("Secret plans");
    expect(await repoList(w, hubot(w))).not.toContain("Secret plans");
    expect(await repoList(w, hubot(w))).toContain('"totalCount":1');
  });
});

describe("an organization's rulesets (#614: gh ruleset list --org)", () => {
  it("answers an organization's own rulesets as none, its rules being each repository's", async () => {
    const w = world();
    const r = answerOf(
      await gql(
        w,
        'query { organization(login:"acceptance") { rulesets(first: 30, includeParents: true) { totalCount nodes { databaseId name target enforcement source { __typename } rules { totalCount } } pageInfo { hasNextPage endCursor } } } }',
      ),
    );
    expect(r.errors).toEqual([]);
    expect(r.data).toEqual({
      organization: {
        rulesets: {
          totalCount: 0,
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  });
});

describe("GitHub's MCP server (#788)", () => {
  const issueNode = (repo: typeof PIN, n: number) => nodeId("Issue", repo, n);
  const labelId = nodeId("Label", PIN, "bug");
  const repoCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => s.method + " " + s.path.split("?")[0]);
  /** One of its tools' queries, as the server sends it. */
  const asked = async (
    w: FakeWorld,
    tool: string,
    more: Readonly<Record<string, unknown>> = {},
  ) => {
    const q = githubMcp.graphql.find((g) => g.tool === tool);
    if (q === undefined) throw new Error("no query for " + tool);
    const r = await gql(w, q.query, { ...q.variables, ...more });
    bounded(r);
    return answerOf(r);
  };

  it("lists issues with each one's count of comments, and no issue fields, in one page's reads", async () => {
    for (const tool of githubMcp.graphql
      .map((g) => g.tool)
      .filter((t) => t.startsWith("list_issues"))) {
      const w = world();
      const { data, errors } = await asked(w, tool);
      expect(errors, tool).toEqual([]);
      const fields = tool.includes("fallback")
        ? {}
        : { issueFieldValues: { nodes: [] } };
      expect(data, tool).toMatchObject({
        repository: {
          issues: {
            nodes: [{ number: 1, comments: { totalCount: 1 }, ...fields }],
          },
        },
      });
      expect(repoCalls(w), tool).toEqual(["GET /issues"]);
    }
  });

  it("refuses to filter by an issue field, since githost has none", async () => {
    const { errors } = await asked(world(), "list_issues", {
      issueFieldValues: [{ fieldName: "Priority", textValue: "High" }],
    });
    expect(errors).toMatchObject([{ type: "UNPROCESSABLE" }]);
  });

  it("answers a search's results from their ids, whichever repositories they're in, and opens none", async () => {
    const w = world();
    const ids = [501, 502, 503, 504, 505].map((id) =>
      issueNode({ ...PIN, id }, 3),
    );
    const { data, errors } = await asked(w, "search_issues", { ids });
    expect(errors).toEqual([]);
    expect(data).toEqual({
      nodes: ids.map((id) => ({ id, issueFieldValues: { nodes: [] } })),
    });
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("reads one issue's parent, the pull requests that close it with who opened them, and its sub-issues", async () => {
    const w = world();
    const { data, errors } = await asked(w, "issue_read", {
      ids: [issueNode(PIN, 1)],
    });
    expect(errors).toEqual([]);
    expect(data).toMatchObject({
      nodes: [
        {
          id: issueNode(PIN, 1),
          parent: { number: 7, title: "The epic", state: "OPEN" },
          closedByPullRequestsReferences: {
            totalCount: 3,
            nodes: [
              { number: 12, state: "OPEN", author: { login: "mona" } },
              { number: 11, state: "CLOSED", author: { login: "mona" } },
              { number: 10, state: "MERGED", author: { login: "mona" } },
            ],
          },
          subIssuesSummary: { total: 2, completed: 1, percentCompleted: 50 },
        },
      ],
    });
  });

  it("reads several ids' objects, null where one names nothing, and not a read of each", async () => {
    const w = world();
    const nodes = (body: string) =>
      "query($ids:[ID!]!){ nodes(ids:$ids){ " + body + " } }";
    const repo = nodeId("Repository", PIN);
    const some = await gql(w, nodes("id ... on Repository { name }"), {
      ids: [repo, "nothing"],
    });
    bounded(some);
    expect(answerOf(some).data).toEqual({
      nodes: [{ id: repo, name: "pin" }, null],
    });
    expect(answerOf(some).errors).toMatchObject([
      { type: "NOT_FOUND", path: ["nodes", 1] },
    ]);
    const each = await gql(w, nodes("... on Issue { title }"), {
      ids: [issueNode(PIN, 1), issueNode(PIN, 2)],
    });
    expect(answerOf(each).errors).toMatchObject([
      { type: "RESOURCE_LIMITS_EXCEEDED" },
    ]);
  });

  it("lists labels by name when asked by their issues' count", async () => {
    const w = world();
    const { data, errors } = await asked(w, "list_label");
    expect(errors).toEqual([]);
    expect(data).toMatchObject({
      repository: { labels: { totalCount: 1, nodes: [{ name: "bug" }] } },
    });
    const path = w.sent.find((s) => s.path.startsWith("/labels"))?.path ?? "";
    expect(new URLSearchParams(path.split("?")[1]).get("direction")).not.toBe(
      "desc",
    );
  });

  it("reads a label by its name, and null for none", async () => {
    const q =
      'query($n:String!){ repository(owner:"acceptance",name:"pin"){ label(name:$n){ id name color } } }';
    const w = world();
    const found = await gql(w, q, { n: "bug" });
    bounded(found);
    expect(answerOf(found)).toMatchObject({
      data: { repository: { label: { id: labelId, name: "bug" } } },
      errors: [],
    });
    expect(answerOf(await gql(w, q, { n: "nope" }))).toEqual({
      data: { repository: { label: null } },
      errors: [],
    });
  });

  it("makes, changes and deletes a label, one write each: a new one never replaces one there is", async () => {
    const w = world();
    const make = await gql(
      w,
      "mutation($input:CreateLabelInput!){ createLabel(input:$input){ label{ name id } } }",
      {
        input: {
          repositoryId: nodeId("Repository", PIN),
          name: "ui",
          color: "ededed",
        },
      },
    );
    bounded(make);
    expect(answerOf(make)).toEqual({
      data: {
        createLabel: {
          label: { name: "ui", id: nodeId("Label", PIN, "ui") },
        },
      },
      errors: [],
    });
    const change = await gql(
      w,
      "mutation($input:UpdateLabelInput!){ updateLabel(input:$input){ label{ name } } }",
      { input: { id: labelId, name: "defect" } },
    );
    bounded(change);
    expect(answerOf(change).errors).toEqual([]);
    const gone = await gql(
      w,
      "mutation($input:DeleteLabelInput!){ deleteLabel(input:$input){ clientMutationId } }",
      { input: { id: labelId } },
    );
    bounded(gone);
    expect(answerOf(gone).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path !== "/")
        .map((s) => [s.method, s.path, s.body]),
    ).toMatchObject([
      ["PUT", "/labels/ui", { only: "new", color: "ededed" }],
      ["PUT", "/labels/bug", { only: "existing", newName: "defect" }],
      ["DELETE", "/labels/bug", {}],
    ]);
  });

  it("opens an issue as another's sub-issue, and says it's open when the parent refuses it", async () => {
    const q =
      "mutation($input:CreateIssueInput!){ createIssue(input:$input){ issue{ fullDatabaseId url } } }";
    const input = {
      repositoryId: nodeId("Repository", PIN),
      title: "A part",
      parentIssueId: issueNode(PIN, 1),
    };
    const w = world();
    const r = await gql(w, q, { input });
    bounded(r);
    expect(answerOf(r).errors).toEqual([]);
    expect(repoCalls(w)).toEqual(["POST /issues", "POST /issues/1/sub_issues"]);

    const full = fakeWorld({
      repo: (s) =>
        s.path === "/issues/1/sub_issues"
          ? {
              status: 422,
              body: { message: "an issue has at most 100 sub-issues" },
            }
          : graphqlRepo(s),
    });
    const refused = await gql(full, q, { input });
    expect(answerOf(refused).errors).toMatchObject([
      {
        type: "UNPROCESSABLE",
        message: expect.stringMatching(
          /^#\d+ is opened, but it isn't a sub-issue of #1: .*at most 100/,
        ) as unknown,
      },
    ]);
  });

  it("has no issue fields", async () => {
    expect(await asked(world(), "list_issue_fields")).toEqual({
      data: { repository: { issueFields: { nodes: [] } } },
      errors: [],
    });
  });
});

describe("closing references (#204: gh's --json closingIssuesReferences and closedByPullRequestsReferences)", () => {
  // What gh asks of each, as it asks it.
  const NODES =
    "(first: 100) { nodes { id, number, url, repository { id, name, owner { id, login } } } pageInfo{hasNextPage,endCursor} }";
  const closingReads = (w: FakeWorld) =>
    w.sent.filter((s) => s.to === "repo" && s.path.includes("/closing"));

  it("lists the issues a pull request closes, in one read named with its repository", async () => {
    const w = world();
    const r = await gql(
      w,
      `{ repository(owner:"acceptance",name:"pin"){ pullRequest(number: ${String(PULL.issue.number)}){ closingIssuesReferences${NODES} } } }`,
    );
    bounded(r);
    const { data, errors } = answerOf(r);
    expect(errors).toEqual([]);
    expect(data).toMatchObject({
      repository: {
        pullRequest: {
          closingIssuesReferences: {
            nodes: [
              {
                number: 8,
                url: expect.stringMatching(
                  /\/acceptance\/pin\/issues\/8$/,
                ) as unknown,
                repository: { name: "pin", owner: { login: "acceptance" } },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    });
    expect(closingReads(w).map((s) => s.path)).toEqual([
      `/issues/${String(PULL.issue.number)}/closing?as=acceptance%2Fpin`,
    ]);
  });

  it("lists the pull requests that close an issue, those closed unmerged only when asked", async () => {
    const w = world();
    const ask = async (args: string) => {
      const r = await gql(
        w,
        `{ repository(owner:"acceptance",name:"pin"){ issue(number: 1){ closedByPullRequestsReferences(first: 10${args}){ nodes { number title state url } } } } }`,
      );
      bounded(r);
      expect(answerOf(r).errors).toEqual([]);
      return (
        answerOf(r).data as {
          repository: {
            issue: {
              closedByPullRequestsReferences: {
                nodes: { number: number; state: string; url: string }[];
              };
            };
          };
        }
      ).repository.issue.closedByPullRequestsReferences.nodes;
    };
    const nodes = await ask("");
    expect(nodes.map((p) => [p.number, p.state])).toEqual([
      [12, "OPEN"],
      [10, "MERGED"],
    ]);
    expect(nodes[0]?.url).toMatch(/\/acceptance\/pin\/pull\/12$/);
    expect((await ask(", includeClosedPrs: true")).map((p) => p.state)).toEqual(
      ["OPEN", "CLOSED", "MERGED"],
    );
    const whole = await gql(
      w,
      `{ repository(owner:"acceptance",name:"pin"){ issue(number: 1){ closedByPullRequestsReferences${NODES} } } }`,
    );
    bounded(whole);
    expect(answerOf(whole).errors).toEqual([]);
  });
});

describe("a person's organizations (#204: gh org list)", () => {
  // As gh org list asks it.
  const LIST =
    "query($user: String!, $limit: Int!, $endCursor: String) { user(login: $user) { login organizations(first: $limit, after: $endCursor) { totalCount nodes { login } pageInfo { hasNextPage endCursor } } } }";

  it("lists the caller's own: those they're a member of, not one they only collaborate in", async () => {
    const w = world();
    const r = await gql(w, LIST, { user: "mona", limit: 30 });
    bounded(r);
    const answer = answerOf(r);
    expect(answer.errors).toEqual([]);
    expect(answer.data).toMatchObject({
      user: {
        login: "mona",
        organizations: {
          totalCount: 1,
          nodes: [{ login: "acceptance" }],
          pageInfo: { hasNextPage: false },
        },
      },
    });
    expect(w.sent.filter((s) => s.path === "/views/sources")).toHaveLength(1);
  });

  it("answers an agent's as none, and refuses another person's by name", async () => {
    const w = world();
    const agent = await gql(
      w,
      "{ viewer { organizations(first: 30) { totalCount nodes { login } } } }",
      {},
      { auth: "Bearer " + w.accounts.agent.token },
    );
    expect(answerOf(agent)).toEqual({
      data: { viewer: { organizations: { totalCount: 0, nodes: [] } } },
      errors: [],
    });
    const other = await gql(w, LIST, {
      user: "acceptance-agents",
      limit: 30,
    });
    expect(answerOf(other).errors).toMatchObject([
      {
        type: "FORBIDDEN",
        message: expect.stringMatching("Only your own") as unknown,
      },
    ]);
    expect(w.sent.filter((s) => s.path === "/views/sources")).toEqual([]);
  });
});

describe("issue types (#614: gh issue create --type)", () => {
  const types = (color: string, id: number, name: string) => ({
    id: issueTypeNodeId("acceptance", id),
    name,
    color,
  });

  it("lists a repository's as its organization's, by the ids createIssue takes, in one call", async () => {
    const w = world();
    const r = await gql(
      w,
      'query { repository(owner:"acceptance",name:"pin") { issueTypes(first: 100) { totalCount nodes { id name color } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issueTypes: {
            totalCount: 3,
            nodes: [
              types("GRAY", 1, "Task"),
              types("RED", 2, "Bug"),
              types("GRAY", 3, "Feature"),
            ],
          },
        },
      },
      errors: [],
    });
    expect(w.sent.filter((s) => s.path === "/issue-types")).toHaveLength(1);
    bounded(r);
  });

  it("lists an organization's own, by name when asked, a page at a time", async () => {
    const w = world();
    const q =
      'query($after: String) { organization(login:"acceptance") { issueTypes(first: 2, after: $after, orderBy: {field: NAME, direction: ASC}) { nodes { name } pageInfo { hasNextPage endCursor } } } }';
    const page = async (after: string | null) => {
      const r = await gql(w, q, { after });
      bounded(r);
      expect(answerOf(r).errors).toEqual([]);
      return (
        answerOf(r).data as {
          organization: {
            issueTypes: {
              nodes: { name: string }[];
              pageInfo: { hasNextPage: boolean; endCursor: string };
            };
          };
        }
      ).organization.issueTypes;
    };
    const first = await page(null);
    expect(first.nodes.map((t) => t.name)).toEqual(["Bug", "Feature"]);
    expect(first.pageInfo.hasNextPage).toBe(true);
    const rest = await page(first.pageInfo.endCursor);
    expect(rest.nodes.map((t) => t.name)).toEqual(["Task"]);
    expect(rest.pageInfo.hasNextPage).toBe(false);
  });
});

describe("a repository's refs (#396: branches and tags by name)", () => {
  const repoCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => s.method + " " + s.path);
  const REFS =
    'query($q:String,$a:String,$n:Int,$p:String!){ repository(owner:"acceptance",name:"pin"){ refs(refPrefix:$p,query:$q,first:$n,after:$a){ totalCount nodes{ name prefix target{ __typename oid ...on Tag{ target{ oid } } } } pageInfo{ hasNextPage endCursor } } } }';
  // The same, without the cursor: for comparing a whole answer.
  const LISTED = REFS.replace(" endCursor", "");
  type RefsAnswer = {
    readonly repository: {
      readonly refs: {
        readonly totalCount: number;
        readonly nodes: readonly { readonly name: string }[];
        readonly pageInfo: {
          readonly hasNextPage: boolean;
          readonly endCursor: string | null;
        };
      };
    };
  };
  const refsOf = (r: Gql): RefsAnswer["repository"]["refs"] => {
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    return (a.data as RefsAnswer).repository.refs;
  };

  it("finds branches whose name holds the words, ignoring case, in one read", async () => {
    const w = world();
    const r = await gql(w, LISTED, { p: "refs/heads/", q: "FIX", n: 30 });
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          refs: {
            totalCount: 2,
            nodes: [
              {
                name: "Fix-typo",
                prefix: "refs/heads/",
                target: { __typename: "Commit", oid: "2".repeat(40) },
              },
              {
                name: "fix-login",
                prefix: "refs/heads/",
                target: { __typename: "Commit", oid: "3".repeat(40) },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
      errors: [],
    });
    expect(repoCalls(w)).toEqual([
      "GET /refs?prefix=refs%2Fheads%2F&limit=30&contains=FIX",
    ]);
    bounded(r);
  });

  it("pages every branch by its cursor, and counts past a first page only when asked", async () => {
    const w = world();
    const first = refsOf(await gql(w, REFS, { p: "refs/heads/", n: 3 }));
    expect(first.nodes.map((n) => n.name)).toEqual([
      "Fix-typo",
      "feature-x",
      "fix-login",
    ]);
    expect(first.totalCount).toBe(4);
    expect(first.pageInfo.hasNextPage).toBe(true);
    const rest = refsOf(
      await gql(w, REFS, {
        p: "refs/heads/",
        n: 3,
        a: first.pageInfo.endCursor,
      }),
    );
    expect(rest.nodes.map((n) => n.name)).toEqual(["main"]);
    expect(rest.pageInfo.hasNextPage).toBe(false);
  });

  it("lists tags, an annotated one's target the tag object that names its commit", async () => {
    const w = world();
    const r = await gql(w, LISTED, { p: "refs/tags/", n: 10 });
    expect(answerOf(r).data).toEqual({
      repository: {
        refs: {
          totalCount: 2,
          nodes: [
            {
              name: "v1",
              prefix: "refs/tags/",
              target: {
                __typename: "Tag",
                oid: "e".repeat(40),
                target: { oid: "1".repeat(40) },
              },
            },
            {
              name: "v2",
              prefix: "refs/tags/",
              target: { __typename: "Commit", oid: "2".repeat(40) },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    });
  });

  it("refuses an order by tag date and a prefix that isn't a kind of ref, reading nothing", async () => {
    const w = world();
    const date = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ refs(refPrefix:"refs/tags/",first:5,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){ totalCount } } }',
    );
    expect(JSON.stringify(answerOf(date).errors)).toContain("by name");
    const bare = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ refs(refPrefix:"refs/heads",first:5){ totalCount } } }',
    );
    expect(JSON.stringify(answerOf(bare).errors)).toContain(
      "ending in a slash",
    );
    expect(repoCalls(w)).toEqual([]);
  });
});

describe("what gh's --json asks of a repository, a merged pull request and an issue (#204)", () => {
  // gh repo view --json, each field with the selection gh gives it.
  const VIEWED =
    "archivedAt deleteBranchOnMerge allowUpdateBranch homepageUrl isEmpty forkCount watchers{totalCount} viewerSubscription viewerCanAdminister isInOrganization isTemplate templateRepository{id,name,owner{id,login}} isMirror mirrorUrl hasDiscussionsEnabled stargazerCount viewerHasStarred licenseInfo{key,name,nickname} primaryLanguage{name} repositoryTopics(first:100){nodes{topic{name}}}";
  const held: Repo.View = {
    ...REPO_VIEW,
    repo: {
      ...REPO_VIEW.repo,
      topics: ["git", "agents"],
      homepage: "https://pin.test",
      archivedAt: 1000,
      settings: { ...REPO_VIEW.repo.settings, deleteBranchOnMerge: true },
    },
    permission: "admin",
    forksCount: 3,
    subscribersCount: 4,
    subscribed: true,
  };

  it("answers a repository's own facts from the view it opened, with no call of their own", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path === "/"
          ? { status: 200, body: held }
          : graphqlRepo(s),
      tenant: graphqlTenant,
    });
    const ask = (fields: string) =>
      gql(w, `{ repository(owner:"acceptance",name:"pin"){ ${fields} } }`);
    const names = await ask("name");
    const r = await ask(VIEWED);
    bounded(r);
    expect(r.planned).toBe(names.planned);
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          archivedAt: "1970-01-01T00:00:01Z",
          deleteBranchOnMerge: true,
          allowUpdateBranch: false,
          homepageUrl: "https://pin.test",
          isEmpty: false,
          forkCount: 3,
          watchers: { totalCount: 4 },
          viewerSubscription: "SUBSCRIBED",
          viewerCanAdminister: true,
          isInOrganization: true,
          isTemplate: false,
          templateRepository: null,
          isMirror: false,
          mirrorUrl: null,
          hasDiscussionsEnabled: false,
          stargazerCount: 0,
          viewerHasStarred: false,
          licenseInfo: null,
          primaryLanguage: null,
          repositoryTopics: {
            nodes: [{ topic: { name: "git" } }, { topic: { name: "agents" } }],
          },
        },
      },
      errors: [],
    });
  });

  it("answers a list's from what the list has, and refuses the rest by name", async () => {
    const list = (fields: string) =>
      gql(
        world(),
        `{ repositoryOwner(login:"acceptance"){ repositories(first:5){ nodes{ ${fields} } } } }`,
      );
    const r = await list(
      "isArchived hasWikiEnabled hasIssuesEnabled isInOrganization stargazerCount repositoryTopics(first:100){nodes{topic{name}}}",
    );
    bounded(r);
    expect(answerOf(r)).toMatchObject({
      data: {
        repositoryOwner: {
          repositories: {
            nodes: [
              {
                isArchived: true,
                hasWikiEnabled: true,
                hasIssuesEnabled: false,
                isInOrganization: true,
                stargazerCount: 0,
                repositoryTopics: { nodes: [{ topic: { name: "git" } }] },
              },
            ],
          },
        },
      },
      errors: [],
    });
    for (const field of [
      "forkCount",
      "isEmpty",
      "homepageUrl",
      "hasProjectsEnabled",
      "mergeCommitAllowed",
    ])
      expect(answerOf(await list(field)).errors).toMatchObject([
        {
          type: "UNPROCESSABLE",
          message: expect.stringMatching(
            new RegExp("^" + field + " is answered on one repository"),
          ) as string,
        },
      ]);
  });

  it("answers a pull request's merge commit once it's merged, on one and on a list", async () => {
    const merged: Pulls.Val = {
      ...PULL_VAL,
      merged: {
        at: 2000,
        by: MONA,
        oid: "c".repeat(40),
        method: "merge",
      },
    };
    const number = String(PULL.issue.number);
    const one = `{ repository(owner:"acceptance",name:"pin"){ pullRequest(number: ${number}){ mergeCommit{oid} potentialMergeCommit{oid} } } }`;
    const open = await gql(world(), one);
    expect(answerOf(open)).toEqual({
      data: {
        repository: {
          pullRequest: { mergeCommit: null, potentialMergeCommit: null },
        },
      },
      errors: [],
    });
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && (s.path.split("?")[0] ?? "").endsWith("/view")
          ? { status: 200, body: { ...VIEW, pull: merged } }
          : graphqlRepo(s),
      tenant: graphqlTenant,
    });
    const r = await gql(w, one);
    bounded(r);
    expect(answerOf(r)).toMatchObject({
      data: {
        repository: { pullRequest: { mergeCommit: { oid: "c".repeat(40) } } },
      },
      errors: [],
    });
    const listed = await gql(
      world(),
      '{ repository(owner:"acceptance",name:"pin"){ pullRequests(first:5){ nodes{ mergeCommit{oid} } } } }',
    );
    bounded(listed);
    expect(answerOf(listed).errors).toEqual([]);
  });

  it("says no issue is pinned", async () => {
    const r = await gql(
      world(),
      '{ repository(owner:"acceptance",name:"pin"){ issue(number:1){ isPinned } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { repository: { issue: { isPinned: false } } },
      errors: [],
    });
  });
});

describe("a commit off a pull request (#614)", () => {
  const PIN_Q = (fields: string) =>
    `{ repository(owner:"acceptance",name:"pin"){ ${fields} } }`;
  const logs = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.path === "/code/log")
      .map((s) => fieldOf(s.body, "params"));

  it("answers a branch's latest commit whole, in one read of its tip", async () => {
    const w = world();
    const r = await gql(
      w,
      PIN_Q(
        "defaultBranchRef{ name target{ oid ... on Commit{ messageHeadline committedDate author{ name email } } } }",
      ),
    );
    bounded(r);
    expect(answerOf(r)).toMatchObject({
      data: {
        repository: {
          defaultBranchRef: {
            name: "main",
            target: {
              oid: expect.stringMatching(/^[0-9a-f]{40}$/) as string,
              messageHeadline: expect.stringMatching(/./) as string,
              committedDate: expect.stringMatching(/Z$/) as string,
              author: { name: expect.stringMatching(/./) as string },
            },
          },
        },
      },
      errors: [],
    });
    expect(logs(w)).toEqual([{ ref: "refs/heads/main", limit: 2 }]);
  });

  it("pages a branch's history, each commit whole from the page's read", async () => {
    const w = world();
    const page = async (after: string) => {
      const r = await gql(
        w,
        PIN_Q(
          `defaultBranchRef{ target{ ... on Commit{ history(first: 3${after}){ nodes{ oid message author{ name } } pageInfo{ hasNextPage endCursor } } } } }`,
        ),
      );
      bounded(r);
      expect(answerOf(r).errors).toEqual([]);
      return (
        answerOf(r).data as {
          repository: {
            defaultBranchRef: {
              target: {
                history: {
                  nodes: { oid: string }[];
                  pageInfo: { hasNextPage: boolean; endCursor: string | null };
                };
              };
            };
          };
        }
      ).repository.defaultBranchRef.target.history;
    };
    const one = await page("");
    expect(one.nodes).toHaveLength(3);
    expect(one.pageInfo.hasNextPage).toBe(true);
    // Its tip and the page: two reads, however many commits.
    expect(logs(w)).toHaveLength(2);
    const two = await page(`, after: "${String(one.pageInfo.endCursor)}"`);
    expect(two.nodes).toHaveLength(2);
    expect(two.pageInfo).toEqual({ hasNextPage: false, endCursor: null });
    expect(new Set([...one.nodes, ...two.nodes].map((c) => c.oid)).size).toBe(
      5,
    );
  });

  it("reads one commit reached alone (a review's), and refuses a list's, one read each", async () => {
    const w = world();
    const one = await gql(
      w,
      PIN_Q(
        `pullRequest(number:${String(PULL.issue.number)}){ reviews(first:1){ nodes{ commit{ messageHeadline } } } }`,
      ),
    );
    bounded(one);
    expect(answerOf(one).errors).toEqual([]);
    expect(logs(w)).toHaveLength(1);
    for (const fields of [
      'refs(refPrefix:"refs/heads/",first:5){ nodes{ target{ ... on Commit{ message } } } }',
      // A pull's head has its checks in the pull's view; the commits behind it don't.
      `pullRequest(number:${String(PULL.issue.number)}){ commits(last:1){ nodes{ commit{ history(first:5){ nodes{ statusCheckRollup{ state } } } } } } }`,
    ]) {
      const w2 = world();
      const r = await gql(w2, PIN_Q(fields));
      expect(answerOf(r).errors).toMatchObject([
        { type: "RESOURCE_LIMITS_EXCEEDED" },
      ]);
      expect(w2.sent).toEqual([]);
    }
  });
});
